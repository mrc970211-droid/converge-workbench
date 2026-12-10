import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {existsSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {backends} from './backends.mjs';

const str={type:'string'};
const choice=(...values)=>({...str,enum:values});
const page={type:'integer',minimum:1,maximum:25};
const settingsKeys=['model','model_reasoning_effort','personality'];

export function codexDesktopTools(tool){
  return [
    tool('list_codex_chats','列出本机 Codex 的会话。用 query 搜索，或用 archived 查询归档会话。此工具读取当前登录账号的记录。',{
      query:str,archived:{type:'boolean'},limit:page,cursor:str
    },[],true),
    tool('read_codex_chat','读取指定 Codex 会话。传入 include_messages=true 时回传近期的用户和助手消息，使用 next_cursor 分页。',{
      chat_id:str,include_messages:{type:'boolean'},cursor:str,limit:page
    },['chat_id'],true),
    tool('manage_codex_chat','管理本机 Codex 会话。支持新建空白会话、分支、改名、归档、恢复和删除。新建可使用项目工作区，或指定 Codex 项目 ID。',{
      action:choice('create','fork','rename','archive','restore','delete'),chat_id:str,title:str,project_id:str
    },['action']),
    tool('manage_codex_sidebar','管理本机 Codex 侧栏分组。支持列出、创建、重命名、移入分组（省略 section_id 则移出）、删除分组。支持指定 before_chat_id 调整同组顺序。',{
      action:choice('list','create','rename','move_chat','delete'),section_id:str,chat_id:str,title:str,before_chat_id:str,limit:page,cursor:str
    },['action']),
    tool('manage_codex_projects','管理本机 Codex 项目。支持列出、读取、为已有目录建立项目、改名、排序和从 Codex 移除。无 folder 时使用工作台当前项目目录。',{
      action:choice('list','read','create','rename','move','remove'),project_id:str,title:str,folder:str,before_project_id:str,limit:page,cursor:str
    },['action']),
    tool('codex_desktop_settings','查看本机 Codex 的模型、推理强度、个性和受控设置，或列出模型、读取订阅额度。update 可修改默认模型、推理强度或个性。',{
      action:choice('read','models','usage','update'),key:choice(...settingsKeys),value:str,cursor:str,limit:page
    },['action'])
  ];
}

const chatInfo=chat=>({
  id:chat.id,title:chat.name,preview:chat.preview?.slice(0,240),cwd:chat.cwd,status:chat.status?.type,
  updated_at:chat.updatedAt,section:chat.section&&{id:chat.section.id,name:chat.section.name}
});
const safeText=(value,label,max=100)=>{
  const clean=value?.trim();
  if(!clean||clean.length>max||/[\x00-\x1f]/u.test(clean))throw Error('请填写有效的'+label+'。');
  return clean;
};
const id=(value,label)=>safeText(value,label,120);
const pageArgs=({limit=12,cursor})=>({limit,...(cursor?{cursor:safeText(cursor,'分页游标',3000)}:{})});

async function useCodex(action,signal){
  signal.throwIfAborted();
  const executable=backends.codex.locate();
  if(!executable)throw Error('找不到本机 Codex CLI。');
  const child=spawn(executable,['app-server','--listen','stdio://'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const output=createInterface({input:child.stdout,crlfDelay:Infinity});
  const pending=new Map();
  let serial=0;
  const fail=error=>{for(const waiter of pending.values())waiter.reject(error);pending.clear();};
  const stop=()=>{
    fail(signal.reason||Error('Codex 请求已停止。'));
    child.kill();
  };
  child.once('error',()=>fail(Error('无法启动本机 Codex 接口。')));
  child.once('close',()=>fail(Error('本机 Codex 接口已退出。')));
  child.stdin.on('error',()=>fail(Error('无法向本机 Codex 发送请求。')));
  signal.addEventListener('abort',stop,{once:true});
  output.on('line',line=>{
    let value;
    try{value=JSON.parse(line);}catch{return;}
    const waiter=pending.get(value.id);
    if(!waiter)return;
    pending.delete(value.id);
    if(value.error){
      if(value.error.code===-32601)waiter.reject(Error('当前 Codex 版本不支持 '+waiter.method+'。'));
      else waiter.reject(Error('Codex 拒绝 '+waiter.method+'（'+value.error.code+'）。请检查目标 ID、版本或账号。'));
    }else waiter.resolve(value.result);
  });
  const rpc=(method,params={})=>new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const number=++serial;
    pending.set(number,{resolve,reject,method});
    child.stdin.write(JSON.stringify({id:number,method,params})+'\n');
  });
  const timer=setTimeout(()=>{fail(Error('本机 Codex 接口响应超时。'));child.kill();},25000);
  try{
    await rpc('initialize',{clientInfo:{name:'agent_workbench',title:'Agent 群组工作台',version:'1.0.0'},capabilities:{experimentalApi:true}});
    child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
    return await action(rpc);
  }finally{
    clearTimeout(timer);
    signal.removeEventListener('abort',stop);
    output.close();
    child.stdin.end();
    child.kill();
  }
}

async function readChat(rpc,args){
  const threadId=id(args.chat_id,'会话 ID');
  const result=await rpc('thread/read',{threadId});
  const thread=chatInfo(result.thread);
  if(!args.include_messages)return {thread};
  const {data,nextCursor}=await rpc('thread/items/list',{threadId,...pageArgs(args),sortDirection:'desc'});
  const messages=[];
  for(const entry of data){
    const item=entry.item??entry;
    if(item.type==='userMessage'){
      const content=item.content.filter(part=>part.type==='text').map(part=>part.text).join('\n');
      if(content)messages.push({role:'user',text:content.slice(0,4500)});
    }else if(item.type==='agentMessage'){
      messages.push({role:'assistant',text:item.text.slice(0,4500)});
    }
  }
  return {thread,messages,next_cursor:nextCursor,order:'newest_first'};
}

async function manageChat(rpc,args,folder){
  const action=args.action;
  const title=args.title===undefined?undefined:safeText(args.title,'标题');
  if(action==='create'||action==='fork'){
    const params=action==='create'
      ?{cwd:folder,ephemeral:false,...(args.project_id?{projectId:id(args.project_id,'项目 ID')}:{})}
      :{threadId:id(args.chat_id,'会话 ID'),ephemeral:false,deferGoalContinuation:true};
    const {thread}=await rpc(action==='create'?'thread/start':'thread/fork',params);
    if(title)await rpc('thread/name/set',{threadId:thread.id,name:title});
    return {thread:chatInfo(thread),...(title?{title}:{})};
  }
  const threadId=id(args.chat_id,'会话 ID');
  const params=action==='rename'?{threadId,name:safeText(args.title,'标题')}:{threadId};
  const method={rename:'thread/name/set',archive:'thread/archive',restore:'thread/unarchive',delete:'thread/delete'}[action];
  await rpc(method,params);
  return {chat_id:threadId,action,...(title?{title}:{})};
}

async function manageSidebar(rpc,args){
  const action=args.action;
  if(action==='list')return rpc('threadSection/list',pageArgs(args));
  if(action==='create')return rpc('threadSection/create',{name:safeText(args.title,'分组名称')});
  if(action==='move_chat'){
    const params={threadId:id(args.chat_id,'会话 ID'),sectionId:args.section_id?id(args.section_id,'分组 ID'):null};
    if(args.before_chat_id)params.beforeThreadId=id(args.before_chat_id,'排序目标会话 ID');
    await rpc('thread/section/move',params);
    return {chat_id:params.threadId,section_id:params.sectionId};
  }
  const sectionId=id(args.section_id,'分组 ID');
  if(action==='rename')return rpc('threadSection/update',{sectionId,name:safeText(args.title,'分组名称')});
  await rpc('threadSection/delete',{sectionId});
  return {section_id:sectionId,action};
}

async function manageProjects(rpc,args,folder){
  const action=args.action;
  if(action==='list')return rpc('project/list',pageArgs(args));
  if(action==='create'){
    const requested=args.folder??folder;
    if(!path.isAbsolute(requested)||!existsSync(requested)||!statSync(requested).isDirectory())throw Error('请选择一个已存在的本地项目目录。');
    return rpc('project/create',{name:safeText(args.title,'项目名称'),roots:[{path:realpathSync(requested)}],idempotencyKey:randomUUID()});
  }
  const projectId=id(args.project_id,'项目 ID');
  if(action==='read')return rpc('project/read',{projectId});
  if(action==='rename')return rpc('project/update',{projectId,name:safeText(args.title,'项目名称')});
  if(action==='move')return rpc('project/move',{projectId,beforeProjectId:args.before_project_id?id(args.before_project_id,'排序目标项目 ID'):null});
  await rpc('project/delete',{projectId});
  return {project_id:projectId,action};
}

async function settings(rpc,args){
  const action=args.action;
  if(action==='usage')return rpc('account/rateLimits/read');
  if(action==='models'){
    const {data,nextCursor}=await rpc('model/list',pageArgs(args));
    return {models:data.map(model=>({
      id:model.model,title:model.displayName,reasoning:model.supportedReasoningEfforts?.map(item=>item.reasoningEffort),default_effort:model.defaultReasoningEffort
    })),next_cursor:nextCursor};
  }
  if(action==='update'){
    if(!settingsKeys.includes(args.key))throw Error('请选择可修改的 Codex 设置。');
    const value=safeText(args.value,'设置值');
    await rpc('config/value/write',{keyPath:args.key,value,mergeStrategy:'replace'});
    return {key:args.key,value};
  }
  const {config}=await rpc('config/read',{includeLayers:false});
  return Object.fromEntries([...settingsKeys,'approval_policy','sandbox_mode','web_search'].map(key=>[key,config[key]??null]));
}

const owners=new Set(['list_codex_chats','read_codex_chat','manage_codex_chat','manage_codex_sidebar','manage_codex_projects','codex_desktop_settings']);
export function codexDesktopOperation(tool,args,folder){
  if(!owners.has(tool))return;
  const action=args.action;
  const confirmation=action==='delete'||action==='remove';
  const target=['Codex',tool,action,args.chat_id||args.project_id||args.section_id,args.title||args.key].filter(Boolean).join(' · ');
  return {target,changes:false,confirmation,run:signal=>useCodex(async rpc=>{
    if(tool==='list_codex_chats'){
      const query=args.query===undefined?undefined:safeText(args.query,'搜索关键词',150);
      const result=await rpc(query?'thread/search':'thread/list',{
        ...pageArgs(args),archived:args.archived??false,currentAccountOnly:true,...(query?{searchTerm:query}:{})
      });
      return {chats:result.data.map(item=>chatInfo(item.thread??item)),next_cursor:result.nextCursor};
    }
    if(tool==='read_codex_chat')return readChat(rpc,args);
    if(tool==='manage_codex_chat')return manageChat(rpc,args,folder());
    if(tool==='manage_codex_sidebar')return manageSidebar(rpc,args);
    if(tool==='manage_codex_projects')return manageProjects(rpc,args,folder());
    return settings(rpc,args);
  },signal)};
}
