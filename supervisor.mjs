import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,openSync,closeSync,readFileSync,writeFileSync,unlinkSync,statSync} from 'node:fs';
import {fork,spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {runtimeLogger} from './runtime-lifecycle.mjs';

export function acquireSupervisorLock(file){
  mkdirSync(path.dirname(file),{recursive:true});
  for(let attempt=0;attempt<2;attempt++){
    try{
      const fd=openSync(file,'wx',0o600),record={pid:process.pid,nonce:randomUUID(),started:new Date().toISOString()};
      try{writeFileSync(fd,JSON.stringify(record));}finally{closeSync(fd);}
      return {record,release(){try{if(JSON.parse(readFileSync(file,'utf8')).nonce===record.nonce)unlinkSync(file);}catch{}}};
    }catch(error){
      if(error.code!=='EEXIST')throw error;
      try{
        const contents=readFileSync(file,'utf8');let saved;
        try{saved=JSON.parse(contents);}catch{saved=null;}
        if(!Number.isSafeInteger(saved?.pid)||saved.pid<1){if(Date.now()-statSync(file).mtimeMs<10000)return null;}
        else{try{process.kill(saved.pid,0);return null;}catch(failure){if(failure.code!=='ESRCH')return null;}}
        if(readFileSync(file,'utf8')!==contents)return null;
        unlinkSync(file);
      }catch{ return null; }
    }
  }
  return null;
}

export async function probeRuntime(root,timeout=2500){
  try{
    const record=JSON.parse(readFileSync(path.join(root,'data','workbench-runtime.json'),'utf8'));
    if(!/^[a-f0-9]{64}$/u.test(record.token))return false;
    const port=24000+createHash('sha256').update(root.toLowerCase()).digest().readUInt16LE(0)%14000;
    const response=await fetch('http://127.0.0.1:'+port+'/runtime-ready',{headers:{Authorization:'Bearer '+record.token},signal:AbortSignal.timeout(timeout)});
    return response.ok&&await response.text()==='ready';
  }catch{return false;}
}

function stopOwnedTree(child){
  if(!child||child.exitCode!==null||child.signalCode!==null)return Promise.resolve();
  return new Promise(resolve=>{
    if(process.platform==='win32'){
      const killer=spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
      killer.once('close',resolve);killer.once('error',()=>{child.kill();resolve();});
    }else{child.kill('SIGKILL');resolve();}
  });
}

function requestedStop(root,since){
  try{
    const record=JSON.parse(readFileSync(path.join(root,'data','workbench-runtime.json'),'utf8'));
    return record.state==='stopped'&&record.reason==='explicit_stop'&&Date.parse(record.stopped)>=since;
  }catch{return false;}
}

export async function supervise(root,{nativeWindow=true,interval=4000,probeTimeout=3000,missLimit=4,startupGrace=20000}={}){
  const log=runtimeLogger(root);
  let lock=acquireSupervisorLock(path.join(root,'data','supervisor.lock'));
  if(!lock){
    // Another launch may be starting or stopping the workspace right now.
    for(let attempt=0;attempt<20;attempt++){
      if(await probeRuntime(root,probeTimeout)){
        if(nativeWindow){const window=spawn(process.execPath,[path.join(root,'server.mjs'),'--native-window'],{cwd:root,detached:true,windowsHide:true,stdio:'ignore'});window.on('error',()=>{});window.unref();}
        return {alreadyRunning:true};
      }
      await delay(1000);lock=acquireSupervisorLock(path.join(root,'data','supervisor.lock'));if(lock)break;
    }
    if(!lock)return {alreadyRunning:true};
  }
  let stopping=false,child=null,failures=0,misses=0,opened=false;
  const supervisionStarted=Date.parse(lock.record.started);
  const stop=()=>{stopping=true;};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  log('supervisor_started',{instance:lock.record.nonce});
  try{
    // A direct/manual server may already be serving this workspace. Do not kill it.
    while(!stopping&&await probeRuntime(root,probeTimeout)){
      if(!opened&&nativeWindow){
        const window=spawn(process.execPath,[path.join(root,'server.mjs'),'--native-window'],{cwd:root,windowsHide:true,detached:true,stdio:'ignore'});window.on('error',error=>log('window_launch_error',{message:error.message}));window.unref();
        opened=true;
      }
      await delay(interval);
    }
    while(!stopping){
      if(requestedStop(root,supervisionStarted)){stopping=true;break;}
      const out=openSync(path.join(root,'data','service.stdout.log'),'a'),err=openSync(path.join(root,'data','service.stderr.log'),'a');
      try{
        child=fork(path.join(root,'server.mjs'),['--no-window','--supervised'],
          {cwd:root,windowsHide:true,stdio:['ignore',out,err,'ipc'],execArgv:[]});
      }finally{closeSync(out);closeSync(err);}
      misses=0;
      const started=Date.now();let ended=false,everHealthy=false;
      child.once('message',message=>{if(message?.type==='runtime-stop-requested')stopping=true;});
      child.once('error',error=>{log('service_spawn_error',{message:error.message});ended=true;});
      child.once('exit',(code,signal)=>{log('service_exited',{child:child.pid,code,signal});ended=true;});
      log('service_spawned',{child:child.pid});
      while(!ended&&!stopping){
        await delay(interval);
        if(ended||stopping)break;
        const healthy=await probeRuntime(root,probeTimeout);
        if(healthy){
          everHealthy=true;misses=0;if(Date.now()-started>60000)failures=0;
          if(nativeWindow&&!opened){
            const window=spawn(process.execPath,[path.join(root,'server.mjs'),'--native-window'],{cwd:root,windowsHide:true,detached:true,stdio:'ignore'});
            window.on('error',error=>log('window_launch_error',{message:error.message}));window.unref();opened=true;
          }
        }
        else if(!everHealthy&&Date.now()-started<startupGrace)continue;
        else if(++misses>=missLimit){
          log('service_unresponsive',{child:child.pid,misses});
          await stopOwnedTree(child);break;
        }
      }
      if(stopping||requestedStop(root,supervisionStarted)){stopping=true;break;}
      failures++;const backoff=Math.min(30000,1000*2**Math.min(failures-1,5));
      log('service_restart_scheduled',{delay:backoff,failures});await delay(backoff);
    }
  }finally{
    await stopOwnedTree(child);lock.release();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
    log('supervisor_stopped');
  }
  return {stopped:true};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const root=path.dirname(fileURLToPath(import.meta.url));
  await supervise(root,{nativeWindow:!process.argv.includes('--no-window')});
}
