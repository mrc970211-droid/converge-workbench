import path from 'node:path';
import {operationKey} from './task-features.mjs';
import {hasFullAccess,withExecutionMode} from './execution-policy.mjs';
import {managedStates,managedRecoveryKind,coordinationDelay,requestsIndependentReview,verifyTaskEvidence} from './managed-tasks.mjs';
import {redactText} from './tool-security.mjs';
import {recoveryKind,checkpointJson,retryDelays,taskLeaseMs,recoveryStates} from './task-recovery.mjs';
import {createTaskCoordination,reportedEffects} from './task-coordination.mjs';

export const pendingTaskStates=['pending_check','pending_followup','pending_review'];
export const taskStates=['assigned','pending',...pendingTaskStates,'in_progress',...recoveryStates,...managedStates,'done','blocked','cancelled'];
export const handoffAckMs=10*60_000;
export const taskStallMs=15*60_000;
const terminal=new Set(['done','cancelled']);
const managedWaiting=new Set([...pendingTaskStates,'assigned','pending']);
const readyStates=new Set([...managedWaiting,'retry_wait','finalize_pending','coordinating']);
const autoDeliveryComplete='工作台已自动核验实际成果。';
const iso=ms=>new Date(ms).toISOString();

function text(value,label,max){
  if(typeof value!=='string'||!value.trim()||value.length>max||value.includes('\0'))throw Error(label+'不能为空，且限 '+max+' 字。');
  return redactText(value.trim());
}
function triggerFor(value,now){
  const trigger=text(value,'启动条件',240);
  if(trigger==='now'||trigger==='立即')return {trigger:'now',at:now};
  if(trigger.startsWith('when:')){
    return {trigger:'when:'+text(trigger.slice(5),'启动条件',230),at:null};
  }
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(trigger)||!Number.isFinite(Date.parse(trigger))){
    throw Error('启动条件请用 now、带时区的 ISO 时间，或 when:具体条件。');
  }
  const at=Date.parse(trigger);
  return {trigger:iso(at),at};
}
const approvalReferences=value=>[...new Set([...String(value||'').matchAll(
  /(?:审批(?:单|回执)?|确认(?:卡|单)?|approval(?:_id)?)\s*[:：#`\s]*(\d+)/giu)].map(match=>Number(match[1])).filter(Number.isSafeInteger))];

export function createTaskBoard(store,{clock=Date.now}={}){
  const {db,audit}=store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_handoffs(
      id INTEGER PRIMARY KEY,
      request_key TEXT NOT NULL UNIQUE,
      project INTEGER NOT NULL REFERENCES projects(id),
      thread INTEGER NOT NULL,
      source_message INTEGER,
      job INTEGER,
      step INTEGER,
      phase TEXT NOT NULL,
      sender TEXT NOT NULL,
      expected INTEGER NOT NULL CHECK(expected>0),
      created INTEGER NOT NULL,
      ack_due INTEGER NOT NULL,
      request_message INTEGER,
      ack_attempted INTEGER,
      accepted INTEGER,
      receipt_message INTEGER,
      reminder_message INTEGER,
      closed INTEGER
    );
    CREATE INDEX IF NOT EXISTS task_handoffs_job ON task_handoffs(job);
  `);
  const handoffColumns=new Set(db.prepare('PRAGMA table_info(task_handoffs)').all().map(column=>column.name));
  for(const [name,definition] of Object.entries({ack_attempts:'INTEGER NOT NULL DEFAULT 0',ack_retry_at:'INTEGER',ack_error:"TEXT NOT NULL DEFAULT ''",ack_lease_until:'INTEGER'})){
    if(!handoffColumns.has(name))db.exec('ALTER TABLE task_handoffs ADD COLUMN '+name+' '+definition);
  }
  const columns=new Set(db.prepare('PRAGMA table_info(assigned_tasks)').all().map(column=>column.name));
  for(const [name,definition] of Object.entries({
    trigger:"TEXT NOT NULL DEFAULT 'now'",eligible_at:'INTEGER',handoff_id:'INTEGER',item_no:'INTEGER',
    progress:"TEXT NOT NULL DEFAULT ''",result:"TEXT NOT NULL DEFAULT ''",run_message:'INTEGER',reminded_at:'INTEGER',monitored:'INTEGER NOT NULL DEFAULT 0',
    flow_root:'INTEGER REFERENCES assigned_tasks(id)',depends_on:'INTEGER REFERENCES assigned_tasks(id)',
    flow_stage:'TEXT',review_outcome:'TEXT',flow_request_key:'TEXT',
    checkpoint_json:"TEXT NOT NULL DEFAULT '{}'",attempt:'INTEGER NOT NULL DEFAULT 0',retry_count:'INTEGER NOT NULL DEFAULT 0',
    retry_at:'INTEGER',last_error:"TEXT NOT NULL DEFAULT ''",blocker_type:"TEXT NOT NULL DEFAULT ''",
    heartbeat_at:'INTEGER',lease_until:'INTEGER',previous_run_message:'INTEGER',run_kind:"TEXT NOT NULL DEFAULT 'work'",
    finalization_attempts:'INTEGER NOT NULL DEFAULT 0',
    request_root:'INTEGER REFERENCES assigned_tasks(id)',parent_task:'INTEGER REFERENCES assigned_tasks(id)',
    source_message:'INTEGER',publication_reply:'INTEGER',request_key:'TEXT',execution_mode:'TEXT',
    request_context:"TEXT NOT NULL DEFAULT '{}'",evidence_json:"TEXT NOT NULL DEFAULT '[]'",verified_at:'INTEGER',
    original_assignee:'TEXT',supervision_count:'INTEGER NOT NULL DEFAULT 0',authorization_revoked:'INTEGER NOT NULL DEFAULT 0',completion_notice:'INTEGER',
    coordination_warning:"TEXT NOT NULL DEFAULT ''"
  })){
    if(!columns.has(name))db.exec('ALTER TABLE assigned_tasks ADD COLUMN '+name+' '+definition);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS assigned_task_handoff_item ON assigned_tasks(handoff_id,item_no) WHERE handoff_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS assigned_task_flow ON assigned_tasks(flow_root,id);
    CREATE INDEX IF NOT EXISTS assigned_task_dependency ON assigned_tasks(depends_on);
    CREATE UNIQUE INDEX IF NOT EXISTS assigned_task_workflow_request ON assigned_tasks(flow_request_key) WHERE flow_request_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS assigned_task_request_key ON assigned_tasks(request_key) WHERE request_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS assigned_task_publication_reply ON assigned_tasks(publication_reply) WHERE publication_reply IS NOT NULL;
    CREATE INDEX IF NOT EXISTS assigned_task_request_root ON assigned_tasks(request_root,parent_task);`);
  db.exec(`CREATE TABLE IF NOT EXISTS task_attempts(
    task INTEGER NOT NULL REFERENCES assigned_tasks(id) ON DELETE CASCADE,message INTEGER PRIMARY KEY,
    attempt INTEGER NOT NULL,kind TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER,error TEXT NOT NULL DEFAULT '',
    UNIQUE(task,attempt));`);
  const get=db.prepare('SELECT * FROM assigned_tasks WHERE id=?');
  const batch=db.prepare('SELECT * FROM task_handoffs WHERE id=?');
  const batchTasks=db.prepare('SELECT * FROM assigned_tasks WHERE handoff_id=? ORDER BY item_no');
  const insert=db.prepare(`INSERT INTO assigned_tasks(project_id,assignee_id,assigned_by,title,description,status,thread_id,
    created_at,updated_at,trigger,eligible_at,handoff_id,item_no,monitored) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`);
  function atomic(run){
    db.exec('SAVEPOINT task_board');
    try{const result=run();db.exec('RELEASE task_board');return result;}
    catch(error){db.exec('ROLLBACK TO task_board; RELEASE task_board');throw error;}
  }
  function log(toolName,target,actorId,summary,status='ok'){
    audit.log({actorId,projectId:target.project_id??target.project,threadId:target.thread_id??target.thread,
      toolName,status,resultSummary:summary,args:target.expected?{handoff_id:target.id}:{task_id:target.id,handoff_id:target.handoff_id}});
  }
  function prepare({projectId,assigneeId,assignedBy,title,description,status='assigned',trigger,threadId=null},now){
    const project=store.project(projectId);
    if(project.archived)throw Error('项目已封存。');
    const owner=store.agentById(assigneeId);
    if(!owner||owner.archived||owner.paused)throw Error('请选择一位可用的负责人。');
    if(threadId!=null&&store.thread(threadId).project!==projectId)throw Error('任务与对话必须属于同一项目。');
    if(!['assigned','pending',...pendingTaskStates].includes(status))throw Error('新任务只能设为待开始、待查、待补查或待审。');
    if(pendingTaskStates.includes(status)&&trigger===undefined)throw Error('标记待查、待补查或待审时必须填写启动条件。');
    return {projectId,assigneeId:owner.id,assignedBy,title:text(title,'任务标题',120),description:text(description,'任务说明',8000),
      status,threadId,...triggerFor(trigger??'now',now)};
  }
  function saveTask(input,now,handoffId=null,itemNo=null){
    const task=insert.get(input.projectId,input.assigneeId,input.assignedBy,input.title,input.description,input.status,
      input.threadId,iso(now),iso(now),input.trigger,input.at,handoffId,itemNo,1);
    log('task_card_created',task,input.assignedBy,'已建立任务卡 #'+task.id+'，负责人 '+task.assignee_id+'，触发条件 '+task.trigger);
    return task;
  }
  function requestOwner(thread,executor){
    if(!thread.bot_peer_a&&thread.direct_agent===executor.id&&executor.tool_enabled)return executor;
    const coordinator=store.agentById('steward');
    return coordinator&&!coordinator.paused&&!coordinator.archived&&coordinator.tool_enabled?coordinator:executor;
  }
  function attachRequest(id,parentId){
    const parent=get.get(parentId);
    if(!parent?.request_root)return get.get(id);
    const root=get.get(parent.request_root);
    return db.prepare(`UPDATE assigned_tasks SET request_root=?,parent_task=?,execution_mode=?,original_assignee=assignee_id
      WHERE id=? RETURNING *`).get(root.id,parent.id,root.execution_mode,id);
  }
  function childCards(id){return db.prepare('SELECT * FROM assigned_tasks WHERE parent_task=? ORDER BY id').all(id);}
  function automaticDelivery(root){
    if(root?.flow_stage!=='request_root'||!root.request_key?.startsWith('published:'))return false;
    const context=JSON.parse(root.request_context||'{}');
    const source=db.prepare('SELECT id,direct_agent,bot_peer_a FROM threads WHERE id=?').get(context.sourceThread??root.thread_id);
    if(!source?.direct_agent||source.bot_peer_a||coordination.latestAccepted(root.id))return false;
    const request=root.source_message&&store.message(source.id,root.source_message);
    return !requestsIndependentReview(request?.content??context.objective);
  }
  function rootUnresolvedReceipt(id){
    return db.prepare(`SELECT id FROM operation_receipts WHERE state IN ('executing','uncertain') AND message IN
      (SELECT message FROM task_attempts WHERE task IN (SELECT id FROM assigned_tasks WHERE request_root=?)) LIMIT 1`).get(id);
  }
  function deliveredAttachments(id){
    return db.prepare(`SELECT f.id,f.message FROM chat_files f JOIN task_attempts a ON a.message=f.message
      JOIN messages m ON m.id=f.message AND m.thread=f.thread
      WHERE a.task=? AND m.status='done' ORDER BY a.attempt DESC,f.id LIMIT 20`).all(id)
      .map(file=>({type:'attachment',...file}));
  }
  function deliveryEvidence(root,children){
    const folder=store.project(root.project_id).folder;
    const items=[];
    for(const card of [...children].reverse()){
      const reported=JSON.parse(card.evidence_json||'[]');
      for(const item of reported){
        if(item.attachment){
          const message=item.message??db.prepare('SELECT message FROM chat_files WHERE id=?').get(item.attachment)?.message;
          items.push({type:'attachment',id:item.attachment,message});
        }else if(item.type==='file'){
          const target=root.execution_mode==='full'?item.path:path.relative(folder,item.path);
          items.push({type:'file',path:target});
        }else items.push(item);
      }
      items.push(...deliveredAttachments(card.id));
      const writes=db.prepare(`SELECT json_extract(l.args_json,'$.path') AS path FROM tool_audit_logs l
        JOIN task_attempts a ON a.message=l.message_id WHERE a.task=? AND l.project_id=? AND l.tool_name='write_file'
        AND l.status IN ('ok','approved','approved_by_steward') ORDER BY l.id DESC LIMIT 10`).all(card.id,root.project_id);
      items.push(...writes.filter(item=>typeof item.path==='string'&&item.path).map(item=>({type:'file',...item,optional:true})));
      const receipts=db.prepare(`SELECT id FROM operation_receipts WHERE state IN ('done','confirmed') AND message IN
        (SELECT message FROM task_attempts WHERE task=?) ORDER BY id DESC LIMIT 10`).all(card.id);
      items.push(...receipts.map(receipt=>({type:'receipt',id:receipt.id})));
      const reply=card.run_message||card.previous_run_message||card.publication_reply;
      if(reply)items.push({type:'message',id:reply});
    }
    const unique=new Map();
    for(const item of items){
      const key=item.type+':'+(item.type==='file'?item.path:item.id);
      if(!unique.has(key))unique.set(key,item);
    }
    return [...unique.values()].slice(0,30);
  }
  function repairDelivery(root,worker,error){
    const reason=redactText(error.message).slice(0,1200),now=clock();
    const repeated=root.review_outcome==='needs_followup'&&root.last_error===reason;
    const resumed=worker&&!repeated;
    const progress=resumed?'自动核验发现缺项，已安排原执行卡 #'+worker.id+' 补齐：'+reason:
      '自动核验仍有缺项，等待补齐实际成果：'+reason;
    if(resumed)db.prepare(`UPDATE assigned_tasks SET status='pending',eligible_at=?,progress=?,last_error=?,blocker_type='',
      previous_run_message=COALESCE(run_message,previous_run_message),run_message=NULL,lease_until=NULL,retry_at=NULL,
      run_kind='work',finalization_attempts=0,updated_at=?,reminded_at=NULL WHERE id=?`).run(now,progress,reason,iso(now),worker.id);
    db.prepare(`UPDATE assigned_tasks SET status=?,review_outcome='needs_followup',progress=?,last_error=?,blocker_type=?,
      retry_at=NULL,updated_at=?,reminded_at=NULL WHERE id=?`)
      .run(resumed?'waiting_children':'waiting_input',progress,reason,resumed?'':'input',iso(now),root.id);
    log('task_auto_delivery_repair',root,'system',progress,resumed?'retry_scheduled':'waiting');
  }
  function completePrivateDelivery(root,children){
    const running=db.prepare(`SELECT 1 FROM task_attempts a JOIN messages m ON m.id=a.message
      WHERE m.status='running' AND a.task IN (SELECT id FROM assigned_tasks WHERE request_root=?) LIMIT 1`).get(root.id);
    const approval=db.prepare(`SELECT m.id FROM task_attempts a JOIN tool_trace t ON t.message=a.message
      JOIN messages m ON m.id=t.approval_id WHERE m.approval_state='pending' AND m.approval_tool IS NOT NULL
      AND a.task IN (SELECT id FROM assigned_tasks WHERE request_root=?) LIMIT 1`).get(root.id);
    const receipt=rootUnresolvedReceipt(root.id);
    const wait=approval?'等待审批 #'+approval.id+'，通过后自动核验成果。':receipt?'外部操作回执 #'+receipt.id+' 待核对，确认后自动核验成果。':
      running?'等待本轮回复保存后自动核验成果。':null;
    if(wait){
      if(root.status!=='waiting_children'||root.progress!==wait)db.prepare("UPDATE assigned_tasks SET status='waiting_children',progress=? WHERE id=?").run(wait,root.id);
      return;
    }
    const {authorizer}=JSON.parse(root.request_context);
    const worker=children.find(card=>card.publication_reply&&card.original_assignee===authorizer);
    const result=children.at(-1).result;
    try{
      update(root.id,'done',{actor:'system',reviewOutcome:'passed',result,progress:autoDeliveryComplete,evidence:deliveryEvidence(root,children)});
    }catch(error){
      if(String(error.code||'').startsWith('ERR_SQLITE'))throw error;
      repairDelivery(root,worker,error);
    }
  }
  function requestRepair(task,details,assignee){
    const repeated=db.prepare('SELECT count(*) n FROM assigned_tasks WHERE parent_task=? AND description=?').get(task.id,details).n;
    const coordinator=store.agentById('steward');
    const owner=repeated&&coordinator&&!coordinator.paused&&!coordinator.archived?coordinator.id:
      assignee||db.prepare('SELECT original_assignee FROM assigned_tasks WHERE parent_task=? ORDER BY id LIMIT 1').get(task.id)?.original_assignee||task.original_assignee;
    const now=clock();
    const card=withExecutionMode(task.execution_mode,()=>{
      ensureAssigneeProject(task.project_id,owner,task.assigned_by,'修复负责人');
      return saveTask(prepare({projectId:task.project_id,threadId:task.thread_id,assigneeId:owner,assignedBy:task.assigned_by,
        title:(repeated?'验收协调':'验收修复')+' · '+task.title.slice(0,100),description:text(details,'验收缺项',3000),trigger:'now'},now),now);
    });
    attachRequest(card.id,task.id);
    if(repeated)db.prepare("UPDATE assigned_tasks SET status='coordinating',retry_at=?,supervision_count=?,last_error=? WHERE id=?")
      .run(now+Math.min(repeated,6)*coordinationDelay,repeated,'同一验收缺项再次出现，请核查先前结果并换方法解决，禁止原样重试。',card.id);
    return db.prepare("UPDATE assigned_tasks SET status='waiting_children',progress=?,last_error=?,run_message=NULL,lease_until=NULL,updated_at=? WHERE id=? RETURNING *")
      .get('验收未通过，已生成修复子卡 #'+card.id,details,iso(now),task.id);
  }
  const flowMembers=db.prepare('SELECT * FROM assigned_tasks WHERE flow_root=? ORDER BY id');
  const linkStage=db.prepare('UPDATE assigned_tasks SET flow_root=?,depends_on=?,flow_stage=?,monitored=1 WHERE id=? RETURNING *');
  function addStages(root,{reviewerId,delivererId,assignProject},now){
    const makeStage=(stageLabel,stage,assigneeId,previous,status)=>{
      const input=prepare({projectId:root.project_id,assigneeId,assignedBy:root.assigned_by,threadId:root.thread_id,
        title:root.title,description:root.description,status,trigger:'when:任务卡 #'+previous+' 已完成并提交结果'},now);
      if(assignProject)store.assignProject(root.project_id,assigneeId,{role:'task_assignee',assignedBy:root.assigned_by});
      const item=saveTask(input,now);
      const linked=linkStage.get(root.id,previous,stage,item.id);
      log('task_stage_linked',linked,root.assigned_by,stageLabel+' #'+item.id+' 等待任务卡 #'+previous+'。');
      return linked;
    };
    linkStage.run(root.id,null,'collect',root.id);
    const review=makeStage('审查','review',reviewerId||root.assignee_id,root.id,'pending_review');
    makeStage('交付','deliver',delivererId||root.assignee_id,review.id,'pending');
    return flowMembers.all(root.id);
  }
  function dependencyReady(task){
    if(task.depends_on==null)return true;
    const parent=get.get(task.depends_on);
    return parent?.status==='done'&&Boolean(parent.result.trim());
  }
  function ensureAssigneeProject(project,assignee,actor,label){
    if(typeof assignee!=='string')throw Error(label+'必须已加入当前项目。');
    if(assignee==='steward'||store.isProjectAssigned(project,assignee))return;
    if(!hasFullAccess())throw Error(label+'必须已加入当前项目。');
    const bot=store.agentById(assignee);
    if(!bot||bot.archived||bot.paused)throw Error('请选择一位可用的负责人。');
    store.assignProject(project,assignee,{role:'task_assignee',assignedBy:actor});
  }
  const coordination=createTaskCoordination({db,store,clock,get,atomic,log,ensureAssigneeProject});
  atomic(()=>{
    const migrated=db.prepare(`UPDATE assigned_tasks AS task SET assignee_id=recipient.id,original_assignee=recipient.id
      FROM threads AS source JOIN agents AS recipient ON recipient.id=source.direct_agent
      WHERE task.flow_stage='request_root' AND task.request_key LIKE 'published:%'
      AND task.assignee_id='steward' AND task.original_assignee='steward'
      AND task.status IN ('waiting_children','pending') AND task.run_message IS NULL AND task.authorization_revoked=0
      AND source.id=json_extract(task.request_context,'$.sourceThread') AND source.bot_peer_a IS NULL AND source.archived=0
      AND recipient.id=json_extract(task.request_context,'$.authorizer') AND recipient.id<>'steward'
      AND recipient.archived=0 AND recipient.paused=0 AND recipient.tool_enabled=1
      AND NOT EXISTS(SELECT 1 FROM task_transfers WHERE task_id=task.id AND state IN ('offered','accepted'))
      RETURNING *`).all();
    for(const task of migrated)log('task_private_owner_update',task,'system','私聊主卡 #'+task.id+' 由原对话 Bot '+task.assignee_id+' 负责验收。');
  });
  function requestFollowup(task,{actor,detail,followupDetails,followupAssigneeId},now){
    const missing=text(followupDetails,'补查缺项',3000);
    const previous=get.get(task.depends_on);
    const assignee=followupAssigneeId||previous?.assignee_id||task.assignee_id;
    ensureAssigneeProject(task.project_id,assignee,actor,'补查负责人');
    const alreadyIssued=db.prepare(`SELECT id FROM assigned_tasks WHERE flow_root=? AND flow_stage='followup'
      AND assignee_id=? AND description=? AND status<>'cancelled' ORDER BY id DESC LIMIT 1`).get(task.flow_root,assignee,missing);
    if(alreadyIssued){
      const current=get.get(alreadyIssued.id);
      if(current.id===task.depends_on&&task.review_outcome==='needs_followup'&&task.status==='pending_review')return task;
      throw Error('补查卡 #'+current.id+' 已记录同一缺项。请补充新缺项，或标为受阻并说明仍缺什么。');
    }
    const input=prepare({projectId:task.project_id,assigneeId:assignee,assignedBy:task.assigned_by,threadId:task.thread_id,
      title:task.title,description:missing,status:'pending_followup',trigger:'now'},now);
    const card=saveTask(input,now),followup=linkStage.get(task.flow_root,previous.id,'followup',card.id);
    if(task.request_root)attachRequest(card.id,task.parent_task||task.request_root);
    const review=db.prepare(`UPDATE assigned_tasks SET depends_on=?,trigger=?,eligible_at=NULL,status='pending_review',
      result=?,review_outcome='needs_followup',progress=?,run_message=NULL,updated_at=?,reminded_at=NULL WHERE id=? RETURNING *`)
      .get(followup.id,'when:补查卡 #'+followup.id+' 已完成并提交结果',detail,'等待补查卡 #'+followup.id+' 处理缺项。',iso(now),task.id);
    log('task_review_followup',review,actor,'审查 #'+task.id+' 生成补查卡 #'+followup.id+'，补查结束后重新启动审查。');
    return review;
  }
  function describe(id){
    const handoff=batch.get(id);
    if(!handoff)throw Error('找不到交接 #'+id+'。');
    const cards=batchTasks.all(id);
    const byNumber=new Map(cards.map(card=>[card.item_no,card]));
    const missing=Array.from({length:handoff.expected},(_,index)=>index+1).filter(number=>!byNumber.has(number));
    const processed=cards.filter(card=>card.item_no>=1&&card.item_no<=handoff.expected&&terminal.has(card.status)&&card.result.trim()).length;
    const pending=cards.filter(card=>!terminal.has(card.status)||!card.result.trim()).map(card=>card.id);
    const matched=Boolean(handoff.accepted)&&cards.length===handoff.expected&&!missing.length&&processed===handoff.expected;
    return {...handoff,cards,processed,missing,pending,matched};
  }
  function closeMatched(detail,actor){
    if(!detail.matched||detail.closed)return detail;
    const result=db.prepare('UPDATE task_handoffs SET closed=? WHERE id=? AND closed IS NULL RETURNING closed').get(clock(),detail.id);
    if(result){
      log('reconcile_task_handoff',detail,actor,'交接 #'+detail.id+' 对账通过，'+detail.processed+'/'+detail.expected+' 项处理记录。');
      return {...detail,closed:result.closed};
    }
    return describe(detail.id);
  }
  function unresolvedReceipt(task){
    return db.prepare(`SELECT r.id FROM operation_receipts r WHERE r.state IN ('executing','uncertain') AND
      (r.message IN (SELECT message FROM task_attempts WHERE task=?) OR r.message IN (?,?)) LIMIT 1`)
      .get(task.id,task.run_message,task.previous_run_message);
  }
  function toolApprovals(message){
    if(message==null)return [];
    return db.prepare(`SELECT DISTINCT a.id,a.approval_state AS state,a.approval_tool AS tool,a.approval_result AS result
      FROM tool_trace t JOIN messages a ON a.id=t.approval_id
      WHERE t.message=? AND a.approval_tool IS NOT NULL ORDER BY a.id`).all(message);
  }
  function priorApprovals(task){
    const previous=task.previous_run_message;
    const recorded=toolApprovals(previous);
    if(recorded.length||!previous)return recorded;
    const ids=approvalReferences(task.last_error+'\n'+task.progress+'\n'+task.checkpoint_json);
    if(!ids.length)return [];
    // Older traces cleared the approval ID when an operation finished.
    return db.prepare(`SELECT a.id,a.approval_state AS state,a.approval_tool AS tool,a.approval_result AS result
      FROM task_attempts p JOIN messages worker ON worker.id=p.message
      JOIN messages a ON a.thread=worker.thread AND a.sender=worker.sender AND a.turn_id=worker.turn_id
      WHERE p.task=? AND p.message=? AND a.id>worker.id AND a.approval_tool IS NOT NULL
      AND (a.approval_state='pending' OR a.id IN (SELECT value FROM json_each(?))) ORDER BY a.id`)
      .all(task.id,previous,JSON.stringify(ids));
  }
  const approvalList=approvals=>approvals.map(({id})=>'#'+id).join('、');
  function recover(task,message,reason,kind){
    const receipt=unresolvedReceipt(task);
    if(receipt){reason='外部操作回执 #'+receipt.id+' 结果待核对，请先核对实际执行结果。';kind='input';}
    if(task.request_root)kind=managedRecoveryKind(reason,kind==='retryable'||kind==='input'||kind==='approval'?kind:undefined);
    const now=clock(),retryable=kind==='retryable'&&task.retry_count<retryDelays.length;
    const coordinate=Boolean(task.request_root)&&(kind==='coordinate'||kind==='retryable'&&!retryable);
    const status=coordinate?'coordinating':retryable?(task.run_kind==='finalize'?'finalize_pending':'retry_wait'):
      kind==='approval'?'waiting_approval':kind==='input'?'waiting_input':'blocked';
    const retryAt=coordinate?now+(task.supervision_count?Math.min(6,task.supervision_count)*coordinationDelay:30_000):retryable?now+retryDelays[task.retry_count]:null;
    const detail=redactText(reason).slice(0,1800)+(coordinate?'（任务仍未完成，已安排协调器查因和换方法续办。）':kind==='retryable'&&!retryable?'（自动重试次数已用完，请检查后手动继续。）':'');
    if(message!=null)db.prepare('UPDATE task_attempts SET ended=?,error=? WHERE task=? AND message=? AND ended IS NULL')
      .run(now,detail,task.id,message);
    const updated=db.prepare(`UPDATE assigned_tasks SET status=?,retry_at=?,retry_count=retry_count+?,last_error=?,blocker_type=?,
      previous_run_message=COALESCE(?,run_message,previous_run_message),run_message=NULL,lease_until=NULL,updated_at=?,reminded_at=NULL
      WHERE id=? RETURNING *`).get(status,retryAt,Number(retryable),detail,kind,message,iso(now),task.id);
    if(coordinate){
      const coordinator=store.agentById('steward');
      db.prepare('UPDATE assigned_tasks SET assignee_id=?,supervision_count=supervision_count+1,finalization_attempts=0 WHERE id=?')
        .run(coordinator&&!coordinator.paused&&!coordinator.archived&&coordinator.tool_enabled?'steward':task.assignee_id,task.id);
    }
    log('task_recovery',updated,'system',detail+(retryAt?' · 下次重试 '+iso(retryAt):''),retryable?'retry_scheduled':'waiting');
    return get.get(task.id);
  }
  function handoffReady(record){
    if(!record||record.accepted||record.closed||record.ack_attempts>=retryDelays.length||record.ack_retry_at>clock())return false;
    if(!record.ack_attempted)return true;
    const message=record.request_message&&store.message(record.thread,record.request_message);
    return !message||['failed','interrupted','done'].includes(message.status)||record.ack_lease_until!=null&&record.ack_lease_until<=clock();
  }
  function update(id,status,{actor='user',trigger,result,progress,triggerMet=false,reviewOutcome,
    followupDetails,followupAssigneeId,executionMessage,checkpoint,blockerType,evidence,effects}={}){
    return atomic(()=>{
      const task=get.get(id);
      if(!task)throw Error('找不到任务卡 #'+id+'，请先建立任务卡。');
      const autoVerify=actor==='system'&&status==='done'&&reviewOutcome==='passed'&&automaticDelivery(task);
      if(!autoVerify&&!['user','steward',task.assignee_id].includes(actor))throw Error('权限拒绝：只有负责人、大总管或用户可以更新这张卡。');
      if(!taskStates.includes(status))throw Error('无效的任务状态。');
      if(managedStates.includes(status)&&status!==task.status)throw Error('等待子任务、验收和协调接管状态由工作台自动安排。请提交结果或具体阻塞原因。');
      if(actor==='user'&&task.request_root===task.id&&task.authorization_revoked&&managedWaiting.has(status)){
        const modes=db.prepare('SELECT DISTINCT original_assignee FROM assigned_tasks WHERE request_root=?').all(task.id)
          .map(card=>store.executionMode({id:card.original_assignee}));
        const order=['ask','tiered','full'],mode=modes.sort((a,b)=>order.indexOf(a)-order.indexOf(b))[0]||'tiered';
        db.prepare("UPDATE assigned_tasks SET authorization_revoked=0,execution_mode=?,assignee_id=COALESCE(original_assignee,assignee_id),status=CASE WHEN id=? THEN 'waiting_children' ELSE 'pending' END,run_message=NULL,retry_at=NULL,last_error='',updated_at=? WHERE request_root=? AND status NOT IN ('done','cancelled')")
          .run(mode,task.id,iso(clock()),task.id);
        return get.get(task.id);
      }
      if(actor==='user'&&task.authorization_revoked&&task.request_root!==task.id&&status!=='cancelled')throw Error('请从主任务卡 #'+task.request_root+' 重新授权后继续。');
      if(status==='finalize_pending')throw Error('结果补录由工作台自动安排，请选择继续执行或等待处理。');
      if(task.flow_stage&&terminal.has(task.status)){
        if(status===task.status&&(!result||result.trim()===task.result))return task;
        throw Error('已结束的流程步骤无法重新打开，请创建后续任务。');
      }
      if(task.flow_stage==='review'&&task.status==='pending_review'&&reviewOutcome==='needs_followup'&&status==='done'&&
        task.review_outcome===reviewOutcome&&get.get(task.depends_on)?.description===String(followupDetails||'').trim())return task;
      if(executionMessage!=null&&task.run_message!==executionMessage)throw Error('该轮执行已结束，任务卡已进入其他步骤。');
      if(effects!==undefined){
        if(actor!==task.assignee_id||executionMessage==null)throw Error('请由任务卡现任负责人在当前执行轮中补录副作用。');
        coordination.report(task,executionMessage,actor,reportedEffects(effects));
      }
      if(blockerType!==undefined&&!['retryable','approval','input','manual'].includes(blockerType))throw Error('无效的阻塞类型。');
      if(checkpoint!==undefined)db.prepare('UPDATE assigned_tasks SET checkpoint_json=? WHERE id=?').run(checkpointJson(checkpoint),id);
      if(task.request_root&&task.authorization_revoked&&actor!=='user')throw Error('任务授权已撤回，等待用户重新授权。');
      if(task.status==='in_progress'&&task.run_message!=null&&actor!=='user'){
        const approvals=toolApprovals(task.run_message),pending=approvals.filter(approval=>approval.state==='pending');
        if(pending.length){
          if(progress!==undefined)db.prepare('UPDATE assigned_tasks SET progress=?,updated_at=? WHERE id=?')
            .run(text(progress,'进展说明',2000),iso(clock()),id);
          return get.get(id);
        }
        if(status==='waiting_approval'||blockerType==='approval'){
          const ids=approvalReferences(String(progress||'')+'\n'+String(result||'')+'\n'+String(checkpoint||''));
          const approved=approvals.filter(approval=>ids.includes(approval.id)&&approval.state==='approved');
          if(ids.length&&approved.length===ids.length){
            db.prepare('UPDATE assigned_tasks SET progress=?,updated_at=? WHERE id=?')
              .run('审批 '+approvalList(approved)+' 已通过并执行，继续当前任务。',iso(clock()),id);
            return get.get(id);
          }
        }
      }
      if(task.flow_stage&&task.status==='in_progress'&&managedWaiting.has(status))throw Error('请提交当前步骤结果，或标为受阻并说明原因。');
      if(task.depends_on!=null&&(trigger!==undefined||triggerMet))throw Error('此步骤由前置任务完成后自动启动。');
      if((status==='in_progress'||status==='done')&&!dependencyReady(task))throw Error('前置任务 #'+task.depends_on+' 尚未完成。');
      if(status==='done'&&unresolvedReceipt(task))throw Error('外部操作结果待核对，请先处理回执再提交完成。');
      if(reviewOutcome!==undefined&&(!['review','request_root'].includes(task.flow_stage)||status!=='done'||!['passed','needs_followup'].includes(reviewOutcome))){
        throw Error('只有审查步骤提交结果时可以选择审查结论。');
      }
      const handoff=task.handoff_id?batch.get(task.handoff_id):null;
      if(handoff?.closed)throw Error('交接已对账关闭。');
      const now=clock(),cleanProgress=progress===undefined?task.progress:text(progress,'进展说明',2000);
      let start=trigger===undefined?{trigger:task.trigger,at:task.eligible_at}:triggerFor(trigger,now);
      if(triggerMet){
        if(!start.trigger.startsWith('when:')||progress===undefined)throw Error('确认触发条件时，请记录条件满足的依据。');
        start={...start,at:start.at??now};
      }
      const managed=Boolean(task.monitored)||pendingTaskStates.includes(status);
      if(pendingTaskStates.includes(status)){
        const owner=store.agentById(task.assignee_id);
        if(!owner||owner.archived||owner.paused)throw Error('当前负责人不可用，不能更新待办状态。');
        if(start.at===null&&start.trigger==='now')throw Error('请为旧任务补写启动条件。');
      }
      if((status==='in_progress'||status==='done')&&managed){
        if(handoff&&!handoff.accepted)throw Error('大总管尚未接收并启动交接。');
        if(start.at==null||start.at>now)throw Error('任务的启动条件尚未满足。');
      }
      if(status==='cancelled'&&handoff&&!handoff.accepted)throw Error('大总管尚未接收交接。');
      const detail=result===undefined?task.result:text(result,'处理结果',3000);
      if(terminal.has(status)&&managed&&!detail)throw Error('请记录这张任务卡的处理结果或取消原因。');
      if(status==='done'&&executionMessage!=null&&coordination.hasNewDirection(task.id,executionMessage)){
        db.prepare('UPDATE task_attempts SET ended=? WHERE message=?').run(now,executionMessage);
        return db.prepare(`UPDATE assigned_tasks SET status='pending',eligible_at=?,previous_run_message=run_message,
          run_message=NULL,lease_until=NULL,progress='群聊有新的执行要求，已安排负责人从断点继续。',updated_at=?
          WHERE id=? RETURNING *`).get(now,iso(now),id);
      }
      if(task.request_root&&status==='done'){
        const children=childCards(task.id);
        if(children.some(card=>card.status!=='done')){
          if(task.run_message)db.prepare('UPDATE task_attempts SET ended=? WHERE message=?').run(now,task.run_message);
          return db.prepare("UPDATE assigned_tasks SET status='waiting_children',result=?,progress='等待子任务完成后继续验收',previous_run_message=run_message,run_message=NULL,lease_until=NULL,updated_at=? WHERE id=? RETURNING *")
            .get(detail,iso(now),task.id);
        }
        if(task.flow_stage==='request_root'){
          if(!reviewOutcome)throw Error('主任务必须核验成果并提交 review_outcome=passed 或 needs_followup。');
          if(reviewOutcome==='needs_followup')return requestRepair(task,followupDetails||detail,followupAssigneeId);
          if(rootUnresolvedReceipt(task.id))throw Error('子任务外部操作结果待核对，主任务不能通过验收。');
          const proof=verifyTaskEvidence(store,task,evidence,{automatic:autoVerify});
          db.prepare("UPDATE assigned_tasks SET evidence_json=?,verified_at=?,last_error='',blocker_type='' WHERE id=?").run(proof,now,id);
        }else if(evidence!==undefined){
          const currentReply=automaticDelivery(get.get(task.request_root))?executionMessage:null;
          const proof=verifyTaskEvidence(store,task,evidence,{currentReply});
          if(proof!=='[]')db.prepare('UPDATE assigned_tasks SET evidence_json=?,verified_at=? WHERE id=?').run(proof,now,id);
        }
      }
      if(task.flow_stage==='review'&&status==='done'){
        if(!reviewOutcome)throw Error('请提供审查结论：通过，或需要补查。');
        if(reviewOutcome==='needs_followup')return requestFollowup(task,{actor,detail,followupDetails,followupAssigneeId},now);
      }
      if(checkpoint===undefined&&blockerType===undefined&&evidence===undefined&&status===task.status&&start.trigger===task.trigger&&start.at===task.eligible_at&&cleanProgress===task.progress&&detail===task.result)return task;
      const updated=db.prepare(`UPDATE assigned_tasks SET status=?,trigger=?,eligible_at=?,progress=?,result=?,updated_at=?,monitored=?,reminded_at=NULL,
        run_message=CASE WHEN ?=1 THEN NULL ELSE run_message END,review_outcome=COALESCE(?,review_outcome)
        WHERE id=? RETURNING *`).get(status,start.trigger,start.at,cleanProgress,detail,iso(now),Number(managed),Number(managedWaiting.has(status)),reviewOutcome??null,id);
      if(managedWaiting.has(status))db.prepare("UPDATE assigned_tasks SET retry_count=0,retry_at=NULL,last_error='',blocker_type='',lease_until=NULL,finalization_attempts=0,run_kind='work' WHERE id=?").run(id);
      if(task.request_root&&task.run_kind==='coordinate'&&managedWaiting.has(status))db.prepare('UPDATE assigned_tasks SET assignee_id=COALESCE(original_assignee,assignee_id) WHERE id=?').run(id);
      if(task.request_root===task.id&&status==='cancelled'&&actor==='user'){
        db.prepare("UPDATE assigned_tasks SET status='cancelled',result=?,run_message=NULL,lease_until=NULL,retry_at=NULL WHERE request_root=? AND status NOT IN ('done','cancelled')").run(detail,task.request_root);
      }
      if(terminal.has(status))db.prepare('UPDATE assigned_tasks SET retry_at=NULL,lease_until=NULL WHERE id=?').run(id);
      if(terminal.has(status)&&task.run_message)db.prepare('UPDATE task_attempts SET ended=? WHERE message=?').run(now,task.run_message);
      if(['blocked','retry_wait','waiting_input','waiting_approval'].includes(status)){
        const requested=blockerType??({retry_wait:'retryable',waiting_input:'input',waiting_approval:'approval'}[status]);
        const reason=cleanProgress||detail||'等待补充处理结果。';
        return recover(get.get(id),task.run_message,reason,recoveryKind(reason,requested));
      }
      if(task.flow_stage&&status==='done'){
        db.prepare("UPDATE assigned_tasks SET eligible_at=?,updated_at=?,reminded_at=NULL WHERE depends_on=? AND eligible_at IS NULL AND status IN ('assigned','pending','pending_check','pending_followup','pending_review')")
          .run(now,iso(now),id);
      }
      log('task_card_progress',updated,actor,'任务卡 #'+id+' · '+status+(detail||cleanProgress?' · '+(detail||cleanProgress):''));
      if(handoff)closeMatched(describe(handoff.id),actor);
      return get.get(id);
    });
  }
  function recordAlert(target,toolName,title,message,threadId){
    const thread=threadId?store.thread(threadId):store.catalog().threads.find(room=>room.project===target.project_id);
    if(!thread)return null;
    const row=store.systemNotice(thread,message);
    audit.recordNotification({actorId:'system',projectId:thread.project,threadId:thread.id,title,message,priority:'high'});
    log(toolName,target,'system',message,'attention');
    return row;
  }
  return {
    coordination,
    pendingToolApproval(message){return toolApprovals(message).find(approval=>approval.state==='pending');},
    priorToolApprovals(id){
      const task=get.get(id);
      if(!task)return [];
      const attempts=db.prepare('SELECT message FROM task_attempts WHERE task=? AND message IS NOT ? ORDER BY attempt DESC LIMIT 8')
        .all(id,task.run_message);
      return attempts.flatMap(({message})=>priorApprovals({...task,previous_run_message:message}))
        .filter(approval=>approval.state==='approved').sort((a,b)=>a.id-b.id).slice(-12);
    },
    addUserDirection(id,createMessage,instruction,{resume=false}={}){
      return atomic(()=>{
        const task=get.get(id),message=coordination.addDirection(task,createMessage,instruction);
        if(resume&&!coordination.pending(id)){
          if(task.request_root)this.resumeRequest(task.request_root,instruction);
          else if(['blocked','waiting_input','retry_wait'].includes(task.status)&&!unresolvedReceipt(task)){
            update(id,'pending',{actor:'user',progress:'用户要求从群聊补充要求与已保存断点继续。'});
          }
        }
        if(task.run_message)coordination.check(id,task.run_message);
        return message;
      });
    },
    publishRequest({project,thread,sourceMessage,objective,agents,replies,mode,context={},firstRunAt}){
      return atomic(()=>{
        const key='published:'+sourceMessage,existing=db.prepare('SELECT id FROM assigned_tasks WHERE request_key=?').get(key);
        if(existing)return get.get(existing.id);
        if(!agents.length)throw Error('发布任务必须有负责人。');
        const now=clock(),source=store.thread(thread);
        const owner=requestOwner(source,agents[0]);
        const room=source.project===project?thread:store.catalog().threads.find(item=>item.project===project&&!item.direct_agent)?.id;
        if(!room)throw Error('找不到任务所属项目的对话。');
        const root=saveTask(prepare({projectId:project,threadId:room,assigneeId:owner.id,assignedBy:'user',
          title:objective.replace(/\s+/g,' ').slice(0,110)||'用户任务',description:objective.slice(0,8000),trigger:'now'},now),now);
        db.prepare(`UPDATE assigned_tasks SET request_root=id,flow_stage='request_root',status='waiting_children',request_key=?,
          source_message=?,execution_mode=?,original_assignee=?,request_context=? WHERE id=?`)
          .run(key,sourceMessage,mode,owner.id,JSON.stringify({...context,objective,sourceThread:thread,authorizer:agents[0].id}),root.id);
        agents.forEach((agent,index)=>{
          const card=saveTask(prepare({projectId:project,threadId:room,assigneeId:agent.id,assignedBy:'user',
            title:agent.name+' · '+root.title.slice(0,85),description:objective.slice(0,8000),trigger:'now'},now),now);
          store.assignProject(project,agent.id,{role:'task_assignee',assignedBy:'user'});
          attachRequest(card.id,root.id);
          db.prepare('UPDATE assigned_tasks SET source_message=?,publication_reply=?,eligible_at=COALESCE(?,eligible_at) WHERE id=?')
            .run(sourceMessage,replies[index].id,firstRunAt??null,card.id);
        });
        log('publish_managed_request',get.get(root.id),'user','已持久建立主任务 #'+root.id+' 及 '+agents.length+' 张执行卡，成果验收后结束。');
        return get.get(root.id);
      });
    },
    taskForReply(message){return db.prepare('SELECT * FROM assigned_tasks WHERE publication_reply=?').get(message);},
    automaticDelivery,
    releasePublishedRequest(id){
      const now=clock();
      db.prepare(`UPDATE assigned_tasks SET eligible_at=? WHERE request_root=? AND publication_reply IS NOT NULL
        AND run_message IS NULL AND status IN ('assigned','pending') AND eligible_at>?`).run(now,id,now);
    },
    claimPublishedReply(message){
      const task=this.taskForReply(message.id);
      if(!task)return null;
      return this.claimTask(task.id,()=>message)?get.get(task.id):null;
    },
    attachRequest(id,parent){return attachRequest(id,parent);},
    createDelegated({parentTask,project,thread,assignee,content}){
      return atomic(()=>{
        const parent=get.get(parentTask);
        if(!parent?.request_root)throw Error('找不到托管任务。');
        for(let ancestor=parent;ancestor;ancestor=ancestor.parent_task?get.get(ancestor.parent_task):null){
          if(ancestor.original_assignee===assignee)return {...ancestor,reused:true,return_to_parent:true};
        }
        const key=operationKey(['delegated',parentTask,project,assignee],content);
        const old=db.prepare('SELECT * FROM assigned_tasks WHERE request_key=?').get(key);
        if(old)return {...old,reused:true};
        ensureAssigneeProject(project,assignee,parent.assigned_by,'协作负责人');
        const now=clock(),card=saveTask(prepare({projectId:project,threadId:thread,assigneeId:assignee,assignedBy:parent.assigned_by,
          title:'协作 · '+content.replace(/\s+/g,' ').slice(0,100),description:content.slice(0,8000),trigger:'now'},now),now);
        attachRequest(card.id,parentTask);db.prepare('UPDATE assigned_tasks SET request_key=? WHERE id=?').run(key,card.id);
        return get.get(card.id);
      });
    },
    modeForTask(id){
      const task=get.get(id),root=task?.request_root?get.get(task.request_root):null;
      if(!root)return null;
      if(root.authorization_revoked)throw Error('任务授权已撤回，等待用户重新授权。');
      return root.execution_mode;
    },
    coordinateUnavailable(id,reason,coordinator){
      return atomic(()=>{
        const task=get.get(id);
        if(!task?.request_root||task.run_message||!readyStates.has(task.status)||coordination.pending(id))return task;
        const updated=recover(task,null,reason,coordinator?'coordinate':'input');
        if(coordinator)db.prepare('UPDATE assigned_tasks SET assignee_id=? WHERE id=?').run(coordinator,id);
        return get.get(updated.id);
      });
    },
    revokeAuthorizations(botId=null){
      const roots=db.prepare("SELECT * FROM assigned_tasks WHERE flow_stage='request_root' AND status NOT IN ('done','cancelled')").all();
      for(const root of roots){
        if(botId&&!db.prepare('SELECT 1 FROM assigned_tasks WHERE request_root=? AND original_assignee=?').get(root.id,botId)&&JSON.parse(root.request_context).authorizer!==botId)continue;
        db.prepare("UPDATE assigned_tasks SET authorization_revoked=1,status='waiting_approval',last_error='用户收紧了权限，任务保留断点等待重新授权。',run_message=NULL,lease_until=NULL WHERE request_root=? AND status NOT IN ('done','cancelled')").run(root.id);
      }
    },
    inspectManaged({availableAgent}={}){
      return atomic(()=>{
        for(const task of db.prepare(`SELECT * FROM assigned_tasks WHERE status='waiting_approval' AND run_message IS NULL
          AND previous_run_message IS NOT NULL AND authorization_revoked=0`).all()){
          if(task.request_root&&get.get(task.request_root)?.authorization_revoked||coordination.pending(task.id)||unresolvedReceipt(task))continue;
          const approvals=priorApprovals(task);
          const references=approvalReferences(task.last_error+'\n'+task.progress+'\n'+task.checkpoint_json);
          if(!approvals.length||approvals.some(approval=>approval.state==='pending'))continue;
          const relevant=references.length?approvals.filter(approval=>references.includes(approval.id)):approvals;
          if(!relevant.length||references.length&&relevant.length!==references.length||
            relevant.some(approval=>approval.state!=='approved'))continue;
          const now=clock(),progress='审批 '+approvalList(relevant)+' 已通过并执行，已从原任务检查点安排续办。';
          const status=task.run_kind==='finalize'?'finalize_pending':task.run_kind==='coordinate'?'coordinating':'pending';
          db.prepare("UPDATE assigned_tasks SET status=?,retry_at=NULL,last_error='',blocker_type='',progress=?,updated_at=?,reminded_at=NULL WHERE id=?")
            .run(status,progress,iso(now),task.id);
          db.prepare('UPDATE task_attempts SET ended=? WHERE message=? AND ended IS NULL')
            .run(Date.parse(task.updated_at)||now,task.previous_run_message);
          log('task_approval_resume',task,'system',progress);
        }
        if(availableAgent)for(const task of db.prepare("SELECT * FROM assigned_tasks WHERE request_root IS NOT NULL AND status='waiting_input' AND last_error LIKE '%没有可用的工具后端%'").all()){
          if(get.get(task.request_root)?.authorization_revoked)continue;
          const owner=availableAgent(task);
          if(owner)db.prepare("UPDATE assigned_tasks SET status='coordinating',assignee_id=?,retry_at=?,last_error='已检测到可用后端，协调器接手续办。',updated_at=? WHERE id=?").run(owner.id,clock(),iso(clock()),task.id);
        }
        for(const task of db.prepare(`SELECT * FROM assigned_tasks WHERE request_root IS NOT NULL AND
          (status='waiting_children' OR (flow_stage='request_root' AND run_message IS NULL AND status IN
            ('assigned','pending','pending_check','pending_followup','pending_review','finalize_pending','retry_wait')))`).all()){
          if(get.get(task.request_root)?.authorization_revoked||coordination.pending(task.id))continue;
          const automatic=automaticDelivery(task);
          if(task.status!=='waiting_children'&&!automatic)continue;
          if(automatic&&(task.eligible_at==null||task.eligible_at>clock()||task.retry_at>clock()))continue;
          const children=childCards(task.id);
          if(!children.length||children.some(card=>!terminal.has(card.status))){
            if(automatic&&task.status!=='waiting_children')db.prepare("UPDATE assigned_tasks SET status='waiting_children' WHERE id=?").run(task.id);
            continue;
          }
          if(children.some(card=>card.status==='cancelled')){
            db.prepare("UPDATE assigned_tasks SET status='waiting_input',last_error='子任务已取消，主任务保持未完成，请核对是否调整交付范围。' WHERE id=?").run(task.id);continue;
          }
          if(automatic){completePrivateDelivery(task,children);continue;}
          db.prepare("UPDATE assigned_tasks SET status='pending',eligible_at=?,assignee_id=COALESCE(original_assignee,assignee_id),run_message=NULL,retry_at=NULL,run_kind='work',finalization_attempts=0,progress='子任务已完成，已安排核验成果和最终交付。',updated_at=? WHERE id=?")
            .run(clock(),iso(clock()),task.id);
        }
      });
    },
    latestRequest(thread){
      return db.prepare("SELECT * FROM assigned_tasks WHERE flow_stage='request_root' AND status NOT IN ('done','cancelled') AND (thread_id=? OR json_extract(request_context,'$.sourceThread')=?) ORDER BY id DESC LIMIT 1").get(thread,thread);
    },
    requestForMessage(thread,message){
      return db.prepare(`SELECT r.* FROM assigned_tasks r JOIN assigned_tasks t ON t.request_root=r.id
        WHERE r.flow_stage='request_root' AND r.status NOT IN ('done','cancelled')
        AND EXISTS(SELECT 1 FROM messages m WHERE m.id=? AND m.thread=?)
        AND (t.publication_reply=? OR t.run_message=? OR t.previous_run_message=?
          OR EXISTS(SELECT 1 FROM task_attempts a WHERE a.task=t.id AND a.message=?))
        ORDER BY r.id DESC LIMIT 1`).get(message,thread,message,message,message,message);
    },
    resumeRequest(id,note){
      return atomic(()=>{
        const root=get.get(id);
        if(!root||root.request_root!==root.id)throw Error('找不到主任务。');
        if(root.authorization_revoked)update(id,'pending',{actor:'user',progress:note});
        const context=JSON.parse(root.request_context||'{}');context.user_addendum=text(note,'继续任务说明',2000);
        db.prepare('UPDATE assigned_tasks SET request_context=? WHERE id=?').run(JSON.stringify(context),id);
        let resumed=0,uncertain=0;
        for(const task of db.prepare("SELECT * FROM assigned_tasks WHERE request_root=? AND status IN ('blocked','waiting_input','waiting_approval','retry_wait','coordinating')").all(id)){
          if(unresolvedReceipt(task)){uncertain++;continue;}
          db.prepare("UPDATE assigned_tasks SET status='pending',assignee_id=COALESCE(original_assignee,assignee_id),run_message=NULL,retry_at=NULL,retry_count=0,finalization_attempts=0,last_error='',progress=?,updated_at=? WHERE id=?").run(note,iso(clock()),task.id);resumed++;
        }
        for(const task of db.prepare("SELECT * FROM assigned_tasks WHERE request_root=? AND status='pending'").all(id)){
          if(childCards(task.id).some(card=>!terminal.has(card.status)))db.prepare("UPDATE assigned_tasks SET status='waiting_children' WHERE id=?").run(task.id);
        }
        this.inspectManaged();return {root:get.get(id),resumed,uncertain};
      });
    },
    announceCompleted(){
      return atomic(()=>db.prepare("SELECT * FROM assigned_tasks WHERE flow_stage='request_root' AND status='done' AND verified_at IS NOT NULL AND completion_notice IS NULL").all().map(task=>{
        const context=JSON.parse(task.request_context||'{}'),room=store.thread(context.sourceThread||task.thread_id);
        const files=JSON.parse(task.evidence_json||'[]').filter(item=>item.type==='file').map(item=>item.path);
        const notice=store.systemNotice(room,task.progress===autoDeliveryComplete?
          '任务 #'+task.id+' 已自动核验并交付，成果和证据已记录到原任务卡。':
          '主任务 #'+task.id+' 已通过成果验收。\n'+task.result+(files.length?'\n实际交付文件：\n'+files.join('\n'):''));
        db.prepare('UPDATE assigned_tasks SET completion_notice=? WHERE id=?').run(notice.id,task.id);return notice;
      }));
    },
    adoptLegacyTasks(){
      return atomic(()=>{
        const pending=db.prepare("SELECT * FROM assigned_tasks WHERE request_root IS NULL AND monitored=1 AND status NOT IN ('done','cancelled') ORDER BY id").all();
        const adopted=[];
        for(const task of pending){
          if(get.get(task.id).request_root)continue;
          const cards=task.flow_root?db.prepare('SELECT * FROM assigned_tasks WHERE flow_root=? ORDER BY id').all(task.flow_root):
            task.handoff_id?batchTasks.all(task.handoff_id):[task];
          const owner=store.agentById(task.assignee_id);
          if(!owner||store.project(task.project_id).archived)continue;
          const room=task.thread_id||store.catalog().threads.find(item=>item.project===task.project_id&&!item.direct_agent)?.id;
          if(!room)continue;
          const now=clock(),manager=requestOwner(store.thread(room),owner);
          if(manager.paused||manager.archived)continue;
          const objective=task.title+'\n'+task.description;
          const root=saveTask(prepare({projectId:task.project_id,threadId:room,assigneeId:manager.id,assignedBy:'user',
            title:'续办与验收 · '+task.title.slice(0,100),description:objective.slice(0,8000),trigger:'now'},now),now);
          const origin=task.assigned_by!=='user'?store.agentById(task.assigned_by):null;
          const mode=store.executionMode(owner,origin);
          db.prepare(`UPDATE assigned_tasks SET request_root=id,flow_stage='request_root',status='waiting_children',request_key=?,
            execution_mode=?,original_assignee=?,request_context=? WHERE id=?`)
            .run('adopted:'+task.id,mode,manager.id,JSON.stringify({sourceThread:room,authorizer:origin?.id||owner.id,objective}),root.id);
          for(const card of cards)attachRequest(card.id,root.id);
          if(task.handoff_id&&!batch.get(task.handoff_id).accepted){
            const notice=store.systemNotice(store.thread(room),'交接 #'+task.handoff_id+' 已纳入持续托管主卡 #'+root.id+'，工作台已接收并排队，已有断点与任务状态保留。');
            db.prepare('UPDATE task_handoffs SET accepted=?,receipt_message=? WHERE id=?').run(now,notice.id,task.handoff_id);
          }
          adopted.push(get.get(root.id));
        }
        return adopted;
      });
    },
    create(input,{assignProject=false}={}){
      return atomic(()=>{
        const now=clock(),prepared=prepare(input,now);
        if(assignProject)store.assignProject(input.projectId,input.assigneeId,{role:'task_assignee',assignedBy:input.assignedBy});
        return saveTask(prepared,now);
      });
    },
    createReviewFlow(input,{reviewerId,delivererId,assignProject=false,requestId,sourceMessage}={}){
      return atomic(()=>{
        const key=requestId?operationKey(['review_flow',input.projectId,input.threadId,input.assignedBy,requestId],
          {...input,reviewerId,delivererId}):null;
        const existing=key&&db.prepare('SELECT id FROM assigned_tasks WHERE flow_request_key=?').get(key);
        if(existing)return {cards:flowMembers.all(existing.id),notice:null};
        const now=clock(),prepared=prepare({...input,status:'pending_check',trigger:input.trigger??'now'},now);
        if(assignProject)store.assignProject(input.projectId,input.assigneeId,{role:'task_assignee',assignedBy:input.assignedBy});
        const root=saveTask(prepared,now);
        if(key)db.prepare('UPDATE assigned_tasks SET flow_request_key=? WHERE id=?').run(key,root.id);
        const cards=addStages(root,{reviewerId,delivererId,assignProject},now);
        const [collect,review,deliver]=cards;
        const thread=sourceMessage&&root.thread_id!==null?store.thread(root.thread_id):null;
        const notice=thread?store.systemNotice(thread,'收集 #'+collect.id+' → 审查 #'+review.id+' → 交付 #'+deliver.id+
          ' · '+this.dispatchState(collect).reason):null;
        return {cards,notice};
      });
    },
    addReviewToTask(id){
      return atomic(()=>{
        let task=get.get(id);
        if(!task)throw Error('找不到任务卡。');
        if(task.request_root)throw Error('持续托管任务已包含主卡验收，无需重复接上审查。');
        if(task.flow_root)return flowMembers.all(task.flow_root);
        if(task.handoff_id||task.run_message||!managedWaiting.has(task.status))throw Error('只有尚未开始的独立任务卡可以接上审查。');
        const now=clock();
        task=db.prepare(`UPDATE assigned_tasks SET eligible_at=CASE WHEN trigger='now' THEN COALESCE(eligible_at,?) ELSE eligible_at END,
          updated_at=? WHERE id=? RETURNING *`).get(now,iso(now),id);
        return addStages(task,{assignProject:false},now);
      });
    },
    priorResults(id){
      const task=get.get(id);
      if(task?.request_root)return db.prepare(`SELECT id,parent_task,project_id,assignee_id,publication_reply,previous_run_message,run_message,result,evidence_json,review_outcome
        FROM assigned_tasks WHERE request_root=? AND id<>? AND status='done' ORDER BY id LIMIT 100`).all(task.request_root,id)
        .map(card=>({...card,message:card.run_message||card.previous_run_message||card.publication_reply}));
      if(!task?.flow_stage)return [];
      return flowMembers.all(task.flow_root).filter(card=>card.id!==id&&card.status==='done'&&card.result)
        .map(({id,flow_stage,result})=>({id,stage:flow_stage,result}));
    },
    dispatchState(task){
      if(coordination.pending(task.id)&&!terminal.has(task.status))return {state:'transfer',reason:'原负责人仍负责，等待接手 Bot 核对副作用并确认。'};
      if(task.status==='waiting_children')return {state:'waiting_children',reason:task.progress||'主任务保持未完成，等待关联子卡提交结果后核验。'};
      if(task.status==='coordinating')return {state:'coordinating',reason:task.last_error||'协调器将在下次处理时间查因并换方法续办。'};
      if(task.status==='blocked')return {state:'blocked',reason:task.last_error||task.progress||'等待补充处理结果。'};
      if(task.status==='waiting_input'||task.status==='waiting_approval')return {state:task.status,reason:task.last_error||task.progress};
      if(task.status==='retry_wait'||task.status==='finalize_pending')return {state:task.status,
        reason:(task.status==='finalize_pending'?'等待补录阶段结果':'已保存检查点，等待自动续跑')+(task.retry_at?' · '+iso(task.retry_at):'')};
      if(task.status==='in_progress'){
        const approval=this.pendingToolApproval(task.run_message);
        if(approval)return {state:'waiting_approval',approval_id:approval.id,reason:'等待确认 #'+approval.id+'。处理完成后继续本任务。'};
        return {state:'in_progress',reason:task.run_kind==='finalize'?'正在补录阶段结果，不重复执行工作。':'负责人正在执行。'};
      }
      if(!task.monitored||!managedWaiting.has(task.status))return null;
      const parent=task.depends_on!=null?get.get(task.depends_on):null;
      if(parent&&!dependencyReady(task))return {state:'dependency',reason:'前置任务卡 #'+parent.id+
        (parent.status==='cancelled'?' 已取消。':' 尚未提交结果。')};
      if(this.automationPaused())return {state:'paused',reason:'任务总台已暂停自动派发。'};
      if(task.handoff_id&&!batch.get(task.handoff_id)?.accepted)return {state:'receipt',reason:'等待大总管确认接收交接。'};
      if(task.eligible_at==null||task.eligible_at>clock())return {state:'trigger',reason:'等待启动条件满足。'};
      if((task.thread_id&&store.thread(task.thread_id).archived)||store.project(task.project_id).archived)return {state:'blocked_project',reason:'群聊或项目已封存。'};
      const owner=store.agentById(task.assignee_id);
      if(!owner||owner.paused||owner.archived)return {state:'blocked_owner',reason:'等待负责人恢复可用。'};
      return {state:'ready',reason:'已就绪，等待负责人接手。'};
    },
    update,
    describe,
    submit({project,thread,sender,sourceMessage=null,phase,items,job=null,step=null,parentTask=null}){
      return atomic(()=>{
        if(!Array.isArray(items)||!items.length||items.length>50)throw Error('交接清单须包含 1 至 50 项。');
        const now=clock(),name=text(phase,'阶段名称',120);
        const prepared=items.map(item=>{
          if(!item||typeof item!=='object'||Array.isArray(item))throw Error('每项交接必须包含标题、说明、负责人和启动条件。');
          if(item.trigger===undefined)throw Error('每项交接必须填写启动条件。');
          ensureAssigneeProject(project,item.assignee_id,sender,'交接负责 Bot');
          return prepare({projectId:project,assigneeId:item.assignee_id,assignedBy:sender,threadId:thread,
            title:item.title,description:item.description,status:item.status??'pending_check',trigger:item.trigger},now);
        });
        const key=operationKey([project,thread,sender,job,step,name,parentTask],prepared.map(({at,...data})=>data));
        const existing=db.prepare('SELECT id FROM task_handoffs WHERE request_key=?').get(key);
        if(existing)return describe(existing.id);
        const record=db.prepare(`INSERT INTO task_handoffs(request_key,project,thread,source_message,job,step,phase,sender,expected,created,ack_due)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(key,project,thread,sourceMessage,job,step,name,sender,prepared.length,now,now+handoffAckMs);
        prepared.forEach((item,index)=>{
          const card=saveTask(item,now,record.id,index+1);
          if(parentTask)attachRequest(card.id,parentTask);
        });
        if(parentTask&&get.get(parentTask)?.request_root){
          const notice=store.systemNotice(store.thread(thread),'工作台已接收并排队 · 交接 #'+record.id+' · '+prepared.length+' 张关联子卡；主任务验收前保持未完成。');
          db.prepare('UPDATE task_handoffs SET accepted=?,receipt_message=? WHERE id=?').run(now,notice.id,record.id);
        }
        log('submit_task_handoff',record,sender,'交接 #'+record.id+' · '+name+' · '+prepared.length+' 项，等待大总管接收。');
        return describe(record.id);
      });
    },
    accept(id,actor,{executionMessage}={}){
      if(actor!=='steward')throw Error('只有大总管可以确认已接收并启动交接。');
      return atomic(()=>{
        const detail=describe(id);
        if(executionMessage!=null&&detail.request_message!==executionMessage)throw Error('该轮交接执行已失效。');
        if(detail.accepted)return {handoff:detail,message:null};
        if(detail.cards.length!==detail.expected||detail.missing.length)throw Error('任务卡与交接清单不一致。');
        const ids=detail.cards.map(card=>'#'+card.id).join('、');
        const thread=store.thread(detail.thread);
        const message=store.teamMessage(thread,'steward','已接收并启动 · 交接 #'+id+' · '+detail.phase+'\n任务卡 '+ids,detail.source_message);
        db.prepare('UPDATE task_handoffs SET accepted=?,receipt_message=? WHERE id=?').run(clock(),message.id,id);
        log('accept_task_handoff',detail,actor,'已接收并启动。任务卡 '+ids);
        return {handoff:describe(id),message};
      });
    },
    reconcile(id,actor,{close=false}={}){
      return atomic(()=>{
        const detail=describe(id);
        if(!close)return detail;
        if(!detail.matched){
          log('reconcile_task_handoff',detail,actor,'交接 #'+id+' 对账不符 · '+detail.processed+'/'+detail.expected+' 项已处理。','blocked');
          return detail;
        }
        return closeMatched(detail,actor);
      });
    },
    list({activeOnly=false,limit=100}={}){
      return db.prepare('SELECT id FROM task_handoffs WHERE (?=0 OR closed IS NULL) ORDER BY id DESC LIMIT ?')
        .all(Number(activeOnly),limit).map(({id})=>describe(id));
    },
    forJob(job,steps=null){
      if(steps?.length===0)return [];
      const pending=db.prepare('SELECT * FROM task_handoffs WHERE job=? AND closed IS NULL ORDER BY id').all(job);
      return pending.filter(item=>!steps||steps.includes(item.step)).map(({id})=>describe(id));
    },
    reconciledJobs(){
      return db.prepare(`SELECT j.id FROM team_jobs j
        WHERE j.state='waiting' AND json_extract(j.data,'$.handoffWait')=1
        AND EXISTS(SELECT 1 FROM task_handoffs h WHERE h.job=j.id)
        AND NOT EXISTS(SELECT 1 FROM task_handoffs h WHERE h.job=j.id AND h.closed IS NULL)
        AND NOT EXISTS(SELECT 1 FROM goal_runs g WHERE g.job=j.id AND g.paused=1)`).all();
    },
    waitingHandoffs(){
      return db.prepare('SELECT * FROM task_handoffs WHERE accepted IS NULL AND closed IS NULL AND ack_attempts<? AND COALESCE(ack_retry_at,0)<=? ORDER BY id LIMIT 100')
        .all(retryDelays.length,clock()).filter(handoffReady).slice(0,25);
    },
    claimHandoff(id,createMessage){
      return atomic(()=>{
        const record=batch.get(id);
        if(this.automationPaused()||!handoffReady(record))return null;
        const message=createMessage();
        db.prepare("UPDATE task_handoffs SET ack_attempted=?,request_message=?,ack_attempts=ack_attempts+1,ack_retry_at=NULL,ack_error='',ack_lease_until=? WHERE id=?")
          .run(clock(),message.id,clock()+taskLeaseMs,id);
        return message;
      });
    },
    finishHandoffDispatch(id,message,error=''){
      const record=batch.get(id);
      if(!record||record.accepted||record.request_message!==message||record.ack_error&&record.ack_lease_until==null)return;
      const reason=redactText(error||'执行已结束，但未提交接收回执。').slice(0,1600);
      const stopped=/已停止|用户.*停止|取消|拒绝/.test(reason);
      db.prepare('UPDATE task_handoffs SET ack_error=?,ack_retry_at=?,ack_attempts=?,ack_lease_until=NULL WHERE id=?')
        .run(reason,clock()+retryDelays[Math.min(record.ack_attempts-1,retryDelays.length-1)],stopped?retryDelays.length:record.ack_attempts,id);
      if(stopped||record.ack_attempts>=retryDelays.length){
        const notice=recordAlert(record,'handoff_retry_exhausted','交接待处理','交接 #'+id+' 未能接收，请检查后使用「重试接收交接」。'+reason,record.thread);
        return {notice};
      }
    },
    retryHandoff(id){
      const record=batch.get(id);
      if(!record||record.accepted||record.closed)throw Error('交接已接收或结束。');
      if(record.ack_attempted&&!handoffReady({...record,ack_attempts:0,ack_retry_at:0}))throw Error('交接仍在执行，请等待结束。');
      db.prepare("UPDATE task_handoffs SET ack_attempts=0,ack_retry_at=0,ack_error='',ack_lease_until=NULL,ack_attempted=NULL WHERE id=?").run(id);
      return describe(id);
    },
    heartbeat(id,message){
      coordination.check(id,message);
      return db.prepare("UPDATE assigned_tasks SET heartbeat_at=?,lease_until=? WHERE id=? AND run_message=? AND status='in_progress'")
        .run(clock(),clock()+taskLeaseMs,id,message).changes>0;
    },
    heartbeatHandoff(id,message){
      db.prepare('UPDATE task_handoffs SET ack_lease_until=? WHERE id=? AND request_message=? AND accepted IS NULL').run(clock()+taskLeaseMs,id,message);
    },
    currentRun(id,message){
      const task=get.get(id);
      return task?.run_message===message&&task.status==='in_progress';
    },
    readyTasks(){
      return db.prepare(`SELECT t.* FROM assigned_tasks t LEFT JOIN task_handoffs h ON h.id=t.handoff_id
        WHERE t.run_message IS NULL AND t.eligible_at<=? AND t.monitored=1
        AND t.status IN ('pending_check','pending_followup','pending_review','assigned','pending','retry_wait','finalize_pending','coordinating')
        AND COALESCE(t.retry_at,0)<=?
        AND NOT EXISTS(SELECT 1 FROM task_transfers tr WHERE tr.task_id=t.id AND tr.state='offered')
        AND (t.request_root IS NULL OR NOT EXISTS(SELECT 1 FROM assigned_tasks r WHERE r.id=t.request_root AND r.authorization_revoked=1))
        AND (t.publication_reply IS NULL OR NOT EXISTS(SELECT 1 FROM queued_chat_replies q WHERE q.message=t.publication_reply))
        AND (t.handoff_id IS NULL OR (h.accepted IS NOT NULL AND h.closed IS NULL))
        AND (t.depends_on IS NULL OR EXISTS(SELECT 1 FROM assigned_tasks p WHERE p.id=t.depends_on AND p.status='done' AND trim(p.result)<>''))
        ORDER BY t.id LIMIT 50`).all(clock(),clock());
    },
    claimTask(id,createMessage){
      return atomic(()=>{
        const task=get.get(id),now=clock();
        if(this.automationPaused()||!task||!readyStates.has(task.status)||task.run_message||task.eligible_at==null||task.eligible_at>now||task.retry_at>now||!dependencyReady(task)||
          coordination.pending(id)||
          (task.handoff_id&&(!batch.get(task.handoff_id)?.accepted||batch.get(task.handoff_id)?.closed)))return null;
        if(task.request_root&&get.get(task.request_root)?.authorization_revoked)return null;
        if(task.status!=='coordinating'&&automaticDelivery(task))return null;
        const message=createMessage();
        const finalizing=task.status==='finalize_pending';
        const kind=finalizing?'finalize':task.status==='coordinating'?'coordinate':'work';
        update(id,'in_progress',{actor:task.assignee_id,progress:task.progress||'工作台已启动负责人执行。'});
        db.prepare('UPDATE assigned_tasks SET run_message=?,attempt=attempt+1,heartbeat_at=?,lease_until=?,retry_at=NULL,run_kind=?,finalization_attempts=? WHERE id=?')
          .run(message.id,now,now+taskLeaseMs,kind,finalizing?task.finalization_attempts:0,id);
        db.prepare('INSERT INTO task_attempts(task,message,attempt,kind,started) VALUES(?,?,?,?,?)')
          .run(id,message.id,get.get(id).attempt,kind,now);
        return message;
      });
    },
    endedDispatches(){
      return db.prepare(`SELECT t.id,t.run_message,m.error FROM assigned_tasks t JOIN messages m ON m.id=t.run_message
        WHERE t.status='in_progress' AND m.status IN ('failed','interrupted','done') LIMIT 25`).all();
    },
    expiredDispatches(){
      return db.prepare("SELECT id,run_message FROM assigned_tasks WHERE status='in_progress' AND COALESCE(lease_until,0)<=? LIMIT 50").all(clock());
    },
    finishDispatch(id,message,error){
      const task=get.get(id);
      return atomic(()=>{
        coordination.endRun(id,message);
        if(task?.run_message!==message||task.status!=='in_progress')return task;
        db.prepare('UPDATE task_attempts SET ended=?,error=? WHERE message=?').run(clock(),redactText(error||'').slice(0,1800),message);
        const parked=coordination.park(task,message);
        if(parked)return parked;
        if(unresolvedReceipt(task))return recover(task,message,'外部操作结果待核对。','input');
        if(task.request_root&&!error&&childCards(task.id).some(card=>card.status!=='done')){
          return db.prepare("UPDATE assigned_tasks SET status='waiting_children',previous_run_message=run_message,run_message=NULL,lease_until=NULL,progress='已建立子卡，等待实际结果后继续。',updated_at=? WHERE id=? RETURNING *").get(iso(clock()),id);
        }
        if(error)return recover(task,message,error,recoveryKind(error));
        if(task.publication_reply&&task.run_kind!=='coordinate'&&automaticDelivery(get.get(task.request_root))){
          const files=deliveredAttachments(task.id).filter(file=>file.message===message);
          if(files.length)return update(id,'done',{actor:task.assignee_id,executionMessage:message,
            result:'实际交付附件见消息 #'+message+'。'});
        }
        if(task.finalization_attempts<1){
          const updated=db.prepare(`UPDATE assigned_tasks SET status='finalize_pending',finalization_attempts=finalization_attempts+1,
            previous_run_message=run_message,run_message=NULL,retry_at=?,lease_until=NULL,last_error='执行结束但未提交阶段结果，安排一次结果补录。',updated_at=? WHERE id=? RETURNING *`)
            .get(clock(),iso(clock()),id);
          log('task_result_finalize',updated,'system','安排结果补录，不重新执行原任务。');
          return updated;
        }
        const reason=error?'本次执行受阻。'+redactText(error).slice(0,1200):task.flow_stage==='review'?'执行已结束，但未提交审查结论。':
          task.flow_stage?'执行已结束，但未提交本阶段结果。':'执行已结束，等待负责人补录处理结果。';
        const updated=recover(task,message,reason,task.request_root?'coordinate':'input');
        const notice=task.flow_stage?recordAlert(updated,'task_stage_blocked','任务步骤受阻','任务卡 #'+id+'「'+task.title+'」'+reason,task.thread_id):null;
        return {...updated,notice};
      });
    },
    scan(){
      const now=clock();
      return atomic(()=>{
        const messages=[];
        for(const item of db.prepare('SELECT * FROM task_handoffs WHERE accepted IS NULL AND reminder_message IS NULL AND ack_due<=? LIMIT 25').all(now)){
          const note='交接 #'+item.id+'（'+item.phase+'）已超过 10 分钟，仍缺少大总管「已接收并启动」的回执。';
          const row=recordAlert(item,'handoff_ack_overdue','交接回执超时',note,item.thread);
          if(row){db.prepare('UPDATE task_handoffs SET reminder_message=? WHERE id=?').run(row.id,item.id);messages.push(row);}
        }
        for(const task of db.prepare(`SELECT t.* FROM assigned_tasks t LEFT JOIN task_handoffs h ON h.id=t.handoff_id
          WHERE t.monitored=1 AND t.status IN ('pending_check','pending_followup','pending_review','pending','assigned','in_progress','blocked','retry_wait','finalize_pending','waiting_input','waiting_approval')
            AND t.reminded_at IS NULL AND t.eligible_at<=? AND t.updated_at<=?
            AND (t.handoff_id IS NULL OR (h.accepted IS NOT NULL AND h.accepted<=? AND h.closed IS NULL)) LIMIT 50`)
          .all(now-taskStallMs,iso(now-taskStallMs),now-taskStallMs)){
          const owner=store.agentById(task.assignee_id)?.name||task.assignee_id;
          const note='任务卡 #'+task.id+'「'+task.title+'」在启动条件满足后已逾 '+(taskStallMs/60_000)+' 分钟无进展。负责人 '+owner+'。';
          const row=recordAlert(task,'task_board_inspection','任务停滞提醒',note,task.thread_id);
          if(row){db.prepare('UPDATE assigned_tasks SET reminded_at=? WHERE id=?').run(now,task.id);messages.push(row);}
        }
        return messages;
      });
    },
    automationPaused(){return store.setting('task_board_paused','0')==='1';},
    pauseAutomation(paused){store.setSetting('task_board_paused',paused?'1':'0');},
    needsBackground(){
      return Boolean(db.prepare(`SELECT 1 FROM task_handoffs WHERE closed IS NULL
        UNION ALL SELECT 1 FROM assigned_tasks WHERE monitored=1 AND status NOT IN ('done','cancelled') LIMIT 1`).get());
    }
  };
}
