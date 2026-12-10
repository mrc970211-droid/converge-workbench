const current=()=>new Date().toISOString();
const waiting=new Set(['planning','running','waiting','interrupted']);
const clean=(value,limit,label)=>{
  if(typeof value!=='string'||!value.trim()||value.trim().length>limit)throw Error(label+'格式无效，最多 '+limit+' 字。');
  return value.trim();
};

// Ordinary questions and the existing commands stay in chat. Ambiguous requests can
// be accepted by the steward using its start_goal tool.
export function goalIntent(content,steward){
  const explicit=content.match(/^\/(?:执行|執行|自动|自動)\s+([\s\S]+)$/u);
  if(!explicit&&!steward)return null;
  const objective=explicit?.[1]||content.replace(/^@大[总總]管[\s，,:：]*/u,'');
  const project=objective.match(/^(?:我想|我要|帮我|幫我|请|請)?(?:做|建立|新建|启动|啟動|開一個|开一个)(?:一个|一個)?\s*([^，。？?！!\n]{1,76}?)(?:的)?[项項]目(?:[，。！!]|$)/u);
  if(project&&(explicit||!/(?:怎麼|怎么|建议|建議|是否|能否|先聊|如何|分工|[？?])/u.test(objective)))return {objective,newProject:project[1].trim()};
  if(explicit)return {objective};
  if(/[？?]|(?:怎么|怎麼|是否|能不能|建议|建議|方案比较|先聊|如何|分工|多个\s*Bot|多個\s*Bot)/iu.test(objective))return null;
  const action=/^(?:(?:请|請|帮我|幫我|替我|我想|我要|开始|開始|直接)\s*){0,2}(?:把|将|將|整理|实现|實現|做|搭建|生成|编写|編寫|制作|製作|归档|歸檔|汇总|彙總|比较|比較|测试|測試|分析|转换|轉換|导出|匯出|修复|修復|完成)\s*\S/u;
  return action.test(objective)?{objective}:null;
}

export function goalController({store,team,allocate,roster,publish,refresh,revise,alive}){
  const {db}=store;
  const waiters=new Map();
  db.exec(`CREATE TABLE IF NOT EXISTS goal_runs(
    id INTEGER PRIMARY KEY, source_thread INTEGER NOT NULL REFERENCES threads(id),
    source_message INTEGER NOT NULL UNIQUE REFERENCES messages(id), project INTEGER NOT NULL REFERENCES projects(id),
    thread INTEGER NOT NULL REFERENCES threads(id), job INTEGER NOT NULL UNIQUE REFERENCES team_jobs(id),
    title TEXT NOT NULL, nonce TEXT, paused INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL,
    launch_message INTEGER REFERENCES messages(id), delivery_message INTEGER REFERENCES messages(id), report_key TEXT,
    UNIQUE(source_thread,nonce));
    CREATE INDEX IF NOT EXISTS goal_runs_source ON goal_runs(source_thread,id);
    CREATE TABLE IF NOT EXISTS goal_file_owners(goal INTEGER NOT NULL REFERENCES goal_runs(id),file TEXT NOT NULL,step INTEGER NOT NULL,
      PRIMARY KEY(goal,file));
    CREATE TABLE IF NOT EXISTS goal_reports(message INTEGER PRIMARY KEY REFERENCES messages(id),goal INTEGER NOT NULL REFERENCES goal_runs(id),
      files TEXT NOT NULL);`);
  const get=db.prepare('SELECT * FROM goal_runs WHERE id=?');
  const forJob=db.prepare('SELECT * FROM goal_runs WHERE job=?');
  const forSource=db.prepare('SELECT * FROM goal_runs WHERE source_message=?');
  const forNonce=db.prepare('SELECT * FROM goal_runs WHERE source_thread=? AND nonce=?');
  const getMessage=(thread,id)=>id?store.message(thread,id):null;
  function record(run,text){
    const source=store.thread(run.source_thread);
    return store.goalMessage(source,text,run.source_message,run.id);
  }
  const atomic=action=>{
    db.exec('SAVEPOINT workbench_goal');
    try{const result=action();db.exec('RELEASE workbench_goal');return result;}
    catch(error){db.exec('ROLLBACK TO workbench_goal; RELEASE workbench_goal');throw error;}
  };
  function launch(run){
    if(!run)return;
    const job=store.work.job(run.job);
    if(run.paused||!job||team.count()>=6||team.status(job.id)||!['planning','interrupted'].includes(job.state))return;
    if(!roster(run.project).length){
      const updated=!job.error;
      job.state='failed';job.error='当前项目没有可用的真实模型。请配置大总管或项目 Bot 的执行后端。';
      store.work.saveJob(job);
      if(updated)report(job);
      return;
    }
    if(job.automation.deadline<=Date.now()){
      job.state='interrupted';job.error='已达到本轮自动执行时限。';
      store.work.saveJob(job);
      db.prepare('UPDATE goal_runs SET paused=1 WHERE id=?').run(run.id);
      report(job);return;
    }
    if(job.steps.length)team.resume(job);
    else team.launch(job);
  }
  function start(source,scope,{objective,newProject,title,minutes,nonce,sourceMessage,templateOptions,permissionOrigin}){
    const existing=sourceMessage?forSource.get(sourceMessage):nonce?forNonce.get(source.id,nonce):null;
    if(existing)return present(existing);
    objective=clean(objective,16000,'目标');
    if(newProject!==undefined)newProject=clean(newProject,80,'项目名称');
    if(title!==undefined)title=clean(title,100,'任务名称');
    if(nonce!==undefined&&(typeof nonce!=='string'||!/^[a-zA-Z0-9-]{8,64}$/.test(nonce)))throw Error('请求编号格式无效。');
    const budget=minutes??60;
    if(!Number.isSafeInteger(budget)||budget<1||budget>1440)throw Error('执行时限须为 1 到 1440 分钟。');
    const user=sourceMessage?getMessage(source.id,sourceMessage):null;
    if(sourceMessage&&user?.sender!=='user'&&!(templateOptions&&user?.sender==='steward'))throw Error('找不到目标的原始消息。');
    let run,sourceTurn,notice,targetTurn;
    atomic(()=>{
      const existingProjects=store.catalog().projects;
      let target=source.direct_agent?store.catalog().threads.find(t=>t.project===scope):source;
      if(newProject){
        let name=newProject,suffix=2;
        while(existingProjects.some(project=>project.name===name))name=newProject.slice(0,72)+' '+suffix++;
        target=store.createProject(name);
      }
      if(!target||target.direct_agent)throw Error('找不到目标项目的群聊。');
      sourceTurn=user||store.teamTurn(source,objective);
      targetTurn=source.id===target.id?sourceTurn:store.teamTurn(target,objective);
      const job=allocate(target,objective,targetTurn.id,{...templateOptions,permissionOrigin});
      run=db.prepare(`INSERT INTO goal_runs(source_thread,source_message,project,thread,job,title,nonce,created)
        VALUES(?,?,?,?,?,?,?,?) RETURNING *`).get(source.id,sourceTurn.id,target.project,target.id,job.id,title||newProject||objective.split(/\r?\n/)[0].slice(0,70),nonce??null,current());
      job.automation={id:run.id,minutes:budget,deadline:Date.now()+budget*60000};
      store.work.saveJob(job);
      notice=record(run,'已接单 · 目标 #'+run.id+'\n项目「'+store.project(run.project).name+'」 · 本轮最多 '+budget+' 分钟。完成后会在这里交付。');
      db.prepare('UPDATE goal_runs SET launch_message=? WHERE id=?').run(notice.id,run.id);
    });
    if(!user)publish(source.id,sourceTurn);
    if(source.id!==run.thread)publish(run.thread,targetTurn);
    publish(source.id,notice);
    refresh();
    queueMicrotask(()=>{if(alive())try{launch(get.get(run.id));}catch(error){console.error('无法启动自动目标',error.message);}});
    return present(get.get(run.id));
  }
  function present(run,full=false){
    const job=store.work.job(run.job),steps=job.steps||[];
    const blockers=steps.filter(step=>step.waitingFor).map(step=>({step:step.id,title:step.title,question:step.waitingFor}));
    const files=steps.flatMap(step=>{
      const assets=(step.assets||[]).map(file=>({id:file.id,name:file.name,size:file.bytes,step:step.id,asset:true}));
      const artifacts=(step.files||[]).filter(file=>file.source_message&&
        (!/^协作-\d+-步骤-\d+\.md$/u.test(file.name)||(step.files.length===1&&!assets.length)));
      return [...assets,...artifacts.map(file=>({id:file.id,name:file.name,version:file.version,size:file.size,step:step.id}))];
    }).slice(0,24);
    const counts={done:steps.filter(step=>step.state==='done').length,total:steps.length,verified:steps.flatMap(step=>step.evidence||[]).filter(check=>check.passed).length};
    const state=run.paused&&job.state!=='done'?'paused':job.state==='done'?'done':
      job.state==='failed'&&counts.done?'partial':job.state;
    return {id:run.id,project:run.project,thread:run.thread,job:run.job,title:run.title,time:run.created,
      sourceThread:run.source_thread,sourceMessage:run.source_message,deliveryMessage:run.delivery_message,
      state,blockers,counts,assumptions:job.assumptions||[],deadline:job.automation?.deadline,
      error:job.error,files,...(full?{record:job}:{})};
  }
  function report(job){
    const run=forJob.get(job.id);
    if(!run)return;
    const item=present(run);
    const terminal=['done','failed','partial','waiting','paused','interrupted'];
    if(!terminal.includes(item.state))return;
    for(const resolve of waiters.get(job.id)||[])resolve(job);
    waiters.delete(job.id);
    const signature=JSON.stringify([job.revision||0,job.deliveryPass||0,item.state,item.files.map(f=>f.id),item.error,item.blockers,job.steps.map(s=>[s.id,s.attempt,s.state,s.error])]);
    if(run.report_key===signature)return;
    let message;
    atomic(()=>{
      const names={done:'已交付',failed:'未完成',partial:'部分交付',waiting:'需要你补充',paused:'已暂停',interrupted:'已中断'};
      const issues=job.steps.filter(step=>step.error&&['failed','interrupted'].includes(step.state)).map(step=>step.title+' · '+step.error).slice(0,6);
      const summaries=job.steps.filter(step=>step.state==='done'&&step.kind!=='review'&&step.output)
        .map(step=>step.title+'\n'+step.output.trim().slice(0,650)).slice(-3);
      const evidence=job.steps.filter(step=>step.state==='done').flatMap(step=>step.evidence||[]).filter(check=>check.passed).map(check=>check.detail).slice(0,6);
      const body=[(job.handoffWait&&item.state==='waiting'?'等待阶段对账':names[item.state])+' · 目标 #'+run.id+' · '+run.title,
        '已完成 '+item.counts.done+'/'+item.counts.total+' 步 · '+item.counts.verified+' 项已核验',
        ...item.blockers.map(({title,question})=>title+' · '+question),
        item.blockers.length?'可直接回复「补充要求：…」，或输入 /补充 '+run.id+' 你的回答。':'',
        ...issues,item.error,...summaries,...(evidence.length?['验收记录\n'+evidence.join('\n')]:[]),
      ].filter(Boolean).join('\n\n');
      message=record(run,body);
      db.prepare('INSERT INTO goal_reports VALUES(?,?,?)').run(message.id,run.id,JSON.stringify(item.files));
      db.prepare('UPDATE goal_runs SET delivery_message=?,report_key=? WHERE id=?').run(message.id,signature,run.id);
    });
    publish(run.source_thread,message);
  }
  function list(){
    return db.prepare(`SELECT g.* FROM goal_runs g JOIN team_jobs j ON g.job=j.id
      ORDER BY (j.state IN ('planning','running','waiting','failed','interrupted')) DESC,g.id DESC LIMIT 250`).all().map(run=>present(run));
  }
  function access(id,thread){
    const run=get.get(id);
    if(!run||(thread.id!==run.source_thread&&thread.id!==run.thread))throw Error('当前对话找不到这项自动任务。');
    return run;
  }
  function pause(run){
    const job=store.work.job(run.job);
    if(job.state==='done')return;
    db.prepare('UPDATE goal_runs SET paused=1 WHERE id=?').run(run.id);
    if(team.status(job.id))team.stopJob(job.id);
    else report(job);
  }
  async function control(thread,id,{action,text,steps,expectedRevision}){
    const run=access(id,thread),job=store.work.job(run.job);
    if(action==='pause')pause(run);
    else if(action==='resume'||action==='answer'){
      if(team.status(job.id))throw Error('任务仍在执行，请稍后。');
      if(job.state==='done')throw Error('任务已交付。可以修改要求后再运行。');
      const answer=action==='answer'?clean(text,4000,'补充内容'):null;
      if(answer&&!job.steps.some(step=>step.state==='waiting'))throw Error('当前没有等待补充的步骤。');
      if(!answer&&job.state==='waiting')throw Error('请先回复任务需要的资料。');
      db.prepare('UPDATE goal_runs SET paused=0 WHERE id=?').run(run.id);
      job.automation.deadline=Date.now()+job.automation.minutes*60000;
      job.deliveryPass=(job.deliveryPass||0)+1;
      if(answer){
        const source=store.teamTurn(thread,text.trim());
        publish(thread.id,source);
        team.answer(job,answer);
      }else team.resume(job);
    }else if(action==='revise'){
      const original=clean(text,4000,'修改要求');
      if(!team.status(job.id)){
        job.automation.deadline=Date.now()+job.automation.minutes*60000;
        job.deliveryPass=(job.deliveryPass||0)+1;
        store.work.saveJob(job);
      }
      const change=await revise(run.project,run.job,{instruction:original,steps,expectedRevision});
      db.prepare('UPDATE goal_runs SET paused=0 WHERE id=?').run(run.id);
      const source=store.teamTurn(thread,original);publish(thread.id,source);
      publish(run.source_thread,record(run,'目标 #'+id+' 已更新，保留 '+change.retained.length+' 步，重算 '+change.affected.length+' 步。'));
    }else throw Error('未知的自动任务操作。');
    return present(get.get(id),true);
  }
  function candidates(thread,scope){
    return db.prepare(`SELECT g.* FROM goal_runs g JOIN team_jobs j ON j.id=g.job
      WHERE (g.source_thread=? OR g.thread=?) AND (g.project=? OR g.source_thread=?) AND g.paused=0
      AND j.state IN ('planning','running','waiting','interrupted') ORDER BY g.id DESC LIMIT 20`).all(thread.id,thread.id,scope,thread.id)
      .filter(run=>waiting.has(store.work.job(run.job).state));
  }
  function tick(){
    if(!alive())return;
    const pending=db.prepare(`SELECT g.* FROM goal_runs g JOIN team_jobs j ON j.id=g.job
      WHERE g.paused=0 AND j.state IN ('planning','interrupted') ORDER BY g.id`).all();
    for(const run of pending)launch(run);
    // Recover a completed transaction if the server exited before posting its delivery.
    for(const row of db.prepare(`SELECT g.job FROM goal_runs g JOIN team_jobs j ON j.id=g.job
      WHERE g.report_key IS NULL AND j.state IN ('waiting','done','failed')`).all())report(store.work.job(row.job));
    team.wake();
  }
  function reconcile(){
    for(const row of db.prepare(`SELECT g.job FROM goal_runs g JOIN team_jobs j ON g.job=j.id
      WHERE (j.state IN ('waiting','done','failed') OR g.paused=1) ORDER BY g.id DESC LIMIT 300`).all()){
      report(store.work.job(row.job));
    }
  }
  return {start,report,tick,control,list,candidates,present,access,reconcile,
    completion(job){
      return new Promise(resolve=>{
        if(!waiters.has(job))waiters.set(job,new Set());
        waiters.get(job).add(resolve);
      });
    },
    keepAlive:()=>!!db.prepare(`SELECT 1 FROM goal_runs g JOIN team_jobs j ON g.job=j.id
      WHERE g.paused=0 AND j.state IN ('planning','running','interrupted') LIMIT 1`).get(),
    get:id=>get.get(id),forJob:job=>forJob.get(job),
    pauseMatching(thread){
      for(const run of db.prepare(`SELECT g.* FROM goal_runs g JOIN team_jobs j ON j.id=g.job
        WHERE g.paused=0 AND j.state IN ('planning','running','waiting','interrupted')`).all()){
        if(!thread||run.thread===thread||run.source_thread===thread)pause(run);
      }
    },
    details(thread,id,message){
      const run=access(id,thread);
      const item=present(run,true);
      if(message){
        const record=db.prepare('SELECT files FROM goal_reports WHERE goal=? AND message=?').get(id,message);
        if(record)item.files=JSON.parse(record.files);
      }
      return item;
    },
    claimFile(id,step,relative,parents=[]){
      const file=relative.replaceAll('\\','/').toLowerCase();
      const owner=db.prepare('SELECT step FROM goal_file_owners WHERE goal=? AND file=?').get(id,file);
      if(owner&&owner.step!==step&&!parents.includes(owner.step))throw Error('这份文件由另一个并行步骤负责。请改用自己的文件名。');
      db.prepare('INSERT INTO goal_file_owners VALUES(?,?,?) ON CONFLICT(goal,file) DO UPDATE SET step=excluded.step').run(id,file,step);
    }
  };
}
