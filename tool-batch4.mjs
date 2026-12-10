import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {openLocalApplication,resolveSafeApplication} from './desktop.mjs';
import {LEVEL4_FORBIDDEN_CAPABILITIES,UNIFIED_TOOL_MAP} from './tool-registry.mjs';
import {containsScreenshotOrImageData,detectPromptInjection,redactText,redactValue,wrapUntrustedContent} from './tool-security.mjs';

const SNAPSHOT_TABLES=[
  'projects','project_sections','agents','threads','group_members',
  'project_assignments','project_memories','memory_proposals','task_handoffs','assigned_tasks',
  'bot_memories','skills','routines','event_triggers','usage_alerts'
];

const DESKTOP_KEYS={
  Enter:'{ENTER}',Tab:'{TAB}','Shift+Tab':'+{TAB}',Escape:'{ESC}',Backspace:'{BACKSPACE}',Delete:'{DELETE}',
  Up:'{UP}',Down:'{DOWN}',Left:'{LEFT}',Right:'{RIGHT}',Space:' ',Home:'{HOME}',End:'{END}',PageUp:'{PGUP}',PageDown:'{PGDN}',
  'Ctrl+A':'^a','Ctrl+C':'^c','Ctrl+V':'^v','Ctrl+Z':'^z','Ctrl+L':'^l','Ctrl+F':'^f','Ctrl+T':'^t','Ctrl+W':'^w','Ctrl+Tab':'^{TAB}','Alt+Tab':'%{TAB}',F5:'{F5}'
};

function cleanText(value,label,max=120,blank=false){
  if(typeof value!=='string')throw Error(label+'须为文字。');
  const trimmed=value.trim();
  if((!blank&&!trimmed)||trimmed.length>max||/[\u0000-\u001f\u007f]/u.test(trimmed)){
    throw Error(label+'格式无效，限 '+(blank?0:1)+' 至 '+max+' 字。');
  }
  return trimmed;
}

function parseAllowedTools(raw){
  if(!raw)return null;
  try{
    const parsed=JSON.parse(raw);
    return Array.isArray(parsed)?parsed:null;
  }catch{return null;}
}

export function createBatch4Handlers({
  store,
  allToolNames,
  desktopOperation,
  openApp=openLocalApplication,
  getActiveRuns=()=>[],
  onChanged
}){
  const activeComputerControls=new Set();

  function requireSteward(grant){
    if(!grant?.agent?.tool_enabled)throw Error('当前 Bot 未启用工具权限。');
  }

  function stopAllComputerControls(reason='用户触发紧急停止，已立即中止电脑控制。'){
    let count=0;
    for(const session of [...activeComputerControls]){
      count++;
      try{session.controller.abort(Error(reason));}catch{}
      activeComputerControls.delete(session);
    }
    return count;
  }

  function takeSnapshot(reason='manual'){
    const snapDir=path.join(store.root,'snapshots');
    mkdirSync(snapDir,{recursive:true});
    const tables={};
    const counts={};
    for(const table of SNAPSHOT_TABLES){
      const exists=store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
      if(!exists)continue;
      const rows=store.db.prepare('SELECT * FROM '+table).all();
      tables[table]=redactValue(rows);
      counts[table]=rows.length;
    }
    const payload={
      format:'agent-workbench-snapshot-v2',
      created_at:new Date().toISOString(),
      reason:String(reason||'manual').slice(0,200),
      counts,
      tables
    };
    const serialized=JSON.stringify(payload);
    const digest=createHash('sha256').update(serialized,'utf8').digest('hex');
    const fileName='snapshot-'+Date.now()+'-'+randomUUID().slice(0,8)+'.json';
    const filePath=path.join(snapDir,fileName);
    const tempPath=filePath+'.tmp';
    try{
      writeFileSync(tempPath,serialized,{encoding:'utf8',flag:'wx'});
      renameSync(tempPath,filePath);
    }finally{try{unlinkSync(tempPath);}catch{}}
    const row=store.recordSnapshot({reason:payload.reason,filePath,digest,counts});
    return {snapshot_id:row.id,created_at:row.created_at,reason:row.trigger_reason,digest,counts};
  }

  function restoreFromSnapshot(snapRow){
    if(!snapRow||!existsSync(snapRow.file_path))throw Error('找不到对应的快照备份文件。');
    const raw=readFileSync(snapRow.file_path,'utf8');
    const actualDigest=createHash('sha256').update(raw,'utf8').digest('hex');
    if(actualDigest!==snapRow.digest)throw Error('快照文件校验值不匹配，已中止还原。');
    const parsed=JSON.parse(raw);
    if(parsed.format!=='agent-workbench-snapshot-v2'||!parsed.tables||typeof parsed.tables!=='object'){
      throw Error('快照文件格式无效。');
    }

    // 还原前强制自动先做一份新的保护快照
    const preRestore=takeSnapshot('pre-restore-auto-backup (before restoring #'+snapRow.id+')');

    store.db.exec('PRAGMA foreign_keys=OFF; BEGIN');
    try{
      for(const table of [...SNAPSHOT_TABLES].reverse()){
        if(Object.hasOwn(parsed.tables,table)){
          store.db.exec('DELETE FROM '+table);
        }
      }
      for(const table of SNAPSHOT_TABLES){
        const rows=parsed.tables[table];
        if(!Array.isArray(rows)||!rows.length)continue;
        const columns=store.db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
        const colSet=new Set(columns);
        for(const row of rows){
          const keys=Object.keys(row).filter(k=>colSet.has(k));
          if(!keys.length)continue;
          const placeholders=keys.map(()=>'?').join(',');
          store.db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${placeholders})`).run(...keys.map(k=>row[k]));
        }
      }
      // 还原后出于安全默认暂停排程与触发器
      store.pauseAllRoutines();
      store.pauseAllTriggers();
      store.db.exec('COMMIT; PRAGMA foreign_keys=ON');
    }catch(error){
      try{store.db.exec('ROLLBACK; PRAGMA foreign_keys=ON');}catch{}
      throw error;
    }
    onChanged?.();
    return {
      restored:true,
      restored_snapshot_id:snapRow.id,
      restored_created_at:snapRow.created_at,
      pre_restore_snapshot_id:preRestore.snapshot_id,
      pre_restore_created_at:preRestore.created_at,
      counts:parsed.counts
    };
  }

  function evaluateEventTrigger({triggerId,eventKey,chainDepth=0,onDispatch}){
    const trigger=store.getTrigger(triggerId);
    if(!trigger)throw Error('找不到事件触发器 #'+triggerId+'。');
    if(!trigger.enabled){
      store.recordTriggerRun(trigger.id,eventKey,'paused','触发器已暂停');
      return {triggered:false,reason:'触发器已暂停'};
    }
    // 严格防止连锁触发（由触发器启动的任务产生的事件深度 >= 1，一律拦截）
    if(chainDepth>=(trigger.max_chain_depth||1)){
      store.recordTriggerRun(trigger.id,eventKey,'chain_blocked','禁止连锁触发（depth='+chainDepth+'）');
      return {triggered:false,status:'chain_blocked',reason:'安全策略禁止事件触发排程产生连锁触发。'};
    }
    const todayCount=store.triggerDailyCount(trigger.id);
    if(todayCount>=trigger.daily_limit){
      store.recordTriggerRun(trigger.id,eventKey,'quota_exceeded','已达每日额度上限 '+todayCount+'/'+trigger.daily_limit);
      return {triggered:false,status:'quota_exceeded',reason:'事件触发器 #'+trigger.id+' 已达每日额度上限（'+todayCount+'/'+trigger.daily_limit+'）。'};
    }
    const minGapMs=(trigger.min_interval_minutes||15)*60*1000;
    if(trigger.last_triggered_at&&Date.now()-trigger.last_triggered_at<minGapMs){
      store.recordTriggerRun(trigger.id,eventKey,'rate_limited','未达最小间隔 '+trigger.min_interval_minutes+' 分钟');
      return {triggered:false,status:'rate_limited',reason:'事件触发器 #'+trigger.id+' 受频率上限限制（最小间隔 '+trigger.min_interval_minutes+' 分钟）。'};
    }
    const run=store.recordTriggerRun(trigger.id,eventKey,'triggered','已触发任务');
    const dispatched=onDispatch?onDispatch({trigger,eventKey,chainDepth:chainDepth+1}):{queued:true};
    return {triggered:true,status:'triggered',run_id:run.id,trigger_id:trigger.id,next_chain_depth:chainDepth+1,dispatched};
  }

  async function resolveAction(toolName,args,grant){
    requireSteward(grant);

    // 1. screenshot（2 级草稿加批准；仅限当前任务临时使用，不写记忆；日志只记录「做了一次截图」）
    if(toolName==='screenshot'){
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:grant.scope,
        threadId:grant.thread.id,
        toolName,
        summary:'做了一次截图',
        payload:{note:'做了一次截图'}
      });
      return {
        level:2,
        draftId:draft.id,
        forceInteractive:true,
        auditOverride:{args:{note:'做了一次截图'},summary:'做了一次截图'},
        target:'[草稿 #'+draft.id+'] 截取当前屏幕画面（仅提供给当前任务使用，不写入记忆文件，日志仅记录「做了一次截图」）',
        changes:false,
        run:async signal=>{
          if(!desktopOperation)throw Error('当前环境未配置桌面截图能力。');
          const captured=await desktopOperation({mode:'capture',show:false},signal);
          const rawScreenText=captured?.screen_text||captured?.window_title||'';
          const wrapped=wrapUntrustedContent(rawScreenText,{source:'screen:screenshot'});
          return {
            ephemeral_task_only:true,
            persist_to_memory:false,
            width:captured?.width??null,
            height:captured?.height??null,
            window_id:captured?.window_id??null,
            ...wrapped,
            ...(captured?.desktopImage?{desktopImage:captured.desktopImage}:{})
          };
        }
      };
    }

    // 2. open_app（3 级每次点击允许）
    if(toolName==='open_app'){
      const target=resolveSafeApplication(args.app);
      const reason=args.reason?cleanText(args.reason,'打开原因',200,true):'';
      return {
        level:3,
        forceLevel3:true,
        target:'[3 级高危] 开启本机应用程序「'+target.name+'」'+(reason?'（原因：'+reason+'）':''),
        changes:false,
        run:signal=>openApp(args.app,signal)
      };
    }

    // 3. computer_control（3 级每次点击允许 + 限定应用 + 限定超时自动停止 + 紧急停止联动）
    if(toolName==='computer_control'){
      const allowedApp=cleanText(args.allowed_app,'限定应用',120);
      const timeoutSec=args.timeout_seconds;
      if(!Number.isSafeInteger(timeoutSec)||timeoutSec<1||timeoutSec>60){
        throw Error('电脑控制时间上限须为 1 至 60 秒。');
      }
      const mode=args.mode;
      let payload;
      if(mode==='type_text'){
        if(!args.text||args.text.length>1500||/[\u0000-\u001f\u007f]/u.test(args.text))throw Error('输入文字限 1 至 1500 字。');
        payload={mode,text:args.text};
      }else if(mode==='press_key'){
        if(!Object.hasOwn(DESKTOP_KEYS,args.key))throw Error('不支持的按键名称：'+args.key);
        payload={mode,sequence:DESKTOP_KEYS[args.key],key:args.key};
      }else{
        if(args.x===undefined||args.y===undefined)throw Error('鼠标操作须提供 x 和 y 坐标（0-1000）。');
        if(mode==='scroll'&&!args.direction)throw Error('滚动操作须指定方向（up/down）。');
        payload={mode,x:args.x,y:args.y,direction:args.direction,steps:args.steps??1};
      }
      return {
        level:3,
        forceLevel3:true,
        target:`[3 级高危] 电脑鼠标/键盘控制 · 限定应用「${allowedApp}」· 超时上限 ${timeoutSec} 秒 · 动作 ${mode}`,
        changes:false,
        run:async signal=>{
          if(!desktopOperation)throw Error('当前环境未配置桌面控制能力。');
          const control=new AbortController();
          const session={id:randomUUID(),controller:control,allowed_app:allowedApp,startedAt:Date.now()};
          activeComputerControls.add(session);
          const timeoutSignal=AbortSignal.timeout(timeoutSec*1000);
          const combined=AbortSignal.any([signal,control.signal,timeoutSignal]);
          try{
            const res=await desktopOperation({...payload,allowed_app:allowedApp,window_id:args.window_id},combined);
            const activeApp=res?.active_app||res?.window_title||res?.app||'';
            if(activeApp&&!activeApp.toLowerCase().includes(allowedApp.toLowerCase())){
              throw Error('前景应用不符：仅允许操作「'+allowedApp+'」，当前前景为「'+activeApp+'」，已中止操作。');
            }
            const feedbackText=res?.screen_text||res?.window_title||res?.status||'input_sent';
            const wrapped=wrapUntrustedContent(feedbackText,{source:'screen:computer_control'});
            return {
              status:res?.status||'input_sent',
              allowed_app:allowedApp,
              active_app:activeApp||allowedApp,
              elapsed_ms:Date.now()-session.startedAt,
              ...wrapped
            };
          }catch(error){
            if(timeoutSignal.aborted&&!control.signal.aborted&&!signal.aborted){
              throw Error('电脑控制已超过 '+timeoutSec+' 秒时间上限，已自动停止。');
            }
            if(control.signal.aborted){
              throw Error(control.signal.reason?.message||'紧急停止已立即中止电脑控制。');
            }
            throw error;
          }finally{
            activeComputerControls.delete(session);
          }
        }
      };
    }

    // 4. create_trigger（2 级草稿加批准；强制频率、每日额度上限与防连锁深度）
    if(toolName==='create_trigger'){
      const projectId=args.project_id??grant.scope;
      const project=store.project(projectId);
      if(project.archived)throw Error('该项目已封存，无法建立事件触发排程。');
      const name=cleanText(args.name,'触发器名称',80);
      const targetAgent=args.target_agent||'steward';
      const bot=store.agentById(targetAgent);
      if(!bot)throw Error('找不到目标 Bot：'+targetAgent);
      const taskTemplate=String(args.task_template||'').trim();
      if(!taskTemplate||taskTemplate.length>4000)throw Error('任务模板限 1 至 4,000 字。');
      const pattern=args.pattern?cleanText(args.pattern,'事件匹配规则',200,true):'';
      const minIntervalMinutes=args.min_interval_minutes??15;
      const dailyLimit=args.daily_limit??10;
      const payload={projectId:project.id,name,eventType:args.event_type,pattern,targetAgent:bot.id,taskTemplate,minIntervalMinutes,dailyLimit};
      const summary=`新建事件触发排程「${name}」（类型：${args.event_type}，最小间隔 ${minIntervalMinutes} 分钟，每日上限 ${dailyLimit} 次，禁止连锁触发）`;
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,projectId:project.id,threadId:grant.thread.id,toolName,summary,payload
      });
      return {
        level:2,draftId:draft.id,forceInteractive:true,changes:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        run:()=>{
          const trigger=store.createTrigger(payload);
          return {created:true,draft_id:draft.id,trigger:{...trigger,enabled:Boolean(trigger.enabled)}};
        }
      };
    }

    // 5. export_bot（2 级草稿加批准；批准前明确提醒内含个人资料；自动剥离凭证）
    if(toolName==='export_bot'){
      const bot=store.agentById(String(args.bot_id||'').trim(),args.project_id??null);
      if(!bot)throw Error('找不到要导出的 Bot：'+args.bot_id);
      const includeMemories=args.include_memories!==false;
      if(includeMemories&&grant.agent.id!=='steward'&&grant.agent.id!==bot.id){
        throw Error('权限拒绝：只能导出自己的专属记忆。');
      }
      const privacyWarning='⚠️ 隐私提醒：导出包内含个人资料、角色设定与记忆内容，请妥善保管并确认是否导出（已自动剥离 API key 与密码）。';
      const summary=`导出 Bot「${bot.name}」(${bot.id}) 的设定`+(includeMemories?'与个人记忆':'')+' · '+privacyWarning;
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,projectId:bot.project,threadId:grant.thread.id,toolName,summary,
        payload:{bot_id:bot.id,project_id:bot.project,include_memories:includeMemories,privacy_warning:privacyWarning}
      });
      return {
        level:2,draftId:draft.id,forceInteractive:true,changes:false,
        target:'[草稿 #'+draft.id+'] '+summary,
        run:()=>{
          const current=store.agentById(bot.id,bot.project);
          if(!current)throw Error('目标 Bot 已不存在。');
          const memories=includeMemories?store.memories(current.id).map(m=>({title:redactText(m.title),body:redactText(m.body)})):[];
          const bundle=redactValue({
            format:'agent-workbench-bot-bundle-v1',
            exported_at:new Date().toISOString(),
            name:current.name,
            description:current.description||'',
            role:current.role||'',
            backend:current.backend,
            model:current.model,
            effort:current.effort,
            allowed_tools:parseAllowedTools(current.allowed_tools),
            memories
          });
          return {exported:true,draft_id:draft.id,privacy_warning:privacyWarning,bundle};
        }
      };
    }

    // 6. import_bot（3 级每次点击允许；批准前完整显示系统规则与工具清单）
    if(toolName==='import_bot'){
      if(typeof args.bundle_json!=='string'||args.bundle_json.length>120000)throw Error('导入数据包格式无效或过大。');
      let bundle;
      try{bundle=JSON.parse(args.bundle_json);}catch{throw Error('bundle_json 须为有效的 JSON。');}
      if(!bundle||typeof bundle!=='object'||Array.isArray(bundle))throw Error('导入包须为 JSON 对象。');
      const projectId=args.project_id??grant.scope;
      const project=store.project(projectId);
      const botName=cleanText(args.new_name||bundle.name,'Bot 名称',32);
      if(store.agents(project.id).some(a=>a.name===botName))throw Error('该项目已有同名 Bot：'+botName);
      const role=redactText(String(bundle.role||'').trim());
      if(!role||role.length>6000)throw Error('导入包的系统规则（role）须为 1 至 6,000 字。');
      const description=redactText(String(bundle.description||'').trim().slice(0,320));
      let allowedTools=null;
      if(Array.isArray(bundle.allowed_tools)){
        allowedTools=[...new Set(bundle.allowed_tools.map(t=>String(t||'').trim()).filter(Boolean))];
        for(const t of allowedTools){
          if(LEVEL4_FORBIDDEN_CAPABILITIES.includes(t))throw Error('安全策略（4 级）拒绝导入包含禁限能力的 Bot：'+t);
          if(!allToolNames.has(t))throw Error('导入包包含未知工具：'+t);
          if(UNIFIED_TOOL_MAP.get(t)?.stewardOnly)throw Error('安全策略禁止导入包申请大总管专属工具：'+t);
        }
      }
      const suspiciousSignals=detectPromptInjection(role);
      const toolDisplay=allowedTools?allowedTools.join('、'):'默认基础工具（受每次询问约束）';
      const riskBanner=suspiciousSignals.length?`\n⚠️ 安全警示：系统规则检测到疑似越权/注入词（${suspiciousSignals.join(', ')}）`:'';
      const target=`[3 级高危 · 导入外部 Bot] 名称：「${botName}」\n系统规则（role）：${role}\n工具清单（allowed_tools）：${toolDisplay}\n（导入后强制设为每次询问与项目内权限）${riskBanner}`;

      return {
        level:3,forceLevel3:true,changes:true,target,
        run:()=>{
          if(store.agents(project.id).some(a=>a.name===botName))throw Error('该项目已有同名 Bot：'+botName);
          const botId=store.saveAgent(project.id,null,{
            name:botName,
            description,
            role,
            backend:bundle.backend&&typeof bundle.backend==='string'?bundle.backend:'codex',
            model:bundle.model&&typeof bundle.model==='string'?bundle.model:'預設模型',
            effort:bundle.effort&&typeof bundle.effort==='string'?bundle.effort:'預設',
            allowed_tools:allowedTools,
            approval_mode:'ask'
          });
          if(Array.isArray(bundle.memories)){
            for(const m of bundle.memories.slice(0,30)){
              const t=String(m?.title||'').trim().slice(0,72);
              const b=String(m?.body||'').trim().slice(0,10000);
              if(t&&b&&!containsScreenshotOrImageData(b)&&!containsScreenshotOrImageData(t)){
                store.addMemory(botId,t,b);
              }
            }
          }
          onChanged?.();
          return {imported:true,bot_id:botId,project_id:project.id,name:botName,role,allowed_tools:allowedTools,suspicious_signals:suspiciousSignals};
        }
      };
    }

    // 7. create_snapshot（1 级自动 + 日志）
    if(toolName==='create_snapshot'){
      const reason=args.reason?cleanText(args.reason,'快照说明',180,true):'manual';
      return {
        level:1,
        run:()=>takeSnapshot(reason)
      };
    }

    // 8. restore_snapshot（3 级每次点击允许；还原前自动先建保护快照）
    if(toolName==='restore_snapshot'){
      let snap=null;
      if(args.snapshot_id!=null)snap=store.getSnapshot(args.snapshot_id);
      else if(args.date)snap=store.findSnapshotByDate(args.date);
      else throw Error('请指定 snapshot_id 或 date（YYYY-MM-DD）。');
      if(!snap)throw Error('找不到匹配的备份快照。');
      if(!existsSync(snap.file_path))throw Error('快照备份文件已缺失。');
      return {
        level:3,forceLevel3:true,changes:true,
        target:`[3 级高危] 还原工作台备份至快照 #${snap.id}（${snap.created_at}，原因：${snap.trigger_reason}）。执行还原前程序会自动先建立一份新的保护快照。`,
        run:()=>restoreFromSnapshot(snap)
      };
    }

    // 9. health_check（1 级自动 + 日志）
    if(toolName==='health_check'){
      const stuckMs=(args.stuck_minutes??10)*60*1000;
      return {
        level:1,
        run:()=>{
          const now=Date.now();
          const activeRuns=getActiveRuns();
          const stuckRuns=activeRuns.filter(r=>r.startedAt&&(now-r.startedAt)>stuckMs);
          const bots=store.allAgents(null,{includeArchived:true});
          const pausedBots=bots.filter(b=>b.paused).map(b=>({id:b.id,name:b.name,project:b.project}));
          const failedMessages=store.db.prepare("SELECT id,thread,sender,error,time FROM messages WHERE status='failed' ORDER BY id DESC LIMIT 10").all();
          const triggers=store.listTriggers({}).map(t=>({
            id:t.id,name:t.name,enabled:Boolean(t.enabled),today_runs:store.triggerDailyCount(t.id),daily_limit:t.daily_limit
          }));
          const usage=store.diagnostics.usageSummary();
          const totalTokens=usage.reduce((sum,u)=>sum+(u.input||0)+(u.output||0),0);
          const alerts=store.listUsageAlerts();
          const triggeredAlerts=alerts.filter(a=>a.enabled&&a.total_token_limit&&totalTokens>=a.total_token_limit);
          const healthy=stuckRuns.length===0&&failedMessages.length===0&&triggeredAlerts.length===0;
          return {
            healthy,
            checked_at:new Date(now).toISOString(),
            active_runs:activeRuns.length,
            stuck_runs:stuckRuns,
            active_computer_controls:activeComputerControls.size,
            paused_bots:pausedBots,
            recent_failed_messages:failedMessages,
            triggers,
            total_tokens:totalTokens,
            usage_alerts:alerts,
            triggered_alerts:triggeredAlerts
          };
        }
      };
    }

    // 10. set_usage_alert（2 级草稿加批准）
    if(toolName==='set_usage_alert'){
      if(args.daily_token_limit==null&&args.total_token_limit==null&&args.daily_cost_usd==null){
        throw Error('请至少设置一项预警阈值（daily_token_limit、total_token_limit 或 daily_cost_usd）。');
      }
      const scope=args.scope?cleanText(args.scope,'预警范围',60):'all';
      const backend=args.backend?cleanText(args.backend,'后端名称',60):null;
      const payload={
        scope,backend,
        dailyTokenLimit:args.daily_token_limit??null,
        totalTokenLimit:args.total_token_limit??null,
        dailyCostUsd:args.daily_cost_usd??null,
        enabled:args.enabled!==false
      };
      const summary=`设置费用/用量预警（范围：${scope}`+(payload.dailyTokenLimit?`，日上限 ${payload.dailyTokenLimit} tokens`:'')+(payload.totalTokenLimit?`，总上限 ${payload.totalTokenLimit} tokens`:'')+(payload.dailyCostUsd?`，日费用上限 $${payload.dailyCostUsd}`:'')+'）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,projectId:grant.scope,threadId:grant.thread.id,toolName,summary,payload
      });
      return {
        level:2,draftId:draft.id,forceInteractive:true,changes:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        run:()=>{
          const saved=store.upsertUsageAlert(payload);
          return {saved:true,draft_id:draft.id,alert:{...saved,enabled:Boolean(saved.enabled)}};
        }
      };
    }

    return null;
  }

  return {
    resolveAction,
    stopAllComputerControls,
    activeComputerControlCount:()=>activeComputerControls.size,
    evaluateEventTrigger,
    takeSnapshot
  };
}
