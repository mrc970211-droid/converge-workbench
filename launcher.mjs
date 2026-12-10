import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdirSync,openSync,closeSync,readFileSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {runtimeLogger} from './runtime-lifecycle.mjs';
import {probeRuntime} from './supervisor.mjs';

const root=path.dirname(fileURLToPath(import.meta.url)),log=runtimeLogger(root);
mkdirSync(path.join(root,'data'),{recursive:true});
if(process.argv.includes('--stop')){
  try{
    const {token}=JSON.parse(readFileSync(path.join(root,'data','workbench-runtime.json'),'utf8'));
    const port=24000+createHash('sha256').update(root.toLowerCase()).digest().readUInt16LE(0)%14000;
    const response=await fetch('http://127.0.0.1:'+port+'/runtime/stop',{method:'POST',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(4000)});
    if(!response.ok)throw Error('后台没有接受停止请求。');
  }catch(error){log('launcher_stop_failed',{message:error.message});process.exitCode=1;}
}else{
  const migrated=spawnSync(process.execPath,[path.join(root,'portable-paths.mjs')],{cwd:root,windowsHide:true,encoding:'utf8'});
  if(migrated.status!==0){log('launcher_migration_failed',{message:migrated.stderr||migrated.error?.message});process.exitCode=1;}
  else{
    const out=openSync(path.join(root,'data','supervisor.stdout.log'),'a'),err=openSync(path.join(root,'data','supervisor.stderr.log'),'a');
    try{
      let running=false;try{const owner=JSON.parse(readFileSync(path.join(root,'data','supervisor.lock'),'utf8'));if(Number.isSafeInteger(owner.pid)&&owner.pid>0){process.kill(owner.pid,0);running=true;}}catch{}
      const reuse=running&&await probeRuntime(root);
      const entry=reuse?'server.mjs':'supervisor.mjs';
      const args=reuse?['--native-window']:process.argv.includes('--no-window')?['--no-window']:[];
      if(reuse&&process.argv.includes('--no-window')){closeSync(out);closeSync(err);process.exit(0);}
      const child=spawn(process.execPath,[path.join(root,entry),...args],
        {cwd:root,windowsHide:true,detached:true,stdio:['ignore',out,err]});
      child.on('error',error=>{log('launcher_spawn_failed',{message:error.message});process.exitCode=1;});child.unref();
    }finally{closeSync(out);closeSync(err);}
  }
}
