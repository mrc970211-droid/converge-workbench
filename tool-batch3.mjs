import {execFile} from 'node:child_process';
import {existsSync,readFileSync,realpathSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {promisify} from 'node:util';
import {callExternalTool} from './connections.mjs';
import {assertProxyForUrl,cliProxyEnvironment} from './network.mjs';
import {hasFullAccess} from './execution-policy.mjs';
import {operationKey} from './task-features.mjs';
import {
  assertCommandInsideProject,
  classifyCommandRisk,
  classifyExternalAction,
  extractPdfText,
  parseCommandTokens,
  redactText,
  redactValue,
  resolveProjectScopedPath,
  resolveProjectSubdir,
  validateExternalWebUrl,
  wrapUntrustedContent
} from './tool-security.mjs';

const execFileAsync=promisify(execFile);

const SAFE_CHILD_ENV_KEYS=new Set([
  'systemroot','windir','systemdrive','path','pathext','comspec','os',
  'processor_architecture','lang','lc_all','temp','tmp'
]);

function buildCleanChildEnv(extra={}){
  if(hasFullAccess())return {...process.env,GIT_TERMINAL_PROMPT:'0',...extra};
  const out={};
  for(const [k,v] of Object.entries(process.env)){
    if(SAFE_CHILD_ENV_KEYS.has(k.toLowerCase()))out[k]=v;
  }
  return {...out,GIT_TERMINAL_PROMPT:'0',...extra};
}

function locateGit(){
  const explicit=process.env.WORKBENCH_GIT_EXE;
  if(explicit&&existsSync(explicit))return explicit;
  const dirs=(process.env.PATH||'').split(path.delimiter).map(d=>d.replace(/^"|"$/g,'')).filter(Boolean);
  const candidates=[
    ...dirs.map(d=>path.join(d,process.platform==='win32'?'git.exe':'git')),
    ...(process.platform==='win32'?[
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      process.env.LOCALAPPDATA?path.join(process.env.LOCALAPPDATA,'Programs','Git','cmd','git.exe'):''
    ]:[])
  ].filter(Boolean);
  return candidates.find(p=>existsSync(p))||null;
}

function resolveExecutable(exe){
  const lower=exe.toLowerCase();
  if(lower==='node'||lower==='node.exe')return process.execPath;
  if(lower==='git'||lower==='git.exe'){
    const found=locateGit();
    if(!found)throw Error('未检测到本机 Git 执行档，请先安装 Git 或设置 WORKBENCH_GIT_EXE。');
    return found;
  }
  return exe;
}

async function runExec(exe,argv,{cwd,timeoutMs=30000,signal,env={}}){
  const effectiveSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs);
  try{
    const {stdout,stderr}=await execFileAsync(resolveExecutable(exe),argv,{
      cwd,
      env:buildCleanChildEnv(env),
      windowsHide:true,
      shell:false,
      maxBuffer:2*1024*1024,
      signal:effectiveSignal
    });
    return {exit_code:0,stdout:redactText(stdout||'').slice(0,24000),stderr:redactText(stderr||'').slice(0,8000)};
  }catch(error){
    if(signal?.aborted)throw signal.reason;
    if(typeof error.code==='number'){
      return {exit_code:error.code,stdout:redactText(error.stdout||'').slice(0,24000),stderr:redactText(error.stderr||error.message||'').slice(0,8000)};
    }
    throw Error('命令执行失败：'+redactText(error.message||'未知错误'));
  }
}

async function ensureGitInsideProject(projectFolder,signal){
  const root=realpathSync(projectFolder);
  const res=await runExec('git',['-C',root,'-c','core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null'),'rev-parse','--show-toplevel'],{cwd:root,timeoutMs:10000,signal});
  if(res.exit_code!==0||!res.stdout.trim())throw Error('当前项目文件夹不是 Git 仓库。');
  const top=realpathSync(res.stdout.trim());
  const inside=top.toLowerCase()===root.toLowerCase()||top.toLowerCase().startsWith(root.toLowerCase()+path.sep);
  if(!inside&&!hasFullAccess())throw Error('安全策略禁止操作当前项目文件夹以外的上层 Git 仓库。');
  return top;
}

function stripHtmlToText(html){
  return String(html||'')
    .replace(/<script[\s\S]*?<\/script>/gi,' ')
    .replace(/<style[\s\S]*?<\/style>/gi,' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi,' ')
    .replace(/<\/?(?:p|div|br|li|h[1-6]|tr|section|article)[^>]*>/gi,'\n')
    .replace(/<[^>]+>/g,' ')
    .replace(/&nbsp;/gi,' ')
    .replace(/&lt;/gi,'<')
    .replace(/&gt;/gi,'>')
    .replace(/&amp;/gi,'&')
    .replace(/&quot;/gi,'"')
    .replace(/[ \t]+/g,' ')
    .replace(/\n{3,}/g,'\n\n')
    .trim();
}

export function createBatch3Handlers({store,appToken,externalFetch,webSearch,runScopedCommand}){
  function projectExec(exe,argv,{cwd,timeoutMs,signal,executionMode}){
    if(!runScopedCommand){
      if(!hasFullAccess()&&store.permissionPolicy?.()==='tiered')throw Error('项目命令沙箱不可用。');
      return runExec(exe,argv,{cwd,timeoutMs,signal});
    }
    return runScopedCommand(cwd,resolveExecutable(exe),argv,signal,timeoutMs,executionMode);
  }
  function resolveProject(grant,projectId){
    const id=projectId??grant.scope;
    const project=store.project(id);
    if(!hasFullAccess()&&grant.agent.id!=='steward'&&project.id!==grant.scope&&!store.isProjectAssigned(project.id,grant.agent.id)){
      throw Error('权限拒绝：该 Bot 未被指派到项目 #'+project.id+'。');
    }
    return project;
  }

  async function resolveAction(toolName,args,grant){
    // 1. 项目内读文件（1 级，自动 + 凭证遮罩 + 不可信资料隔离）
    if(toolName==='read_file'){
      const project=resolveProject(grant,args.project_id);
      const {target,relative}=resolveProjectScopedPath(project.folder,args.path);
      if(!existsSync(target))throw Error('找不到项目文件：'+relative);
      const stat=statSync(target);
      if(!stat.isFile()||stat.size>256*1024)throw Error('文件须为 256 KiB 以内的常规文本文件。');
      return {
        level:1,
        run:()=>{
          const raw=readFileSync(target);
          let text;
          try{text=new TextDecoder('utf-8',{fatal:true}).decode(raw);}
          catch{throw Error('文件不是有效的 UTF-8 纯文本。');}
          if(text.includes('\0'))throw Error('文件包含二进制 NUL 字节，不支持作为文本读取。');
          const offset=args.offset??0;
          const limit=args.limit??24000;
          const slice=text.slice(offset,offset+limit);
          const wrapped=wrapUntrustedContent(slice,{source:'file:'+relative});
          return {
            path:relative,
            total_length:text.length,
            next_offset:offset+slice.length<text.length?offset+slice.length:null,
            ...wrapped
          };
        }
      };
    }

    // 2. 项目内写文件（1 级，严格锁死项目文件夹）
    if(toolName==='write_file'){
      const project=resolveProject(grant,args.project_id);
      if(project.archived)throw Error('该项目已封存，无法写入文件。');
      if(typeof args.content!=='string'||args.content.length>200000||args.content.includes('\0')){
        throw Error('写入内容须为不超过 200,000 字的 UTF-8 文本。');
      }
      const {target,relative}=resolveProjectScopedPath(project.folder,args.path);
      return {
        level:1,
        target:'写入项目「'+project.name+'」内文件 '+relative,
        run:()=>{
          const verified=resolveProjectScopedPath(project.folder,args.path,{createParents:true});
          if(verified.target!==target)throw Error('待写入的文件目标已变更，请重新提交操作。');
          const dir=path.dirname(target);
          const temp=path.join(dir,'.wb-'+randomUUID()+'.tmp');
          const bytes=Buffer.from(args.content,'utf8');
          try{
            writeFileSync(temp,bytes,{flag:'wx'});
            renameSync(temp,target);
          }finally{try{unlinkSync(temp);}catch{}}
          return {path:relative,bytes_written:bytes.length};
        }
      };
    }

    // 3. 删除项目文件（3 级高危：每次强制点击允许，无视 auto）
    if(toolName==='delete_file'){
      const project=resolveProject(grant,args.project_id);
      if(project.archived)throw Error('该项目已封存。');
      const {target,relative}=resolveProjectScopedPath(project.folder,args.path);
      if(!existsSync(target)||!statSync(target).isFile())throw Error('找不到可删除的项目文件：'+relative);
      return {
        level:3,
        forceLevel3:true,
        target:'[3 级高危] 删除项目「'+project.name+'」中的文件 '+relative+(args.reason?'（原因：'+String(args.reason).slice(0,200)+'）':''),
        changes:false,
        run:()=>{
          const verified=resolveProjectScopedPath(project.folder,args.path);
          if(!existsSync(verified.target))throw Error('文件已不存在。');
          unlinkSync(verified.target);
          return {path:relative,deleted:true};
        }
      };
    }

    // 4. 项目内终端命令（动态 1 / 3 / 4 级）
    if(toolName==='run_command'){
      const project=resolveProject(grant,args.project_id);
      const {root,cwd}=resolveProjectSubdir(project.folder,args.subdir);
      if(typeof args.command!=='string'||!args.command.trim()||args.command.includes('\0'))throw Error('请提供有效命令。');
      const {exe,argv}=hasFullAccess()&&!Array.isArray(args.args)
        ?process.platform==='win32'
          ?{exe:path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),argv:['-NoProfile','-NonInteractive','-Command',args.command]}
          :{exe:'/bin/sh',argv:['-c',args.command]}
        :parseCommandTokens(args.command,args.args);
      // 严禁任何越出当前项目文件夹的路径或参数
      assertCommandInsideProject(root,exe,argv);
      const risk=classifyCommandRisk(exe,argv);
      if(risk.level===4)throw Error(risk.reason);
      const timeoutMs=(args.timeout_seconds??30)*1000;
      const execute=async signal=>{
        const res=await projectExec(exe,argv,{cwd,timeoutMs,signal,executionMode:grant.executionMode});
        return {...res,cwd:path.relative(root,cwd)||'.',risk_level:risk.level};
      };
      if(risk.level===3){
        return {
          level:3,
          forceLevel3:true,
          target:'[3 级高危终端命令] 在项目「'+project.name+'」执行 '+JSON.stringify([exe,...argv])+'（'+risk.reason+'）',
          changes:false,
          run:execute
        };
      }
      return {level:1,target:'在项目「'+project.name+'」中运行 '+JSON.stringify([exe,...argv]),run:execute};
    }

    // 5. 项目内运行测试（1 级，严禁逃逸项目文件夹）
    if(toolName==='run_tests'){
      const project=resolveProject(grant,args.project_id);
      const root=realpathSync(project.folder);
      const testArgs=['--test'];
      if(args.target){
        const resolved=resolveProjectScopedPath(project.folder,args.target,{allowDirectory:true});
        if(!existsSync(resolved.target))throw Error('找不到测试文件或目录：'+resolved.relative);
        testArgs.push(hasFullAccess()?resolved.target:'.'+path.sep+path.normalize(resolved.relative));
      }
      const timeoutMs=(args.timeout_seconds??60)*1000;
      return {
        level:1,
        run:async signal=>{
          const res=await projectExec(process.execPath,testArgs,{cwd:root,timeoutMs,signal,executionMode:grant.executionMode});
          return {exit_code:res.exit_code,passed:res.exit_code===0,output:(res.stdout+'\n'+res.stderr).trim().slice(0,24000)};
        }
      };
    }

    // 6-9. 本机 Git 操作（1 级，限当前项目仓库）
    if(toolName==='git_status'){
      const project=resolveProject(grant,args.project_id);
      return {
        level:1,
        run:async signal=>{
          const repo=await ensureGitInsideProject(project.folder,signal);
          const hooks='core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null');
          const br=await runExec('git',['-C',repo,'-c',hooks,'branch','--show-current'],{cwd:repo,signal});
          const st=await runExec('git',['-C',repo,'-c',hooks,'status','--short'],{cwd:repo,signal});
          return {branch:br.stdout.trim(),clean:!st.stdout.trim(),status:st.stdout.trim()};
        }
      };
    }

    if(toolName==='git_diff'){
      const project=resolveProject(grant,args.project_id);
      let scopedRel=null;
      if(args.path)scopedRel=resolveProjectScopedPath(project.folder,args.path,{allowDirectory:true}).relative;
      return {
        level:1,
        run:async signal=>{
          const repo=await ensureGitInsideProject(project.folder,signal);
          const hooks='core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null');
          const gitArgs=['-C',repo,'-c',hooks,'--no-pager','diff'];
          if(args.staged)gitArgs.push('--cached');
          if(scopedRel)gitArgs.push('--',scopedRel);
          const res=await runExec('git',gitArgs,{cwd:repo,signal});
          return {diff:res.stdout,truncated:res.stdout.length>=24000};
        }
      };
    }

    if(toolName==='git_commit'){
      const project=resolveProject(grant,args.project_id);
      const message=String(args.message||'').trim();
      if(!message||message.length>500||/[\u0000-\u001f]/.test(message))throw Error('提交说明限 1 至 500 字单行文本。');
      const scopedPaths=(args.paths||[]).map(p=>resolveProjectScopedPath(project.folder,p,{allowDirectory:true}).relative);
      return {
        level:1,
        run:async signal=>{
          const repo=await ensureGitInsideProject(project.folder,signal);
          const hooks='core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null');
          const addArgs=['-C',repo,'-c',hooks,'add','--'];
          if(scopedPaths.length)addArgs.push(...scopedPaths);
          else addArgs.push('.');
          const added=await runExec('git',addArgs,{cwd:repo,signal});
          if(added.exit_code!==0)throw Error('git add 失败：'+added.stderr);
          const committed=await runExec('git',[
            '-C',repo,'-c',hooks,'-c','user.name=Agent Workbench','-c','user.email=workbench@localhost',
            'commit','--no-gpg-sign','-m',message
          ],{cwd:repo,signal});
          if(committed.exit_code!==0)throw Error('git commit 失败：'+(committed.stderr||committed.stdout));
          const head=await runExec('git',['-C',repo,'rev-parse','HEAD'],{cwd:repo,signal});
          return {commit:head.stdout.trim(),message};
        }
      };
    }

    if(toolName==='git_branch'){
      const project=resolveProject(grant,args.project_id);
      const action=args.action||'list';
      let branchName='';
      if(action!=='list'){
        branchName=String(args.name||'').trim();
        if(!branchName||!/^[A-Za-z0-9._/-]{1,80}$/.test(branchName)||branchName.startsWith('-')||branchName.includes('..')){
          throw Error('分支名称格式无效。');
        }
      }
      return {
        level:1,
        run:async signal=>{
          const repo=await ensureGitInsideProject(project.folder,signal);
          const hooks='core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null');
          if(action==='create'){
            const created=await runExec('git',['-C',repo,'-c',hooks,'checkout','-b',branchName],{cwd:repo,signal});
            if(created.exit_code!==0)throw Error('创建分支失败：'+created.stderr);
          }else if(action==='checkout'){
            const switched=await runExec('git',['-C',repo,'-c',hooks,'checkout',branchName],{cwd:repo,signal});
            if(switched.exit_code!==0)throw Error('切换分支失败：'+switched.stderr);
          }
          const cur=await runExec('git',['-C',repo,'branch','--show-current'],{cwd:repo,signal});
          const list=await runExec('git',['-C',repo,'branch','--format=%(refname:short)'],{cwd:repo,signal});
          return {current:cur.stdout.trim(),branches:list.stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)};
        }
      };
    }

    // 10. git_push（3 级高危：每次强制点击允许 + 严格强制代理出口 + 禁止 --force）
    if(toolName==='git_push'){
      const project=resolveProject(grant,args.project_id);
      const remote=String(args.remote||'origin').trim();
      const branch=String(args.branch||'HEAD').trim();
      if(!/^[A-Za-z0-9._-]{1,64}$/.test(remote)||remote.startsWith('-'))throw Error('远端名称格式无效。');
      if(!/^[A-Za-z0-9._/-]{1,80}$/.test(branch)||branch.startsWith('-')||branch.includes('..'))throw Error('分支名称格式无效。');
      return {
        level:3,
        forceLevel3:true,
        target:'[3 级高危] 推送项目「'+project.name+'」分支 '+branch+' 到远端 '+remote+'（通过代理出口）',
        changes:false,
        run:async signal=>{
          const proxyEnv=cliProxyEnvironment();
          const repo=await ensureGitInsideProject(project.folder,signal);
          const hooks='core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null');
          const pushed=await runExec('git',['-C',repo,'-c',hooks,'push',remote,branch],{cwd:repo,signal,timeoutMs:60000,env:proxyEnv});
          if(pushed.exit_code!==0)throw Error('git push 失败：'+(pushed.stderr||pushed.stdout));
          return {pushed:true,remote,branch,output:(pushed.stdout+'\n'+pushed.stderr).trim()};
        }
      };
    }

    // 11. create_pr（3 级高危：每次强制点击允许 + 严格强制代理出口）
    if(toolName==='create_pr'){
      const title=String(args.title||'').trim();
      const head=String(args.head||'').trim();
      const base=String(args.base||'').trim();
      const body=redactText(String(args.body||'').trim().slice(0,12000));
      if(!title||title.length>200)throw Error('PR 标题限 1 至 200 字。');
      if(!head||!base||head.length>120||base.length>120)throw Error('请提供有效的 head 与 base 分支名称。');
      const repo=args.repo?String(args.repo).trim():'';
      if(repo&&!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))throw Error('仓库格式须为 owner/repo。');
      return {
        level:3,
        forceLevel3:true,
        target:'[3 级高危] 发起 Pull Request：「'+title+'」（'+(repo?repo+' · ':'')+head+' -> '+base+'）',
        changes:false,
        run:async signal=>{
          const fetcher=externalFetch||fetch;
          if(args.connection_id!=null){
            const connection=store.connection(args.connection_id);
            if(!connection)throw Error('找不到外部 GitHub 连接。');
            const extraSecrets=[];
            if(connection.keyEnv&&process.env[connection.keyEnv])extraSecrets.push(process.env[connection.keyEnv]);
            const wrappedOAuth=async conn=>{
              const tok=await appToken?.(conn);
              if(tok)extraSecrets.push(tok);
              return tok;
            };
            const res=await callExternalTool(connection,{title,body,head,base,...(repo?{repo}:{})},signal,'create_pull_request',wrappedOAuth,{fetcher});
            return {created:true,title,head,base,result:redactValue(res,extraSecrets)};
          }
          if(!repo)throw Error('请提供 connection_id 或 owner/repo 仓库名。');
          const url='https://api.github.com/repos/'+repo+'/pulls';
          if(fetcher===fetch)assertProxyForUrl(url);
          let ghToken=process.env.WORKBENCH_GITHUB_TOKEN||process.env.GITHUB_TOKEN||'';
          if(!ghToken){
            const ghConn=store.connections().find(c=>String(c.name||'').toLowerCase()==='github'&&c.credential);
            if(ghConn&&appToken)ghToken=await appToken(ghConn);
          }
          if(!ghToken)throw Error('尚未配置 GitHub 外部连接或令牌，无法提交 PR。');
          const response=await fetcher(url,{
            method:'POST',
            headers:{
              Authorization:'Bearer '+ghToken,
              Accept:'application/vnd.github+json',
              'Content-Type':'application/json',
              'User-Agent':'Agent-Workbench/1.0'
            },
            body:JSON.stringify({title,body,head,base}),
            redirect:hasFullAccess()?'follow':'error',
            signal:AbortSignal.any([signal,AbortSignal.timeout(25000)])
          });
          const text=await response.text();
          if(!response.ok)throw Error('发起 PR 失败（HTTP '+response.status+'）：'+redactText(text.slice(0,300),[ghToken]));
          let parsed={};
          try{parsed=JSON.parse(text);}catch{}
          return {created:true,title,head,base,number:parsed.number??null,url:parsed.html_url??null};
        }
      };
    }

    // 12. web_search（1 级 + 强制代理出口 + 不可信资料隔离）
    if(toolName==='web_search'){
      const query=String(args.query||'').trim();
      if(!query||query.length>300||/[\u0000-\u001f]/.test(query))throw Error('搜索词限 1 至 300 字。');
      const allowedDomains=Array.isArray(args.allowed_domains)&&args.allowed_domains.length?args.allowed_domains:null;
      const limit=Math.max(1,Math.min(10,args.limit??5));
      return {
        level:1,
        run:async signal=>{
          const fetcher=externalFetch||fetch;
          const searchUrl='https://html.duckduckgo.com/html/?q='+encodeURIComponent(
            allowedDomains?query+' ('+allowedDomains.map(d=>'site:'+d).join(' OR ')+')':query
          );
          if(fetcher===fetch)assertProxyForUrl(searchUrl);
          if(webSearch&&!externalFetch){
            const raw=await webSearch(grant.agent,query,signal);
            const wrapped=wrapUntrustedContent(raw?.answer||JSON.stringify(raw),{source:'web_search'});
            return {query,allowed_domains:allowedDomains,...wrapped};
          }
          const res=await fetcher(searchUrl,{
            method:'GET',
            headers:{'User-Agent':'Agent-Workbench/1.0',Accept:'text/html,application/json,text/plain'},
            redirect:hasFullAccess()?'follow':'error',
            signal:AbortSignal.any([signal,AbortSignal.timeout(20000)])
          });
          if(!res.ok){await res.body?.cancel().catch(()=>{});throw Error('网页搜索失败（HTTP '+res.status+'）。');}
          const rawBody=(await res.text()).slice(0,200000);
          const cleanText=stripHtmlToText(rawBody).slice(0,16000);
          const wrapped=wrapUntrustedContent(cleanText,{source:'web_search'});
          return {query,limit,allowed_domains:allowedDomains,...wrapped};
        }
      };
    }

    // 13. web_fetch（1 级 + 强制代理出口 + SSRF 防护 + 不可信资料隔离）
    if(toolName==='web_fetch'){
      const parsed=validateExternalWebUrl(args.url,args.allowed_domains??null);
      const maxChars=Math.max(200,Math.min(32000,args.max_chars??16000));
      return {
        level:1,
        run:async signal=>{
          const fetcher=externalFetch||fetch;
          if(fetcher===fetch)assertProxyForUrl(parsed.href);
          const res=await fetcher(parsed.href,{
            method:'GET',
            headers:{'User-Agent':'Agent-Workbench/1.0',Accept:'text/html,text/plain,application/json'},
            redirect:hasFullAccess()?'follow':'error',
            signal:AbortSignal.any([signal,AbortSignal.timeout(20000)])
          });
          if(!res.ok){await res.body?.cancel().catch(()=>{});throw Error('抓取网页失败（HTTP '+res.status+'）。');}
          const raw=(await res.text()).slice(0,300000);
          const ct=res.headers.get('content-type')||'';
          const text=(ct.includes('html')?stripHtmlToText(raw):raw).slice(0,maxChars);
          const wrapped=wrapUntrustedContent(text,{source:'web_fetch:'+parsed.hostname});
          return {url:parsed.href,status:res.status,...wrapped};
        }
      };
    }

    // 14. read_pdf（1 级 + 项目沙箱 + 不可信资料隔离）
    if(toolName==='read_pdf'){
      const project=resolveProject(grant,args.project_id);
      const {target,relative}=resolveProjectScopedPath(project.folder,args.path,{allowPdf:true});
      if(!existsSync(target)||!statSync(target).isFile())throw Error('找不到 PDF 文件：'+relative);
      return {
        level:1,
        run:()=>{
          const bytes=readFileSync(target);
          const extracted=extractPdfText(bytes);
          const wrapped=wrapUntrustedContent(extracted,{source:'pdf:'+relative});
          return {path:relative,size:bytes.length,...wrapped};
        }
      };
    }

    // 15. call_external_service（动态 1/2/3 级分流 + 强制代理 + 凭证剥离 + 不可信资料隔离）
    if(toolName==='call_external_service'){
      const connection=store.connection(args.connection_id);
      if(!connection)throw Error('找不到指定的外部服务连接 #'+args.connection_id+'。');
      const action=String(args.action||'').trim();
      if(!action||!/^[A-Za-z0-9_.-]{1,128}$/.test(action))throw Error('外部服务动作名称无效。');
      if(connection.tools&&!connection.tools.some(t=>t.name===action)&&action!==connection.tool){
        throw Error('该外部服务不包含动作：'+action);
      }
      let input;
      if(typeof args.arguments_json!=='string'||args.arguments_json.length>6000)throw Error('外部服务参数过长。');
      try{input=JSON.parse(args.arguments_json);}catch{throw Error('arguments_json 须为有效 JSON 对象。');}
      if(!input||Array.isArray(input)||typeof input!=='object')throw Error('arguments_json 须为 JSON 对象。');

      const toolMeta=connection.tools?.find(t=>t.name===action)||{};
      const classification=classifyExternalAction(action,toolMeta,input);
      const service=args.service||'mcp';
      const boardTask=classification.level>1&&grant.context?.boardTask;
      const fingerprint=boardTask?operationKey([connection.id,connection.endpoint,action],input):null;

      const execute=async signal=>{
        const fetcher=externalFetch||fetch;
        const extraSecrets=[];
        if(connection.keyEnv&&process.env[connection.keyEnv])extraSecrets.push(process.env[connection.keyEnv]);
        let capturedToken=null;
        const wrappedOAuth=async conn=>{
          const tok=await appToken?.(conn);
          if(tok){capturedToken=tok;extraSecrets.push(tok);}
          return tok;
        };
        let receipt,evidence={},reused;
        const previous=()=>{
          const entry=store.tasks.receiptForTask(boardTask,fingerprint);
          if(['confirmed','done'].includes(entry?.state))return entry;
          const open=store.tasks.conflictingReceipt(fingerprint);
          if(open)throw Error('外部操作回执 #'+open.id+' 的结果待核对。');
          return null;
        };
        const reuse=entry=>({receipt_id:entry.id,evidence:entry.evidence,message:'已有完成回执，已沿用。'});
        const prior=boardTask&&previous();
        if(prior)return reuse(prior);
        let raw;
        try{
          raw=await callExternalTool(connection,input,signal,action,wrappedOAuth,{fetcher,
            onDispatch:()=>{
              if(!boardTask)return;
              store.taskBoard.coordination.assertOwner(boardTask,grant.context.message,grant.agent.id);
              reused=previous();
              if(reused)throw Error('已有完成回执。');
              receipt=store.tasks.beginReceipt({project:grant.scope,thread:grant.thread.id,message:grant.context.message,
                agent:grant.agent.id,application:connection.name,operation:action,fingerprint,
                signature:operationKey(['board-external',boardTask],fingerprint)});
            },
            onEvidence:value=>{evidence=value;}
          });
          if(receipt)store.tasks.finishReceipt(receipt.id,'done',evidence);
        }catch(error){
          if(reused)return reuse(reused);
          if(receipt){
            const rejected=/授权已失效|政策禁止|已拒绝|拒绝决定|HTTP 4(?:0[01345]|22)/u.test(error.message);
            store.tasks.finishReceipt(receipt.id,rejected?'rejected':'uncertain',{detail:redactText(error.message).slice(0,300)});
            if(!rejected)throw Error('外部操作回执 #'+receipt.id+' 的结果待核对。');
          }
          throw error;
        }
        if(capturedToken&&!extraSecrets.includes(capturedToken))extraSecrets.push(capturedToken);
        const textPayload=typeof raw?.content==='string'?raw.content:JSON.stringify(raw);
        const wrapped=wrapUntrustedContent(textPayload,{source:`external:${service}:${action}`,extraSecrets});
        return {
          service,
          connection_id:connection.id,
          connection_name:connection.name,
          action,
          classification:classification.category,
          ...(receipt?{receipt_id:receipt.id,evidence}:{}),
          ...wrapped
        };
      };

      if(classification.level===1){
        return {level:1,run:execute};
      }

      if(classification.level===2){
        const summary='外部服务写入草稿：'+connection.name+'（'+service+'）· '+action;
        const draft=store.audit.createDraft({
          actorId:grant.agent.id,
          projectId:grant.scope,
          threadId:grant.thread.id,
          toolName,
          summary,
          payload:{service,connection_id:connection.id,action,arguments:redactValue(input)}
        });
        return {
          level:2,
          draftId:draft.id,
          forceInteractive:true,
          target:'[草稿 #'+draft.id+'] '+summary+'（批准前不执行）',
          changes:false,
          run:execute
        };
      }

      // Level 3: 寄信、发消息、删除、推送 —— 每次强制点击允许
      return {
        level:3,
        forceLevel3:true,
        target:'[3 级高危外部操作] '+connection.name+'（'+service+'）· '+action+'（'+classification.reason+'）',
        changes:false,
        run:execute
      };
    }

    return null;
  }

  return {resolveAction};
}
