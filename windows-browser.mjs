import {execFile,spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {isLoopbackHost} from './network.mjs';

let cachedBrowserScript=null;
function systemRoot(){return process.env.SystemRoot||'C:\\Windows';}
function validateBrowserUrl(raw){
  if(typeof raw!=='string'||!raw.trim()||raw.length>2048||/[\u0000-\u001f\u007f"<>|\s]/u.test(raw.trim()))throw Error('浏览器网址格式无效。');
  let parsed;
  try{parsed=new URL(raw.trim());}catch{throw Error('浏览器网址格式无效。');}
  if(parsed.username||parsed.password)throw Error('浏览器网址不可包含账密。');
  const allowed=parsed.protocol==='https:'||(parsed.protocol==='http:'&&isLoopbackHost(parsed.hostname));
  if(!allowed)throw Error('仅允许在浏览器打开 HTTPS 或本机回环网址。');
  return parsed.href;
}
export function openSystemBrowser(url){
  const safeUrl=validateBrowserUrl(url);
  return new Promise((resolve,reject)=>{
    const launcher=spawn(path.join(systemRoot(),'System32','rundll32.exe'),
      ['url.dll,FileProtocolHandler',safeUrl],{windowsHide:true,stdio:'ignore'});
    launcher.once('error',()=>reject(Error('无法打开预设浏览器。')));
    launcher.once('spawn',()=>{launcher.unref();resolve();});
  });
}
export function readVisibleBrowserPage(url,limit,signal){
  const safeUrl=validateBrowserUrl(url);
  if(!cachedBrowserScript){
    const command=readFileSync(new URL('./read-browser-page.ps1',import.meta.url),'utf8');
    cachedBrowserScript=Buffer.from(command,'utf16le').toString('base64');
  }
  const args=['-NoProfile','-NonInteractive','-EncodedCommand',cachedBrowserScript];
  const exe=path.join(systemRoot(),'System32','WindowsPowerShell','v1.0','powershell.exe');
  return new Promise((resolve,reject)=>{
    const child=execFile(exe,args,{signal,timeout:22000,windowsHide:true,maxBuffer:170000},(error,output)=>{
      if(signal.aborted){reject(signal.reason);return;}
      if(error){reject(Error('无法读取浏览器页面，请确认 Edge 或 Chrome 已打开，且 Gmail 分页正在显示。'));return;}
      try{resolve(JSON.parse(output));}
      catch{reject(Error('无法取得浏览器页面的可见数据。'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(Buffer.from(JSON.stringify({url:safeUrl,limit})).toString('base64')+'\n');
  });
}
export async function collectGmailBrowser(query,limit,signal){
  signal.throwIfAborted();
  const url='https://mail.google.com/mail/u/0/#'+(query?'search/'+encodeURIComponent(query):'inbox');
  await openSystemBrowser(url);
  const result=await readVisibleBrowserPage(url,limit,signal);
  return {source:'gmail_browser',view:query?'search':'inbox',...result};
}
