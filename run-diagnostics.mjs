import {createHash} from 'node:crypto';
import {redactText} from './tool-security.mjs';
import {promptDiagnostics} from './prompt-diagnostics.mjs';
const knownFields=new Set(['from','sender','date','subject','internaldate','snippet','id','threadid','messages','threads','resultsizeestimate','nextpagetoken']);
const hash=value=>createHash('sha256').update(value).digest('hex');
function mailPage(values,args,tool,connectionId){
  if(!/^(search|list)_threads$/.test(tool))return;
  const pages=values.flatMap(value=>[value,value?.data,value?.result]);
  const page=pages.find(value=>Array.isArray(value?.threads));
  if(!page)return;
  const {pageToken,page_token,...query}=args;
  const key=token=>typeof token==='string'&&token?hash(token):'';
  const next=page.nextPageToken??page.next_page_token??'';
  if(typeof next!=='string')return;
  return {queryKey:hash(JSON.stringify([connectionId,tool,Object.entries(query).sort(([a],[b])=>a.localeCompare(b))])),
    pageKey:key(pageToken??page_token),nextKey:key(next),count:page.threads.length,
    ids:page.threads.map(t=>t?.id??t?.threadId??t?.thread_id).filter(id=>typeof id==='string'&&id.length).map(hash),
    estimate:Number.isSafeInteger(page.resultSizeEstimate)?page.resultSizeEstimate:null};
}
export function mailCoverage(calls){
  const groups=new Map();
  for(const {delivery,outcome} of calls){
    const page=delivery?.mail;
    if(!page||outcome!=='完成')continue;
    if(!groups.has(page.queryKey))groups.set(page.queryKey,new Map());
    groups.get(page.queryKey).set(page.pageKey,page);
  }
  return [...groups].map(([queryKey,index])=>{
    let key='',pages=0,complete=false,reason='缺少首页或后续页';
    const visited=new Set(),threads=new Set();
    while(index.has(key)&&!visited.has(key)){
      const page=index.get(key);
      visited.add(key);pages++;
      for(const id of page.ids)threads.add(id);
      if(page.count!==page.ids.length){reason='部分邮件串缺少可核验 ID';break;}
      if(!page.nextKey){complete=true;reason='已读取到最后一页';break;}
      key=page.nextKey;
      if(visited.has(key))reason='服务重复返回分页游标';
    }
    return {queryKey,pages,uniqueThreads:threads.size,estimate:index.get('')?.estimate??null,complete,reason};
  });
}

// Store names and counts only. Mail bodies, account names, arguments and tokens stay out of the trace.
function fieldNames(value){
  const found=new Set();
  let visited=0;
  function scan(item,depth){
    if(!item||typeof item!=='object'||depth>12||++visited>12000)return;
    if(Array.isArray(item)){for(const entry of item)scan(entry,depth+1);return;}
    for(const [raw,child] of Object.entries(item)){
      const key=raw.toLowerCase();
      if(knownFields.has(key))found.add(key);
      if(key==='name'&&typeof child==='string'&&knownFields.has(child.toLowerCase()))found.add(child.toLowerCase());
      scan(child,depth+1);
    }
  }
  scan(value,0);
  return [...found].sort();
}
export function deliveryInfo(result,truncated,args,tool,connectionId){
  const values=[];
  if(result.structuredContent)values.push(result.structuredContent);
  for(const item of result.content||[])if(item.type==='text')try{values.push(JSON.parse(item.text));}catch{}
  const sent=truncated?[]:values;
  return {structured:values.length>0,observed:fieldNames(values),forwarded:fieldNames(sent),truncated,mail:mailPage(values,args,tool,connectionId),
    restrictedView:/metadata.only|id.only|minimal/i.test(String(args.view||args.format||'')),
    explicitFields:Boolean(args.fields||args.metadataHeaders),continued:Boolean(args.pageToken||args.page_token)};
}
const shortError=message=>String(message||'').split(/ 工具 [\w.-]+ 支持的参数：/u)[0];
export function failureCategory(message){
  const text=shortError(message);
  if(/^(?:工具参数|缺少必要参数)/u.test(text))return '参数校验失败';
  if(/^(?:检查点|checkpoint_json)/u.test(text))return '检查点格式无效';
  if(/^权限拒绝|当前仅有项目内权限|不在该 Bot 的工具清单|安全策略/u.test(text))return '权限或项目范围限制';
  if(/管理员政策|AdminPolicyBlock/i.test(text))return '服务明确报告组织政策限制';
  if(/授权已失效|拒绝登录|HTTP 401/i.test(text))return '服务拒绝凭据或授权已失效';
  if(/拒绝决定|用户已拒绝|未授权|权限已撤销/.test(text))return '授权被拒绝或已撤销';
  if(/频率限制|HTTP 429|本轮调用次数上限/i.test(text))return '工具或服务达到调用上限';
  if(/超时|逾时|程序执行超过|\b(?:timeout|timed out|ETIMEDOUT)\b/i.test(text))return '执行超时';
  if(/无法连到|fetch failed|ECONN/i.test(text))return '网络或连接失败';
  if(/取消|已停止|abort/i.test(text))return '已取消';
  return '原因未确定';
}
export function failureDetail(message){
  const text=shortError(message);
  if(/^(?:工具参数|缺少必要参数|检查点|checkpoint_json|权限拒绝|当前仅有项目内权限|只有审查步骤|等待确认已|程序执行超过|运行项目命令|Bot 已暂停)/u.test(text)){
    return redactText(text).replace(/\s+/g,' ').trim().slice(0,200);
  }
  return null;
}
export function runDiagnostics(db){
  db.exec(`CREATE TABLE IF NOT EXISTS tool_trace(
    id INTEGER PRIMARY KEY, message INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    label TEXT NOT NULL, started INTEGER NOT NULL, dispatched INTEGER, ended INTEGER, outcome TEXT, delivery TEXT,
    detail TEXT, approval_id INTEGER);
    CREATE INDEX IF NOT EXISTS tool_trace_message ON tool_trace(message,id);
    CREATE TABLE IF NOT EXISTS task_work_steps(
      message INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      step_key TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL,
      PRIMARY KEY(message,step_key));
    CREATE TABLE IF NOT EXISTS model_usage(
      message INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      input INTEGER NOT NULL,output INTEGER NOT NULL,reports INTEGER NOT NULL)`);
  const traceColumns=new Set(db.prepare('PRAGMA table_info(tool_trace)').all().map(column=>column.name));
  const prompts=promptDiagnostics(db);
  if(!traceColumns.has('detail'))db.exec('ALTER TABLE tool_trace ADD COLUMN detail TEXT');
  if(!traceColumns.has('approval_id'))db.exec('ALTER TABLE tool_trace ADD COLUMN approval_id INTEGER');
  db.exec("UPDATE tool_trace SET outcome='已中断',detail='工作台重启前未收到调用结果。' WHERE ended IS NULL AND (outcome IS NULL OR outcome<>'已中断')");
  const legacyAudits=db.prepare(`SELECT status,result_summary FROM tool_audit_logs WHERE message_id=? AND tool_name=?
    AND timestamp BETWEEN ? AND ? AND status IN ('invalid_args','error','denied','blocked_level4','approved','cancelled')
    ORDER BY id DESC LIMIT 2`);
  function recoverLegacyDetail(message,step){
    if(step.detail||!step.ended||step.outcome==='完成'||step.outcome?.startsWith('等待用户确认'))return step;
    const matching=legacyAudits.all(message,step.label,Math.max(step.started,step.ended-250),step.ended);
    if(matching.length!==1)return step;
    const {status,result_summary:summary}=matching[0];
    if(status==='invalid_args')return {...step,outcome:'参数校验失败',detail:failureDetail(summary)};
    if(status==='approved'&&step.outcome==='命令退出异常'){
      const code=/退出码\s*(-?\d+)/u.exec(summary)?.[1];
      if(code!=null)return {...step,detail:'命令退出码 '+code+'。'};
    }
    const detail=failureDetail(summary),outcome=failureCategory(summary);
    return detail?{...step,outcome:step.outcome==='原因未确定'&&outcome!=='原因未确定'?outcome:step.outcome,detail}:step;
  }
  return {
    prompts,
    usage(message,reported,pass=null){
      const input=reported?.input_tokens??reported?.prompt_tokens,output=reported?.output_tokens??reported?.completion_tokens;
      if(!Number.isSafeInteger(input)||input<0||!Number.isSafeInteger(output)||output<0)return;
      db.prepare('INSERT INTO model_usage VALUES(?,?,?,1) ON CONFLICT(message) DO UPDATE SET input=input+excluded.input,output=output+excluded.output,reports=reports+1').run(message,input,output);
      if(pass!=null)prompts.recordUsage(pass,message,reported,input,output);
    },
    usageSummary(){
      return prompts.usageSummary();
    },
    begin(message,label){
      if(!message)return null;
      const id=db.prepare('INSERT INTO tool_trace(message,label,started) VALUES(?,?,?)').run(message,label,Date.now()).lastInsertRowid;
      return {
        dispatch(){db.prepare('UPDATE tool_trace SET dispatched=coalesce(dispatched,?),outcome=NULL WHERE id=? AND ended IS NULL').run(Date.now(),id);},
        delivery(value){db.prepare('UPDATE tool_trace SET delivery=? WHERE id=?').run(JSON.stringify(value),id);},
        wait(outcome,approvalId=null){db.prepare('UPDATE tool_trace SET outcome=?,approval_id=COALESCE(?,approval_id) WHERE id=? AND ended IS NULL').run(outcome,approvalId,id);},
        end(outcome,detail=null){db.prepare('UPDATE tool_trace SET ended=?,outcome=?,detail=? WHERE id=? AND ended IS NULL').run(Date.now(),outcome,detail,id);}
      };
    },
    endUnfinished(message){
      db.prepare("UPDATE tool_trace SET ended=?,outcome='已中断',detail='这一轮结束时未收到调用结果。' WHERE message=? AND ended IS NULL").run(Date.now(),message);
    },
    recordStep(message,{key,title,state}){
      db.prepare(`INSERT INTO task_work_steps VALUES(?,?,?,?,?) ON CONFLICT(message,step_key)
        DO UPDATE SET title=excluded.title,state=excluded.state`).run(message,key,title,state,Date.now());
    },
    workSteps(message){
      const logged=db.prepare('SELECT label,started,ended,outcome,detail,approval_id FROM tool_trace WHERE message=? ORDER BY id LIMIT 500').all(message)
        .map(step=>recoverLegacyDetail(message,step));
      const steps=db.prepare('SELECT title,state,started FROM task_work_steps WHERE message=? ORDER BY started,rowid LIMIT 500').all(message);
      return {logged,steps};
    },
    get(project,message){
      const run=db.prepare('SELECT t.* FROM task_timing t JOIN messages m ON t.message=m.id WHERE coalesce(t.scope,m.project)=? AND t.message=?').get(project,message);
      if(!run)throw Error('当前项目没有这条运行记录。');
      const calls=db.prepare('SELECT label,started,dispatched,ended,outcome,delivery FROM tool_trace WHERE message=? ORDER BY id LIMIT 500').all(message)
        .map(row=>({...row,delivery:row.delivery?JSON.parse(row.delivery):null}));
      const count=db.prepare('SELECT count(*) AS n FROM tool_trace WHERE message=?').get(message).n;
      return {run,calls,totalCalls:count,usage:db.prepare('SELECT input,output,reports FROM model_usage WHERE message=?').get(message)||null,
        prompt_prefix:prompts.lastForMessage(message)};
    },
    firstOutput(message,at){db.prepare('UPDATE task_timing SET first_output=? WHERE message=? AND first_output IS NULL').run(at,message);}
  };
}
