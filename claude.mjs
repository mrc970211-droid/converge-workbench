import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

export function locateClaude(){
  const override=process.env.WORKBENCH_CLAUDE_EXE;
  const folders=[path.join(homedir(),'.local','bin'),...(process.env.PATH||'').split(path.delimiter)];
  const candidates=override?[override]:folders.map(f=>path.join(f.replace(/^"|"$/g,''),'claude.exe'));
  return candidates.find(p=>path.isAbsolute(p) && p.toLowerCase().endsWith('.exe') && existsSync(p));
}
const flags=['-p','--output-format','--include-partial-messages','--verbose','--restricted','--strict-mcp-config','--disallowedTools','--tools','--permission-mode','--append-system-prompt','stream-json'];

export async function runClaude(agent,prompt,launch,onText) {
  const fullAccess=agent.executionMode==='full';
  const requiredFlags=fullAccess?['-p','--output-format','--include-partial-messages','--verbose','--dangerously-skip-permissions','--tools','--append-system-prompt','stream-json']:flags;
  // Both probes and real invocations are owned by the same process supervisor.
  const probe=launch(['--help']);
  probe.stdin.end();
  const help=[];
  for(const stream of [probe.stdout,probe.stderr])stream.on('data',part=>help.push(part));
  const timer=setTimeout(()=>probe.kill(),15000);
  let helpExit;
  try{[helpExit]=await once(probe,'close');}finally{clearTimeout(timer);}
  if(helpExit!==0)throw new Error('无法执行 Claude CLI --help。');
  const supported=new Set(Buffer.concat(help).toString('utf8').match(/--?[\w-]+|stream-json/g));
  for(const flag of requiredFlags)if(!supported.has(flag))throw new Error('本地 Claude CLI 缺少 '+flag+'。请更新 CLI 后重试。');
  const accessFlags=fullAccess?['--dangerously-skip-permissions','--tools','default']:
    ['--restricted','--strict-mcp-config','--disallowedTools','mcp__*','--tools','','--permission-mode','default'];
  const child=launch(['-p','--output-format','stream-json','--include-partial-messages','--verbose',...accessFlags,'--append-system-prompt',agent.role]);
  const complete=once(child,'close');complete.catch(()=>{});
  let diagnostic='';
  child.stderr.setEncoding('utf8').on('data',s=>{diagnostic=(diagnostic+s).slice(-1500);});
  child.stdin.on('error',()=>{});child.stdin.end(prompt,'utf8');
  let received=false, ended=false;
  for await(const line of createInterface({input:child.stdout,crlfDelay:Infinity})) {
    if(!line.trim())continue;
    let event;
    try{event=JSON.parse(line);}catch{throw new Error('Claude CLI 传回无法解析的流式输出事件。');}
    const delta=event.event?.delta;
    if(event.type==='stream_event' && event.event?.type==='content_block_delta' && delta?.type==='text_delta' && delta.text){
      received=true;onText(delta.text);
    }
    if(event.type==='result'){
      if(event.is_error || event.subtype!=='success')throw new Error(event.result || 'Claude 执行失败，请检查 CLI 登录状态。');
      if(!received && event.result){received=true;onText(event.result);}
      ended=true;
    }
  }
  const [code]=await complete;
  if(code!==0)throw new Error('Claude CLI 结束码 '+code+'。 '+diagnostic.trim());
  if(!ended || !received)throw new Error('回复中断，未收到完整的 Claude 结果。');
}



