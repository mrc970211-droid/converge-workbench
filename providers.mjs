import path from 'node:path';
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {Readable} from 'node:stream';
import {createInterface} from 'node:readline';
import {assertProxyForUrl,isLoopbackUrl} from './network.mjs';
import {toOpenAiTools} from './tool-adapters.mjs';
import {stableJson} from './prompt-prefix.mjs';

function field(value,label,max,required=true){
  if(typeof value!=='string'||value.trim().length>max||(required&&!value.trim())||/[\u0000-\u001f]/u.test(value))throw Error('请检查'+label+'。');
  return value.trim();
}
export function normalizeProvider(values){
  const {type}=values;
  const common={type,name:field(values.name,'名称',60),model:field(values.model,'预设模型 ID',100)};
  if(type==='api'){
    let url;
    try{url=new URL(field(values.endpoint,'API 网址',1024));}catch{throw Error('请输入有效的 API 网址。');}
    const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
    if(url.username||url.password||url.hash||url.search||!(url.protocol==='https:'||(loopback&&url.protocol==='http:')))
      throw Error('API 网址须使用 HTTPS；本地回环地址可使用 HTTP。网址请勿包含帐密或参数。');
    const keyEnv=field(values.keyEnv??'','密钥环境变量名称',80,false);
    if(keyEnv&&!/^[A-Z_][A-Z0-9_]*$/i.test(keyEnv))throw Error('密钥环境变量须是名称，例如 DEEPSEEK_API_KEY。');
    return {...common,endpoint:url.href,keyEnv};
  }
  if(type==='cli'){
    const executable=field(values.executable,'执行档路径',1024);
    if(!path.isAbsolute(executable)||path.extname(executable).toLowerCase()!=='.exe')throw Error('请选择本地 .exe 的绝对路径。');
    try{if(!statSync(realpathSync(executable)).isFile())throw Error();}catch{throw Error('找不到 CLI 执行档。');}
    let args;
    try{args=JSON.parse(values.args||'[]');}catch{throw Error('CLI 参数须是 JSON 字串阵列。');}
    if(!Array.isArray(args)||args.length>30||args.some(arg=>typeof arg!=='string'||arg.length>350||arg.includes('\0')))
      throw Error('CLI 参数须是最多 30 个项目的 JSON 字串阵列。');
    return {...common,executable,args};
  }
  throw Error('请选择 API 或本地 CLI。');
}
export function providerModel(provider,agent){return !agent.model||agent.model==='預設模型'?provider.model:agent.model;}
export function localOllamaContext(provider,agent){
  if(provider?.type!=='api')return 0;
  const endpoint=new URL(provider.endpoint);
  if(!isLoopbackUrl(endpoint)||endpoint.port!=='11434')return 0;
  return Number.isInteger(agent.context_window_override)&&agent.context_window_override>0?agent.context_window_override:4096;
}
export function providerPrompt(agent,history,task){
  return [agent.role,history.length?'这段对话先前的内容：\n'+JSON.stringify(history):'',task].filter(Boolean).join('\n\n');
}
function apiError(status){
  if(status===401||status===403)return '自定义 API 拒绝登录，请确认密钥与模型权限。';
  if(status===429)return '自定义 API 回报用量或频率限制。';
  return '自定义 API 回应错误（HTTP '+status+'）。';
}
async function completion(provider,agent,messages,signal,onText,tools){
  const endpoint=new URL(provider.endpoint);
  const base=endpoint.pathname.replace(/\/+$/,'');
  endpoint.pathname=base.endsWith('/chat/completions')?base:base+'/chat/completions';
  if(provider.keyEnv&&provider.authorizedKeyOrigin!==endpoint.origin){
    throw Error('此 API 密钥尚未授权给该服务地址。请在设置中重新保存接入。');
  }
  const key=provider.keyEnv?process.env[provider.keyEnv]:null;
  if(provider.keyEnv&&!key)throw Error('工作台未取得环境变量 '+provider.keyEnv+'。请设置后重开工作台。');
  const headers={'Content-Type':'application/json',Accept:'text/event-stream, application/json'};
  if(key)headers.Authorization='Bearer '+key;
  const request={model:providerModel(provider,agent),messages,stream:true,stream_options:{include_usage:true}};
  // Preserve the conversation budget for replies in the local Ollama chat path.
  if(localOllamaContext(provider,agent)){
    request.reasoning_effort='none';
    if(agent.name){
      const role=`你在工作台中的名称是「${agent.name}」。只有本轮工具回执确认的调用、已生成的文件和已发布的附件，才能描述为已完成。`;
      request.messages=[{role:'system',content:role+'\n\n'+(messages[0].content||'')},...messages.slice(1)];
    }
  }
  if(tools.length)request.tools=toOpenAiTools(tools);
  assertProxyForUrl(endpoint);
  let res;
  try{
    res=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(request),redirect:'error',signal});
  }catch(error){
    if(signal.aborted)throw signal.reason;
    if(/代理出口|禁止直连/.test(error.message))throw error;
    throw Error('无法连到自定义 API，请检查代理出口、网址与连接。');
  }
  if(!res.ok){await res.body?.cancel();throw Error(apiError(res.status));}
  if(!res.body)throw Error('自定义 API 未回传内容。');
  let text='',reasoning='',finished=false,streamEnded=false;
  const calls=new Map();
  function collect(delta={}){
    if(typeof delta.content==='string'&&delta.content){
      onText(delta.content);text+=delta.content;
    }
    if(typeof delta.reasoning_content==='string')reasoning+=delta.reasoning_content;
    for(const [index,call] of (delta.tool_calls||[]).entries()){
      const key=call.index??index;
      const stored=calls.get(key)||{id:'',type:'function',function:{name:'',arguments:''}};
      if(call.id)stored.id=call.id;
      stored.function.name+=call.function?.name||'';
      stored.function.arguments+=call.function?.arguments||'';
      calls.set(key,stored);
    }
  }
  let usage;
  if(res.headers.get('content-type')?.includes('application/json')){
    const payload=await res.json();
    collect(payload.choices?.[0]?.message);
    return {text,reasoning,calls:[...calls.values()],usage:payload.usage};
  }
  const lines=createInterface({input:Readable.fromWeb(res.body),crlfDelay:Infinity});
  let packet=[];
  function consume(){
    if(!packet.length)return;
    const data=packet.join('\n');packet=[];
    if(data==='[DONE]'){finished=true;streamEnded=true;return;}
    let event;
    try{event=JSON.parse(data);}catch{throw Error('自定义 API 流式输出格式无效。');}
    if(event.error)throw Error('自定义 API 中断回复。');
    if(event.usage)usage=event.usage;
    const choice=event.choices?.[0];
    collect(choice?.delta);
    if(choice?.finish_reason)finished=true;
  }
  for await(const line of lines){
    if(line==='')consume();
    else if(line.startsWith('data:'))packet.push(line.slice(5).trimStart());
    if(streamEnded)break;
  }
  consume();
  signal.throwIfAborted();
  if(!finished)throw Error('自定义 API 未回传完整数据。');
  return {text,reasoning,calls:[...calls.values()],usage};
}
function imageMimeFromPath(filePath,fallbackType=''){
  if(fallbackType&&fallbackType.startsWith('image/'))return fallbackType;
  const ext=path.extname(String(filePath||'')).toLowerCase();
  return {'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'}[ext]||'image/png';
}
export function buildOpenAiUserContent(task,images=[]){
  const list=Array.isArray(images)?images.filter(Boolean):[];
  if(!list.length)return task;
  const parts=[{type:'text',text:String(task||'')}];
  let totalBytes=0;
  for(const item of list.slice(0,6)){
    const imgPath=typeof item==='string'?item:item.path;
    if(!imgPath)continue;
    let bytes;
    try{bytes=readFileSync(imgPath);}catch{continue;}
    if(!bytes.length||bytes.length>12*1024*1024||totalBytes+bytes.length>20*1024*1024)continue;
    totalBytes+=bytes.length;
    const mime=imageMimeFromPath(imgPath,typeof item==='object'?item.type:'');
    parts.push({type:'image_url',image_url:{url:`data:${mime};base64,${bytes.toString('base64')}`}});
  }
  return parts.length>1?parts:task;
}
export function isVisionUnsupportedError(error){
  const msg=String(error?.message||error||'');
  return /HTTP 400|image_url|vision|multimodal|does not support image|unsupported.*image/i.test(msg);
}
export async function streamProvider(provider,agent,history,task,signal,onText,access,onUsage,images=[]){
  const messages=[{role:'system',content:agent.role}];
  for(const item of history){
    if(item&&typeof item.role==='string'&&typeof item.content==='string')messages.push({role:item.role,content:item.content});
    else if(item&&item.user!==undefined&&item.assistant!==undefined)messages.push({role:'user',content:item.user},{role:'assistant',content:item.assistant});
  }
  messages.push({role:'user',content:buildOpenAiUserContent(task,images)});
  for(let round=0;round<10;round++){
    const {text,reasoning,calls,usage}=await completion(provider,agent,messages,signal,onText,access?.tools()||[]);
    if(usage)onUsage?.(usage);
    if(!calls.length){
      if(!text)throw Error('自定义 API 未回传文字。');
      return;
    }
    if(!access||calls.some(call=>!call.id||!call.function.name))throw Error('自定义 API 回传无效的工具请求。');
    const assistant={role:'assistant',content:text||null,tool_calls:calls};
    if(reasoning)assistant.reasoning_content=reasoning;
    messages.push(assistant);
    for(const call of calls){
      signal.throwIfAborted();
      let result;
      try{result=await access.call(call.function.name,JSON.parse(call.function.arguments||'{}'));}
      catch(error){result={status:'failed',error:error.code?'工具执行失败。':error.message};}
      messages.push({role:'tool',tool_call_id:call.id,content:stableJson(result)});
    }
  }
  throw Error('这次回复已达工具调用轮数上限。');
}
