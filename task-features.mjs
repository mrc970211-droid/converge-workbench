import {createHash} from 'node:crypto';

const parameter=/^[a-z][a-z0-9_]{0,31}$/;
const placeholder=/\{\{([a-z][a-z0-9_]{0,31})\}\}/g;
const iso=()=>new Date().toISOString();
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const jsonObject=value=>{
  if(!plain(value))throw Error('请输入 JSON 对象。');
  return value;
};

export function workflowFromJob(job,title,samples={}){
  if(job.state!=='done')throw Error('请从已完成的协作保存模板。');
  title=String(title??'').trim();
  if(!title||title.length>100)throw Error('工作流名称限 1 到 100 字。');
  const pairs=Object.entries(jsonObject(samples));
  if(pairs.length>8||pairs.some(([key,value])=>!parameter.test(key)||typeof value!=='string'||!value.trim()||value.length>500)||
    new Set(pairs.map(([,value])=>value)).size!==pairs.length)throw Error('参数名需为英文，参数示例限 500 字且不能重复。');
  pairs.sort((a,b)=>b[1].length-a[1].length);
  const seen=new Set();
  const tokenize=text=>{
    const source=String(text);
    if([...source.matchAll(placeholder)].length)throw Error('原任务包含模板占位符，请先从原任务移除。');
    if(!pairs.length)return source;
    const escaped=pairs.map(([,value])=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
    const bySample=new Map(pairs.map(([key,sample])=>[sample,key]));
    return source.replace(new RegExp(escaped.join('|'),'g'),sample=>{
      const key=bySample.get(sample);seen.add(key);return '{{'+key+'}}';
    });
  };
  const steps=job.plan||job.steps.filter(step=>!step.dynamic);
  if(!steps.length)throw Error('此协作没有可复用的分工。');
  const current=new Set(job.steps.filter(step=>!step.dynamic).map(step=>step.id));
  const goal=tokenize(job.goal);
  const plan=steps.map(({agent,title,task,after,kind,program,acceptance})=>({agent,title:tokenize(title),task:tokenize(task),after:after.filter(id=>current.has(id)),kind,
    program:program&&{...program,file:tokenize(program.file),args:program.args.map(tokenize)},
    acceptance:acceptance?.map(check=>({...check,...(check.file?{file:tokenize(check.file)}:{}),...(check.text?{text:tokenize(check.text)}:{})}))}));
  if(seen.size!==pairs.length)throw Error('找不到这些示例值：'+pairs.filter(([key])=>!seen.has(key)).map(([key])=>key).join('、'));
  return {name:title,goal,plan,useGit:job.useGit,routing:job.routing,automation:!!job.automation,parameters:Object.fromEntries(pairs),sourceJob:job.id};
}

export function fillWorkflow(template,values){
  const keys=Object.keys(template.parameters);
  if(!plain(values)||keys.some(key=>typeof values[key]!=='string'||!values[key].trim()||values[key].length>2000)||
    Object.keys(values).some(key=>!Object.hasOwn(template.parameters,key))){
    throw Error(keys.length?'请填写工作流参数：'+keys.join('、'):'此工作流不需要参数。');
  }
  const fill=text=>text.replace(placeholder,(_,name)=>values[name]);
  return {goal:fill(template.goal),steps:template.plan.map(step=>({...step,title:fill(step.title),task:fill(step.task),
    program:step.program&&{...step.program,file:fill(step.program.file),args:step.program.args.map(fill)},
    acceptance:step.acceptance?.map(check=>({...check,...(check.file?{file:fill(check.file)}:{}),...(check.text?{text:fill(check.text)}:{})}))})),useGit:template.useGit};
}

function canonical(value){
  if(Array.isArray(value))return value.map(canonical);
  if(plain(value))return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}
export function operationKey(identity,args){
  return createHash('sha256').update(JSON.stringify([identity,canonical(args)])).digest('hex');
}

export function taskFeatures(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_timing(
      message INTEGER PRIMARY KEY REFERENCES messages(id),scope INTEGER,started INTEGER NOT NULL,first_output INTEGER,
      ended INTEGER,tool_ms INTEGER NOT NULL DEFAULT 0,tool_calls INTEGER NOT NULL DEFAULT 0,
      recovered INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS workflow_templates(
      id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),data TEXT NOT NULL,created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operation_receipts(
      id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),thread INTEGER NOT NULL REFERENCES threads(id),
      message INTEGER,job INTEGER,step INTEGER,agent TEXT NOT NULL,application TEXT NOT NULL,operation TEXT NOT NULL,
      signature TEXT NOT NULL,fingerprint TEXT,state TEXT NOT NULL,evidence TEXT NOT NULL DEFAULT '{}',created TEXT NOT NULL,updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS operation_receipt_keys ON operation_receipts(signature,id);
    CREATE INDEX IF NOT EXISTS operation_receipt_conflicts ON operation_receipts(fingerprint,state);
    CREATE TABLE IF NOT EXISTS skill_trials(
      id INTEGER PRIMARY KEY,name TEXT NOT NULL,project INTEGER NOT NULL REFERENCES projects(id),agent TEXT NOT NULL,
      state TEXT NOT NULL,data TEXT NOT NULL,created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS skill_trials_name ON skill_trials(name,id);
    CREATE TABLE IF NOT EXISTS routine_run_links(
      routine INTEGER NOT NULL,slot TEXT NOT NULL,thread INTEGER NOT NULL REFERENCES threads(id),message INTEGER,
      PRIMARY KEY(routine,slot),FOREIGN KEY(routine,slot) REFERENCES routine_occurrences(routine,slot) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS routine_workflows(
      routine INTEGER PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
      template INTEGER NOT NULL REFERENCES workflow_templates(id),parameters TEXT NOT NULL
    );
    UPDATE operation_receipts SET state='uncertain' WHERE state='executing';
    UPDATE skill_trials SET state='interrupted' WHERE state='running';
  `);
  if(!db.prepare('PRAGMA table_info(task_timing)').all().some(column=>column.name==='recovered')){
    db.exec('ALTER TABLE task_timing ADD COLUMN recovered INTEGER NOT NULL DEFAULT 0');
  }
  const workflowRow=row=>row&&{...JSON.parse(row.data),id:row.id,project:row.project,created:row.created};
  const receiptRow=row=>row&&{...row,evidence:JSON.parse(row.evidence)};
  const trialRow=row=>row&&{...JSON.parse(row.data),id:row.id,name:row.name,project:row.project,agent:row.agent,state:row.state,created:row.created};
  return {
    startTiming(message,scope,started){
      db.prepare('INSERT INTO task_timing(message,scope,started) VALUES(?,?,?)').run(message,scope,started);
    },
    endTiming(message,{firstOutput,ended,toolMs,toolCalls}){
      db.prepare('UPDATE task_timing SET first_output=COALESCE(?,first_output),ended=?,tool_ms=?,tool_calls=?,recovered=0 WHERE message=?')
        .run(firstOutput??null,ended,toolMs,toolCalls,message);
    },
    recoverTiming({recovered,now}){
      if(!recovered){
        db.prepare("UPDATE task_timing SET ended=MAX(started,?) WHERE ended IS NULL AND message IN (SELECT id FROM messages WHERE status='running')").run(now);
        return;
      }
      db.exec(`UPDATE task_timing SET ended=MAX(started,COALESCE(first_output,started),COALESCE((
          SELECT MAX(COALESCE(ended,started)) FROM tool_trace WHERE message=task_timing.message
        ),started)),tool_calls=MAX(tool_calls,(SELECT COUNT(*) FROM tool_trace WHERE message=task_timing.message)),recovered=1
        WHERE ended IS NULL AND message IN (SELECT id FROM messages WHERE status IN ('running','interrupted'))`);
    },
    timing(message){return db.prepare('SELECT * FROM task_timing WHERE message=?').get(message);},
    dashboard(){
      const jobs=db.prepare(`SELECT j.id,j.state,j.thread,j.project,j.data
        FROM team_jobs j ORDER BY (j.state IN ('planning','running','waiting','failed','interrupted')) DESC,j.id DESC LIMIT 250`).all()
        .map(({data,...row})=>{
          const {goal,priority,steps,turn,error,createdAt,revision,revisions,routing,automation,assumptions,handoffWait}=JSON.parse(data);
          return {...row,goal,priority,turn,error,createdAt,revision,revisions,routing,automation,assumptions,handoffWait,steps:steps.map(
            ({id,agent,title,state,kind,readyAt,startedAt,finishedAt,timing,error,message,artifact,evidence,handoff,dynamic,retryNote,waitingFor})=>({id,agent,title,state,kind,readyAt,startedAt,finishedAt,timing,error,message,artifact,evidence,handoff,dynamic,retryNote,waitingFor})
          )};
        });
      const replies=db.prepare(`SELECT m.id,m.thread,coalesce(tt.scope,m.project) AS project,m.sender AS agent,m.status AS state,m.error,m.time,
        substr(coalesce(u.content,''),1,220) AS title,tt.started,tt.first_output,tt.ended,tt.tool_ms,tt.tool_calls
        FROM messages m JOIN threads t ON m.thread=t.id LEFT JOIN messages u ON m.turn_id=u.id
        LEFT JOIN task_timing tt ON tt.message=m.id
        WHERE t.direct_agent IS NOT NULL AND m.run_model IS NOT NULL AND m.approval_target IS NULL
        AND NOT EXISTS(SELECT 1 FROM routine_run_links l WHERE l.message=m.id)
        ORDER BY (m.status IN ('running','failed','interrupted')) DESC,m.id DESC LIMIT 250`).all();
      const routines=db.prepare(`SELECT o.routine,o.slot,o.state,o.detail,r.title,r.agent,r.scope AS project,
        coalesce(l.thread,r.thread) AS thread,l.message FROM routine_occurrences o JOIN routines r ON r.id=o.routine
        LEFT JOIN routine_run_links l ON l.routine=o.routine AND l.slot=o.slot
        ORDER BY (o.state IN ('queued','running','failed','interrupted')) DESC,o.slot DESC LIMIT 250`).all();
      return {jobs,replies,routines};
    },
    linkRoutine(routine,slot,thread,message){
      db.prepare('INSERT OR REPLACE INTO routine_run_links VALUES(?,?,?,?)').run(routine,slot,thread,message??null);
    },
    workflows(project){
      return db.prepare('SELECT * FROM workflow_templates WHERE project=? ORDER BY id DESC').all(project).map(workflowRow);
    },
    workflow(project,id){
      const item=workflowRow(db.prepare('SELECT * FROM workflow_templates WHERE project=? AND id=?').get(project,id));
      if(!item)throw Error('找不到当前项目的工作流模板。');
      return item;
    },
    saveWorkflow(project,template){
      return workflowRow(db.prepare('INSERT INTO workflow_templates(project,data,created) VALUES(?,?,?) RETURNING *')
        .get(project,JSON.stringify(template),iso()));
    },
    deleteWorkflow(project,id){
      return db.prepare('DELETE FROM workflow_templates WHERE project=? AND id=?').run(project,id).changes>0;
    },
    setRoutineWorkflow(routine,{id,values}){
      db.prepare('INSERT INTO routine_workflows VALUES(?,?,?)').run(routine,id,JSON.stringify(values));
    },
    routineWorkflow(routine){
      const link=db.prepare('SELECT template,parameters FROM routine_workflows WHERE routine=?').get(routine);
      return link&&{id:link.template,values:JSON.parse(link.parameters)};
    },
    receiptFor(signature){
      return receiptRow(db.prepare('SELECT * FROM operation_receipts WHERE signature=? ORDER BY id DESC LIMIT 1').get(signature));
    },
    receiptForTask(task,fingerprint){
      return receiptRow(db.prepare(`SELECT * FROM operation_receipts WHERE fingerprint=?
        AND message IN (SELECT message FROM task_attempts WHERE task=?) ORDER BY id DESC LIMIT 1`).get(fingerprint,task));
    },
    conflictingReceipt(fingerprint){
      return receiptRow(db.prepare(`SELECT * FROM operation_receipts WHERE fingerprint=? AND state IN ('executing','uncertain') ORDER BY id DESC LIMIT 1`).get(fingerprint));
    },
    beginReceipt({project,thread,message=null,job=null,step=null,agent,application,operation,signature,fingerprint=null}){
      const stamp=iso();
      return receiptRow(db.prepare(`INSERT INTO operation_receipts(project,thread,message,job,step,agent,application,operation,signature,fingerprint,state,created,updated)
        VALUES(?,?,?,?,?,?,?,?,?,?,'executing',?,?) RETURNING *`)
        .get(project,thread,message,job,step,agent,application,operation,signature,fingerprint,stamp,stamp));
    },
    finishReceipt(id,state,evidence){
      return receiptRow(db.prepare('UPDATE operation_receipts SET state=?,evidence=?,updated=? WHERE id=? AND state=? RETURNING *')
        .get(state,JSON.stringify(evidence??{}),iso(),id,'executing'));
    },
    resolveReceipt(id,action,evidence){
      if(action!=='confirmed'&&action!=='retry')throw Error('请选择核对结果。');
      const row=receiptRow(db.prepare(`UPDATE operation_receipts SET state=?,evidence=?,updated=? WHERE id=? AND state='uncertain' RETURNING *`)
        .get(action,JSON.stringify(evidence??{}),iso(),id));
      if(!row)throw Error('此回执无需核对或已经处理。');
      return row;
    },
    receipts(){
      return db.prepare(`SELECT id,project,thread,message,job,step,agent,application,operation,state,evidence,created,updated
        FROM operation_receipts ORDER BY (state='uncertain') DESC,id DESC LIMIT 250`).all().map(receiptRow);
    },
    uncertainFor(job,step){
      return db.prepare("SELECT id FROM operation_receipts WHERE job=? AND step=? AND state='uncertain' ORDER BY id").all(job,step);
    },
    successfulFor(job,step){
      return db.prepare("SELECT id,operation FROM operation_receipts WHERE job=? AND step=? AND state IN ('done','confirmed') ORDER BY id DESC LIMIT 100").all(job,step);
    },
    unresolvedForMessage(message){
      return db.prepare("SELECT id FROM operation_receipts WHERE message=? AND state='uncertain' ORDER BY id").all(message);
    },
    trials(name,project){return db.prepare('SELECT * FROM skill_trials WHERE name=? AND project=? ORDER BY id DESC LIMIT 20').all(name,project).map(trialRow);},
    createTrial(name,project,agent,values){
      return trialRow(db.prepare("INSERT INTO skill_trials(name,project,agent,state,data,created) VALUES(?,?,?,'running',?,?) RETURNING *")
        .get(name,project,agent,JSON.stringify(values),iso()));
    },
    saveTrial(trial){
      const {id,state,name,project,agent,created,...values}=trial;
      db.prepare('UPDATE skill_trials SET state=?,data=? WHERE id=?').run(state,JSON.stringify(values),id);
    }
  };
}
