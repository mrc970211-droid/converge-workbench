import {readChecks,reviewTargets} from './team-quality.mjs';

const finished=new Set(['done','skipped']);
const priorResults=(job,step)=>step.after.map(id=>job.steps.find(item=>item.id===id));

export function parseTeamPlan(raw,agents,{automation=false}={}){
  const valid=new Map(agents.map(agent=>[agent.id,agent]));
  const plain=raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/i,'$1');
  const plan=JSON.parse(plain);
  if(!Array.isArray(plan.steps)||!plan.steps.length||plan.steps.length>8)throw Error('大总管没有返回有效的协作步骤。');
  const steps=[];
  for(const [index,step] of plan.steps.entries()){
    const id=index+1;
    if(!step||!valid.has(step.agent)||typeof step.title!=='string'||!step.title.trim()||step.title.length>100||
      typeof step.task!=='string'||!step.task.trim()||step.task.length>5000||!Array.isArray(step.after)||
      step.after.some(dependency=>!Number.isInteger(dependency)||dependency<1||dependency>=id)){
      throw Error('大总管的协作方案包含无效成员或依赖。');
    }
    const kind=step.kind==='review'?'review':automation&&step.kind==='program'?'program':'work',after=[...new Set(step.after)];
    if(kind==='review'&&(!after.length||after.some(dependency=>steps[dependency-1].agent===step.agent))){
      throw Error('复核需要由另一位 Bot 负责。');
    }
    let program;
    if(kind==='program'){
      const {file,args=[],minutes=10}=step.program||{};
      if(!valid.get(step.agent).tool_enabled||typeof file!=='string'||!file.trim()||file.length>240||!Array.isArray(args)||args.length>20||
        args.some(arg=>typeof arg!=='string'||arg.length>300||/[\x00-\x1f]/u.test(arg))||!Number.isInteger(minutes)||minutes<1||minutes>120){
        throw Error('后台步骤需要可用的 Bot、项目脚本及有效运行参数。');
      }
      program={file,args,minutes};
    }
    steps.push({id,agent:step.agent,title:step.title.trim(),task:step.task.trim(),after,kind,program,acceptance:readChecks(step.acceptance),state:'queued',attempt:1});
  }
  return steps;
}

export function teamRunner({work,roster,alive,plan,run,report,isBusy,completionError}){
  const active=new Map(),reserved=new Map();
  let workers=0,programs=0,wakePending=false,retryTimer=null;
  const save=(job,state=job.state)=>{job.state=state;work.saveJob(job);};
  function remember(step){
    if(step.message||step.artifact)step.handoff={from:step.agent,message:step.message,artifact:step.artifact,files:step.files,
      attempt:step.attempt,commit:step.gitCommit,detail:step.error,at:Date.now()};
  }
  function clearAttempt(step){
    for(const key of ['readyAt','startedAt','finishedAt','timing','error','message','artifact','gitCommit','output','files','assets','evidence','previousMessage','waitingFor','retryAt']){
      delete step[key];
    }
  }
  function alternate(job,step){
    const agents=roster(job.project,job),source=agents.find(agent=>agent.id===step.agent);
    return agents.find(agent=>agent.id!==step.agent&&agent.tool_enabled&&agent.backend!==source?.backend&&
      !job.steps.some(reviewer=>reviewer.kind==='review'&&reviewer.after.some(id=>(reviewer.id===step.id||id===step.id)&&
        (reviewer.id===step.id?agent.id:reviewer.agent)===(id===step.id?agent.id:job.steps.find(item=>item.id===id)?.agent))));
  }
  function recoverStep(job,step,error){
    if(!job.automation||!job.steps.includes(step)||(step.autoRetries||0)>=2||step.kind==='program')return false;
    const message=error.message;
    const quota=/用量或频率|额度限制|频率限制|429|rate.limit|usage limit/iu.test(message);
    const transient=/无法连到|网络|连接中断|暂时无法连接|超时|服务暂不可用|HTTP 5\d\d|ECONNRESET/iu.test(message);
    if(/回执|授权被拒|管理员政策|审批|授权已失效/u.test(message))return false;
    const substitute=quota?alternate(job,step):null;
    if((quota&&!substitute)||(!quota&&!transient))return false;
    const detail=message.slice(0,500);
    step.error=detail;
    remember(step);
    clearAttempt(step);
    step.attempt=(step.attempt||1)+1;
    step.autoRetries=(step.autoRetries||0)+1;
    if(substitute)step.agent=substitute.id;
    step.state='queued';
    step.retryNote=detail+(substitute?' · 已交接给 '+substitute.name:' · 等待自动重试');
    step.queuedAt=Date.now();
    step.retryAt=Date.now()+(substitute?0:step.autoRetries*1500);
    return true;
  }
  async function perform(job,step,signal){
    const agent=step.agent,program=step.kind==='program';
    if(!program)reserved.set(agent,step);
    step.state='running';
    step.startedAt=Date.now();
    save(job);
    try{
      const listed=roster(job.project,job).find(agent=>agent.id===step.agent);
      if(!listed)throw Error('负责此步骤的 Bot 已移除。');
      const inputs=priorResults(job,step);
      const result=await run(job,step,listed,inputs,signal,()=>{if(job.steps.includes(step))save(job);});
      signal.throwIfAborted();
      step.message=result.message;
      step.artifact=result.artifact;
      step.gitCommit=result.gitCommit;
      step.timing=result.timing;
      step.evidence=result.evidence||[];
      step.files=result.files||[];
      if(job.automation)step.assets=result.assets||[];
      delete step.previousMessage;
      step.output=result.output.slice(0,8000);
      step.state='done';
      if(step.waitingFor){step.state='waiting';return;}
      const unmet=step.evidence.filter(check=>!check.passed);
      if(unmet.length)throw Error('验收未通过：'+unmet.map(check=>check.detail).join('；'));
      if(step.kind==='review'&&!/^\s*(?:[#*]+\s*)?(通过|需修改)/u.test(step.output)){
        step.state='failed';
        step.error='复核没有给出明确的通过或需修改结论。';
      }
      if(step.kind==='review'&&/^\s*(?:[#*]+\s*)?需修改/u.test(step.output)){
        const authors=reviewTargets(step.output,inputs);
        if(step.recheck){
          step.state='failed';
          step.error='复核仍有待解决的问题，请查看本次复核。';
        }else{
          const first=Math.max(...job.steps.map(item=>item.id))+1;
          const repairs=authors.map((author,i)=>({id:first+i,agent:author.agent,title:'修订 · '+author.title,
            task:'按复核意见修订成果，说明已处理的问题。原步骤 '+author.id+'：'+author.task,acceptance:author.acceptance||[],
            after:[author.id,step.id],kind:'work',state:'queued',attempt:1,dynamic:true,queuedAt:Date.now()}));
          const check={id:first+repairs.length,agent:step.agent,title:'复核修订 · '+authors.map(item=>item.title).join('、'),
            task:step.task,after:inputs.map(input=>repairs[authors.indexOf(input)]?.id??input.id),kind:'review',state:'queued',
            attempt:1,recheck:true,dynamic:true,queuedAt:Date.now()};
          // Future readers of the original result wait for the corrected version.
          for(const reader of job.steps){
            if(reader.state==='queued'&&reader.after.includes(step.id))reader.after.push(...repairs.map(item=>item.id),check.id);
          }
          job.steps.push(...repairs,check);
        }
      }
    }catch(error){
      if(!signal.aborted&&step.waitingFor){step.state='waiting';step.error=error.message;}
      else if(signal.aborted||!recoverStep(job,step,error)){
        step.state=signal.aborted?'interrupted':'failed';
        step.error=signal.aborted?'协作已停止。':error.message;
      }
    }finally{
      step.finishedAt=Date.now();
      if(!program&&reserved.get(agent)===step)reserved.delete(agent);
      if(alive())save(job);
    }
  }
  function finalize(entry,state,error){
    const {job}=entry;
    if(!active.delete(job.id))return;
    clearTimeout(entry.deadline);
    try{
      if(alive()){
        if(error)job.error=error;
        save(job,state);
        report(job);
      }
    }finally{entry.resolve(job);}
  }
  function wake(){
    if(wakePending)return;
    wakePending=true;
    queueMicrotask(()=>{
      wakePending=false;
      for(const entry of [...active.values()].sort((a,b)=>(b.job.priority||0)-(a.job.priority||0)||a.job.id-b.job.id)){
        const {job,controller}=entry;
        if(entry.planning)continue;
        if(controller.signal.aborted){
          if(!entry.running)finalize(entry,'interrupted',controller.signal.reason?.message||'协作已停止。');
          continue;
        }
        const ready=job.steps.filter(step=>step.state==='queued'&&priorResults(job,step).every(parent=>parent&&finished.has(parent.state))&&
          !completionError?.(job,step.after));
        if(ready.length&&job.handoffWait){delete job.handoffWait;delete job.error;save(job,'running');}
        let changed=false;
        for(const step of ready){
          if(step.retryAt>Date.now()){
            const delay=Math.max(50,step.retryAt-Date.now());
            if(!retryTimer)retryTimer=setTimeout(()=>{retryTimer=null;wake();},delay).unref();
            continue;
          }
          if((job.roundsUsed||0)>=(job.roundBudget||10)){
            if(!entry.running){
              job.roundLimitReached=true;
              finalize(entry,'interrupted','已达到本轮执行上限。请确认后点继续，开启下一轮。');
            }
            break;
          }
          if(!step.readyAt){step.readyAt=Date.now();changed=true;}
          const program=step.kind==='program';
          if(program?programs>=2:workers>=4||reserved.has(step.agent)||isBusy(step.agent))continue;
          entry.running++;
          job.roundsUsed=(job.roundsUsed||0)+1;
          if(program)programs++;else workers++;
          const local=new AbortController();
          entry.controls.set(step,local);
          perform(job,step,AbortSignal.any([local.signal,controller.signal])).catch(error=>{
            entry.failure=error.message;
            controller.abort();
          }).finally(()=>{
            entry.controls.delete(step);
            entry.running--;
            if(program)programs--;else workers--;
            if(entry.failure&&!entry.running)finalize(entry,'failed',entry.failure);
            wake();
          });
        }
        if(changed&&alive())save(job);
        if(!ready.length&&!entry.running){
          const complete=job.steps.every(step=>finished.has(step.state));
          const waiting=completionError?.(job);
          if(waiting){
            if(job.error!==waiting||job.state!=='waiting'){
              job.error=waiting;
              job.handoffWait=true;
              save(job,'waiting');
              report(job);
            }
            continue;
          }
          if(job.handoffWait){delete job.error;delete job.handoffWait;}
          if(complete&&job.automation&&!job.steps.some(step=>step.evidence?.some(check=>check.passed))){
            const last=job.steps.findLast(step=>step.kind!=='review');
            if(last){
              last.state='failed';
              last.error='缺少可核验证据。';
              last.instructions=[...(last.instructions||[]),'请发布可下载的交付文件或给出可查验的操作结果。'];
            }
            finalize(entry,'failed','已保存产出，但当前任务缺少可核验的完成证据。');
          }else finalize(entry,job.steps.some(step=>step.state==='waiting')?'waiting':complete?'done':'failed');
        }
      }
    });
  }
  async function prepare(entry){
    const {job,controller}=entry;
    try{
      save(job,'planning');
      let generation;
      do{
        generation=job.revision||0;
        job.steps=await plan(job,roster(job.project,job),controller.signal);
        controller.signal.throwIfAborted();
      }while(generation!==(job.revision||0));
      controller.signal.throwIfAborted();
      job.plan=job.steps.map(({agent,title,task,after,kind,program,acceptance})=>({agent,title,task,after:[...after],kind,program,acceptance}));
      for(const step of job.steps)step.queuedAt=Date.now();
      save(job,'running');
    }catch(error){
      finalize(entry,controller.signal.aborted?'interrupted':'failed',controller.signal.aborted?controller.signal.reason?.message||'协作已停止。':error.message);
    }finally{
      entry.planning=false;
      wake();
    }
  }
  function launch(job){
    if(active.has(job.id))throw Error('这个协作任务正在运行。');
    const control=new AbortController();
    const entry={job,controller:control,controls:new Map(),planning:!job.steps.length,running:0,resolve:null};
    const limit=job.automation?job.automation.deadline-Date.now():job.routing?.minutes?job.routing.minutes*60000:null;
    if(limit!==null)entry.deadline=setTimeout(()=>control.abort(Error('已达到本轮协作时限，可继续未完成的步骤。')),Math.max(1,limit)).unref();
    const done=new Promise(resolve=>{entry.resolve=resolve;});
    active.set(job.id,entry);
    control.signal.addEventListener('abort',wake,{once:true});
    if(entry.planning)prepare(entry);
    else{save(job,'running');wake();}
    return done;
  }
  function changeJob(record,{instruction,steps,agent,expectedRevision,permissionOrigin}){
    const entry=active.get(record.id),job=entry?.job||record;
    if(entry?.controller.signal.aborted)throw Error('协作正在停止，请稍后再修改。');
    if(expectedRevision!==undefined&&(job.revision||0)!==expectedRevision)throw Error('任务要求已被更新，请基于最新版本重试。');
    if(typeof instruction!=='string'||!instruction.trim()||instruction.length>4000)throw Error('请提供 1 至 4000 字的修改要求。');
    if((job.revisions?.length||0)>=100)throw Error('同一协作最多可记录一百次变更，请新建后续协作。');
    const recordChange=(affected,retained)=>{
      if(permissionOrigin&&permissionOrigin.id!=='steward')job.permissionOrigin=permissionOrigin;
      job.revision=(job.revision||0)+1;
      const change={revision:job.revision,instruction:instruction.trim(),affected,retained,at:Date.now(),agent};
      (job.revisions??=[]).push(change);
      return change;
    };
    if(!job.steps.length){
      if(agent||steps?.length)throw Error('正在规划，尚无可交接的步骤。');
      if(job.prepared)throw Error('模板正在载入，请在步骤就绪后修改。');
      const change=recordChange([],[]);
      job.goal+='\n更新要求：'+instruction.trim();
      save(job);
      if(!entry)launch(job);
      return change;
    }
    if(!Array.isArray(steps)||!steps.length||steps.some(id=>!job.steps.some(step=>step.id===id&&!step.dynamic)))throw Error('请指定一个或多个原始步骤。');
    if(agent){
      if(steps.length!==1||!roster(job.project,job).some(bot=>bot.id===agent))throw Error('请选择项目内可用的接手 Bot。');
      const target=job.steps.find(step=>step.id===steps[0]);
      if(target.agent===agent)throw Error('该步骤已由这位 Bot 负责。');
      if(job.steps.some(reviewer=>reviewer.kind==='review'&&reviewer.after.some(id=>
        (reviewer.id===target.id||id===target.id)&&(reviewer.id===target.id?agent:reviewer.agent)===(id===target.id?agent:job.steps.find(s=>s.id===id)?.agent)))){
        throw Error('交接后复核者必须与作者不同。');
      }
    }
    const impacted=new Set(steps);
    let count;
    do{
      count=impacted.size;
      for(const step of job.steps)if(step.after.some(id=>impacted.has(id)))impacted.add(step.id);
    }while(count!==impacted.size);
    // Drop generated repairs only when their original review will itself run again.
    const discarded=new Set(job.steps.filter(step=>step.dynamic&&impacted.has(step.id)).map(step=>step.id));
    const affected=job.steps.filter(step=>impacted.has(step.id)&&!discarded.has(step.id)).map(step=>step.id);
    const change=recordChange(affected,job.steps.filter(step=>!impacted.has(step.id)).map(step=>step.id));
    for(const step of job.steps)if(impacted.has(step.id))entry?.controls.get(step)?.abort();
    job.steps=job.steps.filter(step=>!discarded.has(step.id)).map(step=>{
      if(!impacted.has(step.id))return step;
      const after=step.after.filter(id=>!discarded.has(id));
      const handoff=step.message||step.artifact?{from:step.agent,message:step.message,artifact:step.artifact,files:step.files,
        attempt:step.attempt,commit:step.gitCommit,base:step.base,folder:step.folder,detail:step.error,at:change.at}:step.handoff;
      const next={id:step.id,agent:agent&&steps.includes(step.id)?agent:step.agent,title:step.title,task:step.task,
        kind:step.kind,program:step.program,after,acceptance:step.acceptance||[],state:'queued',attempt:(step.attempt||1)+1,queuedAt:Date.now(),handoff,
        instructions:[...(step.instructions||[]),instruction.trim()]};
      return next;
    });
    if(!agent){job.originalGoal??=job.goal;job.goal+='\n更新要求：'+instruction.trim();}
    if(job.plan)for(const step of job.steps.filter(s=>affected.includes(s.id))){
      const original=job.plan[step.id-1];
      if(original){original.agent=step.agent;original.task=step.task+'\n'+step.instructions.join('\n');}
    }
    delete job.error;
    save(job);
    if(entry)wake();else launch(job);
    return change;
  }
  return {
    launch,wake,changeJob,isActive:id=>active.has(id),
    answer(job,text){
      if(active.has(job.id))throw Error('任务仍在执行。');
      for(const step of job.steps.filter(item=>item.state==='waiting')){
        const question=step.waitingFor;
        remember(step);
        clearAttempt(step);
        step.attempt=(step.attempt||1)+1;
        step.state='queued';
        step.queuedAt=Date.now();
        step.instructions=[...(step.instructions||[]),'缺少的条件：'+question+'\n用户补充：'+text];
      }
      delete job.error;
      return launch(job);
    },
    status:id=>active.get(id)?.job,
    count:()=>active.size,
    prioritize(job,priority){
      const latest=active.get(job.id)?.job||job;
      latest.priority=priority;
      save(latest);wake();
    },
    stopJob(id){active.get(id)?.controller.abort();},
    stop(thread){
      for(const {job,controller} of active.values())if(!thread||job.thread===thread)controller.abort();
    },
    resume(job,fromStep){
      if(active.has(job.id))throw Error('这个协作任务正在运行。');
      if(fromStep&&!job.steps.some(step=>step.id===fromStep))throw Error('找不到指定步骤。');
      if(!fromStep&&job.state==='done')throw Error('这个协作任务已经完成。');
      if(job.roundLimitReached){
        job.roundBudget=(job.roundsUsed||0)+10;
        delete job.roundLimitReached;
      }
      const redo=new Set(fromStep?[fromStep]:job.steps.filter(step=>['failed','interrupted','running'].includes(step.state)).map(step=>step.id));
      let previous=-1;
      while(previous!==redo.size){
        previous=redo.size;
        for(const step of job.steps)if(step.after.some(id=>redo.has(id)))redo.add(step.id);
      }
      // Regenerate automatic revision steps when their initial review is deliberately rerun.
      const discarded=new Set(job.steps.filter(step=>step.dynamic&&redo.has(step.id)&&step.id!==fromStep&&step.after.some(id=>redo.has(id)&&job.steps.find(item=>item.id===id)?.kind==='review'&&!job.steps.find(item=>item.id===id)?.dynamic)).map(step=>step.id));
      for(const step of job.steps)if(step.dynamic&&step.after.some(id=>discarded.has(id)))discarded.add(step.id);
      job.steps=job.steps.filter(step=>!discarded.has(step.id));
      for(const step of job.steps){
        step.after=step.after.filter(id=>!discarded.has(id));
        if(!redo.has(step.id))continue;
        const recover=!fromStep&&['running','interrupted'].includes(step.state)&&step.message;
        if(step.state!=='queued'&&!recover)step.attempt=(step.attempt||1)+1;
        if(job.automation&&step.waitingFor&&recover){step.state='waiting';continue;}
        if(job.automation&&step.message)remember(step);
        const oldPrevious=step.previousMessage;
        clearAttempt(step);
        if(recover)step.previousMessage=recover;
        else if(!fromStep&&oldPrevious)step.previousMessage=oldPrevious;
        step.state='queued';
        step.queuedAt=Date.now();
      }
      delete job.error;
      return launch(job);
    }
  };
}
