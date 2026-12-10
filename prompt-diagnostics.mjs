import {comparePromptPrefix} from './prompt-prefix.mjs';

export function cacheUsage(reported,input){
  const cached=reported?.prompt_tokens_details?.cached_tokens??reported?.input_tokens_details?.cached_tokens??
    reported?.cached_input_tokens;
  return Number.isSafeInteger(cached)&&cached>=0&&cached<=input?
    {cached,cacheInput:input,cacheReports:1}:{cached:0,cacheInput:0,cacheReports:0};
}

export function promptDiagnostics(db){
  db.exec(`CREATE TABLE IF NOT EXISTS model_prompt_runs(
    id INTEGER PRIMARY KEY, message INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    task INTEGER REFERENCES assigned_tasks(id) ON DELETE SET NULL, thread INTEGER NOT NULL, scope INTEGER NOT NULL,
    bot TEXT NOT NULL, lane TEXT NOT NULL, mode TEXT NOT NULL, backend TEXT NOT NULL, model TEXT NOT NULL,
    scenario TEXT NOT NULL, common_bytes INTEGER NOT NULL, common_sections INTEGER NOT NULL, rebuild_from TEXT,
    snapshot TEXT NOT NULL, next_selection TEXT, built_at INTEGER NOT NULL, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
    reports INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0, cache_input INTEGER NOT NULL DEFAULT 0,
    cache_reports INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS model_prompt_runs_message ON model_prompt_runs(message,id);
  CREATE INDEX IF NOT EXISTS model_prompt_runs_task ON model_prompt_runs(task,id);
  CREATE INDEX IF NOT EXISTS model_prompt_runs_scope ON model_prompt_runs(thread,scope,bot,lane,id) WHERE task IS NULL;`);

  const perTask=db.prepare('SELECT * FROM model_prompt_runs WHERE task=? AND lane=? ORDER BY id DESC LIMIT 1');
  const perChat=db.prepare(`SELECT * FROM model_prompt_runs WHERE task IS NULL AND thread=? AND scope=? AND bot=? AND lane=?
    ORDER BY id DESC LIMIT 1`);
  const perMessage=db.prepare('SELECT * FROM model_prompt_runs WHERE message=? ORDER BY id DESC LIMIT 1');
  const insert=db.prepare(`INSERT INTO model_prompt_runs(message,task,thread,scope,bot,lane,mode,backend,model,
    scenario,common_bytes,common_sections,rebuild_from,snapshot,built_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const update=db.prepare(`UPDATE model_prompt_runs SET input=input+?,output=output+?,reports=reports+1,
    cached=cached+?,cache_input=cache_input+?,cache_reports=cache_reports+? WHERE id=? AND message=?`);
  const usageRows=`SELECT message,mode,backend,model,scenario,input,output,reports,cached,cache_input,cache_reports
    FROM model_prompt_runs
    UNION ALL
    SELECT m.id,m.run_mode,m.run_backend,m.run_model,'legacy',coalesce(u.input,0),coalesce(u.output,0),coalesce(u.reports,0),0,0,0
    FROM messages m LEFT JOIN model_usage u ON u.message=m.id
    WHERE m.run_mode IN ('codex-cli','antigravity-cli','custom-api') AND m.run_model IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM model_prompt_runs p WHERE p.message=m.id)`;
  const summarize=`COUNT(DISTINCT message) AS runs,COUNT(DISTINCT CASE WHEN reports>0 THEN message END) AS reported,
    SUM(input) AS input,SUM(output) AS output,SUM(cached) AS cached,SUM(cache_input) AS cache_input,
    SUM(cache_reports) AS cache_reports`;
  const totals=db.prepare(`SELECT mode,backend,model,`+summarize+' FROM ('+usageRows+') GROUP BY mode,backend,model ORDER BY mode,input DESC,backend,model');
  const byScenario=db.prepare(`SELECT mode,backend,model,scenario,`+summarize+' FROM ('+usageRows+
    ") WHERE scenario<>'legacy' GROUP BY mode,backend,model,scenario");

  function view(row){
    if(!row)return null;
    const {sections}=JSON.parse(row.snapshot);
    return {
      message_id:row.message,backend:row.backend,model:row.model,mode:row.mode,scenario:row.scenario,
      common_bytes:row.common_bytes,common_sections:row.common_sections,rebuild_from:row.rebuild_from,
      sections:sections.map(({name,bytes})=>({name,bytes})),built_at:row.built_at,
      cached:row.cached,cache_input:row.cache_input,cache_reports:row.cache_reports
    };
  }

  return {
    begin({message,task=null,thread,scope,bot,lane,snapshot}){
      const last=task==null?perChat.get(thread,scope,bot,lane):perTask.get(task,lane);
      const old=last&&JSON.parse(last.snapshot);
      const compare=comparePromptPrefix(old,snapshot,{ownerChanged:Boolean(last&&last.bot!==bot)});
      return insert.run(message,task,thread,scope,bot,lane,snapshot.mode,snapshot.selection.backend,snapshot.model,
        compare.scenario,compare.common_bytes,compare.common_sections,compare.rebuild_from,JSON.stringify(snapshot),Date.now()).lastInsertRowid;
    },
    recordUsage(pass,message,reported,input,output){
      const {cached,cacheInput,cacheReports}=cacheUsage(reported,input);
      update.run(input,output,cached,cacheInput,cacheReports,pass,message);
    },
    deferSelection(pass,candidate){
      const {backend,model,effort}=candidate;
      db.prepare('UPDATE model_prompt_runs SET next_selection=? WHERE id=?').run(JSON.stringify({backend,model,effort}),pass);
    },
    lastForTask(task){
      const work=perTask.get(task,'work'),verify=perTask.get(task,'verify');
      return view(work&&(!verify||work.id>verify.id)?work:verify);
    },
    priorSelection(task,bot,lane){
      const row=perTask.get(task,lane);
      return row?.bot===bot?{...JSON.parse(row.snapshot),next:row.next_selection&&JSON.parse(row.next_selection)}:null;
    },
    lastForMessage(message){return view(perMessage.get(message));},
    usageSummary(){
      const key=row=>JSON.stringify([row.mode,row.backend,row.model]),groups=new Map();
      for(const row of byScenario.all()){
        const id=key(row);
        if(!groups.has(id))groups.set(id,[]);
        const {mode,backend,model,...scenario}=row;
        groups.get(id).push(scenario);
      }
      return totals.all().map(row=>({...row,cache_by_scenario:groups.get(key(row))||[]}));
    }
  };
}
