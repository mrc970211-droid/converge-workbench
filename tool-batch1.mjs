import {formatSchedule} from './steward.mjs';
import {cliCatalog} from './cli-catalog.mjs';
import {BATCH1_TOOL_MAP,LEVEL4_FORBIDDEN_CAPABILITIES} from './tool-registry.mjs';

const DEFAULT_MAX_MESSAGE_ROUNDS=3;

function parseAllowedTools(raw){
  if(!raw)return null;
  try{
    const parsed=JSON.parse(raw);
    return Array.isArray(parsed)?parsed:null;
  }catch{return null;}
}

function sanitizeBot(bot){
  return {
    id:bot.id,
    project_id:bot.project,
    name:bot.name,
    backend:bot.backend,
    model:bot.model,
    effort:bot.effort,
    description:bot.description||'',
    section:bot.section||null,
    paused:Boolean(bot.paused),
    archived:Boolean(bot.archived),
    tool_enabled:Boolean(bot.tool_enabled),
    allowed_tools:parseAllowedTools(bot.allowed_tools)
  };
}

function sanitizeBotFull(bot){
  return {
    ...sanitizeBot(bot),
    role:bot.role||'',
    folder:bot.folder
  };
}

function cleanText(value,label,max=80,blank=false){
  if(typeof value!=='string')throw Error(label+'须为文字。');
  const trimmed=value.trim();
  if((!blank&&!trimmed)||trimmed.length>max||/[\u0000-\u001f\u007f]/u.test(trimmed)){
    throw Error(label+'格式无效，限 '+(blank?0:1)+' 至 '+max+' 字。');
  }
  return trimmed;
}

function validTimeZone(zone){
  if(!zone)return Intl.DateTimeFormat().resolvedOptions().timeZone;
  try{return new Intl.DateTimeFormat('en-US',{timeZone:String(zone)}).resolvedOptions().timeZone;}
  catch{throw Error('时区格式无效。');}
}

function validateAllowedToolsList(list,allToolNames){
  if(!Array.isArray(list)||list.length>40)throw Error('工具清单须为最多 40 项的名称数组。');
  const unique=[...new Set(list.map(item=>String(item||'').trim()).filter(Boolean))];
  for(const name of unique){
    if(LEVEL4_FORBIDDEN_CAPABILITIES.includes(name))throw Error('安全策略禁止授予 4 级能力：'+name);
    if(allToolNames&&!allToolNames.has(name))throw Error('未知的工具名称：'+name);
  }
  return unique;
}

export function createRateLimiter(){
  const buckets=new Map();
  return {
    check(key,{windowMs,max}){
      const now=Date.now();
      const history=(buckets.get(key)||[]).filter(ts=>now-ts<windowMs);
      if(history.length>=max){
        const retrySec=Math.max(1,Math.ceil((windowMs-(now-history[0]))/1000));
        throw Error('操作频率已达上限（每 '+Math.round(windowMs/1000)+' 秒最多 '+max+' 次），请 '+retrySec+' 秒后再试。');
      }
      history.push(now);
      buckets.set(key,history);
    },
    reset(){buckets.clear();}
  };
}

export function createBatch1Handlers({
  store,
  allToolNames,
  rateLimiter,
  isBusy,
  stopAgent,
  sendMessageToTarget,
  announceQuestion,
  pushNotification,
  triggerRoutines,
  onModelChanged,
  onChanged,
  permissionPrincipal
}){
  function requireSteward(grant){
    if(!grant?.agent?.tool_enabled)throw Error('当前 Bot 未启用工具权限。');
  }

  function findBot(botId,projectId){
    if(typeof botId!=='string'||!/^[a-z0-9_-]{1,64}$/i.test(botId.trim()))throw Error('Bot ID 格式无效。');
    const bot=store.agentById(botId.trim(),projectId??null);
    if(!bot)throw Error('找不到指定的 Bot：'+botId);
    return bot;
  }

  function assertNotSelfOrPrivilegeEscalation(grant,targetBotId,args={}){
    if(targetBotId===grant.agent.id||targetBotId==='steward'){
      throw Error('安全策略（4 级）禁止 Bot 修改自己的设定、权限或工具清单。');
    }
    for(const forbidden of ['permission','approval_mode','tool_enabled','disable_approval']){
      if(Object.hasOwn(args,forbidden)){
        throw Error('安全策略（4 级）禁止通过工具修改权限或关闭审批：'+forbidden);
      }
    }
  }

  async function runLevel1(toolName,args,grant){
    const spec=BATCH1_TOOL_MAP.get(toolName);
    if(spec?.stewardOnly)requireSteward(grant);
    if(spec?.rateLimit&&grant.executionMode!=='full')rateLimiter.check(grant.agent.id+':'+toolName,spec.rateLimit);

    if(toolName==='list_bots'){
      const projectId=args.project_id??null;
      if(projectId!=null)store.project(projectId);
      const bots=store.allAgents(projectId,{includeArchived:args.include_archived===true}).map(sanitizeBot);
      return {bots,total:bots.length};
    }

    if(toolName==='get_bot'){
      const bot=findBot(args.bot_id,args.project_id);
      return {bot:sanitizeBotFull(bot)};
    }

    if(toolName==='list_groups'){
      if(args.project_id!=null)store.project(args.project_id);
      const {threads}=store.catalog();
      const groups=threads
        .filter(item=>args.project_id==null||item.project===args.project_id)
        .map(item=>({id:item.id,project_id:item.project,name:item.name}));
      return {groups,total:groups.length};
    }

    if(toolName==='list_projects'){
      const {projects}=store.catalog();
      return {projects:projects.map(p=>({id:p.id,name:p.name,folder:p.folder})),total:projects.length};
    }

    if(toolName==='get_logs'){
      const logs=store.audit.queryLogs({
        actorId:grant.agent.id==='steward'?args.actor_id:grant.agent.id,
        toolName:args.tool_name,
        status:args.status,
        limit:args.limit??30
      });
      return {logs,total:logs.length};
    }

    if(toolName==='get_usage'){
      const all=store.diagnostics.usageSummary();
      const usage=args.backend?all.filter(item=>item.backend===args.backend):all;
      const result={usage};
      if(args.include_quota){
        const targets=args.backend?[args.backend]:['codex','antigravity'];
        const quotas={};
        for(const name of targets){
          try{
            const catalog=await cliCatalog(name,false);
            quotas[name]={status:catalog.status,quota:catalog.quota||[],...(catalog.reason?{reason:catalog.reason}:{})};
          }catch(error){
            quotas[name]={status:'unavailable',quota:[],reason:error.message};
          }
        }
        result.quotas=quotas;
      }
      return result;
    }

    if(toolName==='move_bot'){
      const bot=findBot(args.bot_id,args.project_id??grant.scope);
      if(bot.id==='steward')throw Error('大总管不能移动分组。');
      const section=cleanText(args.section,'分组',80,true);
      if(!store.moveAgent(bot.project,bot.name,section))throw Error('找不到可移动的 Bot。');
      onChanged?.();
      return {project_id:bot.project,bot_id:bot.id,section:section||null};
    }

    if(toolName==='archive_bot'){
      const bot=findBot(args.bot_id,args.project_id);
      if(bot.id==='steward')throw Error('大总管不能归档。');
      stopAgent?.(bot.id);
      store.setAgentArchived(bot.project,bot.id,true);
      onChanged?.();
      return {project_id:bot.project,bot_id:bot.id,archived:true,paused:true,reason:args.reason||''};
    }

    if(toolName==='pause_bot'){
      const bot=findBot(args.bot_id,args.project_id);
      if(grant.agent.id!=='steward'&&bot.id!==grant.agent.id){
        throw Error('普通 Bot 只能暂停自己，不能暂停其他 Bot。');
      }
      const result={project_id:bot.project,bot_id:bot.id,paused:true,reason:args.reason||''};
      if(grant.context?.selfTest)return {...result,dry_run:true};
      stopAgent?.(bot.id);
      store.setAgentPaused(bot.project,bot.id,true);
      onChanged?.();
      return result;
    }

    if(toolName==='resume_bot'){
      const bot=findBot(args.bot_id,args.project_id);
      store.setAgentPaused(bot.project,bot.id,false);
      if(bot.archived)store.setAgentArchived(bot.project,bot.id,false);
      onChanged?.();
      return {project_id:bot.project,bot_id:bot.id,paused:false,archived:false};
    }

    if(toolName==='send_message'){
      const content=String(args.content||'').trim();
      if(!content||content.length>12000)throw Error('消息内容限 1 至 12,000 字。');
      const maxRounds=Math.min(args.max_rounds??5,grant.context?.maxMessageRounds??DEFAULT_MAX_MESSAGE_ROUNDS);
      const nextRound=(grant.context?.messageRound??0)+1;
      if(nextRound>maxRounds){
        throw Error('已达跨 Bot 消息轮数上限（'+maxRounds+' 轮），已停止派发以防止互相回复死循环。');
      }
      if(!sendMessageToTarget)throw Error('当前上下文不支持发送跨对话消息。');
      const result=await sendMessageToTarget({
        sender:grant.agent,
        parentTask:grant.context?.boardTask??null,
        permissionOrigin:permissionPrincipal(grant),
        sourceThread:grant.thread,sourceMessage:grant.context?.message??grant.turn,
        sourceSignal:grant.signal,botChain:[...new Set([...(grant.context?.botChain||[]),grant.agent.id])],
        targetType:args.target_type,
        targetId:args.target_id,
        projectId:args.project_id??grant.scope,
        content,
        round:nextRound,
        maxRounds
      });
      return {...result,round:nextRound,max_rounds:maxRounds};
    }

    if(toolName==='ask_user'){
      const question=String(args.question||'').trim();
      if(!question||question.length>2000)throw Error('问题内容限 1 至 2,000 字。');
      const text='【需要你的回答】\n'+question+(args.context?'\n\n背景：'+String(args.context).slice(0,1000):'');
      const msg=announceQuestion?announceQuestion(grant.thread,grant.agent.id,text,grant.turn):null;
      return {asked:true,message_id:msg?.id??null,question};
    }

    if(toolName==='notify_user'){
      const title=cleanText(args.title,'通知标题',120);
      const message=String(args.message||'').trim();
      if(!message||message.length>4000)throw Error('通知内容限 1 至 4,000 字。');
      const priority=args.priority||'normal';
      const record=store.audit.recordNotification({
        actorId:grant.agent.id,
        projectId:grant.scope,
        threadId:grant.thread.id,
        title,
        message,
        priority
      });
      pushNotification?.(record);
      return {notification_id:record.id,delivered:true,title:record.title,priority:record.priority};
    }

    if(toolName==='list_routines'){
      const list=store.allRoutines({agent:args.agent_id??null,project:args.project_id??null});
      return {
        routines:list.map(r=>({
          ...r,
          enabled:Boolean(r.enabled),
          schedule:formatSchedule(r.week_day,r.minute),
          today_runs:store.routineDailyRunCount(r.id),
          last_run_at:store.routineLastRunAt(r.id)
        })),
        total:list.length
      };
    }

    if(toolName==='get_routine_runs'){
      const routine=store.routineById(args.routine_id);
      if(!routine)throw Error('找不到指定排程 #'+args.routine_id+'。');
      const limit=Math.max(1,Math.min(50,args.limit??20));
      const runs=store.work.routineRuns(routine.id).slice(0,limit);
      return {routine_id:routine.id,title:routine.title,runs,total:runs.length};
    }

    if(toolName==='rerun_routine'){
      const routine=store.routineById(args.routine_id);
      if(!routine)throw Error('找不到指定排程 #'+args.routine_id+'。');
      const todayRuns=store.routineDailyRunCount(routine.id);
      if(todayRuns>=routine.daily_limit){
        throw Error('排程 #'+routine.id+' 已达每日执行额度上限（'+todayRuns+'/'+routine.daily_limit+' 次）。');
      }
      const lastRunAt=store.routineLastRunAt(routine.id);
      const minGapMs=(routine.min_interval_minutes||30)*60*1000;
      if(lastRunAt&&Date.now()-lastRunAt<minGapMs){
        const waitMins=Math.ceil((minGapMs-(Date.now()-lastRunAt))/60000);
        throw Error('排程 #'+routine.id+' 受频率上限限制（最小间隔 '+routine.min_interval_minutes+' 分钟），请约 '+waitMins+' 分钟后再重跑。');
      }
      const slot='manual-'+Date.now();
      store.work.queueRoutine(routine.id,slot,permissionPrincipal(grant));
      triggerRoutines?.();
      return {routine_id:routine.id,queued:true,slot,today_runs:todayRuns+1,daily_limit:routine.daily_limit};
    }

    return undefined;
  }

  function prepareLevel2Or3(toolName,args,grant){
    const spec=BATCH1_TOOL_MAP.get(toolName);
    if(spec?.stewardOnly)requireSteward(grant);

    if(toolName==='request_approval'){
      const action=cleanText(args.action,'操作名称',120);
      const detail=String(args.detail||'').trim();
      if(!detail||detail.length>2000)throw Error('说明内容限 1 至 2,000 字。');
      return {
        forceInteractive:true,
        target:'请求批准「'+action+'」：'+detail+(args.reason?'（原因：'+String(args.reason).slice(0,300)+'）':''),
        changes:false,
        run:()=>({decision:'approved',action,detail})
      };
    }

    if(toolName==='update_bot_settings'){
      assertNotSelfOrPrivilegeEscalation(grant,args.bot_id,args);
      const bot=findBot(args.bot_id,args.project_id);
      assertNotSelfOrPrivilegeEscalation(grant,bot.id,args);
      const changes={};
      if(args.name!==undefined)changes.name=cleanText(args.name,'Bot 名称',32);
      if(args.description!==undefined)changes.description=cleanText(args.description,'Bot 描述',320,true);
      if(args.role!==undefined){
        const role=String(args.role).trim();
        if(!role||role.length>6000)throw Error('系统规则（role）限 1 至 6,000 字。');
        changes.role=role;
      }
      if(args.backend!==undefined)changes.backend=cleanText(args.backend,'后端',80);
      if(args.model!==undefined)changes.model=cleanText(args.model,'模型 ID',100);
      if(args.effort!==undefined)changes.effort=cleanText(args.effort,'推理强度',24);
      if(args.allowed_tools!==undefined){
        changes.allowed_tools=validateAllowedToolsList(args.allowed_tools,allToolNames);
      }
      if(!Object.keys(changes).length)throw Error('请至少提供一项要修改的设定。');

      const before=sanitizeBotFull(bot);
      const summary='修改 Bot「'+bot.name+'」('+bot.id+') 设定：'+Object.keys(changes).join('、');
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:bot.project,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{bot_id:bot.id,project_id:bot.project,before,changes}
      });

      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:async()=>{
          const current=store.agentById(bot.id,bot.project);
          if(!current)throw Error('目标 Bot 已不存在。');
          const modelChanged=(changes.backend!==undefined&&changes.backend!==current.backend)||
            (changes.model!==undefined&&changes.model!==current.model);
          store.saveAgent(bot.project,bot.id,{
            name:changes.name??current.name,
            description:changes.description??current.description,
            role:changes.role??current.role,
            backend:changes.backend??current.backend,
            model:changes.model??current.model,
            effort:changes.effort??current.effort,
            allowed_tools:changes.allowed_tools!==undefined?changes.allowed_tools:parseAllowedTools(current.allowed_tools)
          });
          let selfTest=null;
          if(modelChanged&&onModelChanged){
            selfTest=await onModelChanged(bot.id,bot.project,'update_bot_settings');
          }
          const updated=sanitizeBotFull(store.agentById(bot.id,bot.project));
          return {applied:true,draft_id:draft.id,bot:updated,changes:Object.keys(changes),...(selfTest?{self_test:selfTest}:{})};
        }
      };
    }

    if(toolName==='create_bot'){
      const projectId=args.project_id??grant.scope;
      const project=store.project(projectId);
      const botName=cleanText(args.name,'Bot 名称',32);
      const role=String(args.role||'').trim();
      if(!role||role.length>6000)throw Error('角色规则（role）限 1 至 6,000 字。');
      if(store.agents(projectId).some(a=>a.name===botName))throw Error('该项目已有同名 Bot：'+botName);
      const allowedTools=args.allowed_tools!==undefined?validateAllowedToolsList(args.allowed_tools,allToolNames):null;
      const section=args.section!==undefined?cleanText(args.section,'分组',80,true):'';
      const payload={
        project_id:projectId,
        name:botName,
        role,
        description:args.description!==undefined?cleanText(args.description,'描述',320,true):'',
        backend:args.backend||'codex',
        model:args.model||'預設模型',
        effort:args.effort||'預設',
        section,
        allowed_tools:allowedTools,
        approval_mode:'ask'
      };
      const summary='在项目「'+project.name+'」新建 Bot「'+botName+'」（后端：'+payload.backend+'）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const botId=store.saveAgent(projectId,null,payload);
          if(payload.section)store.moveAgent(projectId,payload.name,payload.section);
          return {created:true,draft_id:draft.id,bot:sanitizeBotFull(store.agentById(botId,projectId))};
        }
      };
    }

    if(toolName==='clone_bot'){
      const source=findBot(args.source_bot_id,args.project_id);
      const targetProjectId=args.target_project_id??source.project;
      const project=store.project(targetProjectId);
      const newName=cleanText(args.new_name,'新 Bot 名称',32);
      if(store.agents(targetProjectId).some(a=>a.name===newName))throw Error('目标项目已有同名 Bot：'+newName);
      const payload={
        source_bot_id:source.id,
        project_id:targetProjectId,
        name:newName,
        role:source.role,
        description:args.description!==undefined?cleanText(args.description,'描述',320,true):source.description,
        backend:source.backend,
        model:source.model,
        effort:source.effort,
        color:source.color,
        allowed_tools:parseAllowedTools(source.allowed_tools),
        approval_mode:'ask'
      };
      const summary='复制 Bot「'+source.name+'」为「'+newName+'」（目标项目：'+project.name+'）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:targetProjectId,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const botId=store.saveAgent(targetProjectId,null,payload);
          return {created:true,draft_id:draft.id,cloned_from:source.id,bot:sanitizeBotFull(store.agentById(botId,targetProjectId))};
        }
      };
    }

    if(toolName==='create_routine'){
      const projectId=args.project_id??grant.scope;
      const project=store.project(projectId);
      const agentId=args.agent_id||'steward';
      const agent=store.agentById(agentId);
      if(!agent)throw Error('找不到执行排程的 Bot：'+agentId);
      const thread=args.thread_id?store.thread(args.thread_id):grant.thread;
      const title=cleanText(args.title,'排程内容',180);
      const weekDay=args.week_day??null;
      const minute=args.minute??540;
      const zone=validTimeZone(args.zone);
      const minIntervalMinutes=args.min_interval_minutes??30;
      const dailyLimit=args.daily_limit??12;
      const payload={
        agent_id:agent.id,
        project_id:projectId,
        thread_id:thread.id,
        title,
        weekDay,
        minute,
        zone,
        minIntervalMinutes,
        dailyLimit
      };
      const summary='新建定时排程「'+title+'」（'+formatSchedule(weekDay,minute)+'，最小间隔 '+minIntervalMinutes+' 分钟，每日上限 '+dailyLimit+' 次）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:project.id,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const created=store.createRoutineWithLimits(agent.id,projectId,thread.id,{...payload,permissionOrigin:permissionPrincipal(grant)});
          return {created:true,draft_id:draft.id,routine:{...created,enabled:Boolean(created.enabled),schedule:formatSchedule(created.week_day,created.minute)}};
        }
      };
    }

    if(toolName==='update_routine'){
      const existing=store.routineById(args.routine_id);
      if(!existing)throw Error('找不到排程 #'+args.routine_id+'。');
      const fields={};
      if(args.agent_id!==undefined){
        const targetAgent=store.agentById(args.agent_id);
        if(!targetAgent)throw Error('找不到执行排程的 Bot：'+args.agent_id);
        fields.agentId=targetAgent.id;
      }
      if(args.title!==undefined)fields.title=cleanText(args.title,'排程内容',180);
      if(args.week_day!==undefined)fields.weekDay=args.week_day;
      if(args.minute!==undefined)fields.minute=args.minute;
      if(args.zone!==undefined)fields.zone=validTimeZone(args.zone);
      if(args.enabled!==undefined)fields.enabled=args.enabled;
      if(args.min_interval_minutes!==undefined)fields.minIntervalMinutes=args.min_interval_minutes;
      if(args.daily_limit!==undefined)fields.dailyLimit=args.daily_limit;
      if(!Object.keys(fields).length)throw Error('请至少提供一项要修改的排程字段。');
      const summary='修改排程 #'+existing.id+'「'+existing.title+'」：'+Object.keys(fields).join('、');
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:existing.scope,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{routine_id:existing.id,before:existing,fields}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const origin=permissionPrincipal(grant);
          const updated=store.updateRoutine(existing.id,{...fields,...(origin.id!=='steward'?{permissionOrigin:origin}:{})});
          return {updated:true,draft_id:draft.id,routine:{...updated,enabled:Boolean(updated.enabled),schedule:formatSchedule(updated.week_day,updated.minute)}};
        }
      };
    }

    if(toolName==='pause_routine'){
      const existing=store.routineById(args.routine_id);
      if(!existing)throw Error('找不到排程 #'+args.routine_id+'。');
      const summary='暂停排程 #'+existing.id+'「'+existing.title+'」'+(args.reason?'（原因：'+String(args.reason).slice(0,200)+'）':'');
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:existing.scope,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{routine_id:existing.id,reason:args.reason||''}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const updated=store.updateRoutine(existing.id,{enabled:false});
          return {paused:true,draft_id:draft.id,routine:{...updated,enabled:false}};
        }
      };
    }

    if(toolName==='delete_bot'){
      const bot=findBot(args.bot_id,args.project_id??grant.scope);
      if(bot.id==='steward')throw Error('大总管不能删除。');
      const project=store.project(bot.project);
      return {
        forceInteractive:true,
        target:'[3 级高危] 移除「'+project.name+'」的「'+bot.name+'」('+bot.id+')，保留对话记录及文件夹',
        changes:true,
        run:()=>{
          if(isBusy(bot.id))throw Error('这位 Bot 正在执行任务。');
          store.removeAgent(bot.project,bot.id);
          return {project_id:bot.project,bot_id:bot.id,removed:true};
        }
      };
    }

    return null;
  }

  return {runLevel1,prepareLevel2Or3};
}
