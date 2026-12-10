import {createHash,randomUUID} from 'node:crypto';
import {redactText} from './tool-security.mjs';
import {withExecutionMode} from './execution-policy.mjs';
import {deliveryRequirements} from './managed-tasks.mjs';

export const transferReviewTools=new Set(['read_task_transfer','resolve_task_transfer']);
const settled=new Set(['done','cancelled']);
const defaultTimeoutMinutes=5,pageSize=24;
const effectKinds=new Set(['file','command','external']);
const clean=(value,max)=>redactText(String(value??'')).replace(/[\x00-\x1f\x7f]/gu,' ').trim().slice(0,max);
function savedJson(value,fallback){
  try{return JSON.parse(value)??fallback;}catch{return fallback;}
}

export function reportedEffects(value){
  let items;
  try{items=JSON.parse(value);}catch{throw Error('effects_json 必须是 JSON 数组。');}
  if(value.length>8000||!Array.isArray(items)||items.length>20)throw Error('一次最多补录 20 条副作用，合计最多 8000 字。');
  return items.map(item=>{
    if(!effectKinds.has(item?.kind)||!['done','failed','uncertain'].includes(item.state)||
      typeof item.target!=='string'||!item.target.trim()||item.reference!=null&&typeof item.reference!=='string'){
      throw Error('每条副作用须填写 kind（file、command 或 external）、target、state（done、failed 或 uncertain）及可选的 reference。');
    }
    return {kind:item.kind,target:clean(item.target,400),state:item.state,reference:clean(item.reference,190)};
  });
}

export function isTaskExecutionFollowup(content){
  const text=content.trim();
  if(/(?:[？?]\s*$|^\/|(?:先|只|仅)(?:讨论|评审|审阅|核对|看看)|如何|怎么|是否|能否|为什么)/u.test(text))return false;
  return /(?:继续|接着|按断点|照常)(?:$|[。！!\s]|处理|推进|下去|完成|执行|跑|办|做|剪|写|改|修|交付|任务)|(?:请|务必|记得|需要|现在|直接)[^。！？\n]{0,20}(?:执行|修改|删除|补齐|写入|生成|发出|重新|导出|发布|上传|修复|合并|交付|运行|提交)|(?:^|[：:，,\s])(?:执行|修改|删除|补齐|写入|生成|导出|发布|上传|修复|合并|交付|运行|提交)/u.test(text);
}

export function workbenchEffect(name,args,op){
  if(['run_command','run_tests','run_project_script','run_local_command'].includes(name)){
    return {kind:'command',target:args.command||args.file_path?[args.command||args.file_path,...(args.args||[])].join(' '):
      args.framework||op.target||name};
  }
  if(['write_file','delete_file','write_task_file','write_office_file','publish_chat_file','publish_project_artifact',
    'deliver_goal_file','create_folder','export_project_archive','git_commit','git_branch'].includes(name)){
    return {kind:'file',target:args.file_path||args.path||args.name||op.target||name};
  }
  if(['create_pr','git_push','desktop_input','open_app','open_saved_login','open_gemini_desktop'].includes(name)){
    return {kind:'external',target:args.url||args.connection_id||name};
  }
  return null;
}

export function createTaskCoordination({db,store,clock,get,atomic,log,ensureAssigneeProject}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_effects(
      id INTEGER PRIMARY KEY,task_id INTEGER NOT NULL REFERENCES assigned_tasks(id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL,step_key TEXT NOT NULL,actor_id TEXT NOT NULL,source TEXT NOT NULL,
      kind TEXT NOT NULL,target TEXT NOT NULL,state TEXT NOT NULL,reference TEXT NOT NULL DEFAULT '',
      updated INTEGER NOT NULL,UNIQUE(task_id,message_id,step_key)
    );
    CREATE TABLE IF NOT EXISTS task_transfers(
      id INTEGER PRIMARY KEY,task_id INTEGER NOT NULL REFERENCES assigned_tasks(id) ON DELETE CASCADE,
      from_bot_id TEXT NOT NULL,to_bot_id TEXT NOT NULL,dialogue_id INTEGER NOT NULL,
      state TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,mode TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',expected_output TEXT NOT NULL DEFAULT '',confidence REAL,
      review_message INTEGER,review_digest TEXT,review_offset INTEGER NOT NULL DEFAULT 0,
      prior_status TEXT,decision_note TEXT NOT NULL DEFAULT '',next_action TEXT NOT NULL DEFAULT '',
      resolved INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_transfers_pending ON task_transfers(task_id) WHERE state='offered';
    CREATE INDEX IF NOT EXISTS task_transfers_task ON task_transfers(task_id,id DESC);
    CREATE INDEX IF NOT EXISTS task_attempts_task ON task_attempts(task,message);
    CREATE INDEX IF NOT EXISTS operation_receipts_message ON operation_receipts(message);
    CREATE TABLE IF NOT EXISTS task_directions(
      task_id INTEGER NOT NULL REFERENCES assigned_tasks(id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL, instruction TEXT NOT NULL, PRIMARY KEY(task_id,message_id)
    );
  `);
  const transfer=db.prepare('SELECT * FROM task_transfers WHERE id=?');
  const pending=db.prepare("SELECT * FROM task_transfers WHERE task_id=? AND state='offered'");
  const latest=db.prepare('SELECT * FROM task_transfers WHERE task_id=? ORDER BY id DESC LIMIT 1');
  const accepted=db.prepare("SELECT * FROM task_transfers WHERE task_id=? AND state='accepted' ORDER BY id DESC LIMIT 1");
  const localQuery='SELECT id,message_id,actor_id,source,kind,target,state,reference,updated FROM task_effects WHERE task_id=?';
  const externalQuery=`SELECT id,project AS project_id,message AS message_id,agent AS actor_id,application,operation,state,updated
    FROM operation_receipts WHERE message IN (SELECT message FROM task_attempts WHERE task=?)`;
  const localEffects=db.prepare(localQuery+' ORDER BY id');
  const externalEffects=db.prepare(externalQuery+' ORDER BY id');
  const insertEffect=db.prepare(`INSERT INTO task_effects(task_id,message_id,step_key,actor_id,source,kind,target,state,reference,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,message_id,step_key) DO UPDATE SET
    target=excluded.target,state=excluded.state,reference=excluded.reference,updated=excluded.updated
    WHERE task_effects.state='running'`);
  const publicReceipt=({application,operation,...row})=>({
    ...row,source:'receipt',kind:'external',target:clean(application+' · '+operation,320),reference:'#'+row.id
  });
  const snapshotEffects=id=>[...localEffects.all(id),...externalEffects.all(id).map(publicReceipt)];
  const unsettled=db.prepare(`SELECT 1 FROM operation_receipts WHERE message IN (SELECT message FROM task_attempts WHERE task=?)
    AND state IN ('executing','uncertain') LIMIT 1`);
  const moments=db.prepare('SELECT instruction,message_id FROM task_directions WHERE task_id=? ORDER BY message_id DESC LIMIT 8');
  const current=t=>t&&get.get(t.task_id);
  const running=t=>t?.run_message!=null;
  const revoked=t=>t?.authorization_revoked||t?.request_root&&get.get(t.request_root)?.authorization_revoked;
  const available=id=>{
    const bot=store.agentById(id);
    return bot&&!bot.paused&&!bot.archived&&bot.tool_enabled?bot:null;
  };
  function record({id,message,actor,key,source,kind,target,state,reference}){
    const display=String(target||kind).replace(/(--(?:[a-z0-9_-]*token|api[-_]key|password|secret|cookie)\s+)(?:"[^"]*"|'[^']*'|\S+)/giu,
      '$1[REDACTED]');
    insertEffect.run(id,message,key,actor,source,kind,clean(display,400),state,clean(reference,190),clock());
  }
  function assertOwner(id,message,actor){
    const task=get.get(id);
    if(task?.assignee_id===actor&&task.run_message===message&&task.status==='in_progress'&&!revoked(task))return task;
    if(task)log('task_owner_check',task,actor,'操作与当前任务负责人或执行轮次不符，已由工作台拦下。','denied');
    throw Error('该轮任务已失效，当前操作需要由任务卡的现任负责人在有效执行轮次内调用。');
  }
  function close(row,task,state,note,actor=row.from_bot_id){
    db.prepare('UPDATE task_transfers SET state=?,decision_note=?,resolved=? WHERE id=?')
      .run(state,clean(note,700),clock(),row.id);
    log('task_transfer_'+state,task,actor,'接手 #'+row.id+' · '+clean(note,700));
    if(state!=='accepted'&&row.prior_status==='in_progress'&&task.status==='pending'&&!running(task)){
      const uncertain=unsettled.get(task.id);
      db.prepare('UPDATE assigned_tasks SET status=?,progress=?,last_error=?,blocker_type=?,updated_at=? WHERE id=?')
        .run(uncertain?'waiting_input':'pending','接手未生效，原负责人保留已保存断点。'+clean(note,500),
          uncertain?'外部操作结果待核对，请先处理对应回执。':'',uncertain?'input':'',new Date(clock()).toISOString(),task.id);
    }
  }
  function expire(){
    for(const row of db.prepare("SELECT * FROM task_transfers WHERE state='offered'").all()){
      const task=current(row);
      if(settled.has(task.status)||revoked(task)||task.assignee_id!==row.from_bot_id||
        row.prior_status==='in_progress'&&task.status!=='pending'||store.project(task.project_id).archived){
        close(row,task,'superseded','任务状态或授权已变更。');
      }else if(row.expires<=clock()){
        close(row,task,'expired','接手确认超时。');
      }else if(!available(row.to_bot_id)){
        close(row,task,'rejected','接手 Bot 当前不可用。');
      }
    }
  }
  function requireReview(id,{actor,message}){
    const row=transfer.get(id),task=current(row);
    if(!row||row.state!=='offered'||row.expires<=clock()||row.to_bot_id!==actor||row.review_message!==message||
      task.assignee_id!==row.from_bot_id||running(task)||task.status!=='pending'||revoked(task)||
      store.project(task.project_id).archived||!available(actor)){
      throw Error('接手审阅已失效，或当前接手人和私聊执行轮次不匹配。');
    }
    return {row,task};
  }
  function snapshot(row,task){
    const effects=snapshotEffects(task.id);
    const data={
      transfer_id:row.id,task_id:task.id,owner_bot_id:task.assignee_id,recipient_bot_id:row.to_bot_id,
      expires:row.expires,project_id:task.project_id,origin_thread_id:task.thread_id,execution_mode:row.mode,
      objective:clean(task.description,8000),handoff_note:row.note,confidence:row.confidence,
      expected_output:row.expected_output||'按原任务要求交付实际成果与验收证据',
      checkpoint:savedJson(task.checkpoint_json,{}),evidence:savedJson(task.evidence_json,[]),
      result_summary:clean(task.result,1500),directions:moments.all(task.id).reverse(),effects
    };
    const digest=createHash('sha256').update(JSON.stringify(data)).digest('hex');
    return {data,digest};
  }
  return {
    pending:id=>pending.get(id),
    latestAccepted:id=>accepted.get(id),
    assertOwner,
    linkedTask(thread,content,quote){
      const explicit=content.match(/(?:任务卡|任務卡|task\s*card)\s*#\s*(\d+)\b/iu);
      if(explicit)return db.prepare('SELECT * FROM assigned_tasks WHERE thread_id=? AND id=?').get(thread,Number(explicit[1]));
      if(!quote)return null;
      return db.prepare(`SELECT t.* FROM assigned_tasks t WHERE t.thread_id=? AND
        (t.publication_reply=? OR t.id=(SELECT task FROM task_attempts WHERE message=?)) LIMIT 1`).get(thread,quote,quote);
    },
    addDirection(task,createMessage,content){
      return atomic(()=>{
        if(settled.has(task.status))throw Error('这张任务卡已结束，请发布后续任务。');
        const message=createMessage();
        db.prepare('INSERT INTO task_directions(task_id,message_id,instruction) VALUES(?,?,?)')
          .run(task.id,message.id,redactText(content).slice(0,3000));
        return message;
      });
    },
    directions:id=>moments.all(id).reverse(),
    hasNewDirection(id,message){
      return Boolean(db.prepare('SELECT 1 FROM task_directions WHERE task_id=? AND message_id>? LIMIT 1').get(id,message));
    },
    guidance(id,message){
      const task=get.get(id);
      if(task?.run_message!==message||task.status!=='in_progress'||!task.coordination_warning)return null;
      return {warning:task.coordination_warning,directions:moments.all(id).filter(item=>item.message_id>message).reverse()};
    },
    check(id,message){
      const task=get.get(id);
      if(task?.run_message!==message||task.status!=='in_progress')return;
      const run=db.prepare('SELECT m.sender,a.started FROM task_attempts a JOIN messages m ON m.id=a.message WHERE a.task=? AND a.message=?')
        .get(id,message);
      if(!run)return;
      const checkpoint=savedJson(task.checkpoint_json,{});
      const fileExpected=deliveryRequirements(task.description).file||
        /(?:交付|下载|导出|输出)[^。！？\n]{0,30}\bMP4\b/iu.test(task.description);
      const actionRecorded=clock()-run.started>=90_000&&db.prepare("SELECT 1 FROM task_effects WHERE task_id=? AND message_id=? AND state='done' LIMIT 1").get(id,message);
      const warning=run.sender!==task.assignee_id?'执行消息与当前负责人不一致，请核对派发归属。':
        unsettled.get(id)?'存在正在执行或待核对的外部回执，依据实际回执核验产出，避免重复提交。':
        this.hasNewDirection(id,message)?'群聊更新了当前任务要求。继续执行前请读取任务卡和最新补充。':
        actionRecorded&&fileExpected&&!checkpoint.evidence?.length?'任务要求交付文件。请核对实际文件并在检查点保存成果引用。':
        actionRecorded&&!checkpoint.next_action?'已记录执行动作，请对照任务目标补存产出引用及下一步。':'';
      if(warning===task.coordination_warning)return;
      db.prepare('UPDATE assigned_tasks SET coordination_warning=? WHERE id=?').run(warning,id);
      if(warning)log('task_coordination_check',task,'system',warning,'warning');
    },
    async runEffect(scope,effect,execute,signal){
      signal.throwIfAborted();
      assertOwner(scope.id,scope.message,scope.actor);
      const key=randomUUID();
      const item={...scope,...effect,key,source:'workbench'};
      record({...item,state:'running'});
      try{
        const result=await execute(signal);
        const exit=result?.exit_code;
        const reference=Number.isInteger(exit)?'exit='+exit:result?.receipt_id?'回执 #'+result.receipt_id:
          result?.artifact_id?'成果 #'+result.artifact_id:result?.attachment?.id?'附件 #'+result.attachment.id:'';
        record({...item,reference,state:signal.aborted?'uncertain':Number.isInteger(exit)&&exit!==0?'failed':'done'});
        return result;
      }catch(error){
        record({...item,state:'uncertain'});
        throw error;
      }
    },
    nativeEffect(scope,effect){
      if(!effectKinds.has(effect.kind)||!['running','done','failed','declined'].includes(effect.state))return;
      const task=get.get(scope.id);
      if(!task)return;
      const changedOwner=task.assignee_id!==scope.actor||task.run_message!==scope.message||task.status!=='in_progress';
      if(changedOwner){
        const previous=db.prepare('SELECT 1 FROM task_effects WHERE task_id=? AND message_id=? AND step_key=?')
          .get(scope.id,scope.message,effect.key);
        if(!previous)log('task_owner_check',task,scope.actor,'检测到原生 CLI 动作的归属或执行轮次已变更，请核对其结果。','warning');
      }
      record({...scope,...effect,state:effect.state==='declined'?'rejected':effect.state,source:'native'});
    },
    report(task,message,actor,items=[]){
      for(const effect of items){
        const key=createHash('sha256').update(JSON.stringify(effect)).digest('hex');
        record({id:task.id,message:message??task.run_message??0,actor,key,source:'reported',...effect});
      }
    },
    endRun(id,message){
      db.prepare("UPDATE task_effects SET state='uncertain',updated=? WHERE task_id=? AND message_id=? AND state='running'")
        .run(clock(),id,message);
    },
    offer(id,{actor,message,recipient,note,mode,expectedOutput,confidence=null,timeoutMinutes=defaultTimeoutMinutes}){
      return atomic(()=>{
        const task=assertOwner(id,message,actor);
        const other=available(recipient);
        if(!other||recipient===actor)throw Error('请选择另一位已启用工具的可用 Bot。');
        if(task.run_kind!=='work'||task.flow_stage==='request_root')throw Error('请由执行卡的负责人发起接手。');
        if(mode!=='full'&&recipient!=='steward'&&!store.isProjectAssigned(task.project_id,recipient)){
          throw Error('接手 Bot 需要已加入当前项目。');
        }
        expire();
        const prior=pending.get(id);
        if(prior?.to_bot_id===recipient)return prior;
        if(prior)throw Error('已有接手流程正在核对。');
        const dialogue=store.botDialogue(task.project_id,store.agentById(actor),other);
        const now=clock();
        const row=db.prepare(`INSERT INTO task_transfers(task_id,from_bot_id,to_bot_id,dialogue_id,state,created,
          expires,mode,note,expected_output,confidence) VALUES(?,?,?,?,'offered',?,?,?,?,?,?) RETURNING *`)
          .get(id,actor,recipient,dialogue.id,now,now+timeoutMinutes*60_000,mode||'tiered',clean(note,1500),
            clean(expectedOutput,500),confidence);
        log('offer_task_transfer',task,actor,'已发起接手 #'+row.id+'，接手 Bot '+recipient+'。');
        return row;
      });
    },
    park(task,message){
      const row=pending.get(task.id);
      if(!row||row.expires<=clock())return null;
      db.prepare("UPDATE task_transfers SET prior_status=? WHERE id=?").run(task.status,row.id);
      return db.prepare(`UPDATE assigned_tasks SET status='pending',previous_run_message=?,run_message=NULL,
        retry_at=NULL,lease_until=NULL,updated_at=? WHERE id=? RETURNING *`).get(message,new Date(clock()).toISOString(),task.id);
    },
    waiting(){
      return atomic(()=>{
        expire();
        return db.prepare(`SELECT r.* FROM task_transfers r JOIN assigned_tasks t ON t.id=r.task_id
          WHERE r.state='offered' AND r.review_message IS NULL AND t.run_message IS NULL AND t.status='pending'
          ORDER BY r.id LIMIT 25`).all();
      });
    },
    claim(id,createMessage){
      return atomic(()=>{
        const row=transfer.get(id),task=current(row);
        if(!row||row.state!=='offered'||row.review_message||row.expires<=clock()||task.status!=='pending'||running(task)||revoked(task))return null;
        const message=createMessage();
        db.prepare('UPDATE task_transfers SET review_message=? WHERE id=?').run(message.id,id);
        return message;
      });
    },
    skipReview(id,reason){
      return atomic(()=>{
        const row=transfer.get(id);
        if(row?.state==='offered'&&!row.review_message)close(row,current(row),'rejected',reason);
      });
    },
    read(id,principal,offset=0){
      return atomic(()=>{
        const {row,task}=requireReview(id,principal),{data,digest}=snapshot(row,task);
        const seen=row.review_digest===digest?row.review_offset:0;
        if(offset>seen)throw Error('请从副作用清单第一页起按顺序核对。');
        const next=Math.min(data.effects.length,offset+pageSize);
        db.prepare('UPDATE task_transfers SET review_digest=?,review_offset=? WHERE id=?').run(digest,Math.max(seen,next),id);
        return {...data,effects:data.effects.slice(offset,next),effect_count:data.effects.length,snapshot_digest:digest,
          next_offset:next<data.effects.length?next:null};
      });
    },
    resolve(id,principal,{accept,digest,nextAction,note}){
      return atomic(()=>{
        const {row,task}=requireReview(id,principal);
        if(!accept){
          close(row,task,'rejected',note||'接手人拒绝。',principal.actor);
          return transfer.get(id);
        }
        const view=snapshot(row,task),next=clean(nextAction,700);
        if(!next||!digest||digest!==row.review_digest||digest!==view.digest||row.review_offset<view.data.effects.length){
          throw Error('请读取最新完整清单，提交核对版本和明确的续跑步骤。');
        }
        if(view.data.effects.some(item=>item.state==='running'||item.state==='executing')){
          throw Error('仍有动作正在执行，请等该动作结算后重新核对。');
        }
        withExecutionMode(row.mode,()=>ensureAssigneeProject(task.project_id,row.to_bot_id,row.from_bot_id,'接手 Bot'));
        const checkpoint={...view.data.checkpoint,next_action:next};
        const status=view.data.effects.some(item=>item.source==='receipt'&&item.state==='uncertain')?'waiting_input':'pending';
        db.prepare(`UPDATE assigned_tasks SET assignee_id=?,original_assignee=?,status=?,checkpoint_json=?,progress=?,
          last_error=?,blocker_type=?,retry_count=0,retry_at=NULL,finalization_attempts=0,updated_at=? WHERE id=?`)
          .run(row.to_bot_id,row.to_bot_id,status,JSON.stringify(checkpoint),'已核对副作用，从此处继续：'+next,
            status==='waiting_input'?'外部操作结果待核对，请先处理对应回执。':'',status==='waiting_input'?'input':'',
            new Date(clock()).toISOString(),task.id);
        db.prepare('UPDATE task_transfers SET next_action=? WHERE id=?').run(next,id);
        close(row,task,'accepted','已核对并接手。',principal.actor);
        return transfer.get(id);
      });
    },
    finishReview(id,message,reason){
      return atomic(()=>{
        const row=transfer.get(id);
        if(row?.state!=='offered'||row.review_message!==message)return;
        if(row.expires<=clock())close(row,current(row),'expired','接手确认超时。');
        else close(row,current(row),'rejected',reason||'接手 Bot 未提交核对确认。');
      });
    },
    recoverReviews(){
      for(const row of db.prepare(`SELECT r.* FROM task_transfers r JOIN messages m ON m.id=r.review_message
        WHERE r.state='offered' AND m.status IN ('done','failed','interrupted')`).all()){
        this.finishReview(row.id,row.review_message,'接手执行结束，未收到有效确认。');
      }
    },
    overview(id){
      const task=get.get(id),row=latest.get(id),counts=db.prepare(`SELECT
        (SELECT COUNT(*) FROM task_effects WHERE task_id=?) +
        (SELECT COUNT(*) FROM operation_receipts WHERE message IN (SELECT message FROM task_attempts WHERE task=?)) AS total`).get(id,id);
      const effects=[...db.prepare(localQuery+' ORDER BY id DESC LIMIT 8').all(id),
        ...db.prepare(externalQuery+' ORDER BY id DESC LIMIT 8').all(id).map(publicReceipt)];
      return {owner_bot_id:task?.assignee_id,effect_count:counts.total,
        recent_effects:effects.sort((a,b)=>new Date(b.updated)-new Date(a.updated)).slice(0,8),
        warning:task?.status==='in_progress'?task.coordination_warning:'',
        transfer:row?{id:row.id,from_bot_id:row.from_bot_id,to_bot_id:row.to_bot_id,state:row.state,dialogue_id:row.dialogue_id,
          review_message:row.review_message,expires:row.expires,decision_note:row.decision_note,next_action:row.next_action}:null};
    }
  };
}
