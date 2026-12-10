import {goalFileButton} from './goal-result.js';
const activeStates=new Set(['planning','running','queued','executing','in_progress','retry_wait','finalize_pending','waiting_children','verifying','coordinating']);
const attentionStates=new Set(['failed','interrupted','pending','uncertain','waiting','partial','paused','pending_check','pending_followup','pending_review','blocked','waiting_input','waiting_approval']);
const labels={planning:'规划中',running:'执行中',queued:'排队中',executing:'正在提交',done:'已完成',failed:'失败',
  interrupted:'已中断',pending:'待确认',uncertain:'待核对',confirmed:'已核对',retry:'已允许重试',rejected:'未执行',skipped:'已跳过',
  waiting:'等待补充',partial:'部分交付',paused:'已暂停',assigned:'已分派',in_progress:'执行中',
  pending_check:'待查',pending_followup:'待补查',pending_review:'待审',blocked:'受阻',cancelled:'已取消',
  retry_wait:'等待自动续跑',finalize_pending:'等待结果补录',waiting_input:'等待资料或核对',waiting_approval:'等待批准',
  waiting_children:'等待子任务结果',verifying:'验收中',coordinating:'协调器接管中',
  handoff_pending:'等大总管回执',handoff_active:'已接收并启动',handoff_overdue:'回执超时',handoff_wait:'等待阶段对账',transfer:'等待接手核对'};
export {labels as taskLabels};
attentionStates.add('handoff_pending');attentionStates.add('handoff_overdue');attentionStates.add('handoff_wait');activeStates.add('handoff_active');activeStates.add('transfer');
const priorities={'-1':'低','0':'普通','1':'高'};
const stageLabels={collect:'收集',review:'审查',followup:'补查',deliver:'交付',request_root:'主任务与最终验收'};
const retryStatus={collect:'pending_check',review:'pending_review',followup:'pending_followup',deliver:'pending'};
const transferLabels={offered:'待核对',accepted:'已确认接手',rejected:'未接手',expired:'确认超时',superseded:'已失效'};
const effectLabels={file:'文件',command:'命令',external:'外部操作'};
export const cacheScenarioLabels={start:'首次构建',same_model:'同模型续跑',switched:'后端或模型变更',handoff:'任务交接'};
const prefixLabels={tools:'工具定义',role:'角色与执行规则',bot_memory:'Bot 记忆',project_memory:'项目记忆',group_rules:'群聊规则',
  discussion:'群聊召回',history:'近期对话',task:'本轮目标',checkpoint:'任务检查点',materials:'本轮材料',runtime_tail:'运行补充',images:'图片输入'};
export function inputCacheLabel(usage){
  if(!usage.cache_reports)return '服务商未上报缓存用量';
  const share=usage.cache_input?Math.round(1000*usage.cached/usage.cache_input)/10:0;
  return '缓存输入 '+usage.cached.toLocaleString()+' / '+usage.cache_input.toLocaleString()+' Token（'+share+'%）';
}
const localTime=value=>new Date(value).toLocaleString();
const triggerText=value=>value==='now'?'立即':value?.startsWith('when:')?value.slice(5):localTime(value);
const duration=ms=>ms>=60_000?(ms/60_000).toFixed(1)+' 分钟':(ms/1000).toFixed(1)+' 秒';

function timingText(timing,start,ready){
  if(!timing&&!(start&&ready))return '';
  const total=timing?.ended&&timing.started?timing.ended-timing.started:0;
  return [
    start&&ready?'就绪后排队 '+duration(Math.max(0,start-ready)):'',
    timing?.firstOutput?'首段输出 '+duration(timing.firstOutput-timing.started):'',
    timing?.toolCalls?timing.toolCalls+' 次工具，累计等待 '+duration(timing.toolMs):'',
    total?'其余执行 '+duration(Math.max(0,total-(timing?.toolMs||0))):''
  ].filter(Boolean).join(' · ');
}

export function installTaskCenter({change,openMessage}){
  const $=id=>document.getElementById(id);
  const dialog=$('task-center-dialog'),project=$('tasks-project'),kind=$('tasks-kind'),state=$('tasks-state');
  const status=$('tasks-status'),results=$('tasks-results'),create=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
  const form=$('new-task-form'),fields=form.elements;
  const memberInput=fields.namedItem('assignee_id'),formProject=fields.namedItem('project_id'),triggerMode=fields.namedItem('trigger_mode');
  const resume=$('tasks-resume-dispatch'),flowMode=fields.namedItem('flow_mode');
  let timer,data,creation,revision=0,rendered='';

  function refreshTaskForm(){
    const previous=formProject.value;
    const signature=data.projects.map(item=>item.id+':'+item.name).join('|');
    if(formProject.dataset.signature!==signature){
      formProject.dataset.signature=signature;
      formProject.replaceChildren(...data.projects.map(item=>new Option(item.name,item.id)));
      if([...formProject.options].some(option=>option.value===previous))formProject.value=previous;
    }
    const assignee=memberInput.value;
    const members=data.members.filter(item=>item.id==='steward'||String(item.project)===formProject.value);
    const names=JSON.stringify(members);
    if(memberInput.dataset.signature===names)return;
    memberInput.dataset.signature=names;
    memberInput.replaceChildren(new Option('选择负责人',''),...members.map(item=>new Option(item.name,item.id)));
    if(members.some(item=>item.id===assignee))memberInput.value=assignee;
  }
  function updateTriggerFields(){
    fields.namedItem('status').closest('label').hidden=flowMode.value==='review';
    for(const [name,mode] of [['scheduled_at','scheduled'],['condition','condition']]){
      const input=fields.namedItem(name);
      input.required=triggerMode.value===mode;
      input.closest('label').hidden=!input.required;
    }
  }
  triggerMode.onchange=flowMode.onchange=updateTriggerFields;
  formProject.onchange=refreshTaskForm;
  form.onsubmit=async event=>{
    event.preventDefault();
    const submit=event.submitter;
    submit.disabled=true;
    try{
      const values=Object.fromEntries(new FormData(form));
      const trigger=values.trigger_mode==='scheduled'?new Date(values.scheduled_at).toISOString():
        values.trigger_mode==='condition'?'when:'+values.condition:'now';
      const task={project_id:Number(values.project_id),assignee_id:values.assignee_id,
        title:values.title,description:values.description,status:values.status,trigger,review_flow:values.flow_mode==='review'};
      const signature=JSON.stringify(task);
      if(creation?.signature!==signature)creation={signature,id:crypto.randomUUID()};
      await change('/assigned-tasks','POST',{...task,request_id:creation.id});
      creation=null;form.reset();updateTriggerFields();$('new-task-card').open=false;
      kind.value='assigned';rendered='';await load();
    }catch(error){status.textContent=error.message;}
    finally{submit.disabled=false;}
  };
  resume.onclick=async()=>{
    try{await change('/assigned-tasks','PUT',{automation_paused:false});await load();}
    catch(error){status.textContent=error.message;}
  };

  async function load(){
    const next=++revision;
    try{
      const response=await change('/task-center','GET');
      const value=await response.json();
      if(next!==revision||!dialog.open)return;
      data=value;
      resume.hidden=!value.taskBoardPaused;
      refreshTaskForm();
      const selection=project.value,signature=value.projects.map(item=>item.id+':'+item.name).join('|');
      if(project.dataset.signature!==signature||!project.options.length){
        project.dataset.signature=signature;
        project.replaceChildren(new Option('全部项目','all'),...value.projects.map(item=>new Option(item.name,item.id)));
        if([...project.options].some(option=>option.value===selection))project.value=selection;
      }
      if(results.contains(document.activeElement)&&document.activeElement.matches('textarea, input, select'))return;
      render();
    }catch(error){if(dialog.open)status.textContent=error.message;}
  }

  function button(label,action){
    const control=create('button',label);
    control.type='button';
    control.onclick=async()=>{
      control.disabled=true;
      status.textContent='';
      try{await action();}catch(error){status.textContent=error.message;}
      finally{control.disabled=false;}
    };
    return control;
  }

  function source(thread,message,label='打开对话'){
    return button(label,()=>{dialog.close();openMessage(thread,message||0);});
  }

  function render(force=false){
    if(!data)return;
    const projectName=new Map(data.projects.map(item=>[item.id,item.name])),member=new Map(data.members.map(item=>[item.id,item.name]));
    const goalByJob=new Map((data.goals||[]).map(goal=>[goal.job,goal]));
    const entries=[
      ...data.jobs.map(item=>{
        const goal=goalByJob.get(item.id);
        return {...item,type:goal?'goal':'job',title:goal?.title||item.goal,time:item.createdAt,message:item.turn,goalRun:goal,state:item.handoffWait&&item.state==='waiting'?'handoff_wait':goal?.state||item.state};
      }),
      ...data.replies.map(item=>({...item,type:'reply',message:item.id,timing:{
        started:item.started,firstOutput:item.first_output,ended:item.ended,toolMs:item.tool_ms,toolCalls:item.tool_calls}})),
      ...data.routines.map(item=>({...item,type:'routine',id:item.routine+'@'+item.slot,time:item.slot.slice(0,10)})),
      ...data.approvals.map(item=>({...item,type:'approval',state:'pending',title:item.target,message:item.id,agent:item.agent_id})),
      ...data.receipts.map(item=>({...item,type:'receipt',title:item.application+' · '+item.operation,time:item.updated})),
      ...(data.assignedTasks||[]).map(item=>({...item,type:'assigned',project:item.project_id,thread:item.thread_id,
        agent:item.assignee_id,state:item.dispatch?.approval_id?'waiting_approval':item.dispatch?.state==='transfer'?'transfer':
          item.flow_stage==='request_root'&&item.status==='in_progress'?'verifying':item.status,time:item.updated_at})),
      ...(data.handoffs||[]).map(item=>({...item,type:'handoff',title:item.phase,agent:item.sender,
        message:item.receipt_message||item.source_message,time:new Date(item.created).toISOString(),
        state:item.closed?'done':item.accepted?'handoff_active':item.reminder_message?'handoff_overdue':'handoff_pending'}))
    ];
    const relevant=entries.filter(item=>(project.value==='all'||String(item.project)===project.value)&&
      (kind.value==='all'||item.type===kind.value));
    const pending=relevant.filter(item=>attentionStates.has(item.state)).length;
    const running=relevant.filter(item=>activeStates.has(item.state)).length;
    const rows=relevant.filter(item=>state.value==='all'||(state.value==='attention'?attentionStates:activeStates).has(item.state))
      .sort((a,b)=>level(b.state)-level(a.state)||(b.priority||0)-(a.priority||0)||String(b.time||'').localeCompare(String(a.time||'')));
    $('tasks-status').textContent=running+' 项执行中或排队 · '+pending+' 项需要处理';
    const signature=JSON.stringify(rows);
    if(!force&&rendered===signature)return;
    rendered=signature;
    const expanded=new Set([...results.querySelectorAll('details[open]')].map(row=>row.dataset.key));
    results.replaceChildren(...rows.map(item=>{
      const row=create('details',''),content=create('div',''),actions=create('div','');
      row.className='task-item';row.dataset.key=item.type+':'+item.id;row.open=expanded.has(row.dataset.key);
      actions.className='actions';
      const prefix={goal:'目标',job:'协作',assigned:'任务卡',handoff:'交接'}[item.type];
      const stage=item.flow_stage?' · '+stageLabels[item.flow_stage]:'';
      const title=prefix?prefix+' #'+(item.goalRun?.id??item.id)+stage+' · '+item.title:item.title;
      row.append(create('summary',title.slice(0,190)+' · '+(labels[item.state]||item.state)),content);
      content.append(create('small',[projectName.get(item.project),member.get(item.agent),item.time?item.time.replace('T',' ').slice(0,16):'']
        .filter(Boolean).join(' · ')));
      if(item.error||item.detail)content.append(create('p',item.error||item.detail));
      if(item.thread)actions.append(source(item.thread,item.message,item.goalRun?'打开任务群聊':undefined));
      const changeJob=async payload=>{
        await change('/project-work/jobs/'+item.id,'POST',payload,item.thread);
        rendered='';await load();
      };
      const inspect=message=>{
        const result=create('div','');
        return [button('查看诊断',async()=>{
          if(result.hasChildNodes()){result.replaceChildren();return;}
          const path='/task-center/diagnostics/'+message+'?project='+item.project;
          const data=await (await change(path,'GET',null,item.thread)).json();
          result.append(create('small',timingText({started:data.run.started,firstOutput:data.run.first_output,
            ended:data.run.ended,toolCalls:data.run.tool_calls,toolMs:data.run.tool_ms})||'正在等待输出'));
          for(const call of data.calls){
            const end=call.ended??Date.now(),dispatched=call.dispatched;
            const wait=dispatched?' · 确认或准备 '+duration(dispatched-call.started)+' · 执行 '+duration(end-dispatched):' · '+duration(end-call.started);
            const delivery=call.delivery;
            const fields=delivery?.structured?[
              '上游字段 '+(delivery.observed.join('、')||'未知'),
              '已交付字段 '+(delivery.forwarded.join('、')||'未知'),
              delivery.truncated?'结果过长，工作台截取了前段':'',
              delivery.restrictedView?'请求使用了精简视图':''
            ].filter(Boolean).join(' · '):'';
            result.append(create('p',call.label+wait+' · '+(call.outcome||'进行中')),
              ...(fields?[create('small',fields)]:[]));
          }
        }),result];
      };
      if(item.type==='job'||item.type==='goal'){
        const goal=item.goalRun;
        if(goal){
          actions.append(source(goal.sourceThread,goal.deliveryMessage||goal.sourceMessage,'打开原对话'));
          if(goal.assumptions.length)content.append(create('p','运行假设 · '+goal.assumptions.join(' · ')));
          content.append(create('small','已完成 '+goal.counts.done+'/'+goal.counts.total+' 步 · '+goal.counts.verified+' 项已核验'));
          for(const file of goal.files)actions.append(goalFileButton(goal,file,change,item.thread,message=>{status.textContent=message;}));
          for(const blocker of goal.blockers)content.append(create('p',blocker.title+' · '+blocker.question));
          if(goal.blockers.length&&['waiting','paused'].includes(goal.state)){
            const answer=create('textarea','');answer.placeholder='补充资料或回答';
            content.append(answer,button('回复并继续',async()=>{
              await change('/goals/'+goal.id,'POST',{action:'answer',text:answer.value},item.thread);
              rendered='';await load();
            }));
          }
        }
        const priority=create('select','');
        priority.setAttribute('aria-label','协作优先级');
        priority.replaceChildren(...[0,1,-1].map(value=>new Option(priorities[value],value,false,value===(item.priority||0))));
        if(activeStates.has(item.state)){
          priority.onchange=()=>changeJob({action:'priority',priority:Number(priority.value)}).catch(error=>{status.textContent=error.message;});
          actions.append(priority,button('停止',()=>changeJob({action:'stop'})));
        }
        if(['failed','interrupted','partial','paused'].includes(item.state)&&!goal?.blockers.length)actions.append(button('继续',()=>changeJob({action:'resume'})));
        if(item.routing)content.append(create('small',({quick:'快速',balanced:'均衡',deep:'深入'})[item.routing.mode]+
          (item.routing.size?' · '+item.routing.size+' 位 Bot':'')+(item.routing.minutes?' · '+item.routing.minutes+' 分钟':'')+' · 第 '+((item.revision||0)+1)+' 版'));
        const update=create('details',''),text=create('textarea',''),choices=create('select','');
        text.placeholder='输入新要求';text.maxLength=4000;
        choices.multiple=true;choices.setAttribute('aria-label','直接受影响的步骤');
        choices.append(...item.steps.filter(step=>!step.dynamic).map(step=>new Option(step.id+' · '+step.title,step.id)));
        update.append(create('summary','改需求'),text);
        if(choices.length)update.append(create('small','可选择直接受影响的步骤。留空由大总管判断。'),choices);
        update.append(button('提交变更',async()=>{
          const steps=[...choices.selectedOptions].map(o=>Number(o.value));
          await changeJob({action:'revise',instruction:text.value,steps:steps.length?steps:undefined,expectedRevision:item.revision||0});
        }));
        for(const revision of item.revisions||[])update.append(create('small','保留 '+revision.retained.length+' 步 · 重算 '+revision.affected.length+' 步 · '+revision.instruction));
        content.append(update);
        const steps=create('ol','');
        for(const step of item.steps){
          const part=create('li',step.title+' · '+(member.get(step.agent)||step.agent)+' · '+(labels[step.state]||step.state));
          const timing=timingText(step.timing,step.startedAt,step.readyAt);
          if(timing||step.error)part.append(create('small',[timing,step.error].filter(Boolean).join(' · ')));
          if(step.kind==='program')part.append(create('small','本机后台程序'));
          if(step.retryNote)part.append(create('small',step.retryNote));
          for(const evidence of step.evidence||[])part.append(create('p',(evidence.passed?'已核验 · ':'待处理 · ')+evidence.detail));
          if(step.handoff)part.append(create('small','接手自 '+(member.get(step.handoff.from)||step.handoff.from)+(step.handoff.artifact?' · 成果 #'+step.handoff.artifact:'')));
          if(step.timing&&step.message)part.append(...inspect(step.message));
          if(!step.dynamic&&step.state!=='done'){
            const bot=create('select','');bot.setAttribute('aria-label','接手 Bot');
            bot.append(new Option('选择接手 Bot',''),...data.members.filter(a=>(a.project===item.project||a.id==='steward')&&a.id!==step.agent).map(a=>new Option(a.name,a.id)));
            part.append(bot,button('交接',async()=>{
              if(!bot.value)throw Error('请选择接手 Bot。');
              await changeJob({action:'reassign',step:step.id,agent:bot.value,expectedRevision:item.revision||0});
            }));
          }
          steps.append(part);
        }
        content.append(steps);
      }
      if(item.type==='assigned'){
        if(item.request_root)content.append(create('p','持续托管主卡 #'+item.request_root+(item.parent_task?' · 上级卡 #'+item.parent_task:'')+' · 任务授权 '+item.execution_mode));
        if(item.supervision_count)content.append(create('small','协调器已接管 '+item.supervision_count+' 次 · 原负责人 '+(member.get(item.original_assignee)||item.original_assignee)));
        if(item.verified_at)content.append(create('small','成果已核验 · '+localTime(item.verified_at)));
        let proof;try{proof=JSON.parse(item.evidence_json||'[]');}catch{proof=[];}
        if(proof.length){
          const evidence=create('details','');evidence.append(create('summary','验收证据'));
          for(const value of proof)evidence.append(create('p',value.type==='file'?value.path+' · '+value.bytes+' 字节':value.type==='message'?'成果消息 #'+value.id:'外部回执 #'+value.id));
          content.append(evidence);
        }
        content.append(create('p',item.description));
        content.append(create('small','任务卡 #'+item.id+(item.flow_stage?' · 流程 #'+item.flow_root+' · '+stageLabels[item.flow_stage]:'')));
        content.append(create('small','启动条件 · '+triggerText(item.trigger)));
        if(item.dispatch?.reason)content.append(create('p',item.dispatch.reason));
        const coordination=item.coordination,transfer=coordination?.transfer;
        if(transfer){
          const from=member.get(transfer.from_bot_id)||transfer.from_bot_id,to=member.get(transfer.to_bot_id)||transfer.to_bot_id;
          const detail=[transferLabels[transfer.state]||transfer.state,from+' → '+to,
            transfer.state==='offered'?'截止 '+localTime(transfer.expires):transfer.decision_note].filter(Boolean).join(' · ');
          content.append(create('p','接手 #'+transfer.id+' · '+detail));
          if(transfer.review_message)actions.append(source(transfer.dialogue_id,transfer.review_message,'查看接手私聊'));
        }
        if(coordination?.warning)content.append(create('p','协调巡检 · '+coordination.warning));
        if(coordination?.effect_count){
          const effects=create('details',''),rows=coordination.recent_effects;
          effects.append(create('summary','动作记录 · 共 '+coordination.effect_count+' 条'+
            (coordination.effect_count>rows.length?'，显示最近 '+rows.length+' 条':'')));
          for(const effect of rows){
            effects.append(create('p',[effectLabels[effect.kind],effect.target,labels[effect.state]||effect.state,
              member.get(effect.actor_id)||effect.actor_id,effect.reference].filter(Boolean).join(' · ')));
          }
          content.append(effects);
        }
        const prefix=item.prefix_state;
        if(prefix){
          const diagnostics=create('details','');
          diagnostics.append(create('summary','模型上下文 · '+(cacheScenarioLabels[prefix.scenario]||prefix.scenario)),
            create('p',prefix.backend+' · '+prefix.model+' · '+localTime(prefix.built_at)),
            create('p','本地前缀匹配 '+prefix.common_sections+' 段，'+prefix.common_bytes.toLocaleString()+' 字节'+
              (prefix.rebuild_from?' · 首个待重建段 '+(prefixLabels[prefix.rebuild_from]||prefix.rebuild_from):' · 各段均匹配')),
            create('p',inputCacheLabel(prefix)));
          content.append(diagnostics);
        }
        if(item.dispatch?.state==='paused')actions.append(button('恢复任务派发',()=>resume.onclick()));
        if(item.handoff_id)content.append(create('small','交接 #'+item.handoff_id+' · 第 '+item.item_no+' 项'));
        if(item.progress)content.append(create('p','进展 · '+item.progress));
        if(item.last_error)content.append(create('p','恢复说明 · '+item.last_error));
        if(item.retry_at)content.append(create('small','下次续跑 · '+localTime(item.retry_at)+' · 已安排 '+item.retry_count+' 次重试'));
        if(item.heartbeat_at)content.append(create('small','最近执行心跳 · '+localTime(item.heartbeat_at)+' · 第 '+item.attempt+' 轮'));
        let checkpoint;try{checkpoint=JSON.parse(item.checkpoint_json||'{}');}catch{checkpoint={};}
        if(checkpoint.completed?.length||checkpoint.remaining?.length)content.append(create('p','断点进度 · 已完成 '+(checkpoint.completed?.length||0)+' 项，剩余 '+(checkpoint.remaining?.length||0)+' 项'));
        if(checkpoint.next_action)content.append(create('p','下一步 · '+checkpoint.next_action));
        for(const [name,value] of Object.entries(checkpoint.references||{})){
          const label=name==='export_task_id'?'外部导出编号':name==='next_owner'?'下一位接手人':name;
          content.append(create('small',label+' · '+value));
        }
        if(checkpoint.evidence?.length){const evidence=create('details','');evidence.append(create('summary','已保存的证据'));for(const value of checkpoint.evidence)evidence.append(create('p',value));content.append(evidence);}
        if(item.result)content.append(create('p',(item.review_outcome==='passed'?'审查通过':item.review_outcome==='needs_followup'?'审查需补查':'处理结果')+' · '+item.result));
        if(item.reminded_at)content.append(create('small','已巡检提醒 · '+localTime(item.reminded_at)));
        if(!['done','cancelled'].includes(item.status)){
          const editor=create('details',''),statusInput=create('select',''),note=create('textarea','');
          statusInput.setAttribute('aria-label','任务状态');
          for(const value of [...new Set([item.status,'assigned','pending_check','pending_followup','pending_review','in_progress','blocked','waiting_input','waiting_approval','done','cancelled'])]){
            statusInput.append(new Option(labels[value],value,false,value===item.status));
          }
          note.placeholder='记录进展、处理结果或取消原因';note.maxLength=2000;
          const update=async (next,payload)=>{
            await change('/assigned-tasks/'+item.id,'PUT',{status:next,...payload},item.thread);
            rendered='';await load();
          };
          const decision=create('select',''),missing=create('textarea',''),proof=create('textarea','');
          proof.placeholder='验收证据 JSON，例如 [{"type":"file","path":"成果绝对路径"}]';proof.maxLength=20000;
          decision.setAttribute('aria-label','审查结论');
          decision.append(new Option('选择审查结论',''),new Option('审查通过','passed'),new Option('需要补查','needs_followup'));
          missing.placeholder='写清需要补查的资料或问题';missing.maxLength=3000;
          const updateReview=()=>{
            decision.hidden=!['review','request_root'].includes(item.flow_stage)||statusInput.value!=='done';
            missing.hidden=decision.hidden||decision.value!=='needs_followup';
            proof.hidden=item.flow_stage!=='request_root'||decision.hidden||decision.value!=='passed';
          };
          statusInput.onchange=decision.onchange=updateReview;updateReview();
          editor.append(create('summary','更新任务卡'),statusInput,decision,note,missing,proof,button('保存',()=>{
            const next=statusInput.value,detail=note.value.trim();
            const payload=['done','cancelled'].includes(next)?{result:detail}:{progress:detail||undefined};
            if(['review','request_root'].includes(item.flow_stage)&&next==='done'){
              payload.review_outcome=decision.value;
              if(decision.value==='needs_followup')payload.followup_details=missing.value.trim();
              if(item.flow_stage==='request_root'&&decision.value==='passed')payload.evidence_json=proof.value.trim();
            }
            return update(next,payload);
          }));
          if(['blocked','waiting_input','waiting_approval','retry_wait'].includes(item.status))actions.append(button('从断点继续',()=>update(retryStatus[item.flow_stage]||'pending_check',{progress:'用户要求从已保存检查点继续。'})));
          if(!item.request_root&&!item.flow_root&&!item.handoff_id&&!item.run_message&&['assigned','pending','pending_check','pending_followup','pending_review'].includes(item.status)){
            actions.append(button('接上审查和交付',async()=>{
              await change('/assigned-tasks/'+item.id,'PUT',{add_review:true},item.thread);
              rendered='';await load();
            }));
          }
          if(!item.depends_on&&item.trigger?.startsWith('when:')&&item.eligible_at==null){
            editor.append(button('确认条件已满足',()=>update(item.status,{trigger_met:true,progress:note.value.trim()})));
          }
          content.append(editor);
        }
      }
      if(item.type==='handoff'){
        content.append(create('p','已处理 '+item.processed+' / '+item.expected+' 项 · '+item.cards.length+' 张任务卡'));
        if(item.accepted){
          content.append(create('small','已接收并启动 · '+localTime(item.accepted)));
          if(item.receipt_message)actions.append(source(item.thread,item.receipt_message,'查看启动回执'));
        }else content.append(create('small','回执期限 · '+localTime(item.ack_due)));
        if(!item.accepted&&item.ack_error){
          content.append(create('p','接收情况 · '+item.ack_error+' · 已尝试 '+item.ack_attempts+' 次'));
          if(item.ack_retry_at&&item.ack_attempts<3)content.append(create('small','下次接收 · '+localTime(item.ack_retry_at)));
          actions.append(button('重试接收交接',async()=>{await change('/task-handoffs/'+item.id,'PUT',{handoff:'retry'},item.thread);rendered='';await load();}));
        }
        if(item.reminder_message)actions.append(source(item.thread,item.reminder_message,'查看超时提醒'));
        if(item.missing.length)content.append(create('p','缺少清单项 '+item.missing.join('、')));
        const items=create('ol','');
        for(const card of item.cards){
          items.append(create('li','#'+card.id+' '+card.title+' · '+(member.get(card.assignee_id)||card.assignee_id)+' · '+(labels[card.status]||card.status)));
        }
        content.append(items);
        if(!item.closed)actions.append(button('对账并结束',async()=>{
          const {handoff}=await (await change('/task-handoffs/'+item.id,'POST',{},item.thread)).json();
          rendered='';await load();
          if(!handoff.matched)status.textContent='对账未通过 · '+handoff.processed+'/'+handoff.expected+' 项已处理';
        }));
      }
      if(item.type==='reply'){
        const timing=timingText(item.timing);
        if(timing)content.append(create('small',timing));
        if(item.timing.started)content.append(...inspect(item.message));
      }
      if(item.type==='receipt'){
        content.append(create('small','回执 #'+item.id));
        for(const [key,value] of Object.entries(item.evidence||{})){
          if(key==='url')continue;
          content.append(create('small',({id:'对象 ID',draft_id:'草稿 ID',message_id:'邮件 ID',spreadsheet_id:'表格 ID',range:'范围',
            commit:'提交',artifact_id:'成果 ID',reference:'核对记录',detail:'原因'})[key]+' '+value));
        }
        if(item.evidence?.url){
          const link=create('a','打开外部记录');
          link.href=item.evidence.url;link.target='_blank';link.rel='noopener noreferrer';actions.append(link);
        }
        if(item.state==='uncertain'){
          const resolve=async action=>{
            const label=action==='confirmed'?'已在外部应用查到结果。可记录对象 ID 或说明。':'已核实外部应用未完成该操作。可记录核对说明。';
            const reference=prompt(label,'');
            if(reference===null)return;
            await change('/task-center/receipts/'+item.id,'PUT',{action,reference},item.thread);
            rendered='';await load();
          };
          actions.append(button('已核实完成',()=>resolve('confirmed')),button('确认未执行，允许重试',()=>resolve('retry')));
        }
      }
      content.append(actions);
      return row;
    }));
    if(!rows.length)results.append(create('p','当前筛选下没有任务。'));
  }

  const level=value=>attentionStates.has(value)?2:activeStates.has(value)?1:0;
  for(const control of [project,kind,state])control.onchange=()=>render(true);
  results.addEventListener('focusout',()=>queueMicrotask(()=>{if(!results.contains(document.activeElement))render();}));
  $('task-center-open').onclick=()=>{
    status.textContent='正在加载…';
    dialog.showModal();
    load();timer=setInterval(load,2000);
  };
  $('task-center-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{clearInterval(timer);revision++;};
}
