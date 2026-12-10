import {deliveryInfo} from './run-diagnostics.mjs';
import {assertProxyForUrl} from './network.mjs';
const categories=new Set(['通讯','文件与云端','项目与开发','行事历','浏览器','其他']);
const oldCategories=new Map([['通訊','通讯'],['文件與雲端','文件与云端'],['專案與開發','项目与开发'],['行事曆','行事历'],['瀏覽器','浏览器']]);
export const connectionKind=value=>oldCategories.get(value)??value;
export function normalizeConnection(values){
  const name=String(values.name??'').trim(),kind=connectionKind(String(values.kind??'其他')),tool=String(values.tool??'').trim(),keyEnv=String(values.keyEnv??'').trim();
  if(!name||name.length>60||!categories.has(kind)||tool&&!/^[a-zA-Z0-9_.-]{1,128}$/.test(tool)||keyEnv&&!/^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(keyEnv))throw Error('请检查应用名称、类型、工具名称和密钥环境变量。');
  let endpoint;
  try{endpoint=new URL(values.endpoint);}catch{throw Error('请输入 MCP 服务器网址。');}
  if(endpoint.username||endpoint.password||endpoint.hash||endpoint.search||!(endpoint.protocol==='https:'||(endpoint.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname))))
    throw Error('MCP 网址须使用 HTTPS；本地回环地址可使用 HTTP。');
  return {name,kind,tool,keyEnv,endpoint:endpoint.href};
}
async function jsonPacket(res){
  if(!res.body)return null;
  const reader=res.body.getReader(),decoder=new TextDecoder();
  let data='';
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      data+=decoder.decode(value,{stream:true});
      if(data.length>128000)throw Error('外部工具回应过大。');
      if(res.headers.get('content-type')?.includes('text/event-stream')){
        for(const event of data.split(/\r?\n\r?\n/).slice(0,-1)){
          const content=event.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5)).join('\n');
          if(content){const result=JSON.parse(content);if(result.id!==undefined)return result;}
        }
      }
    }
    return data.trim()?JSON.parse(data):null;
  }finally{await reader.cancel().catch(()=>{});}
}
export async function initializeExternalMcp(endpoint,token,signal,fetcher=fetch){
  const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
  if(token)headers.Authorization='Bearer '+token;
  let next=0;
  async function send(method,params,notify=false){
    const payload={jsonrpc:'2.0',method,params};
    if(!notify)payload.id=++next;
    if(fetcher===fetch)assertProxyForUrl(endpoint);
    let res;
    try{res=await fetcher(endpoint,{method:'POST',headers,body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(45_000)])});}
    catch(error){if(signal.aborted)throw signal.reason;if(/代理出口|禁止直连/.test(error.message))throw error;throw Error('无法连到外部 MCP 服务器。');}
    if(!res.ok){
      await res.body?.cancel();
      if(res.status===401&&token)throw Error('外部应用授权已失效，请回到「连接应用」重新连接。');
      throw Error('外部 MCP 回应 HTTP '+res.status+'。');
    }
    const session=res.headers.get('mcp-session-id');
    if(session)headers['Mcp-Session-Id']=session;
    if(notify){await res.body?.cancel();return;}
    const reply=await jsonPacket(res);
    if(!reply||reply.id!==payload.id||reply.error)throw Error('外部 MCP 工具连接或执行失败。');
    return reply.result;
  }
  const initial=await send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'Agent Workbench',version:'1.0'}});
  if(!initial?.protocolVersion||!initial.capabilities?.tools)throw Error('这个 MCP 服务器没有公布可呼叫的工具。');
  headers['MCP-Protocol-Version']=initial.protocolVersion;
  await send('notifications/initialized',{},true);
  return send;
}
export async function listExternalTools(send){
  const tools=new Map();
  let cursor;
  for(let page=0;page<5;page++){
    const batch=await send('tools/list',cursor?{cursor}:{});
    if(!Array.isArray(batch?.tools))throw Error('外部应用未提供有效的工具清单。');
    for(const tool of batch.tools){
      if(typeof tool.name!=='string'||!/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name))continue;
      const description=typeof tool.description==='string'?tool.description.slice(0,500):'';
      const schema=tool.inputSchema;
      const readOnly=tool.annotations?.readOnlyHint;
      tools.set(tool.name,{name:tool.name,description,...(schema&&JSON.stringify(schema).length<=20000?{inputSchema:schema}:{}),
        ...(typeof readOnly==='boolean'?{readOnly}:{})});
      if(tools.size>=160)return [...tools.values()];
    }
    if(typeof batch.nextCursor!=='string'||batch.nextCursor===cursor)break;
    cursor=batch.nextCursor;
  }
  return [...tools.values()];
}
const gmailPrimary='https://gmailmcp.googleapis.com/mcp/v1';
const gmailChoices=new Map([
  ['ALLOW_ONCE','允许这次'],['ALLOW_TOOL_ALWAYS','一律允许此工具'],
  ['ALLOW_RESOURCE_ALWAYS','一律允许此资源'],['ALLOW_OWNER_ALWAYS','一律允许此拥有者'],
  ['ALLOW_AUDIENCE_ALWAYS','一律允许此对象'],['DENY_ONCE','拒绝这次']
]);

async function callGmail(tool,args,token,signal,requestApproval,fetcher){
  const version='2026-07-28';
  const params={name:tool,arguments:args,_meta:{
    'io.modelcontextprotocol/protocolVersion':version,
    'io.modelcontextprotocol/clientInfo':{name:'Agent Workbench',version:'1.0'},
    'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}
  }};
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json',
    Accept:'application/json, text/event-stream','Accept-Language':'zh-CN',
    'MCP-Protocol-Version':version,'Mcp-Method':'tools/call','Mcp-Name':tool};
  let denied=false;
  for(let id=1;id<=4;id++){
    signal.throwIfAborted();
    if(fetcher===fetch)assertProxyForUrl(gmailPrimary);
    let response;
    try{
      response=await fetcher(gmailPrimary,{method:'POST',headers,redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(30_000)]),
        body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params})});
    }catch(error){
      signal.throwIfAborted();
      if(/代理出口|禁止直连/.test(error?.message||''))throw error;
      throw Error(denied?'用户已拒绝 Gmail 授权。':'无法连到 Gmail 工具服务器。');
    }
    if(denied){
      await response.body?.cancel().catch(()=>{});
      throw Error('用户已拒绝 Gmail 授权，请勿重试此操作。');
    }
    if(!response.ok){
      await response.body?.cancel().catch(()=>{});
      if(response.status===401)throw Error('Gmail 授权已失效，请回到「连接应用」重新连接。');
      throw Error('Gmail 工具回应 HTTP '+response.status+'。');
    }
    const reply=await jsonPacket(response);
    if(reply?.id!==id)throw Error('Gmail 工具回应格式无效。');
    const result=reply.result;
    if(reply.error||result?.isError){
      const detail=JSON.stringify(reply.error??result);
      if(/AdminPolicyBlock/i.test(detail))throw Error('Google 管理员政策禁止这项 Gmail 操作。');
      if(/UserDeniedAction/i.test(detail))throw Error('Google 记录了这项 Gmail 操作的拒绝决定。');
      throw Error('Gmail 工具未能完成操作。');
    }
    if(!result||typeof result!=='object')throw Error('Gmail 工具回应格式无效。');
    if(result.resultType!=='input_required')return result;
    const request=result.inputRequests?.approval_choice;
    const form=request?.params;
    const choices=form?.requestedSchema?.properties?.approval_choice;
    const options=Array.isArray(choices?.oneOf)?choices.oneOf.map(item=>({value:item?.const,label:item?.title})):
      Array.isArray(choices?.enum)?choices.enum.map((value,index)=>({value,label:choices.enumNames?.[index]})):[];
    const available=options.filter(({value})=>gmailChoices.has(value)).map(({value,label})=>({
      value,label:typeof label==='string'&&label.trim()?label.slice(0,120):gmailChoices.get(value)
    }));
    if(id===4||!requestApproval||result.requestState==null||request?.method!=='elicitation/create'||
      form?.mode!=='form'||!available.length||Object.keys(result.inputRequests).length!==1){
      throw Error('Gmail 要求额外授权，但无法继续处理这次授权请求。');
    }
    const message=typeof form.message==='string'?form.message.slice(0,2400):'Google 要求授权这项 Gmail 操作。';
    const choice=await requestApproval({message,choices:available},signal);
    if(!available.some(option=>option.value===choice))throw Error('未选择有效的 Gmail 授权方式。');
    params.requestState=result.requestState;
    params.inputResponses={approval_choice:{action:'accept',content:{approval_choice:choice}}};
    denied=choice==='DENY_ONCE';
  }
}

function operationEvidence(result){
  const evidence={};
  const fields=new Map([
    ['id','id'],['draftId','draft_id'],['draft_id','draft_id'],['messageId','message_id'],['message_id','message_id'],
    ['spreadsheetId','spreadsheet_id'],['spreadsheet_id','spreadsheet_id'],['updatedRange','range'],['updated_range','range'],
    ['sha','commit'],['commit','commit'],['url','url'],['html_url','url'],['webViewLink','url'],['spreadsheetUrl','url']
  ]);
  const visit=(value,depth=0)=>{
    if(!value||typeof value!=='object'||depth>2)return;
    if(Array.isArray(value)){for(const item of value.slice(0,6))visit(item,depth+1);return;}
    for(const [key,text] of Object.entries(value)){
      const field=fields.get(key);
      if(field&&evidence[field]===undefined&&typeof text==='string'&&text.length<=500&&!/[\x00-\x1f]/.test(text)){
        if(field!=='url')evidence[field]=text;
        else{
          try{
            const link=new URL(text);
            if(link.protocol==='https:'&&!link.username&&!link.password){
              link.search='';link.hash='';
              evidence.url=link.href;
            }
          }catch{}
        }
      }
      if(depth<2&&['data','result','draft','message','updates','commit'].includes(key))visit(text,depth+1);
    }
  };
  visit(result?.structuredContent);
  for(const item of result?.content||[]){
    if(item.type==='resource_link')visit({url:item.uri});
    if(item.type==='text'&&item.text?.length<24000){
      try{visit(JSON.parse(item.text));}catch{}
    }
  }
  return evidence;
}

export async function callExternalTool(connection,args,signal,tool=connection.tool,oauthToken,{requestApproval,fetcher=fetch,onDispatch,onEvidence,onDelivery,onPacket}={}){
  const token=connection.credential?await oauthToken(connection):connection.keyEnv?process.env[connection.keyEnv]:null;
  if(connection.keyEnv&&!token)throw Error('外部工具的密钥环境变量尚未设置。');
  signal.throwIfAborted();
  let result;
  if(connection.oauth&&connection.credential&&token&&[gmailPrimary,gmailPrimary+'self'].includes(connection.endpoint)){
    onDispatch?.();
    result=await callGmail(tool,args,token,signal,requestApproval,fetcher);
  }else{
    const send=await initializeExternalMcp(connection.endpoint,token,signal,fetcher);
    signal.throwIfAborted();
    onDispatch?.();
    result=await send('tools/call',{name:tool,arguments:args});
  }
  if(!result||typeof result!=='object'||result.isError)throw Error('外部应用未能完成操作。');
  onPacket?.(result);
  onEvidence?.(operationEvidence(result));
  const texts=(result.content||[]).filter(item=>item.type==='text'&&typeof item.text==='string').map(item=>item.text);
  if(result.structuredContent){
    const structured=JSON.stringify(result.structuredContent);
    if(!texts.includes(structured))texts.unshift(structured);
  }
  const content=texts.join('\n'),truncated=content.length>24000;
  const delivered=content.slice(0,24000);
  const info=deliveryInfo(result,truncated,args,tool,connection.id);
  onDelivery?.(info);
  const {mail,...delivery}=info;
  return {content:delivered,...(truncated?{truncated:true}:{}),...(info.structured?{delivery}:{})};
}
