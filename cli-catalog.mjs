import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {backends} from './backends.mjs';
import {cliProxyEnvironment} from './network.mjs';
import {effortKey} from './models.mjs';

const cache=new Map(), pending=new Map();
const maxAge=60000;
const effortOrder=['None','Minimal','Low','Mid','High','XHigh','Max','Ultra','Pro'];
const planName=value=>({plus:'ChatGPT Plus',pro:'ChatGPT Pro',team:'ChatGPT Team',business:'ChatGPT Business',
  enterprise:'ChatGPT Enterprise',free:'ChatGPT Free'}[value]||'');
const safeDate=value=>{
  const time=typeof value==='number'?value*1000:Date.parse(value);
  return Number.isFinite(time)&&time>946684800000?time:null;
};
const percent=value=>Number.isFinite(value)?Math.max(0,Math.min(100,value)):null;
const uniqueEfforts=efforts=>[...new Set(efforts.map(effortKey).filter(Boolean))];
const cleanEnv=(excluded,overrides={})=>({
  ...Object.fromEntries(Object.entries(process.env).filter(([key])=>!excluded.includes(key.toUpperCase())&&!Object.hasOwn(overrides,key.toUpperCase()))),
  ...overrides
});

function cliOutput(exe,args,env){
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,args,{cwd:tmpdir(),env,stdio:['ignore','pipe','pipe'],windowsHide:true});
    const timer=setTimeout(()=>{child.kill();reject(Error('CLI 查询超时'));},18000);
    let out='',stderr='';
    child.stdout.setEncoding('utf8').on('data',text=>{
      out+=text;
      if(out.length>1024*1024){child.kill();reject(Error('CLI 查询结果过长'));}
    });
    child.stderr.setEncoding('utf8').on('data',text=>{stderr+=text.slice(0,4096-stderr.length);});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',code=>{
      clearTimeout(timer);
      if(code===0){resolve(out);return;}
      if(/eligibility check failed|verify your account to continue/iu.test(stderr)){
        reject(Object.assign(Error('Antigravity CLI 要求验证 Google 账号。'),{code:'ACCOUNT_VERIFICATION_REQUIRED'}));
        return;
      }
      reject(Error('CLI 查询失败'));
    });
  });
}

function codexQueries(exe,proxyEnv){
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,['app-server','--listen','stdio://'],{cwd:tmpdir(),windowsHide:true,
      env:cleanEnv(['OPENAI_API_KEY','CODEX_API_KEY','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY'],proxyEnv),stdio:['pipe','pipe','ignore']});
    const lines=createInterface({input:child.stdout});
    const responses={};
    let finished=false;
    const stop=error=>{
      if(finished)return;
      finished=true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if(error&&!responses.models?.length&&!responses.limits)return reject(error);
      resolve(responses);
    };
    const timer=setTimeout(()=>stop(Error('Codex 查询超时')),20000);
    child.stdin.on('error',()=>{});
    child.once('error',stop);
    child.once('exit',()=>stop(Error('Codex CLI 连接已结束')));
    const send=(method,id,params)=>child.stdin.write(JSON.stringify({method,id,params})+'\n');
    const list=cursor=>send('model/list',2,{limit:100,includeHidden:false,...(cursor?{cursor}:{})});
    lines.on('line',line=>{
      let value;
      try{value=JSON.parse(line);}catch{return;}
      if(value.id===1){
        if(value.error)return stop(Error('Codex CLI 版本不支持查询'));
        send('initialized');
        list();
        send('account/rateLimits/read',3);
        send('account/read',4,{refreshToken:false});
      }
      if(value.id===2){
        responses.models=[...(responses.models||[]),...(value.result?.data||[])];
        if(value.result?.nextCursor&&responses.models.length<400)return list(value.result.nextCursor);
        responses.listDone=true;
      }
      if(value.id===3){responses.limits=value.result;responses.limitsDone=true;}
      if(value.id===4){responses.account=value.result?.account;responses.accountDone=true;}
      if(responses.listDone&&responses.limitsDone&&responses.accountDone)stop();
    });
    send('initialize',1,{clientInfo:{name:'agent_workbench',version:'1.0.0'}});
  });
}

function codexLimits(result){
  const values=Object.values(result?.rateLimitsByLimitId||{});
  if(!values.length&&result?.rateLimits)values.push(result.rateLimits);
  return values.map(item=>({
    name:item.limitName||(item.limitId==='codex'?'Codex':item.limitId),
    windows:[item.primary,item.secondary].filter(entry=>Number.isFinite(entry?.usedPercent)).map(entry=>({
      label:entry.windowDurationMins===300?'5 小时':entry.windowDurationMins===10080?'每周':
        entry.windowDurationMins?entry.windowDurationMins+' 分钟':'额度',
      remaining:percent(100-entry.usedPercent),reset:safeDate(entry.resetsAt)
    }))
  })).filter(item=>item.windows.length);
}

function antigravityModels(stdout){
  const groups=new Map();
  for(const line of stdout.split(/\r?\n/)){
    const [slug,label]=line.trim().split('\t');
    if(!/^[\w.-]+$/.test(slug)||!label)continue;
    const suffix=/-(none|minimal|low|medium|high|xhigh|max|ultra|pro)$/.exec(slug);
    const level=suffix&&label.toLowerCase().endsWith(' ('+suffix[1]+')')&&effortKey(suffix[1]);
    const group=level?slug.slice(0,suffix.index):slug;
    if(!groups.has(group))groups.set(group,{id:slug,label:level?label.replace(/\s+\([^)]+\)$/,''):label,variants:{}});
    const item=groups.get(group);
    if(level)item.variants[level]=slug;
    if(level==='Mid')item.id=slug;
  }
  return [...groups.values()].map(({variants,...item})=>({...item,variants,efforts:effortOrder.filter(level=>variants[level]),
    defaultEffort:Object.keys(variants).find(key=>variants[key]===item.id)}));
}

async function load(backend){
  const exe=backends[backend]?.locate();
  if(!exe)return {status:'missing',models:[],quota:[],reason:'未检测到本机 '+backend+' CLI。'};
  const proxyEnv=cliProxyEnvironment();
  if(backend==='codex'){
    const data=await codexQueries(exe,proxyEnv);
    const models=(data.models||[]).filter(item=>!item.hidden&&item.model).map(item=>({
      id:item.model,label:item.displayName||item.model,description:item.description,
      efforts:uniqueEfforts((item.supportedReasoningEfforts||[]).map(e=>e.reasoningEffort)),
      defaultEffort:effortKey(item.defaultReasoningEffort),isDefault:!!item.isDefault
    }));
    const quota=codexLimits(data.limits);
    return {status:models.length?'ready':'unavailable',models,quota,
      source:'Codex CLI',plan:planName(data.account?.planType||data.limits?.rateLimits?.planType),
      ...(models.length?{}:{reason:'Codex CLI 未返回可用模型列表。'})};
  }
  if(backend==='antigravity'){
    const env=cleanEnv(['GEMINI_API_KEY','GOOGLE_API_KEY','AGY_ADC_AUTH','GOOGLE_APPLICATION_CREDENTIALS','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY'],proxyEnv);
    const [listed,used]=await Promise.allSettled([
      cliOutput(exe,['models'],env),
      cliOutput(exe,['-p','/usage','--output-format','json','--print-timeout','12s'],env)
    ]);
    const models=listed.status==='fulfilled'?antigravityModels(listed.value):[];
    let quota=[];
    if(used.status==='fulfilled'){
      try{
        const data=JSON.parse(used.value).command?.data;
        quota=(data?.groups||[]).map(group=>({name:group.name,windows:(group.buckets||[]).filter(bucket=>
          Number.isFinite(bucket.remaining_fraction)).map(bucket=>({
          label:bucket.window==='5h'?'5 小时':bucket.window==='weekly'?'每周':bucket.name,
          remaining:percent(bucket.remaining_fraction*100),reset:safeDate(bucket.reset_time)
        }))})).filter(group=>group.windows.length);
      }catch{}
    }
    const reason=listed.status==='rejected'?listed.reason?.message||'Antigravity CLI 查询失败':(!models.length?'Antigravity CLI 未返回可用模型。':undefined);
    const quotaNeedsVerification=used.status==='rejected'&&used.reason?.code==='ACCOUNT_VERIFICATION_REQUIRED';
    return {status:models.length?'ready':'unavailable',models,quota,source:'Antigravity CLI',...(reason?{reason}:{}),
      ...(quotaNeedsVerification?{quotaStatus:'verification-required'}:{})};
  }
  return {status:'unsupported',models:[],quota:[],reason:'该 CLI 暂不支持目录查询。'};
}

export function cliCatalog(backend,force=false){
  if(!Object.hasOwn(backends,backend))return Promise.resolve({status:'custom',models:[],quota:[]});
  if(pending.has(backend))return pending.get(backend);
  const current=cache.get(backend);
  const ttl=current?.status==='ready'?maxAge:5000;
  if(!force&&current&&Date.now()-current.checkedAt<ttl)return Promise.resolve(current);
  const request=load(backend).catch(error=>({status:'unavailable',models:[],quota:[],reason:error?.message||'CLI 目录查询失败。'})).then(value=>{
    const info={...value,checkedAt:Date.now()};
    cache.set(backend,info);
    return info;
  }).finally(()=>pending.delete(backend));
  pending.set(backend,request);
  return request;
}
