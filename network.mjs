import http from 'node:http';
import path from 'node:path';
import {hasFullAccess} from './execution-policy.mjs';
import {execFileSync} from 'node:child_process';

const LOOPBACK_HOSTS=new Set(['localhost','127.0.0.1','::1','[::1]']);
const LOOPBACK_NO_PROXY='localhost,127.0.0.1,::1,[::1]';
let lastAppliedProxyKey='';

export function isLoopbackHost(hostname){
  return LOOPBACK_HOSTS.has(String(hostname||'').trim().toLowerCase());
}

export function isLoopbackUrl(target){
  try{
    const parsed=target instanceof URL?target:new URL(String(target));
    return isLoopbackHost(parsed.hostname);
  }catch{return false;}
}

function windowsInternetSettings(){
  if(process.platform!=='win32'||!process.env.SystemRoot)return {};
  try{
    const output=execFileSync(path.join(process.env.SystemRoot,'System32','reg.exe'),[
      'query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    ],{encoding:'utf8',stdio:['ignore','pipe','ignore'],windowsHide:true,timeout:2500,maxBuffer:128000});
    const settings={};
    for(const line of output.split(/\r?\n/)){
      const match=line.match(/^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s+(.*?)\s*$/);
      if(match)settings[match[1]]=match[2];
    }
    return Number(settings.ProxyEnable)===1?settings:{};
  }catch{return {};}
}

function normalizeProxyAddress(value){
  if(typeof value!=='string'||!value.trim())return undefined;
  const address=value.trim();
  try{
    const url=new URL(address.includes('://')?address:'http://'+address);
    if(!['http:','https:'].includes(url.protocol)||url.pathname!=='/'||url.search||url.hash)return undefined;
    return url.href;
  }catch{return undefined;}
}

export function outboundProxyEnvironment(env=process.env,windows=windowsInternetSettings){
  let httpProxy=normalizeProxyAddress(env.http_proxy||env.HTTP_PROXY||env.all_proxy||env.ALL_PROXY);
  let httpsProxy=normalizeProxyAddress(env.https_proxy||env.HTTPS_PROXY||env.all_proxy||env.ALL_PROXY);
  if(!httpProxy&&!httpsProxy){
    const settings=windows();
    if(settings.ProxyServer){
      const rules=settings.ProxyServer.split(';').map(rule=>rule.trim()).filter(Boolean);
      if(rules.some(rule=>rule.includes('='))){
        const byProtocol=new Map(rules.map(rule=>{
          const [scheme,...value]=rule.split('=');
          return [scheme.trim().toLowerCase(),value.join('=')];
        }));
        httpProxy=normalizeProxyAddress(byProtocol.get('http'));
        httpsProxy=normalizeProxyAddress(byProtocol.get('https'));
      }else{
        httpProxy=httpsProxy=normalizeProxyAddress(rules[0]);
      }
    }
  }
  const resolvedHttps=httpsProxy||httpProxy;
  const resolvedHttp=httpProxy||httpsProxy;
  if(!resolvedHttp&&!resolvedHttps)return {};
  // Strictly restrict NO_PROXY to loopback only; never leak external domains via ProxyOverride.
  return {http_proxy:resolvedHttp,https_proxy:resolvedHttps,no_proxy:LOOPBACK_NO_PROXY};
}

export function requireProxyEnvironment(env=process.env,windows=windowsInternetSettings){
  const system=env===process.env?outboundProxyEnvironment({},windows):{};
  const proxy=(system.https_proxy||system.http_proxy)?system:outboundProxyEnvironment(env,windows);
  const httpsProxy=proxy.https_proxy||proxy.http_proxy;
  const httpProxy=proxy.http_proxy||httpsProxy;
  if(!httpsProxy){
    if(hasFullAccess())return {};
    throw Error('未检测到可用代理出口。本工作台禁止直连，请先启用 Windows 系统代理或配置 HTTP_PROXY / HTTPS_PROXY。');
  }
  return {
    http_proxy:httpProxy,
    https_proxy:httpsProxy,
    HTTP_PROXY:httpProxy,
    HTTPS_PROXY:httpsProxy,
    ALL_PROXY:httpsProxy,
    no_proxy:LOOPBACK_NO_PROXY,
    NO_PROXY:LOOPBACK_NO_PROXY
  };
}

export function configureOutboundProxy(env=process.env,windows=windowsInternetSettings){
  if(typeof http.setGlobalProxyFromEnv!=='function')return null;
  const proxy=outboundProxyEnvironment(env,windows);
  if(proxy.http_proxy||proxy.https_proxy){
    const key=proxy.http_proxy+'|'+proxy.https_proxy;
    if(key!==lastAppliedProxyKey){
      http.setGlobalProxyFromEnv(proxy);
      lastAppliedProxyKey=key;
    }
    return proxy;
  }
  return null;
}

export function assertProxyForUrl(target,env=process.env,windows=windowsInternetSettings){
  if(isLoopbackUrl(target))return null;
  if(hasFullAccess())return outboundProxyEnvironment(env,windows);
  const proxy=requireProxyEnvironment(env,windows);
  if(typeof http.setGlobalProxyFromEnv!=='function'){
    throw Error('当前 Node.js 运行时不支持全局代理强制出口，已阻止直连。');
  }
  const key=proxy.http_proxy+'|'+proxy.https_proxy;
  if(key!==lastAppliedProxyKey){
    http.setGlobalProxyFromEnv({http_proxy:proxy.http_proxy,https_proxy:proxy.https_proxy,no_proxy:LOOPBACK_NO_PROXY});
    lastAppliedProxyKey=key;
  }
  return proxy;
}

export async function proxiedFetch(url,options,fetcher=fetch,env=process.env,windows=windowsInternetSettings){
  assertProxyForUrl(url,env,windows);
  return fetcher(url,options);
}

export function cliProxyEnvironment(env=process.env,windows=windowsInternetSettings){
  return requireProxyEnvironment(env,windows);
}

export function antigravityProxyEnvironment(env=process.env,windows=windowsInternetSettings){
  return requireProxyEnvironment(env,windows);
}
