import {createHash,randomBytes} from 'node:crypto';
import {initializeExternalMcp,listExternalTools} from './connections.mjs';
import {windowsProtection} from './windows-protection.mjs';
import {assertProxyForUrl} from './network.mjs';

const dynamic={
  Notion:['文件与云端','https://mcp.notion.com/mcp',['https://www.notion.so','https://api.notion.com'],'default'],
  Linear:['项目与开发','https://mcp.linear.app/mcp',['https://linear.app','https://api.linear.app','https://auth.linear.app'],'read write'],
  GitLab:['项目与开发','https://gitlab.com/api/v4/mcp',[],'mcp'],
  Jira:['项目与开发','https://mcp.atlassian.com/v2/mcp',['https://auth.atlassian.com','https://id.atlassian.com'],'offline_access read:me read:account read:jira:agent-interface search:jira:agent-interface write:jira:agent-interface'],
  Confluence:['项目与开发','https://mcp.atlassian.com/v2/mcp',['https://auth.atlassian.com','https://id.atlassian.com'],'offline_access read:me read:account read:confluence:agent-interface search:confluence:agent-interface write:confluence:agent-interface'],
  Trello:['项目与开发','https://mcp.trello.com/v1',['https://trello.com','https://auth.atlassian.com','https://id.atlassian.com']],
  Stripe:['其他','https://mcp.stripe.com/',['https://connect.stripe.com','https://dashboard.stripe.com','https://stripe.com','https://auth.stripe.com','https://access.stripe.com']]
};
const google={
  Gmail:['通讯','gmail','gmail.readonly'],
  'Google Drive':['文件与云端','drive','drive.readonly'],
  'Google Docs':['文件与云端','docs','documents.readonly'],
  'Google Sheets':['文件与云端','sheets','spreadsheets.readonly'],
  'Google Slides':['文件与云端','slides','presentations.readonly'],
  'Google Calendar':['行事历','calendar','calendar.readonly']
};
function config(name,googleClient){
  if(Object.hasOwn(dynamic,name)){
    const [kind,endpoint,otherOrigins,scope]=dynamic[name];
    return {name,kind,endpoint,scope,origins:new Set([new URL(endpoint).origin,...otherOrigins])};
  }
  if(Object.hasOwn(google,name)&&googleClient){
    const [kind,service,scope]=google[name];
    return {name,kind,endpoint:'https://'+service+'mcp.googleapis.com/mcp/v1self',scope:'https://www.googleapis.com/auth/'+scope,
      google:true,...googleClient,
      authorization:'https://accounts.google.com/o/oauth2/v2/auth',token:'https://oauth2.googleapis.com/token',issuer:'https://accounts.google.com'};
  }
}
function googleClientFromFile(values){
  const {client_id,client_secret}=values?.installed||{};
  if(typeof client_id!=='string'||!/^[a-z\d][a-z\d-]{0,240}\.apps\.googleusercontent\.com$/i.test(client_id)||
    typeof client_secret!=='string'||!/^[-_a-z\d]{8,512}$/i.test(client_secret))
    throw Error('请选择从 Google Cloud 下载的桌面应用 OAuth JSON 档。');
  return {clientId:client_id,clientSecret:client_secret};
}

const {seal,unseal}=windowsProtection('AgentWorkbench.ExternalAppOAuth.v1');

function trusted(value,preset){
  const url=new URL(value);
  if(!preset.origins.has(url.origin)||url.username||url.password||url.hash)throw Error('无法验证服务的授权网址。');
  return url;
}
async function request(fetcher,url,options,signal){
  if(fetcher===fetch)assertProxyForUrl(url);
  try{return await fetcher(url,{...options,redirect:'error',signal});}
  catch(error){
    if(/代理出口|禁止直连/.test(error?.message||''))throw error;
    throw Error('无法连到服务的授权服务器，请检查代理与网络后再试。');
  }
}
async function jsonResponse(fetcher,url,options,signal,stage){
  const response=await request(fetcher,url,options,signal);
  if(!response.ok){await response.body?.cancel();throw Error(stage+'失败（HTTP '+response.status+'）。');}
  try{
    const reader=response.body.getReader(),decoder=new TextDecoder();
    let content='';
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        content+=decoder.decode(value,{stream:true});
        if(content.length>150000)throw Error();
      }
      return JSON.parse(content+decoder.decode());
    }finally{await reader.cancel().catch(()=>{});}
  }catch{throw Error(stage+'回传无效数据。');}
}
async function discover(fetcher,preset,redirectUri,signal){
  if(preset.google)return preset;
  const endpoint=trusted(preset.endpoint,preset);
  const probe=await request(fetcher,endpoint,{
    method:'POST',headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'Agent Workbench',version:'1.0'}}})
  },signal);
  const challenge=probe.headers.get('www-authenticate')||'';
  await probe.body?.cancel();
  if(probe.status!==401)throw Error('服务没有提供浏览器授权流程（HTTP '+probe.status+'）。');
  const metadataAddress=challenge.match(/resource_metadata="([^"]+)"/i)?.[1];
  const protectedArea=metadataAddress?await jsonResponse(fetcher,trusted(metadataAddress,preset),{},signal,'查询授权资源'):null;
  if(protectedArea&&new URL(protectedArea.resource).href!==endpoint.href)throw Error('服务回传的授权资源与应用不符。');
  const issuer=trusted(protectedArea?.authorization_servers?.[0]||endpoint.origin,preset);
  const issuerPath=issuer.pathname.replace(/\/$/,'');
  const standard=issuer.origin+'/.well-known/oauth-authorization-server'+issuerPath;
  const alternative=issuer.origin+issuerPath+'/.well-known/oauth-authorization-server';
  let metadata;
  try{metadata=await jsonResponse(fetcher,standard,{},signal,'查询授权设置');}
  catch(error){
    if(standard===alternative||signal.aborted)throw error;
    metadata=await jsonResponse(fetcher,alternative,{},signal,'查询授权设置');
  }
  const declaredIssuer=trusted(metadata.issuer,preset);
  const atlassianTenant=endpoint.origin==='https://mcp.atlassian.com'&&issuer.origin==='https://auth.atlassian.com'&&
    declaredIssuer.href==='https://auth.atlassian.com/';
  if((declaredIssuer.href!==issuer.href&&!atlassianTenant)||!metadata.code_challenge_methods_supported?.includes('S256')||!metadata.registration_endpoint)
    throw Error('此服务需要预先登记工作台的 OAuth 客户端。');
  const authorization=trusted(metadata.authorization_endpoint,preset).href;
  const token=trusted(metadata.token_endpoint,preset).href;
  const scope=preset.scope||challenge.match(/\bscope="([^"]+)"/i)?.[1];
  const methods=metadata.token_endpoint_auth_methods_supported;
  const clientAuth=!methods||methods.includes('none')?'none':methods.includes('client_secret_post')?'client_secret_post':'client_secret_basic';
  if(methods&&!methods.includes(clientAuth))throw Error('此服务要求预先配置 OAuth 客户端凭证。');
  const registered=await jsonResponse(fetcher,trusted(metadata.registration_endpoint,preset),{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify({client_name:'Agent Workbench',redirect_uris:[redirectUri],grant_types:['authorization_code','refresh_token'],
      response_types:['code'],token_endpoint_auth_method:clientAuth,...(scope?{scope}:{})})
  },signal,'注册桌面工作台');
  if(typeof registered.client_id!=='string'||!registered.client_id)throw Error('服务未回传有效的 OAuth 客户端。');
  if(clientAuth!=='none'&&!registered.client_secret)throw Error('服务未回传 OAuth 客户端凭证。');
  return {...preset,authorization,token,issuer:declaredIssuer.href,scope,clientId:registered.client_id,clientSecret:registered.client_secret,clientAuth};
}
async function exchange(fetcher,credential,params,signal){
  const body=new URLSearchParams({client_id:credential.clientId,...params});
  const headers={Accept:'application/json','Content-Type':'application/x-www-form-urlencoded'};
  if(credential.google||credential.clientAuth==='client_secret_post')body.set('client_secret',credential.clientSecret);
  if(credential.clientAuth==='client_secret_basic'){
    body.delete('client_id');
    headers.Authorization='Basic '+Buffer.from(encodeURIComponent(credential.clientId)+':'+encodeURIComponent(credential.clientSecret)).toString('base64');
  }
  if(!credential.google)body.set('resource',credential.endpoint);
  const result=await jsonResponse(fetcher,credential.token,{method:'POST',headers,body},signal,'应用授权');
  if(typeof result.access_token!=='string'||!result.access_token||result.access_token.length>30000||!/^[!-~]+$/.test(result.access_token)||
    (result.token_type&&result.token_type.toLowerCase()!=='bearer'))throw Error('服务未回传可用的访问权杖。');
  const lifetime=Number(result.expires_in);
  return {...credential,accessToken:result.access_token,refreshToken:result.refresh_token||credential.refreshToken,
    expires:Number.isFinite(lifetime)&&lifetime>=0&&result.expires_in!=null?Date.now()+lifetime*1000:null};
}

export function createAppOAuth({origin,store,openBrowser,notify,fetcher=fetch}){
  const active=new Map(),refreshes=new Map();
  const envGoogle=process.env.WORKBENCH_GOOGLE_CLIENT_ID&&process.env.WORKBENCH_GOOGLE_CLIENT_SECRET
    ?{clientId:process.env.WORKBENCH_GOOGLE_CLIENT_ID,clientSecret:process.env.WORKBENCH_GOOGLE_CLIENT_SECRET}:null;
  function finish(attempt,error){
    if(active.get(attempt.state)!==attempt)return;
    clearTimeout(attempt.timer);
    active.delete(attempt.state);
    attempt.abort.abort();
    notify({name:attempt.name,error});
  }
  return {
    available:()=>[...Object.keys(dynamic),...(envGoogle||store.appCredential('google')?Object.keys(google):[])],
    async importGoogleClient(input){
      const client=googleClientFromFile(input);
      store.saveAppCredential('google',await seal(client));
    },
    async connectGithubToken(rawToken){
      const accessToken=typeof rawToken==='string'?rawToken.trim():'';
      if(!accessToken||accessToken.length<10||accessToken.length>400||!/^[!-~]+$/.test(accessToken)){
        throw Error('请输入有效的 GitHub Personal Access Token（如 github_pat_... 或 ghp_...）。');
      }
      const endpoint='https://api.githubcopilot.com/mcp/';
      const signal=AbortSignal.timeout(25000);
      const send=await initializeExternalMcp(endpoint,accessToken,signal,fetcher);
      const tools=await listExternalTools(send);
      if(!tools.length)throw Error('连接成功，但该 GitHub Token 当前没有可用的 MCP 工具，请检查 Token 权限。');
      const credential={endpoint,accessToken,expires:null,pat:true};
      store.saveAuthorizedConnection({name:'GitHub',kind:'项目与开发',endpoint,tools,credential:await seal(credential)});
      return {name:'GitHub',toolCount:tools.length};
    },
    async start(name){
      if([...active.values()].some(item=>item.name===name))throw Error('这个应用正在等待浏览器授权。');
      const state=randomBytes(32).toString('base64url'),verifier=randomBytes(32).toString('base64url');
      const attempt={name,state,verifier,abort:new AbortController(),used:false};
      active.set(state,attempt);
      attempt.timer=setTimeout(()=>finish(attempt,'授权已逾时，请重新连接。'),5*60*1000).unref();
      const url=origin+'/connections/oauth/launch?state='+state;
      try{
        const encrypted=Object.hasOwn(google,name)?store.appCredential('google'):null;
        const preset=config(name,encrypted?await unseal(encrypted):envGoogle);
        if(!preset)throw Error('此应用的浏览器授权尚未接入。');
        attempt.abort.signal.throwIfAborted();
        attempt.preset=preset;
        attempt.redirectUri=preset.google?origin+'/':origin+'/connections/oauth/callback';
        await openBrowser(url);return url;
      }
      catch(error){finish(attempt,error.message);throw error;}
    },
    cancel(name){
      const attempt=[...active.values()].find(item=>item.name===name);
      if(attempt&&!attempt.used)finish(attempt,'已取消授权。');
    },
    async launch(state){
      const attempt=active.get(state);
      if(!attempt?.preset||attempt.used)return {code:400,message:'授权链接已失效，请回到工作台重新连接。'};
      attempt.launch??=(async()=>{
        const {preset,verifier,redirectUri,abort}=attempt;
        try{
          const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(16000)]);
          const discovered=await discover(fetcher,preset,redirectUri,signal);
          const {authorization,token,issuer,clientId,clientSecret,clientAuth,endpoint,google:usesGoogle}=discovered;
          attempt.credential={token,issuer,clientId,clientSecret,clientAuth,endpoint,google:usesGoogle};
          const url=new URL(authorization);
          for(const [key,value] of Object.entries({response_type:'code',client_id:clientId,redirect_uri:redirectUri,state,
            code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}))url.searchParams.set(key,value);
          if(discovered.scope)url.searchParams.set('scope',discovered.scope);
          if(usesGoogle){url.searchParams.set('access_type','offline');url.searchParams.set('prompt','consent');}
          else url.searchParams.set('resource',preset.endpoint);
          return {code:302,url:url.href};
        }catch(error){finish(attempt,error.message);return {code:400,message:error.message};}
      })();
      return attempt.launch;
    },
    async complete(query){
      const attempt=active.get(query.get('state'));
      if(!attempt?.credential||attempt.used)return {code:400,message:'授权链接已失效，请回到工作台重新连接。'};
      attempt.used=true;
      clearTimeout(attempt.timer);
      try{
        if(query.has('error'))throw Error('授权未完成，请回到工作台再试。');
        const code=query.get('code'), issuer=query.get('iss');
        if(!code||code.length>4000||(issuer&&new URL(issuer).href!==new URL(attempt.credential.issuer).href))
          throw Error('无法验证应用的授权回传。');
        const signal=AbortSignal.timeout(25000);
        const credential=await exchange(fetcher,attempt.credential,{grant_type:'authorization_code',code,
          redirect_uri:attempt.redirectUri,code_verifier:attempt.verifier},signal);
        const send=await initializeExternalMcp(credential.endpoint,credential.accessToken,signal,fetcher);
        const tools=await listExternalTools(send);
        if(!tools.length)throw Error('授权成功，但这个账号当前没有可用的应用工具。');
        const {preset}=attempt;
        store.saveAuthorizedConnection({name:preset.name,kind:preset.kind,endpoint:preset.endpoint,tools,credential:await seal(credential)});
        finish(attempt);
        return {code:200,message:'应用已连接。你可以关闭此分页，回到工作台使用。'};
      }catch(error){finish(attempt,error.message);return {code:400,message:error.message};}
    },
    async token(connection){
      if(refreshes.has(connection.id))return refreshes.get(connection.id);
      const task=(async()=>{
        const current=store.connection(connection.id);
        if(!current?.credential)throw Error('应用已中断连接。');
        const credential=await unseal(current.credential);
        if(credential.endpoint!==current.endpoint)throw Error('应用已变更，请重新连接。');
        if(!credential.expires||credential.expires>Date.now()+30000)return credential.accessToken;
        if(!credential.refreshToken)throw Error('应用授权已过期，请重新连接。');
        const refreshed=await exchange(fetcher,credential,{grant_type:'refresh_token',refresh_token:credential.refreshToken},AbortSignal.timeout(16000));
        if(!store.updateConnectionCredential(connection.id,current.credential,await seal(refreshed)))throw Error('应用已变更，请重新连接。');
        return refreshed.accessToken;
      })().finally(()=>refreshes.delete(connection.id));
      refreshes.set(connection.id,task);
      return task;
    }
  };
}
