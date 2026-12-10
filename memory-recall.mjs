import {estimateTokens} from './models.mjs';
import {containsScreenshotOrImageData,redactText,wrapUntrustedContent} from './tool-security.mjs';
import {comparePromptKeys,stableJson} from './prompt-prefix.mjs';

const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
const common=new Set(['请','帮我','请问','一下','这个','那个','当前','需要','希望','如何','怎么','什么',
  '之前','刚才','继续','可以','已经','任务','工作台','帮忙','项目','同一个','这次','一个',
  '查看','检查','资料','内容','根据','目前','处理','相关','给我','看看','工作','user','about','with','please','from','that','this','task','project']);
const normalize=value=>String(value??'').normalize('NFKC').toLowerCase();

export function recallTerms(query){
  const terms=new Set();
  for(const {segment,isWordLike} of segmenter.segment(normalize(query).slice(0,2400))){
    if(isWordLike&&segment.length>=2&&!common.has(segment)&&!(/^\d+$/u.test(segment)))terms.add(segment);
    if(terms.size===12)break;
  }
  return [...terms];
}

function excerpt(body,terms,limit){
  const value=String(body??'').replace(/\s+/gu,' ').trim();
  if(value.length<=limit)return value;
  const normalized=normalize(value);
  const anchors=terms.map(term=>normalized.indexOf(term)).filter(index=>index>=0);
  const start=anchors.length?Math.min(value.length-limit,Math.max(0,Math.min(...anchors)-Math.floor(limit/3))):0;
  return (start?'…':'')+value.slice(start,start+limit)+(start+limit<value.length?'…':'');
}

export function relevantMemory(records,terms,{limit,excerptSize}){
  if(!terms.length)return [];
  return records.flatMap(record=>{
    if(!record?.body||containsScreenshotOrImageData(record.body))return [];
    const title=normalize([record.title,record.key].filter(Boolean).join(' ')),body=normalize(record.body);
    const score=terms.reduce((sum,term)=>sum+(title.includes(term)?5:body.includes(term)?1:0),0);
    const order=stableJson([record.thread,record.id,record.source,record.title,record.key]);
    return score?[{record,score,order}]:[];
  }).sort((a,b)=>b.score-a.score||(Date.parse(b.record.time)||0)-(Date.parse(a.record.time)||0)||
    comparePromptKeys(a.order,b.order)||comparePromptKeys(String(a.record.body),String(b.record.body)))
    .slice(0,limit).map(({record})=>({...record,body:excerpt(record.body,terms,excerptSize)}));
}

export function discussionRecord(thread,message,nameLookup){
  if(message?.thread!==thread.id||!Number.isSafeInteger(message.id)||!message.sender||message.sender==='system'||
    message.approval_tool||message.status&&message.status!=='done')return null;
  const name=message.sender==='user'?'用户':nameLookup(message.sender);
  return {id:message.id,thread:thread.id,time:message.time,body:message.content,
    source:'「'+oneLine(thread.name||'对话',74)+'」#'+thread.id+' · 消息 #'+message.id+' · '+
      oneLine(name,60)+' ('+message.sender+') · '+oneLine(message.time||'时间未记录',40)};
}

function oneLine(value,length){
  return redactText(value??'').replace(/\s+/gu,' ').trim().slice(0,length);
}

// Resolve the current attempt on every model pass, including passes after an approval.
export function readTaskMemory(store,{id,project,agent,message}){
  if(id==null||!store.taskBoard.currentRun(id,message))return null;
  const card=store.getAssignedTask(id);
  if(!card||card.project_id!==project||card.assignee_id!==agent||card.authorization_revoked)return null;
  if(card.request_root&&store.getAssignedTask(card.request_root)?.authorization_revoked)return null;
  let checkpoint={};
  try{const parsed=JSON.parse(card.checkpoint_json||'{}');if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))checkpoint=parsed;}catch{}
  const previous=card.previous_run_message!=null&&card.thread_id!=null?store.message(card.thread_id,card.previous_run_message):null;
  return {id:card.id,project:card.project_id,title:card.title,description:card.description,status:card.status,attempt:card.attempt,assignedBy:card.assigned_by,
    progress:card.progress,result:card.result,lastError:card.last_error,checkpoint,previous};
}

export function formatTaskMemory(task,tokenLimit){
  if(!task)return '';
  const saved=task.checkpoint||{},snapshot={task_id:task.id,project_id:task.project,status:task.status,attempt:task.attempt};
  const size=()=>estimateTokens(stableJson(snapshot));
  const reserve=tokenLimit-75;
  function add(key,value){
    if(value==null||value===''||Array.isArray(value)&&!value.length||containsScreenshotOrImageData(JSON.stringify(value)))return;
    const previous=snapshot[key];
    snapshot[key]=value;
    if(size()>reserve){if(previous===undefined)delete snapshot[key];else snapshot[key]=previous;}
  }
  add('next_action',oneLine(saved.next_action,Math.min(480,Math.floor(reserve*.55))));
  const references=saved.references&&typeof saved.references==='object'&&!Array.isArray(saved.references)
    ? Object.entries(saved.references).sort(([a],[b])=>comparePromptKeys(a,b)):[];
  for(const [name,value] of references.slice(0,20)){
    add('references',{...snapshot.references,[oneLine(name,48)]:typeof value==='number'?value:oneLine(value,160)});
  }
  for(const key of ['evidence','completed','remaining']){
    if(!Array.isArray(saved[key]))continue;
    for(const item of saved[key].slice(0,16)){
      const value=oneLine(typeof item==='string'?item:JSON.stringify(item),220);
      if(value)add(key,[...(snapshot[key]||[]),value]);
    }
  }
  add('last_progress',oneLine(task.progress,420));
  add('last_error',oneLine(task.lastError,360));
  add('previous_result',oneLine(task.result,360));
  if(task.previous){
    add('previous_message_id',task.previous.id);
    const previousText=String(task.previous.content||'');
    if(!containsScreenshotOrImageData(previousText))add('previous_output',oneLine(previousText.slice(-1200),620));
  }
  return '【当前任务卡检查点】\n'+wrapUntrustedContent(stableJson(snapshot),{source:'workbench:task-checkpoint'}).content;
}
