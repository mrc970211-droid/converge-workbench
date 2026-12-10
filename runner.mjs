import {spawn,spawnSync} from 'node:child_process';
import path from 'node:path';
import {mkdirSync,mkdtempSync,rmdirSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {backends} from './backends.mjs';
import {hasFullAccess,withExecutionMode} from './execution-policy.mjs';

// This worker also survives an abrupt UI-server exit long enough to reap its CLI tree.
let child,isolatedFolder,mcpFolder,mcpConfig;
function cleanup(){
  if(child?.pid && child.exitCode===null && child.signalCode===null) {
    const sysRoot=process.env.SystemRoot||'C:\\Windows';
    const killed=spawnSync(path.join(sysRoot,'System32','taskkill.exe'),['/pid',String(child.pid),'/t','/f'],
      {windowsHide:true,stdio:'ignore',timeout:3000});
    if(killed.status!==0)child.kill();
  }
  if(mcpConfig){try{unlinkSync(mcpConfig);mcpConfig=null;}catch{}}
  if(mcpFolder){try{rmdirSync(mcpFolder);mcpFolder=null;}catch{}}
  if(isolatedFolder){try{rmSync(isolatedFolder,{recursive:true,force:true});isolatedFolder=null;}catch{}}
}
process.on('disconnect',()=>{cleanup();process.exit(0);});
process.on('exit',cleanup);

const platformVars=new Set([
  'systemroot','windir','systemdrive','userprofile','localappdata','appdata','programfiles',
  'programfiles(x86)','programw6432','programdata','username','userdomain','processor_architecture',
  'os','path','pathext','comspec','temp','tmp','homedrive','homepath','lang','lc_all'
]);
const cliExtraVars=new Set(['codex_home','claude_config_dir','gemini_cli_home','agy_home','ssl_cert_file','node_extra_ca_certs']);

function buildSafeEnv(allowCliVars=false,overrides={}){
  if(hasFullAccess())return {...process.env,...overrides};
  const base={};
  for(const [key,val] of Object.entries(process.env)){
    const lower=key.toLowerCase();
    if(platformVars.has(lower)||(allowCliVars&&cliExtraVars.has(lower))){
      base[key]=val;
    }
  }
  return {...base,...overrides};
}

async function runProgram(exe,{mode,folder,script,executable,args},onText,input=''){
  const env=buildSafeEnv(false,exe?{TEMP:folder,TMP:folder}:{});
  const custom=mode==='custom-cli',scoped=mode==='scoped-command';
  const nodeFlags=['--preserve-symlinks-main','--preserve-symlinks'];
  const scopedNode=scoped&&/^node(?:\.exe)?$/i.test(path.basename(executable));
  const command=mode==='program'?[process.execPath,...nodeFlags,script,...args]:[executable,...(scopedNode?nodeFlags:[]),...args];
  const flags=exe?['sandbox','-c','windows.sandbox="mxc"','-c','default_permissions="workbench_program"',
    '-c','permissions.workbench_program.filesystem={":workspace_roots"="write"}',
    '-c','permissions.workbench_program.network.enabled=false','--permission-profile','workbench_program',
    '--include-managed-config','-C',folder,'--',...command]:command.slice(1);
  child=spawn(exe||command[0],flags,{env,cwd:folder,windowsHide:true,shell:false,stdio:[custom?'pipe':'ignore','pipe','pipe']});
  let remaining=24000,truncated=false;
  const capture=text=>{
    if(text.length>remaining)truncated=true;
    if(remaining>0){
      const part=text.slice(0,remaining);
      remaining-=part.length;onText(part);
    }
  };
  const done=once(child,'close');
  child.stdout.setEncoding('utf8').on('data',capture);
  child.stderr.setEncoding('utf8').on('data',custom?()=>{}:capture);
  if(custom){child.stdin.on('error',()=>{});child.stdin.end(input,'utf8');}
  const [exitCode]=await done;
  if(!Number.isInteger(exitCode))throw Error('程序执行中断。');
  return {exit_code:exitCode,truncated};
}

process.once('message',({agent,prompt,toolAccess})=>withExecutionMode(agent.executionMode,async()=>{
  let error,result;
  const text=value=>{if(process.connected)process.send({type:'text',text:value},()=>{});};
  try{
    if(toolAccess?.mode==='host-command'){
      result=await runProgram(null,toolAccess,text,prompt);
    }else if(['custom-cli','program','scoped-command'].includes(toolAccess?.mode)){
      const sandboxed=agent.executionMode!=='full';
      const exe=sandboxed?backends.codex.locate():null;
      if(sandboxed&&!exe)throw new Error('找不到 codex CLI（沙箱运行所需）。请安装并登录，或设置 WORKBENCH_CODEX_EXE。');
      result=await runProgram(exe,toolAccess,text,prompt);
    }else{
      const backend=backends[agent.backend];
      const exe=backend?.locate();
      if(!exe)throw new Error('找不到 '+agent.backend+' CLI。请安装并登录，或设置 WORKBENCH_'+agent.backend.toUpperCase()+'_EXE 指向本地 CLI，再重新打开工作台。');
      if(agent.backend==='antigravity'||(agent.backend==='codex'&&agent.executionMode!=='full')){
        isolatedFolder=mkdtempSync(path.join(tmpdir(),'workbench-'+agent.backend+'-'));
      }
      if(agent.backend==='antigravity'&&toolAccess?.url&&toolAccess?.secret){
        mcpFolder=path.join(isolatedFolder,'.agents');
        mkdirSync(mcpFolder,{mode:0o700});
        mcpConfig=path.join(mcpFolder,'mcp_config.json');
        writeFileSync(mcpConfig,JSON.stringify({mcpServers:{workbench:{
          serverUrl:toolAccess.url,headers:{Authorization:'Bearer '+toolAccess.secret}
        }}}),{mode:0o600,flag:'wx'});
      }
      result=await backend.run(agent,prompt,(args,env={})=>{
        const script=/\.m?js$/i.test(exe);
        // Restricted runs use an allowlist; full runs inherit the host environment.
        const environment=buildSafeEnv(true,env);
        child=spawn(script?process.execPath:exe,script?[exe,...args]:args,{env:environment,cwd:isolatedFolder||agent.folder,windowsHide:true,shell:false,stdio:'pipe'});
        child.stdin.on('error',()=>{});
        return child;
      },text,toolAccess,threadId=>{if(process.connected)process.send({type:'image',threadId},()=>{});},
        step=>{if(process.connected)process.send({type:'work-step',step},()=>{});});
    }
  }catch(e){error=e.message;}
  cleanup();
  if(process.connected)process.send({type:'end',error,result},()=>process.disconnect());
}));
