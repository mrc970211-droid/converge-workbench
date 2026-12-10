import {execFile,spawn} from 'node:child_process';
import {existsSync,readFileSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';

const command=Buffer.from(readFileSync(new URL('./desktop-operation.ps1',import.meta.url),'utf8'),'utf16le').toString('base64');
let queue=Promise.resolve();

function systemRoot(){return process.env.SystemRoot||'C:\\Windows';}

export function openGeminiDesktop(signal){
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const explorer=path.join(systemRoot(),'explorer.exe');
    const child=spawn(explorer,['shell:AppsFolder\\com.google.gemini.windows'],{windowsHide:true,stdio:'ignore'});
    child.once('error',()=>reject(Error('无法启动 Windows 版 Gemini，请确认应用已安装。')));
    child.once('spawn',()=>{
      child.unref();
      resolve({status:'launch_requested',app:'Gemini 桌面版',
        message:'已请求打开 Windows 版 Gemini。请先确认 Gemini 窗口和登录状态，再从新对话发送本次问题。'});
    });
  });
}

const KNOWN_WINDOWS_APPS=new Map([
  ['notepad',()=>path.join(systemRoot(),'System32','notepad.exe')],
  ['calc',()=>path.join(systemRoot(),'System32','calc.exe')],
  ['explorer',()=>path.join(systemRoot(),'explorer.exe')],
  ['mspaint',()=>path.join(systemRoot(),'System32','mspaint.exe')]
]);

export function resolveSafeApplication(app){
  if(typeof app!=='string'||!app.trim()||app.length>500||/[\u0000-\u001f\u007f;&|`$<>]/u.test(app)){
    throw Error('应用程序名称或路径格式无效。');
  }
  const trimmed=app.trim();
  const key=trimmed.toLowerCase();
  if(key==='gemini')return {name:'Gemini 桌面版',kind:'gemini'};
  if(KNOWN_WINDOWS_APPS.has(key)){
    const exe=KNOWN_WINDOWS_APPS.get(key)();
    return {name:key,kind:'exe',executable:exe};
  }
  if(!path.isAbsolute(trimmed)||trimmed.startsWith('\\\\')||path.extname(trimmed).toLowerCase()!=='.exe'){
    throw Error('仅支持已知应用名称（notepad、calc、explorer、mspaint、gemini）或本机 .exe 绝对路径。');
  }
  if(!existsSync(trimmed))throw Error('找不到指定的本机应用程序：'+trimmed);
  const real=realpathSync(trimmed);
  if(path.extname(real).toLowerCase()!=='.exe'||!statSync(real).isFile()){
    throw Error('指定的目标不是有效的 .exe 应用程序。');
  }
  return {name:path.basename(real),kind:'exe',executable:real};
}

export function openLocalApplication(app,signal){
  signal?.throwIfAborted();
  const target=resolveSafeApplication(app);
  if(target.kind==='gemini')return openGeminiDesktop(signal);
  return new Promise((resolve,reject)=>{
    const child=spawn(target.executable,[],{windowsHide:false,stdio:'ignore',detached:true});
    child.once('error',()=>reject(Error('无法启动应用程序：'+target.name)));
    child.once('spawn',()=>{
      child.unref();
      resolve({status:'opened',app:target.name,executable:target.executable});
    });
  });
}

export function runDesktopOperation(payload,signal){
  signal?.throwIfAborted();
  const runTask=()=>{
    signal?.throwIfAborted();
    const exe=path.join(systemRoot(),'System32','WindowsPowerShell','v1.0','powershell.exe');
    return new Promise((resolve,reject)=>{
      const child=execFile(exe,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',command],
        {signal,windowsHide:true,timeout:20000,maxBuffer:8*1024*1024},(error,stdout)=>{
          if(signal?.aborted){reject(signal.reason||Error('桌面操作已停止。'));return;}
          if(error){reject(Error('Windows 桌面操作失败，请确认桌面已解锁。'));return;}
          try{resolve(JSON.parse(stdout));}
          catch{reject(Error('Windows 未回传有效的操作结果。'));}
        });
      child.stdin.on('error',()=>{});
      child.stdin.end(Buffer.from(JSON.stringify(payload)).toString('base64')+'\n');
    });
  };
  const pending=new Promise((resolve,reject)=>{
    const onAbort=()=>reject(signal?.reason||Error('桌面操作已停止。'));
    signal?.addEventListener('abort',onAbort,{once:true});
    queue.then(()=>runTask()).then(
      val=>{signal?.removeEventListener('abort',onAbort);resolve(val);},
      err=>{signal?.removeEventListener('abort',onAbort);reject(err);}
    );
  });
  queue=pending.catch(()=>{});
  return pending;
}
