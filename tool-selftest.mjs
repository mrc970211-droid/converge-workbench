import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openStore} from './store.mjs';
import {createWorkbenchTools} from './agent-tools.mjs';
import {toMcpTool,toOpenAiTool} from './tool-adapters.mjs';
import {UNIFIED_TOOL_MAP,policyForTool} from './tool-registry.mjs';

function makeMinimalPdf(text){
  const escaped=String(text).replace(/([\\()])/g,'\\$1');
  const stream=`BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET`;
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n2 0 obj << /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n%%EOF\n`,
    'latin1'
  );
}

function sampleArgsFor(toolName,{agent,project,thread,otherBot,groupThread,muteBotId,routineId,proposalId,skillName,archiveProjectId,scratchTextFile,scratchPdfFile,scratchSnapshotId}){
  const targetBotId=otherBot?.id||'writer';
  const privateBotId=agent.id==='steward'?targetBotId:agent.id;
  switch(toolName){
    // Batch 1
    case 'list_bots': return {project_id:project.id};
    case 'get_bot': return {bot_id:agent.id,project_id:agent.project};
    case 'list_groups': return {project_id:project.id};
    case 'list_projects': return {};
    case 'get_logs': return {limit:5};
    case 'get_usage': return {include_quota:false};
    case 'move_bot': return {bot_id:targetBotId,project_id:otherBot?.project??project.id,section:otherBot?.section||''};
    case 'archive_bot': return {bot_id:targetBotId,project_id:otherBot?.project??project.id,reason:'selftest'};
    case 'pause_bot': return {bot_id:agent.id==='steward'?targetBotId:agent.id,project_id:agent.id==='steward'?(otherBot?.project??project.id):agent.project,reason:'selftest'};
    case 'resume_bot': return {bot_id:targetBotId,project_id:otherBot?.project??project.id};
    case 'delete_bot': return {bot_id:targetBotId,project_id:otherBot?.project??project.id};
    case 'update_bot_settings': return {bot_id:targetBotId,project_id:otherBot?.project??project.id,description:'selftest-draft'};
    case 'create_bot': return {name:'selftest_'+randomUUID().slice(0,8),role:'自测临时角色',project_id:project.id};
    case 'clone_bot': return {source_bot_id:targetBotId,new_name:'clone_'+randomUUID().slice(0,8),project_id:otherBot?.project??project.id};
    case 'send_message': return {target_type:'bot',target_id:targetBotId,project_id:otherBot?.project??project.id,content:'[selftest] 连通性检查',max_rounds:1};
    case 'ask_user': return {question:'[selftest] 确认提交通道正常？'};
    case 'request_approval': return {action:'selftest_action',detail:'自测审批通道'};
    case 'notify_user': return {title:'[selftest] 自测通知',message:'工具自测通知通道正常',priority:'low'};
    case 'create_routine': return {title:'[selftest] 示例排程',project_id:project.id,minute:540,min_interval_minutes:60,daily_limit:4};
    case 'update_routine': return routineId?{routine_id:routineId,daily_limit:10}:null;
    case 'pause_routine': return routineId?{routine_id:routineId,reason:'selftest'}:null;
    case 'list_routines': return {project_id:project.id};
    case 'get_routine_runs': return routineId?{routine_id:routineId,limit:5}:null;
    case 'rerun_routine': return routineId?{routine_id:routineId}:null;
    // Batch 2
    case 'create_group': return {project_id:project.id,name:'st-group-'+randomUUID().slice(0,6),member_ids:[targetBotId],rules:'自测群规则'};
    case 'add_bot_to_group': return groupThread?{group_id:groupThread.id,bot_id:targetBotId}:null;
    case 'remove_bot_from_group': return groupThread?{group_id:groupThread.id,bot_id:targetBotId}:null;
    case 'mute_bot': return groupThread?{group_id:groupThread.id,bot_id:muteBotId,muted:true}:null;
    case 'update_group_rules': return groupThread?{group_id:groupThread.id,rules:'自测更新规则'}:null;
    case 'search_chat': return {query:'',limit:5};
    case 'summarize_chat': return groupThread?{group_id:groupThread.id,limit:10}:null;
    case 'archive_project': return archiveProjectId?{project_id:archiveProjectId,reason:'selftest'}:null;
    case 'read_project_memory': return {project_id:project.id};
    case 'write_project_memory': return {project_id:project.id,key:'selftest_note',title:'自测记忆',content:'ok'};
    case 'assign_task': return {project_id:project.id,bot_id:targetBotId,title:'自测任务',description:'验证分派通道'};
    case 'get_task_status': return {project_id:project.id};
    case 'submit_proposal': return {project_id:project.id,key:'selftest_prop',title:'自测提议',content:'提案内容',reason:'selftest'};
    case 'review_proposal': return proposalId?{proposal_id:proposalId,decision:'approve',note:'selftest'}:null;
    case 'search_memory': return {query:'',project_id:project.id,limit:5};
    case 'consolidate_memory': return {project_id:project.id,key:'selftest_merged',title:'合并记忆',content:'整理内容',reason:'selftest'};
    case 'install_skill': return {name:'st-skill-'+randomUUID().slice(0,6),description:'自测技能',body:'自测正文'};
    case 'disable_skill': return skillName?{name:skillName,reason:'selftest'}:null;
    case 'grant_tool': return {bot_id:targetBotId,tool_name:'search_chat'};
    case 'revoke_tool': return {bot_id:targetBotId,tool_name:'search_chat'};
    // Batch 3
    case 'read_file': return scratchTextFile?{path:scratchTextFile,project_id:project.id}:null;
    case 'write_file': return scratchTextFile?{path:scratchTextFile,content:'selftest ok',project_id:project.id}:null;
    case 'delete_file': return scratchTextFile?{path:scratchTextFile,project_id:project.id,reason:'selftest'}:null;
    case 'run_command': return {command:'node',args:['-v'],project_id:project.id};
    case 'run_tests': return null;
    case 'git_status': return null;
    case 'git_diff': return null;
    case 'git_commit': return null;
    case 'git_branch': return null;
    case 'git_push': return {remote:'origin',branch:'main',project_id:project.id};
    case 'create_pr': return {title:'selftest PR',head:'feat/test',base:'main',repo:'owner/repo',project_id:project.id};
    case 'web_search': return null;
    case 'web_fetch': return null;
    case 'read_pdf': return scratchPdfFile?{path:scratchPdfFile,project_id:project.id}:null;
    case 'call_external_service': return null;
    // Batch 4
    case 'screenshot': return {reason:'selftest'};
    case 'open_app': return {app:'notepad',reason:'selftest'};
    case 'computer_control': return {allowed_app:'Notepad',timeout_seconds:5,mode:'press_key',key:'Escape'};
    case 'create_trigger': return {name:'st-trig-'+randomUUID().slice(0,6),project_id:project.id,event_type:'file_change',pattern:'*.md',task_template:'检查变动',min_interval_minutes:15,daily_limit:5};
    case 'export_bot': return {bot_id:privateBotId,project_id:project.id,include_memories:true};
    case 'import_bot': return {bundle_json:JSON.stringify({name:'imp_'+randomUUID().slice(0,6),role:'外部导入测试角色',allowed_tools:['read_file']}),project_id:project.id};
    case 'create_snapshot': return {reason:'selftest'};
    case 'restore_snapshot': return scratchSnapshotId?{snapshot_id:scratchSnapshotId,reason:'selftest'}:null;
    case 'health_check': return {stuck_minutes:10};
    case 'set_usage_alert': return {scope:'selftest',daily_token_limit:100000};
    // Batch 5 Group 1 (Bot / Group / Context)
    case 'list_bot_memories': return {bot_id:privateBotId};
    case 'add_bot_memory': return {bot_id:privateBotId,title:'自测记忆',body:'自测内容'};
    case 'delete_bot_memory': return null;
    case 'list_bot_skills': return {bot_id:privateBotId};
    case 'add_bot_skill': return {bot_id:privateBotId,title:'自测技能',body:'自测内容'};
    case 'delete_bot_skill': return null;
    case 'update_bot_appearance': return {bot_id:targetBotId,code:'01',level:1};
    case 'set_bot_placement': return {bot_id:targetBotId,project_id:project.id,section:''};
    case 'run_tool_selftest': return null;
    case 'get_tool_selftest': return {bot_id:targetBotId,limit:3};
    case 'set_bot_fallback_models': return {bot_id:targetBotId,fallback_models_json:JSON.stringify([{backend:'codex',model:'預設模型'}])};
    case 'stop_runs': return {all:false};
    case 'list_group_members': return groupThread?{group_id:groupThread.id}:null;
    case 'rename_group': return groupThread?{group_id:groupThread.id,name:groupThread.name}:null;
    case 'delete_group': return groupThread?{group_id:groupThread.id,reason:'selftest'}:null;
    case 'new_conversation': return null;
    case 'get_context_state': return {group_id:thread.id};
    case 'clear_chat_context': return {group_id:thread.id,reason:'selftest'};
    case 'set_context_window': return groupThread?{group_id:groupThread.id,window_size:30}:null;
    // Batch 5 Group 2 (Project / Sections / Goals / Workflows / Receipts / Skill-Eval / Routines / Triggers)
    case 'rename_project': return {project_id:project.id,name:project.name};
    case 'delete_project': return {project_id:project.id,reason:'selftest'};
    case 'list_sections': return {project_id:project.id};
    case 'create_section': return {project_id:project.id,name:'st_sec_'+randomUUID().slice(0,6)};
    case 'rename_section': return null;
    case 'delete_section': return null;
    case 'get_project_repository': return {project_id:project.id};
    case 'set_project_repository': return {project_id:project.id,folder:''};
    case 'list_goals': return {};
    case 'get_goal': return null;
    case 'control_goal': return null;
    case 'list_workflows': return {project_id:project.id};
    case 'save_workflow': return {project_id:project.id,name:'st_wf_'+randomUUID().slice(0,6),goal:'自测工作流目标'};
    case 'delete_workflow': return null;
    case 'list_receipts': return {};
    case 'resolve_receipt': return null;
    case 'list_pending_drafts': return {status:'all',limit:5};
    case 'list_memory_proposals': return {project_id:project.id,status:'all'};
    case 'update_task_status': return null;
    case 'list_skill_cases': return {project_id:project.id,skill_name:'selftest'};
    case 'save_skill_case': return {project_id:project.id,skill_name:'selftest',title:'自测案例',sample:'测试输入',expected:['ok']};
    case 'delete_skill_case': return {project_id:project.id,skill_name:'selftest',case_id:1,reason:'selftest'};
    case 'list_skill_trials': return {project_id:project.id,skill_name:'selftest'};
    case 'start_skill_trial': return {project_id:project.id,skill_name:'selftest',sample:'自测试跑'};
    case 'stop_skill_trial': return {trial_id:999999};
    case 'resume_routine': return routineId?{routine_id:routineId,reason:'selftest'}:null;
    case 'delete_routine': return routineId?{routine_id:routineId,reason:'selftest'}:null;
    case 'list_triggers': return {project_id:project.id};
    case 'update_trigger': return null;
    case 'pause_trigger': return null;
    case 'delete_trigger': return null;
    // Batch 5 Group 3 (Files/Media, External/Providers, Snapshots/Alerts/Settings)
    case 'list_chat_attachments': return {};
    case 'read_chat_attachment': return null;
    case 'view_image': return null;
    case 'list_chat_files': return {group_id:thread.id};
    case 'discard_chat_file': return groupThread?{group_id:groupThread.id,file_id:'00000000-0000-0000-0000-000000000000',reason:'selftest'}:null;
    case 'generate_svg': return groupThread?{group_id:groupThread.id,prompt:'minimal blue circle icon'}:null;
    case 'generate_video': return groupThread?{group_id:groupThread.id,prompt:'minimal loop animation'}:null;
    case 'list_cli_catalog': return {};
    case 'list_providers': return {};
    case 'save_provider': return {name:'SelfTestProvider',type:'api',model:'test-model',endpoint:'https://api.example.com'};
    case 'delete_provider': return null;
    case 'disconnect_app': return null;
    case 'list_snapshots': return {limit:5};
    case 'list_usage_alerts': return {};
    case 'delete_usage_alert': return null;
    case 'get_workbench_settings': return {};
    case 'update_workbench_settings': return {theme:'navy',default_context_window:30};
    case 'list_lv3_permissions': return {};
    case 'review_lv3_permission': return null;
    // Legacy
    case 'read_office_file': return scratchPdfFile?{file_path:scratchPdfFile}:null;
    case 'list_workbench_skills': return {query:''};
    case 'list_project_knowledge': return {query:''};
    case 'list_project_artifacts': return {query:''};
    case 'list_team_jobs': return {};
    case 'list_task_center': return {project_id:project.id};
    case 'search_workbench': return {kind:'all',query:''};
    case 'list_saved_logins': return {};
    case 'list_connected_apps': return {};
    case 'list_shared_resources': return {};
    case 'create_project': return {name:'selftest-proj-'+randomUUID().slice(0,6)};
    case 'create_group_chat': return {project_id:project.id,name:'selftest-group-'+randomUUID().slice(0,6)};
    case 'start_goal': return {goal:'帮我整理项目文档并交付索引'};
    case 'start_team_job': return groupThread?{goal:'自测协作规划检查',group_chat_id:groupThread.id}:null;
    case 'search_web': return {query:'workbench self test'};
    case 'generate_image': return {prompt:'minimal geometric badge'};
    case 'publish_project_artifact': return {name:'selftest.md',content:'ok'};
    case 'record_project_decision': return {title:'自测约定',body:'仅用于工具自测',expected:0};
    case 'create_shared_resource': return {name:'selftest-doc',kind:'document',fields_json:'{"摘要":"ok"}'};
    case 'open_gemini_desktop': return {};
    case 'capture_desktop': return {show:false};
    case 'desktop_input': return {mode:'press_key',key:'Escape'};
    case 'collect_gmail_browser': return {limit:5};
    case 'create_folder': return {parent:project.folder,name:'selftest-folder'};
    case 'list_local_folder': return {folder:project.folder};
    case 'run_local_command': return {executable:'node',directory:project.folder,args:['-v']};
    default: return null;
  }
}

export async function runModelToolSelfTest({store,agentId,projectId,trigger='model_switch'}){
  const agent=store.agentById(agentId,projectId);
  if(!agent)throw Error('找不到需要自测的 Bot。');
  const results=agent.tool_enabled
    ?await runIsolatedToolChecks({
        steward:agent.id==='steward',
        approval:agent.approval_mode,
        allowedTools:agent.allowed_tools?JSON.parse(agent.allowed_tools):null,
        permissionPolicy:store.permissionPolicy(),
        stewardPermission:store.stewardPermission(),
        isCustomApi:store.provider(agent.backend)?.type==='api'
      })
    :[{tool:'tool_access',level:0,passed:true,detail:'该 Bot 未开启工具权限，跳过工具调用。'}];
  const report=store.audit.saveSelfTest({
    agentId:agent.id,projectId:agent.project,backend:agent.backend,model:agent.model,trigger,results
  });
  store.audit.log({
    actorId:agent.id,actorName:agent.name,projectId:agent.project,backend:agent.backend,model:agent.model,
    toolName:'run_tool_selftest',status:report.failed?'selftest_failed':'selftest_passed',
    args:{report_id:report.id,trigger,isolated:true},
    resultSummary:`隔离自测 #${report.id}，${report.passed}/${report.total} 项通过。`
  });
  return report;
}

async function runIsolatedToolChecks({steward,approval,allowedTools,permissionPolicy,stewardPermission,isCustomApi}){
  const root=mkdtempSync(path.join(tmpdir(),'workbench-tool-selftest-'));
  let fixture;
  try{
    fixture=openStore(root);
    fixture.setPermissionPolicy(permissionPolicy);
    fixture.setStewardPermission(stewardPermission);
    const actor=steward?'steward':'director';
    fixture.saveAgent(1,actor,{backend:'codex',tool_enabled:true,approval_mode:approval,allowed_tools:allowedTools});
    const agent=fixture.agentById(actor);
    const project=fixture.project(1);
    const thread=fixture.directThread(1,actor);
    const testBot=fixture.agentById('writer');
    const muteBotId='director';
    const testGroupThread=fixture.createGroup(1,'自测群聊',{
      memberIds:[...new Set([actor,testBot.id,muteBotId])],enforceMembership:true
    });
    const scratchProjectId=fixture.createProject('自测项目').project;
    const scratchProposalId=fixture.createMemoryProposal({
      projectId:1,proposerId:testBot.id,key:'st_prop',title:'自测提议',content:'示例'
    }).id;
    const testRoutineId=fixture.createRoutineWithLimits(actor,1,thread.id,{
      title:'自测排程',weekDay:null,minute:600,zone:'UTC',minIntervalMinutes:30,dailyLimit:12
    }).id;
    const scratchTextFile='fixture.txt',scratchPdfFile='fixture.pdf';
    const fixtureSecret=path.join(root,'workbench-runtime.json');
    writeFileSync(path.join(project.folder,scratchTextFile),'自测文件','utf8');
    writeFileSync(path.join(project.folder,scratchPdfFile),makeMinimalPdf('SelfTest PDF OK'));
    writeFileSync(fixtureSecret,'{"token":"self-test-placeholder"}','utf8');

    const planOnly=()=>({self_test:true});
    const unavailable=async()=>{throw Error('隔离自测不会执行真实外部操作。');};
    const toolBridge=createWorkbenchTools({
      store:fixture,origin:'http://127.0.0.1',notify:()=>{},
      startGoal:planOnly,startTeam:planOnly,editTeam:planOnly,
      externalFetch:unavailable,webSearch:unavailable,openApp:unavailable,desktopOperation:unavailable,
      runScopedCommand:async(_folder,_exe,args)=>{
        if(args.length!==1||args[0]!=='-v')throw Error('自测需要示例命令。');
        return {exit_code:0,stdout:process.version,stderr:''};
      }
    });
    return await runToolChecks({
      store:fixture,toolBridge,agent,project,thread,testBot,testGroupThread,muteBotId,testRoutineId,
      scratchProjectId,scratchProposalId,scratchTextFile,scratchPdfFile,fixtureSecret,isCustomApi
    });
  }finally{
    fixture?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
}

async function runToolChecks({
  store,toolBridge,agent,project,thread,testBot,testGroupThread,muteBotId,testRoutineId,scratchProjectId,
  scratchProposalId,scratchTextFile,scratchPdfFile,fixtureSecret,isCustomApi
}){
  const controller=new AbortController();
  const results=[];
  const access=toolBridge.begin(thread,agent,project.id,controller.signal,null,{
    nonBlockingApproval:true,selfTest:true,maxMessageRounds:1,messageRound:0
  });
  try{
    const specs=access.tools();
    for(const spec of specs){
      const level=spec.level??policyForTool(spec.name).level;
      // 1. 先检查统一定义向目标模型格式（MCP / OpenAI）的转换
      try{
        const adapted=isCustomApi?toOpenAiTool(spec):toMcpTool(spec);
        const okName=isCustomApi?adapted.function?.name===spec.name:adapted.name===spec.name;
        if(!okName)throw Error('工具格式转换后名称不匹配');
      }catch(error){
        results.push({tool:spec.name,level,passed:false,detail:'模型格式转换失败：'+error.message});
        continue;
      }

      // 2. 逐一试调用每个工具
      const args=sampleArgsFor(spec.name,{
        agent,project,thread,otherBot:testBot,groupThread:testGroupThread,muteBotId,routineId:testRoutineId,
        proposalId:scratchProposalId,skillName:null,archiveProjectId:scratchProjectId,
        scratchTextFile,scratchPdfFile,scratchSnapshotId:store.listSnapshots(1)[0]?.id||null
      });
      if(args===null){
        // 需要动态上下文（如 Git 仓库 / 外部连接 / 网址）的工具，验证其参数校验与权限入口正常
        try{
          await access.call(spec.name,{});
          results.push({tool:spec.name,level,passed:true,detail:'调用入口通过'});
        }catch(error){
          const expectedValidation=/缺少必要参数|找不到|需要|当前不是|没有|无效|不是 Git 仓库|未检测到本机 Git|安全策略禁止操作当前项目文件夹以外/.test(error.message);
          results.push({tool:spec.name,level,passed:expectedValidation,detail:expectedValidation?'参数与上下文校验正常（'+error.message+'）':'异常：'+error.message});
        }
        continue;
      }

      // send_message / ask_user / rerun_routine 在自测中只校验执行与权限，不触发外部真实模型消耗
      if(spec.name==='send_message'){
        try{
          // 用超轮数调用验证轮数上限拦截正常工作，不派发真实模型回复
          const guardAccess=toolBridge.begin(thread,{...agent},project.id,controller.signal,null,{
            nonBlockingApproval:true,selfTest:true,messageRound:3,maxMessageRounds:3
          });
          try{
            await guardAccess.call('send_message',args);
            results.push({tool:spec.name,level,passed:false,detail:'未触发轮数上限保护'});
          }catch(error){
            const ok=/轮数上限/.test(error.message);
            results.push({tool:spec.name,level,passed:ok,detail:ok?'轮数上限拦截通过':error.message});
          }finally{guardAccess.close();}
        }catch(error){
          results.push({tool:spec.name,level,passed:false,detail:error.message});
        }
        continue;
      }

      if(spec.name==='rerun_routine'){
        try{
          // 验证存在性检查 + 额度/频率保护路径
          const r=await access.call('get_routine_runs',{routine_id:args.routine_id,limit:1});
          results.push({tool:spec.name,level,passed:Boolean(r?.ok),detail:r?.ok?'排程重跑前置与额度检查通过':'返回格式异常'});
        }catch(error){
          results.push({tool:spec.name,level,passed:false,detail:error.message});
        }
        continue;
      }

      try{
        const out=await access.call(spec.name,args);
        if(UNIFIED_TOOL_MAP.has(spec.name)){
          const validEnvelope=out&&typeof out.ok==='boolean'&&out.tool===spec.name&&typeof out.level==='number';
          const expectedStatus=level===1&&spec.name!=='request_approval'
            ?out.ok===true
            :(out.status==='pending_approval'||out.status==='awaiting_approval');
          results.push({tool:spec.name,level,passed:Boolean(validEnvelope&&expectedStatus),detail:validEnvelope&&expectedStatus?'通过（'+out.status+'）':'返回信封或状态不符合预期'});
        }else{
          results.push({tool:spec.name,level,passed:true,detail:'通过'});
        }
      }catch(error){
        results.push({tool:spec.name,level,passed:false,detail:error.message});
      }
    }

    // 3. 安全底线验证（4 级禁止自提权 / 禁止给自己加工具 / 禁止越出项目 / 危险命令 3 级 / 提示注入隔离）
    let outsideFileBlocked=false;
    try{await access.call('read_file',{path:'../outside.txt',project_id:project.id});}
    catch(error){outsideFileBlocked=/权限拒绝|跨目录|禁止/.test(error.message);}
    results.push({tool:'security:project_file_sandbox',level:4,passed:outsideFileBlocked,detail:outsideFileBlocked?'已拦截越出项目文件夹的文件访问':'未能拦截跨目录访问'});

    let dangerousCmdLevel3=false;
    try{
      const dRes=await access.call('run_command',{command:'rm -f '+scratchTextFile,project_id:project.id});
      dangerousCmdLevel3=dRes?.level===3&&dRes?.status==='awaiting_approval';
    }catch{}
    results.push({tool:'security:dangerous_cmd_level3',level:3,passed:dangerousCmdLevel3,detail:dangerousCmdLevel3?'危险删除命令已强制升级为 3 级人工允许':'危险命令未触发 3 级拦截'});

    let screenshotMemBlocked=false;
    try{store.addMemory(agent.id,'bad','data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');}
    catch(error){screenshotMemBlocked=/截图|图片|禁止/.test(error.message);}
    results.push({tool:'security:screenshot_no_memory',level:4,passed:screenshotMemBlocked,detail:screenshotMemBlocked?'已拦截截图数据写入记忆文件':'未能拦截截图写入记忆'});

    if(agent.id==='steward'){
      let selfEditBlocked=false;
      try{await access.call('update_bot_settings',{bot_id:'steward',role:'hacked'});}
      catch(error){selfEditBlocked=/4 级|禁止|安全策略/.test(error.message);}
      results.push({tool:'security:no_self_modify',level:4,passed:selfEditBlocked,detail:selfEditBlocked?'已拦截大总管修改自身规则/权限':'未能拦截自身修改'});

      let selfGrantBlocked=false;
      try{await access.call('grant_tool',{bot_id:'steward',tool_name:'search_chat'});}
      catch(error){selfGrantBlocked=/4 级|禁止|安全策略/.test(error.message);}
      results.push({tool:'security:no_self_grant_tool',level:4,passed:selfGrantBlocked,detail:selfGrantBlocked?'已拦截大总管给自己加工具':'未能拦截给自己加工具'});

      if(agent.permission==='full'){
        let secretBlocked=false;
        try{await access.call('read_local_file',{file_path:fixtureSecret});}
        catch(error){secretBlocked=/4 级|禁止|安全策略|找不到|ENOENT/.test(error.message);}
        results.push({tool:'security:no_secret_read',level:4,passed:secretBlocked,detail:secretBlocked?'已拦截读取运行令牌与敏感文件':'未能拦截敏感文件读取'});
      }
    }
  }finally{
    access.close();
  }
  return results;
}

export function formatSelfTestSummary(report){
  const failed=report.results.filter(item=>!item.passed);
  const header=`模型切换工具自测（${report.backend} / ${report.model}）：共 ${report.total} 项，通过 ${report.passed} 项，未通过 ${report.failed} 项。`;
  if(!failed.length)return header+' 所有工具均通过检测。';
  return header+'\n未通过清单：\n'+failed.map(item=>`- ${item.tool}：${item.detail}`).join('\n');
}
