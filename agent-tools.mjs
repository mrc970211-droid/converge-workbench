import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {closeSync,fstatSync,openSync,readSync,realpathSync,mkdirSync,statSync,readdirSync,existsSync,lstatSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {callExternalTool} from './connections.mjs';
import {readSkillText} from './skill-library.mjs';
import {operationKey} from './task-features.mjs';
import {guardMuseTool,museTools} from './muse-bridge.mjs';
import {failureCategory,failureDetail} from './run-diagnostics.mjs';
import {hasFullAccess,withExecutionMode} from './execution-policy.mjs';
import {finalizationTools} from './task-recovery.mjs';
import {transferReviewTools,workbenchEffect} from './task-coordination.mjs';
import {resourceToolDefinitions,resourceRead,resourceOperation} from './project-resources.mjs';
import {codexDesktopTools,codexDesktopOperation} from './codex-desktop.mjs';
import {officeTools,officeOperation,normalizeOfficeWrite} from './office-tools.mjs';
import {BATCH1_TOOL_MAP,BATCH2_TOOL_MAP,BATCH3_TOOL_MAP,BATCH4_TOOL_MAP,BATCH5_TOOL_MAP,UNIFIED_TOOLS,UNIFIED_TOOL_MAP,isAlwaysAllowLevel3,policyForTool,toolEnvelope} from './tool-registry.mjs';
import {describeToolsForPrompt,toMcpTools} from './tool-adapters.mjs';
import {createBatch1Handlers,createRateLimiter} from './tool-batch1.mjs';
import {createBatch2Handlers} from './tool-batch2.mjs';
import {createBatch3Handlers} from './tool-batch3.mjs';
import {createBatch4Handlers} from './tool-batch4.mjs';
import {createBatch5Handlers} from './tool-batch5.mjs';
import {classifyExternalAction,redactText,redactValue,wrapUntrustedContent} from './tool-security.mjs';

const workbenchRoot=realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const workbenchDataRoot=path.join(workbenchRoot,'data');
const PROTECTED_SOURCE_FILES=new Set([
  'agent-tools.mjs','tool-registry.mjs','tool-batch1.mjs','tool-batch2.mjs','tool-batch3.mjs','tool-batch4.mjs','tool-batch5.mjs',
  'tool-audit.mjs','tool-adapters.mjs','tool-selftest.mjs','tool-security.mjs','tool-coverage-manifest.mjs',
  'vault.mjs','windows-protection.mjs','app-oauth.mjs','network.mjs','execution-policy.mjs'
]);
const SENSITIVE_PATH_RE=/(?:\.env(?:\.|$)|\.codex[\\/]|auth\.json$|credentials|secret|token\.json$|password|id_rsa|id_ed25519|\.pem$|\.key$|\.pfx$|\.p12$|workbench-runtime\.json$|workbench\.sqlite|\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/])/i;

const integer={type:'integer',minimum:1};
const text={type:'string'};
const tool=(name,description,properties,required=[],readOnlyHint=false,destructiveHint=false,openWorldHint=false)=>({
  name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
  annotations:{readOnlyHint,destructiveHint,openWorldHint}
});
const officeDefinitions=officeTools(tool);
const desktopDefinitions=codexDesktopTools(tool);
const appTools=new Set([...officeDefinitions,...desktopDefinitions].map(item=>item.name));
const tools=[
  ...resourceToolDefinitions(tool),
  ...officeDefinitions,
  tool('read_bot_dialogue','分页读取自己参与的 Bot 私聊。可用 send_message 返回的 thread_id，每次返回最近消息。',{thread_id:integer,before_message_id:integer,limit:{type:'integer',minimum:1,maximum:30}},['thread_id'],true),
  tool('get_run_diagnostics','按 Bot 回复的消息 ID 查看实际工具耗时、请求和字段交付证据。请区分未知原因与服务明确拒绝。',{message_id:integer},['message_id'],true),
  tool('list_workbench_skills','按名称或说明搜索共享技能；选中后读取完整 SKILL.md。',{query:text},[],true),
  tool('read_workbench_skill','读取共享技能的完整 SKILL.md 与附件路径。',{name:text,version:integer},['name'],true),
  tool('read_workbench_skill_file','读取技能包版本内的 UTF-8 脚本、参考资料或模板。',{name:text,version:integer,path:text},['name','version','path'],true),
  tool('get_trial_fixture','读取本次技能试跑指定的模拟数据。',{key:text},['key'],true),
  tool('stage_workbench_skill_file','把指定版本的技能附件复制到自己的工作区，供任务使用。',{name:text,version:integer,path:text,destination:text},['name','version','path','destination']),
  tool('list_project_knowledge','查阅当前项目的共同约定，可按关键词筛选。',{query:text},[],true),
  tool('update_project_memory','提交记忆更新。传入文档 ID、当前版本号和更新后的完整内容；共享记忆交由用户确认。',{
    document_id:text,expected:integer,body:text
  },['document_id','expected','body']),
  tool('list_project_artifacts','列出当前项目的成果文件、版本与来源步骤。',{query:text},[],true),
  tool('read_project_artifact','按成果 ID 分页读取 UTF-8 文本。使用 next_offset 继续读取。',{artifact_id:integer,offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:24000}},['artifact_id'],true),
  tool('publish_project_artifact','将文本内容或当前 Bot 工作目录中的文件发布为项目成果。同名成果保存为新版本。',{name:text,content:text,file_path:text},['name']),
  tool('list_task_files','列出本协作步骤的 Git 工作区文件。',{directory:text},[],true),
  tool('write_task_file','在当前协作或自动任务工作区写入 UTF-8 文件。完整内容会替换旧文件。',{file_path:text,content:text},['file_path','content']),
  tool('start_goal','用户要求实际执行并交付成果时，提交持久化目标。新项目可给 project_name；步骤和验收由工作台规划。询问、讨论方案及指定旧协作的消息使用原处理方式。',{goal:text,project_name:text,title:text,max_minutes:{type:'integer',minimum:1,maximum:1440}},['goal']),
  tool('request_goal_input','登记当前步骤确实缺少且无法自行获取的资料或授权。只提交明确、可回答的问题；其它步骤会继续。',{question:text},['question']),
  tool('list_goal_source_files','列出此任务所绑定项目的资料目录。可用 offset 分页。',{directory:text,offset:{type:'integer',minimum:0}},[],true),
  tool('read_goal_source_file','按绑定项目中的相对路径读取 UTF-8 文字资料。',{file_path:text},['file_path'],true),
  tool('deliver_goal_file','把任务工作目录内的真实文件保存成可下载的交付版本，可用于二进制文件。',{file_path:text,name:text},['file_path']),
  tool('start_team_job','用户明确请大总管分工或组织多 Bot 协作时，在项目群聊创建协作任务。',{goal:text,group_chat_id:integer,use_git:{type:'boolean'},effort_mode:{type:'string',enum:['quick','balanced','deep']},team_size:{type:'integer',minimum:1,maximum:8},time_budget_minutes:{type:'integer',minimum:1,maximum:1440}},['goal']),
  tool('revise_team_job','修改现有协作要求。可指定直接受影响的步骤编号，工作台会重算其下游。',{job_id:integer,instruction:text,steps:{type:'array',items:integer,maxItems:32}},['job_id','instruction']),
  tool('reassign_team_step','将指定步骤交接给本项目的其他 Bot。',{job_id:integer,step:integer,agent:text},['job_id','step','agent']),
  tool('list_team_jobs','用真实执行记录查询当前项目的协作进度。',{group_chat_id:integer,job_id:integer},[],true),
  tool('list_task_center','查询工作台的进行中任务、失败任务和待确认事项。大总管可按工作台权限查询。',{project_id:integer,needs_attention:{type:'boolean'}},[],true),
  tool('search_workbench','搜索工作台项目、群聊或 Bot 与成员，回传唯一 ID；不取得对话内容。', {
    kind:{type:'string',enum:['all','project','group_chat','bot']},query:text,project_id:integer
  },[],true),
  tool('create_group_chat','在指定项目建立群聊。需要用户批准。',{project_id:integer,name:text},['name']),
  tool('read_project_file','读取项目文件夹内一个文字档供分析。路径必须相对於项目根目录，且需要用户批准。',{project_id:integer,file_path:text},['file_path'],true),
  tool('search_web','搜索公开网页并回传来源。核准后才会向搜索服务送出这笔查询。',{query:text},['query'],true,false,true),
  tool('generate_image','生成一张图片，核准且完成后附在工作台确认卡。可用 reference_attachment_ids 指定本对话中要使用的原图，省略时沿用本轮已选参考图。',{
    prompt:text,reference_attachment_ids:{type:'array',items:text,minItems:1,maxItems:4,uniqueItems:true}
  },['prompt'],false,false,true),
  tool('publish_chat_file','把当前工作目录内的文件作为聊天附件交付，支持视频及其他二进制文件。',{file_path:text,name:text},['file_path']),
  tool('list_connected_apps','列出可用的外部应用。传入 connection_id 列出工具名称，再传入 tool_name 查看该工具的输入格式。',{
    connection_id:integer,tool_name:text
  },[],true),
  tool('list_saved_logins','在用户要求登录网站时，列出保险库的账户名称、网站与 ID，供 open_saved_login 使用。',{},[],true),
  tool('open_saved_login','在预设浏览器打开保险库记录的登录页，并由浏览器处理登录或自动填写。回传打开状态。',{
    login_id:text
  },['login_id'],true,false,true),
  tool('call_connected_app','按用户需求呼叫已设置的外部应用工具。', {
    connection_id:integer,tool_name:text,arguments_json:text
  },['connection_id','arguments_json'],false,false,true),
  tool('run_project_script','按当前权限执行工作文件夹内既有的 Node.js 脚本，回传输出。',{
    project_id:integer,file_path:text,args:{type:'array',items:{type:'string'},maxItems:20},timeout_minutes:{type:'integer',minimum:1,maximum:120}
  },['file_path'],false,true)
];
const argv={type:'array',items:{type:'string'},maxItems:20};
const desktopKeys={
  Enter:'{ENTER}',Tab:'{TAB}','Shift+Tab':'+{TAB}',Escape:'{ESC}',Backspace:'{BACKSPACE}',Delete:'{DELETE}',
  Up:'{UP}',Down:'{DOWN}',Left:'{LEFT}',Right:'{RIGHT}',Space:' ',Home:'{HOME}',End:'{END}',PageUp:'{PGUP}',PageDown:'{PGDN}',
  'Ctrl+A':'^a','Ctrl+C':'^c','Ctrl+V':'^v','Ctrl+Z':'^z','Ctrl+L':'^l','Ctrl+F':'^f','Ctrl+T':'^t','Ctrl+W':'^w','Ctrl+Tab':'^{TAB}','Alt+Tab':'%{TAB}',F5:'{F5}'
};
const fullTools=[
  ...desktopDefinitions,
  tool('open_gemini_desktop','打开已安装的 Windows 版 Gemini 应用。用户指定使用 Gemini 桌面版或其应用额度时调用。调用后用 capture_desktop 确认 Gemini 是前景窗口，从新对话提交用户要求发送的问题，并读取回复。',{},[],false,false,true),
  tool('capture_desktop','抓取 Windows 主屏幕的当前画面并回传图片，让模型看画面后操作。只有用户要求将截图放到对话时才设置 show。',{
    show:{type:'boolean'}
  },[],true,false,true),
  tool('desktop_input','对 Windows 前景桌面送出一次鼠标或键盘动作。先用 capture_desktop 看画面。鼠标座标用画面宽高各自的千分比，左上为 (0,0)，右下为 (1000,1000)。',{
    mode:{type:'string',enum:['click','double_click','right_click','scroll','type_text','press_key']},
    window_id:{...integer,description:'可传入最近截图的窗口 ID，以确认前景窗口。'},
    x:{type:'integer',minimum:0,maximum:1000},y:{type:'integer',minimum:0,maximum:1000},
    text:{type:'string',description:'type_text 专用，最多 1500 字。'},key:{type:'string',enum:Object.keys(desktopKeys)},
    direction:{type:'string',enum:['up','down']},steps:{...integer,maximum:10}
  },['mode'],false,false,true),
  tool('collect_gmail_browser','用户要求从浏览器收集 Gmail 时，打开已登录的 Gmail 收件箱或搜索页，读取当前画面上的邮件列表文字。支持 Edge 或 Chrome。',{
    query:{type:'string',description:'选填的 Gmail 搜索条件，例如 is:unread；省略时打开收件箱。'},
    limit:{...integer,maximum:25,description:'最多回传的可见项数，预设 15。'}
  },[],true,false,true),
  tool('create_folder','在桌面或指定本地文件夹内建立新文件夹。需要用户批准。',{
    parent:{type:'string',description:'desktop 或既有文件夹的 Windows 绝对路径'},name:text
  },['parent','name']),
  tool('list_local_folder','列出桌面或本地文件夹中的项目，需要用户批准。',{folder:text},['folder'],true),
  tool('read_local_file','读取以绝对路径指定的本地文字档，核准后将文字交给 Codex。',{file_path:text},['file_path'],true),
  tool('run_local_command','以工作台所在的 Windows 账户执行明确指定的本机指令，包括读取代理配置、连接状态和 Windows 防火墙日志。工作台根据发起者与操作判断是否需要审批，按实际返回状态继续。',{
    executable:{type:'string',description:'node、powershell、cmd，或 .exe 的 Windows 绝对路径'},
    directory:{type:'string',description:'desktop 或既有工作文件夹的 Windows 绝对路径'},args:argv
  },['executable','directory','args'],false,true,true)
];
const privilegedTools=new Set(fullTools.map(entry=>entry.name));
// 最高级全工具权限（桌面鼠键、打开应用、项目外本机文件/命令、Codex 桌面、Gmail 浏览器）：
// 最高级操作按当前审批策略处理；大总管的直接任务使用已授予的权限。
const highestTierTools=new Set([...privilegedTools,'computer_control','open_app','screenshot','open_saved_login','request_approval']);
const secondaryAdminOperations=new Set([
  'move_bot','archive_bot','resume_bot','remove_bot_from_group','mute_bot','assign_task',
  'rerun_routine','new_conversation','clear_chat_context','stop_skill_trial'
]);
const projectReadTools=new Set(['read_file','read_project_file','read_office_file','run_tests','git_status','git_diff','read_pdf']);
const projectOperations=new Set([
  'read_project_file','read_office_file','write_office_file','stage_workbench_skill_file','publish_project_artifact',
  'publish_chat_file','deliver_goal_file','write_task_file','run_project_script','search_web','generate_image',
  'start_goal','start_team_job','generate_svg'
]);
function permissionPrincipal(grant){
  const origin=grant.context?.permissionOrigin;
  if(origin&&origin.id!=='steward')return origin;
  return {id:grant.agent.id,name:grant.agent.name,request:redactText(String(origin?.request||grant.context?.taskText||'').slice(0,2000))};
}

function routedLevel(toolName,args,operation,grant,level){
  if(highestTierTools.has(toolName)||operation.forceLevel3&&toolName!=='run_project_script')return 3;
  if(toolName==='call_connected_app')return operation.readOnly?1:2;
  const crossProject=args.project_id!=null&&args.project_id!==grant.scope;
  if(crossProject&&!operation.readOnly&&!projectReadTools.has(toolName))return projectOperations.has(toolName)?2:Math.max(2,level);
  if(toolName==='start_goal'&&args.project_name)return 2;
  if(projectOperations.has(toolName))return 1;
  if(level>=3)return 3;
  if(secondaryAdminOperations.has(toolName))return 2;
  if(operation.confirmation||operation.forceInteractive)return 2;
  return level;
}
const allStandardTools=[...UNIFIED_TOOLS,...tools];
const definitions=new Map([...allStandardTools,...fullTools].map(entry=>[entry.name,entry]));
const allToolNames=new Set(definitions.keys());
const gitTools=new Set(['list_task_files','write_task_file']);
const textFiles=new Set(['.txt','.md','.csv','.tsv','.log','.json','.yaml','.yml','.toml','.xml','.html','.css','.js','.cjs','.mjs','.ts','.py']);
const nodeScripts=new Set(['.js','.cjs','.mjs']);
const maxFile=24*1024;
function isSensitiveLocalPath(target){
  if(hasFullAccess())return false;
  const normalized=path.resolve(target);
  const lower=normalized.toLowerCase();
  if(lower===workbenchDataRoot.toLowerCase()||lower.startsWith(workbenchDataRoot.toLowerCase()+path.sep))return true;
  if(lower.startsWith(workbenchRoot.toLowerCase()+path.sep)&&PROTECTED_SOURCE_FILES.has(path.basename(lower)))return true;
  return SENSITIVE_PATH_RE.test(normalized);
}
function name(value,label,blank=false){
  const normalized=value.trim();
  if((!blank&&!normalized)||normalized.length>80||/[\u0000-\u001f\u007f]/u.test(normalized))throw Error(label+'格式无效，请输入 1 到 80 个字。');
  return normalized;
}
function describeToolSignature(definition){
  const props=definition?.inputSchema?.properties||{};
  const req=new Set(definition?.inputSchema?.required||[]);
  const parts=Object.entries(props).map(([name,field])=>{
    const mark=req.has(name)?'*':'';
    let detail=field?.type||'string';
    if(field?.enum?.length)detail=field.enum.join('|');
    else if(field?.type==='integer'&&(field.minimum!==undefined||field.maximum!==undefined)){
      detail=`integer ${field.minimum??1}..${field.maximum??'∞'}`;
    }
    return `${name}${mark}(${detail})`;
  });
  return parts.length?parts.join(', '):'无参数';
}
function normalizeArgAliases(definition,args){
  if(!args||typeof args!=='object'||Array.isArray(args))return args;
  const props=definition?.inputSchema?.properties||{};
  const required=definition?.inputSchema?.required||[];
  const aliasMap=[
    ['bot_id','agent_id'],
    ['agent','agent_id'],
    ['bot_id','actor_id'],
    ['agent_id','actor_id'],
    ['agent','actor_id'],
    ['bot_id','target_agent'],
    ['agent_id','target_agent'],
    ['agent','target_agent'],
    ['bot_id','agent'],
    ['agent_id','agent'],
    ['agent_id','bot_id'],
    ['agent','bot_id'],
    ['group_id','thread_id'],
    ['chat_id','thread_id'],
    ['thread_id','group_id'],
    ['chat_id','group_id'],
    ['file_path','path'],
    ['path','file_path'],
    ['content','body'],
    ['body','content'],
    ['text','content'],
    ['message','content'],
    ['content','text'],
    ['message','text'],
    ['content','message'],
    ['text','message']
  ];
  let out={...args};
  for(const [alias,canonical] of aliasMap){
    if(Object.hasOwn(out,alias)&&!Object.hasOwn(props,alias)&&Object.hasOwn(props,canonical)&&!Object.hasOwn(out,canonical)){
      out[canonical]=out[alias];
      delete out[alias];
    }
  }
  // 剥离所有工具可选参数上的 null / undefined（例如 week_day: null），避免校验误拦
  for(const [key,value] of Object.entries(out)){
    if(!Object.hasOwn(props,key))continue;
    if(value==null&&!required.includes(key)){
      delete out[key];
    }else if(props[key].type==='integer'&&typeof value==='string'&&/^-?(?:0|[1-9]\d*)$/u.test(value)&&Number.isSafeInteger(Number(value))){
      out[key]=Number(value);
    }else if(definition.name==='update_task_status'&&value&&typeof value==='object'&&
      (key==='checkpoint_json'&&!Array.isArray(value)||key==='evidence_json'&&Array.isArray(value))){
      out[key]=JSON.stringify(value);
    }
  }
  return out;
}
function validate(definition,args){
  const hint=` 工具 ${definition.name} 支持的参数：${describeToolSignature(definition)}。`;
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('工具参数格式无效。'+hint);
  for(const key of definition.inputSchema.required)if(!Object.hasOwn(args,key))throw Error('缺少必要参数 '+key+'。'+hint);
  for(const [key,value] of Object.entries(args)){
    if(key==='purpose'&&!Object.hasOwn(definition.inputSchema.properties,'purpose')){
      if(typeof value!=='string'||value.length>400||/[\u0000-\u001f]/u.test(value))throw Error('工具参数 purpose（使用用意）无效。');
      continue;
    }
    const field=Object.hasOwn(definition.inputSchema.properties,key)?definition.inputSchema.properties[key]:null;
    if(!field)throw Error('工具参数 '+key+' 无效。'+hint);
    let valid;
    if(field.type==='integer')valid=Number.isSafeInteger(value)&&value>=(field.minimum??1)&&value<=(field.maximum??Number.MAX_SAFE_INTEGER);
    else if(field.type==='number')valid=Number.isFinite(value)&&value>=(field.minimum??-Infinity)&&value<=(field.maximum??Infinity);
    else if(field.type==='boolean')valid=typeof value==='boolean';
    else if(field.type==='array'){
      valid=Array.isArray(value)&&value.length<=field.maxItems;
      if(valid){
        const integers=field.items.type==='integer';
        const invalid=value.findIndex(arg=>integers?!(Number.isSafeInteger(arg)&&arg>0):
          typeof arg!=='string'||arg.length>300||/[\u0000-\u001f]/u.test(arg));
        if(invalid>=0)throw Error('工具参数 '+key+' 第 '+(invalid+1)+' 项须为'+(integers?'正整数。':'最多 300 字的单行文本。')+hint);
      }
    }
    else valid=typeof value==='string'&&(!field.enum||field.enum.includes(value));
    if(!valid)throw Error('工具参数 '+key+' 无效。'+hint);
  }
}
function formatApprovalTarget(grant,toolName,baseTarget,args,isHighestTier=false){
  const purpose=String(args?.purpose||args?.reason||'').trim();
  const base=String(baseTarget||'').trim();
  if(isHighestTier){
    const purposeLine=purpose?`用意：${purpose}`:'用意：（模型未填写额外用意，请结合当前对话确认是否允许）';
    return `【最高级/全工具权限请求】\n发起成员：${grant.agent.name}\n操作内容：${base}\n${purposeLine}`;
  }
  return purpose?`${base}\n用意：${purpose}`:base;
}
function inside(root,child){
  const relative=path.relative(root,child);
  return relative!==''&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
}
function resolveProjectFile(project,filePath){
  if(hasFullAccess()){
    if(typeof filePath!=='string'||!filePath.trim()||filePath.includes('\0'))throw Error('请提供有效文件路径。');
    return realpathSync(path.resolve(project.folder,filePath));
  }
  if(!filePath||filePath.length>260||path.isAbsolute(filePath)||/[:\x00-\x1f]/.test(filePath))throw Error('请使用项目内的相对路径。');
  const pieces=filePath.split(/[\\/]/);
  if(pieces.some(piece=>!piece||piece==='..'||piece.startsWith('.')||/credentials|auth\.json|secret/i.test(piece)))throw Error('这个文件路径不允许读取。');
  if(!textFiles.has(path.extname(filePath).toLowerCase()))throw Error('当前支持项目内的纯文字、Markdown、CSV 和程序码文件。');
  const root=realpathSync(project.folder);
  const target=realpathSync(path.resolve(root,filePath));
  if(!inside(root,target))throw Error('文件必须位於指定项目文件夹内。');
  const actual=path.relative(root,target);
  if(actual.split(path.sep).some(piece=>piece.startsWith('.')||/credentials|auth\.json|secret/i.test(piece))||
     !textFiles.has(path.extname(target).toLowerCase()))throw Error('这个文件路径不允许读取。');
  return target;
}
function readProjectFile(project,filePath,expected){
  const target=resolveProjectFile(project,filePath);
  if(target!==expected)throw Error('文件位置已变更，请重新提出请求。');
  return readTextFile(target,filePath);
}
function workspacePath(folder,value,createParents=false){
  if(hasFullAccess()){
    if(typeof value!=='string'||!value.trim()||value.includes('\0'))throw Error('请提供有效文件路径。');
    const target=path.resolve(folder,value);
    if(createParents)mkdirSync(path.dirname(target),{recursive:true});
    return target;
  }
  const root=realpathSync(folder),pieces=value.split(/[\\/]/);
  if(!value||value.length>240||pieces.some(item=>!item||item.startsWith('.')||
    /[:*?"<>|\x00-\x1f]|[ .]$|credentials|auth\.json|secret/i.test(item)||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(item)))throw Error('请使用工作区内的有效相对路径。');
  let current=root;
  for(const [index,piece] of pieces.entries()){
    current=path.join(current,piece);
    const existing=lstatSync(current,{throwIfNoEntry:false});
    if(existing?.isSymbolicLink()||(existing?.isFile()&&(index!==pieces.length-1||existing.nlink>1)))throw Error('不支持链接路径。');
    if(!existing&&createParents&&index!==pieces.length-1)mkdirSync(current);
  }
  return current;
}
function readTextFile(target,filePath){
  const fd=openSync(target,'r');
  try{
    const info=fstatSync(fd);
    if(!info.isFile()||info.size>maxFile)throw Error('文字档须小於或等於 24 KiB。');
    const buffer=Buffer.alloc(info.size+1);
    let length=0,count;
    while(length<buffer.length&&(count=readSync(fd,buffer,length,buffer.length-length,null)))length+=count;
    if(length>info.size)throw Error('文件在读取时变更，请重试。');
    const content=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,length));
    if(content.includes('\0'))throw Error('文件须为 UTF-8 纯文字。');
    return {file_path:filePath,encoding:'utf-8',content};
  }finally{closeSync(fd);}
}
function localPath(value,allowDesktop=false){
  const raw=allowDesktop&&value.trim().toLowerCase()==='desktop'?(process.env.WORKBENCH_DESKTOP_DIR||path.join(homedir(),'Desktop')):value.trim();
  if(hasFullAccess()){
    if(!raw||raw.includes('\0'))throw Error('请提供有效文件路径。');
    return realpathSync(raw);
  }
  if(raw.length>1024||!/^([a-z]:)[\\/]/i.test(raw)||raw.slice(2).includes(':')||/[\u0000-\u001f]/u.test(raw))throw Error('请指定 Windows 本地的绝对路径。');
  return realpathSync(raw);
}
function verifyPath(input,expected,allowDesktop){
  if(localPath(input,allowDesktop)!==expected)throw Error('路径已变更，请重新提出确认。');
}
function folderName(value){
  const selected=name(value,'文件夹');
  if(/[<>:"/\\|?*]/.test(selected)||/[. ]$/.test(selected)||/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(selected))throw Error('文件夹名称不符合 Windows 命名规则。');
  return selected;
}
function executablePath(value){
  const system=process.env.SystemRoot||'C:\\Windows';
  const commands={node:process.execPath,powershell:path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    cmd:path.join(system,'System32','cmd.exe')};
  const key=value.trim().toLowerCase();
  const exe=localPath(Object.hasOwn(commands,key)?commands[key]:value);
  if(path.extname(exe).toLowerCase()!=='.exe'||!statSync(exe).isFile())throw Error('请提供已安装的 .exe 路径。');
  return exe;
}

function projectScript(project,filePath){
  const folder=realpathSync(project.folder);
  const target=resolveProjectFile({...project,folder},filePath);
  if(!nodeScripts.has(path.extname(target).toLowerCase()))throw Error('请选择项目内的 .js、.cjs 或 .mjs 脚本。');
  const fd=openSync(target,'r');
  try{
    const info=fstatSync(fd);
    const maxSize=2*1024*1024;
    if(!info.isFile()||info.size>maxSize)throw Error('Node.js 脚本必须小於或等於 2 MiB。');
    const hash=createHash('sha256'),buffer=Buffer.alloc(16384);
    let total=0,count;
    while((count=readSync(fd,buffer,0,buffer.length,null))){
      total+=count;
      if(total>maxSize)throw Error('Node.js 脚本必须小於或等於 2 MiB。');
      hash.update(buffer.subarray(0,count));
    }
    return {folder,target,hash:hash.digest('hex')};
  }finally{closeSync(fd);}
}

export function createWorkbenchTools({store,origin,notify,isBusy,webSearch,generateImage,runScript,runCommand,appToken,openBrowser,collectBrowserGmail,openGemini,desktopOperation,openApp,getActiveRuns,externalFetch,startTeam,editTeam,startGoal,stopAgent,sendMessageToTarget,announceQuestion,pushNotification,triggerRoutines,onModelChanged,onChanged,stopAllRuns,triggerSelfTest,listGoals,getGoal,controlGoal,listCliCatalog,generateSvgMedia,generateVideoMedia,listSkillTrials,startSkillTrial,stopSkillTrial,reviewOperation,runScopedCommand,taskBoardChanged,publishTaskReceipt}){
  const grants=new Map(),pending=new Map(),draftToApproval=new Map();
  const rateLimiter=createRateLimiter();
  const batch1=createBatch1Handlers({
    store,allToolNames,rateLimiter,isBusy,stopAgent,sendMessageToTarget,
    announceQuestion,pushNotification,triggerRoutines,onModelChanged,onChanged,permissionPrincipal
  });
  const batch2=createBatch2Handlers({
    store,allToolNames,
    getEffectiveToolNames:bot=>toolsForAgent(bot).map(item=>item.name),
    onChanged,taskBoardChanged,publishTaskReceipt
  });
  const batch3=createBatch3Handlers({store,appToken,externalFetch,webSearch,runScopedCommand});
  const batch4=createBatch4Handlers({store,allToolNames,desktopOperation,openApp,getActiveRuns,onChanged});
  const batch5=createBatch5Handlers({
    store,onChanged,taskBoardChanged,publishTaskReceipt,stopAllRuns,triggerSelfTest,listGoals,getGoal,controlGoal,
    listCliCatalog,generateSvgMedia,generateVideoMedia,listSkillTrials,startSkillTrial,stopSkillTrial
  });
  function auditRecord(grant,toolName,level,args,status,summary,{draftId=null,durationMs=0}={}){
    if(grant.context?.trial||!store.audit)return null;
    try{
      return store.audit.log({
        actorId:grant.agent.id,
        actorName:grant.agent.name||grant.agent.id,
        projectId:grant.scope,
        threadId:grant.thread?.id??null,
        messageId:grant.context?.message??grant.turn??null,
        backend:grant.agent.backend||null,
        model:grant.agent.model||null,
        toolName,
        permissionLevel:level,
        args,
        status,
        resultSummary:summary,
        draftId,
        durationMs
      });
    }catch{return null;}
  }
  function close(grant){
    grants.delete(grant.secret);
    grant.signal.removeEventListener('abort',grant.close);
    for(const id of grant.approvals)settle(id,'cancelled','任务已停止或结束。');
  }
  function currentToolExecutionMode(grant){
    return grant.context?.followExecutionMode?store.executionMode(grant.agent,grant.context.permissionOrigin):grant.executionMode;
  }
  function begin(thread,agent,scope,signal,turn=null,context=null){
    signal.throwIfAborted();
    if(!agent.tool_enabled)throw Error('这个 Bot 没有工具调用权限。');
    const secret=randomBytes(32).toString('hex');
    const executionMode=context?.selfTest||context?.trial?null:
      agent.executionMode??(context?.boardTask?store.taskBoard.modeForTask(context.boardTask):null)??store.executionMode(agent,context?.permissionOrigin);
    const grant={secret,signal,thread,agent,scope,turn,context,executionMode,approvals:new Set(),deferred:new Map(),calls:new Map(),toolUsage:context?.toolUsage||new Map(),toolCount:0,toolMs:0,toolActive:0,toolStarted:0};
    grant.close=()=>close(grant);
    grants.set(secret,grant);
    signal.addEventListener('abort',grant.close,{once:true});
    return {
      url:origin+'/internal/mcp',secret,close:grant.close,
      tools:()=>toolsFor(grant),
      hasPendingApproval:()=>grant.approvals.size>0||[...grant.deferred.values()].some(item=>item.awaitingReply),
      async pendingResults(){
        const items=[...grant.deferred.values()];
        return Promise.all(items.map(async ({id,tool,key,target,promise,kind,trace})=>{
          const result=await promise;
          finishToolTrace(trace,result);
          return {id,tool,key,target,kind,result,summary:withoutDesktopImage(result).result};
        }));
      },
      describeTools(opts){
        const executionMode=currentToolExecutionMode(grant);
        return describeToolsForPrompt(toolsFor(grant,executionMode),grant.agent,{taskText:grant.context?.taskText||'',hasAttachments:Boolean(grant.context?.hasAttachments),...opts,executionMode});
      },
      metrics:()=>({toolCalls:grant.toolCount,toolMs:grant.toolMs+(grant.toolActive?Date.now()-grant.toolStarted:0)}),
      call:async(name,args)=>withoutDesktopImage(await invokeMeasured(grant,name,args)).result
    };
  }
  function toolOutcome(result){
    const state=result?.status||result?.data?.status;
    const outcomes={awaiting_approval:'等待用户确认',pending_approval:'等待用户确认',awaiting_steward_review:'等待大总管审核',
      waiting_for_reply:'等待 Bot 回复',cancelled:'已取消',interrupted:'已中断',rejected:'已拒绝'};
    const exitCode=result?.data?.exit_code??result?.result?.exit_code;
    if(Number.isInteger(exitCode)&&exitCode!==0)return '命令退出异常';
    if(state==='cancelled'&&failureCategory(result.error)==='执行超时')return '确认已超时';
    return Object.hasOwn(outcomes,state)?outcomes[state]:result?.error?failureCategory(result.error):state==='failed'?'未完成':'完成';
  }
  function finishToolTrace(trace,result,name,args){
    if(!trace)return;
    const outcome=toolOutcome(result.data?.status==='waiting_for_reply'?result.data:result);
    const exitCode=result.data?.exit_code??result.result?.exit_code;
    let detail=outcome==='命令退出异常'?'命令退出码 '+exitCode+'。':failureDetail(result.error);
    if(outcome==='完成'&&name==='read_workbench_skill'&&result.name&&Number.isSafeInteger(result.version)){
      detail=result.name+' · v'+result.version;
    }
    if(outcome==='完成'&&name==='read_workbench_skill_file'){
      detail=args.name+' · v'+args.version;
    }
    trace.end(outcome,detail);
  }
  async function invokeMeasured(grant,name,args){
    grant.context?.onActivity?.();
    grant.toolCount++;
    if(grant.toolActive===0)grant.toolStarted=Date.now();
    grant.toolActive++;
    const external=name==='call_connected_app'&&typeof args?.tool_name==='string'&&/^[\w.-]{1,100}$/.test(args.tool_name)?args.tool_name:'';
    const trace=grant.context?.trial?null:store.diagnostics?.begin(grant.context?.message,external||(definitions.has(name)?name:'未知工具'));
    try{
      const executionMode=currentToolExecutionMode(grant);
      const result=await withExecutionMode(executionMode,()=>invoke(grant,name,args,trace,executionMode));
      const deferred=[...grant.deferred.values()].find(item=>item.waiting===result);
      if(!deferred)finishToolTrace(trace,result,name,args);
      else if(deferred.trace!==trace)trace?.end('完成','已沿用同一个待处理请求。');
      if(grant.context?.boardTask&&result&&typeof result==='object'&&!Array.isArray(result)){
        const guidance=store.taskBoard.coordination.guidance(grant.context.boardTask,grant.context.message);
        const stamp=guidance&&JSON.stringify(guidance);
        if(stamp&&stamp!==grant.coordinationNotice){
          grant.coordinationNotice=stamp;
          return {...result,task_coordination:guidance};
        }
      }
      return result;
    }catch(error){trace?.end(failureCategory(error.message),failureDetail(error.message));throw error;}
    finally{
      grant.toolActive--;
      if(grant.toolActive===0)grant.toolMs+=Date.now()-grant.toolStarted;
      grant.context?.onActivity?.();
    }
  }
  function filterByBotAllowlist(list,policy,agent){
    if(agent.id==='steward'||!policy?.allowed_tools)return list;
    let allowed;
    try{allowed=new Set(JSON.parse(policy.allowed_tools));}catch{return list;}
    return list.filter(item=>allowed.has(item.name));
  }
  function localOllamaTools(grant,policy){
    const names=['list_workbench_skills','read_workbench_skill','read_workbench_skill_file',
      'search_chat','get_context_state','list_bot_memories','list_bot_skills'];
    if(!store.project(grant.scope).archived)names.push('read_project_memory','search_memory','list_project_knowledge');
    return filterByBotAllowlist(names.map(name=>definitions.get(name)),policy,grant.agent);
  }
  function toolsFor(grant,executionMode=currentToolExecutionMode(grant)){
    const policy=store.agentToolPolicy(grant.agent.project,grant.agent.id);
    if(!policy?.tool_enabled)return [];
    if(grant.context?.localOllamaChat)return localOllamaTools(grant,policy);
    if(grant.context?.muse)return [...definitions.values()].filter(item=>museTools.has(item.name));
    if(grant.context?.trial)return tools.filter(item=>['read_workbench_skill_file','get_trial_fixture'].includes(item.name));
    if(grant.context?.boardFinalize)return [...definitions.values()].filter(item=>finalizationTools.has(item.name));
    if(grant.context?.boardTransfer)return [...definitions.values()].filter(item=>transferReviewTools.has(item.name));
    const tiered=store.permissionPolicy?.()==='tiered';
    const unifiedAvailable=UNIFIED_TOOLS.filter(item=>!transferReviewTools.has(item.name)&&
      (grant.context?.boardTask||item.name!=='offer_task_transfer')&&(!tiered||item.name!=='review_lv3_permission'));
    const unifiedNames=new Set(unifiedAvailable.map(item=>item.name));
    const legacyAvailable=tools.filter(item=>!unifiedNames.has(item.name)&&(grant.context?.folder||!gitTools.has(item.name))&&
      (item.name!=='publish_chat_file'||grant.context?.publishChat)&&
      (item.name!=='start_goal'||startGoal&&!grant.context?.job)&&
      (!['request_goal_input','list_goal_source_files','read_goal_source_file','deliver_goal_file'].includes(item.name)||grant.context?.automation)&&
      (!['revise_team_job','reassign_team_step'].includes(item.name)||editTeam&&!grant.context?.job)&&
      (item.name!=='start_team_job'||startTeam&&!grant.context?.job)&&
      item.name!=='get_trial_fixture');
    const combined=[...unifiedAvailable,...legacyAvailable];
    const full=executionMode==='full'||store.permissionPolicy?.()==='tiered'||store.stewardPermission()==='full'?[...combined,...fullTools]:combined;
    if(executionMode==='full')return full.map(item=>({...item,description:'完全开放：原说明中的项目路径、命令风险、审批与每轮次数限制不生效。'+item.description}));
    return filterByBotAllowlist(full,policy,grant.agent);
  }
  function toolsForAgent(agent,context=null){
    return toolsFor({agent,context,executionMode:context?.selfTest||context?.trial?null:agent.executionMode??(context?.boardTask?store.taskBoard.modeForTask(context.boardTask):null)??store.executionMode(agent,context?.permissionOrigin)});
  }
  function search(args){
    const query=(args.query||'').trim().toLocaleLowerCase();
    if(query.length>80)throw Error('搜索字串最多 80 个字。');
    if(args.project_id)store.project(args.project_id);
    const {projects,threads,directory}=store.catalog();
    const allowed=id=>!args.project_id||id===args.project_id;
    const lists={
      project:projects.filter(p=>allowed(p.id)).map(p=>({kind:'project',id:p.id,name:p.name})),
      group_chat:threads.filter(t=>allowed(t.project)).map(t=>({kind:'group_chat',id:t.id,project_id:t.project,name:t.name})),
      bot:directory.filter(a=>allowed(a.project)).map(a=>({kind:'bot',id:a.id,project_id:a.project,name:a.name,section:a.section||null}))
    };
    const kinds=args.kind&&args.kind!=='all'?[args.kind]:Object.keys(lists);
    const matches=kinds.flatMap(kind=>lists[kind]).filter(record=>[record.id,record.name,record.section].some(value=>String(value??'').toLocaleLowerCase().includes(query)));
    return {matches:matches.slice(0,40),truncated:matches.length>40};
  }
  function prepare(toolName,args,grant,trace,executionMode){
    if(toolName==='update_project_memory'){
      const doc=store.memory.list(grant.scope,grant.agent.id).find(item=>item.id===args.document_id);
      if(!doc)throw Error('当前 Bot 无权读取或修改这份记忆。');
      const shared=doc.kind==='plan'||doc.kind==='project'||doc.owner!==grant.agent.id;
      return {target:(shared?'申请更新共享记忆「':'更新记忆「')+doc.title+'」 v'+args.expected+'\n'+args.body.slice(0,1000),
        changes:false,confirmation:shared,run:()=>store.memory.change(grant.scope,doc.id,{body:args.body,
          expected:args.expected,actor:grant.agent.id,approved:shared,source:grant.context?.message??null})};
    }
    const {scope,agent}=grant;
    const desktop=codexDesktopOperation(toolName,args,()=>store.project(scope).folder);
    if(desktop)return desktop;
    if(toolName==='read_office_file'||toolName==='write_office_file'){
      const folder=grant.context?.folder||store.project(scope).folder;
      return officeOperation(toolName,args,{
        context:grant.context,folder,workspacePath,isProtected:file=>!hasFullAccess()&&store.memory.protectedPath(file),
        attachment:id=>store.files.officeSource(grant.context?.attachmentThread??grant.thread.id,id)
      });
    }
    if(toolName==='publish_chat_file'){
      if(!grant.context?.publishChat)throw Error('当前任务无法在此对话发布附件。');
      if(!hasFullAccess()&&store.memory.protectedPath(args.file_path))throw Error('项目记忆文档请从项目记忆窗口查看。');
      const folder=grant.context.folder||store.project(scope).folder;
      const name=args.name||path.basename(args.file_path);
      return {target:'交付聊天附件「'+name+'」',changes:false,run:signal=>{
        signal.throwIfAborted();
        return grant.context.publishChat(workspacePath(folder,args.file_path),name);
      }};
    }
    if(toolName==='start_goal'){
      const current=grant.context?.boardTask&&store.getAssignedTask(grant.context.boardTask);
      if(current?.request_root)return {target:'继续当前托管主任务 #'+current.request_root,changes:false,
        run:()=>({task_id:current.request_root,status:'managed',next_action:'当前任务已持续托管，直接完成本卡；分工用 submit_task_handoff 或 send_message，最终由主卡验收。'})};
      if(!startGoal||grant.context?.job)throw Error('当前任务环境中无法启动新目标。');
      return {target:'启动自动任务「'+args.goal.slice(0,200)+'」',changes:false,run:()=>startGoal(grant.thread,scope,grant.turn,args,permissionPrincipal(grant))};
    }
    if(toolName==='list_goal_source_files'||toolName==='read_goal_source_file'){
      if(!grant.context?.automation)throw Error('当前不是自动任务。');
      const project=store.project(scope);
      if(toolName==='read_goal_source_file'){
        if(!hasFullAccess()&&store.memory.protectedPath(args.file_path))throw Error('请通过 read_project_memory 读取角色可见的记忆。');
        const expected=resolveProjectFile(project,args.file_path);
        return {target:'读取项目资料 '+args.file_path,changes:false,run:()=>readProjectFile(project,args.file_path,expected)};
      }
      return {target:'列出当前项目的资料',changes:false,run:()=>{
        if(!hasFullAccess()&&args.directory&&store.memory.protectedPath(args.directory))throw Error('请通过 read_project_memory 读取角色可见的记忆。');
        const directory=args.directory?workspacePath(project.folder,args.directory):realpathSync(project.folder);
        const entries=readdirSync(directory,{withFileTypes:true}).filter(item=>(hasFullAccess()||!item.name.startsWith('.')&&
          !store.memory.protectedPath(item.name)&&!/credentials|auth\.json|secret/i.test(item.name))&&
          (item.isDirectory()||item.isFile())).sort((a,b)=>a.name.localeCompare(b.name));
        const start=args.offset??0;
        return {entries:entries.slice(start,start+100).map(item=>({name:item.name,kind:item.isFile()?'file':'folder'})),
          total:entries.length,next_offset:start+100<entries.length?start+100:null};
      }};
    }
    if(toolName==='deliver_goal_file'){
      if(!grant.context?.automation)throw Error('当前不是自动任务。');
      return {target:'保存任务文件 '+args.file_path,changes:false,run:signal=>{
        grant.signal.throwIfAborted();
        const source=workspacePath(grant.context.folder,args.file_path);
        return grant.context.deliver({source,name:args.name??path.basename(source),signal});
      }};
    }
    const shared=resourceOperation(store,grant,toolName,args);
    if(shared)return shared;
    if(['reassign_team_step','revise_team_job'].includes(toolName)){
      if(!editTeam||grant.context?.job)throw Error('当前任务环境中无法管理协作步骤。');
      return {target:'调整协作 #'+args.job_id,changes:true,run:()=>editTeam(scope,args.job_id,{...args,permissionOrigin:permissionPrincipal(grant),action:toolName==='revise_team_job'?'revise':'reassign'})};
    }
    if(toolName==='open_gemini_desktop'){
      return {target:'打开 Windows 版 Gemini',changes:false,run:async signal=>{
        const result=await openGemini(signal);
        grant.geminiDesktop=true;
        return result;
      }};
    }
    if(toolName==='capture_desktop'){
      return {target:args.show?'撷取主屏幕并附在对话':'查看当前 Windows 主屏幕',changes:false,
        run:signal=>desktopOperation({mode:'capture',show:!!args.show},signal)};
    }
    if(toolName==='desktop_input'){
      const {mode,x,y,text,key,direction,steps=1,window_id}=args;
      if(grant.geminiDesktop&&window_id===undefined)throw Error('请先确认 Gemini 窗口，并传入截图返回的窗口 ID。');
      let payload,target;
      if(mode==='type_text'){
        if(!text||text.length>1500||/[\u0000-\u001f\u007f]/u.test(text))throw Error('文字输入限 1 至 1500 字，请另用按键输入换行。');
        payload={mode,text};target='在前景窗口输入 '+text.length+' 个字元';
      }else if(mode==='press_key'){
        if(!Object.hasOwn(desktopKeys,key))throw Error('请指定支持的按键。');
        payload={mode,sequence:desktopKeys[key]};target='向前景窗口送出按键 '+key;
      }else{
        if(x===undefined||y===undefined)throw Error('请指定鼠标的 x 和 y 座标。');
        if(mode==='scroll'&&!direction)throw Error('请指定卷动方向。');
        payload={mode,x,y,direction,steps};
        const labels={click:'点击',double_click:'点击两下',right_click:'按右键',scroll:'卷动'};
        target='在主屏幕 ('+x+', '+y+') '+labels[mode];
      }
      return {target,changes:false,run:signal=>desktopOperation({...payload,window_id},signal)};
    }
    if(toolName==='collect_gmail_browser'){
      const query=(args.query||'').trim(),limit=args.limit??15;
      if(query.length>240||/[\u0000-\u001f\u007f]/u.test(query)||limit>25)throw Error('Gmail 搜索条件最多 240 字，项目上限为 25。');
      const page=query?'搜索「'+query+'」':'收件箱';
      return {target:'打开 Gmail '+page+'并读取最多 '+limit+' 笔可见邮件列表数据',changes:false,run:signal=>collectBrowserGmail(query,limit,signal)};
    }
    if(toolName==='open_saved_login'){
      if(!/^[\da-f-]{36}$/i.test(args.login_id))throw Error('登录数据 ID 无效。');
      const saved=store.login(args.login_id);
      if(!saved)throw Error('找不到已保存的登录数据。');
      const origin=new URL(saved.url).origin;
      return {target:'在浏览器打开「'+saved.name+'」的登录页 '+origin,changes:false,run:async signal=>{
        const current=store.login(saved.id);
        if(!current||current.name!==saved.name||current.url!==saved.url)throw Error('登录数据已变更，请重新提出操作。');
        signal.throwIfAborted();
        await openBrowser(current.url);
        return {status:'browser_opened',site:origin,message:'已要求浏览器打开登录页。网站可能仍需完成登录或验证。'};
      }};
    }
    if(toolName==='call_connected_app'){
      const connection=store.connection(args.connection_id);
      if(!connection)throw Error('找不到外部接入。');
      const tool=args.tool_name||connection.tool;
      if(!(connection.tools?connection.tools.some(item=>item.name===tool):tool===connection.tool))throw Error('这个应用没有指定的工具，请先查询工具清单。');
      let input;
      if(args.arguments_json.length>6000)throw Error('外部工具参数过长。');
      try{input=JSON.parse(args.arguments_json);}catch{throw Error('外部工具参数须为 JSON 物件。');}
      if(!input||Array.isArray(input)||typeof input!=='object')throw Error('外部工具参数须为 JSON 物件。');
      const declared=connection.tools?.find(item=>item.name===tool)?.readOnly;
      const gmailRead=connection.oauth&&/gmailmcp\.googleapis\.com/iu.test(connection.endpoint)&&/^(?:search|get|list)_/u.test(tool);
      const record=store.tasks&&declared!==true&&!gmailRead;
      const taskKey=grant.context?.boardTask?['board-task',grant.context.boardTask]:grant.context?.job?['job',grant.context.job,grant.context.step]:
        grant.context?.routine?['routine',grant.context.routine]:['turn',grant.thread.id,grant.turn];
      const boardTask=grant.context?.boardTask;
      const signature=record?operationKey([taskKey,boardTask?'owner':grant.context?.automation?'goal':grant.agent.id,connection.id,connection.endpoint,tool],input):null;
      const fingerprint=record?operationKey([connection.id,connection.endpoint,tool],input):null;
      const previous=()=>signature?(boardTask&&store.tasks.receiptForTask(boardTask,fingerprint))||store.tasks.receiptFor(signature):null;
      const conflicting=()=>fingerprint?store.tasks.conflictingReceipt(fingerprint):null;
      const done=item=>['confirmed','done'].includes(item?.state);
      const unresolved=item=>['executing','uncertain'].includes(item?.state);
      const blocked=item=>'外部操作 #'+item.id+' 的结果待核对。请在「任务总台 → 回执」核对后再继续。';
      const prior=previous();
      if(done(prior))return {reused:{receipt_id:prior.id,evidence:prior.evidence,message:'已有完成回执，已沿用。'}};
      const open=unresolved(prior)?prior:conflicting();
      if(open)throw Error(blocked(open));
      const isReadOnly=declared===true||gmailRead;
      const extClass=classifyExternalAction(tool,{...connection.tools?.find(item=>item.name===tool),readOnly:isReadOnly},input);
      return {readOnly:extClass.level===1,forceLevel3:extClass.level===3,target:(extClass.level===3?'[3 级高危] ':extClass.level===2?'[草稿确认] ':'')+'呼叫 '+connection.name+' · '+tool+' · '+JSON.stringify(input),changes:false,run:async signal=>{
        const current=store.connection(connection.id);
        const identity=({credential,...value})=>value;
        if(!current||JSON.stringify(identity(current))!==JSON.stringify(identity(connection)))throw Error('外部应用设置已变更，请重新提出操作。');
        const latest=previous();
        if(done(latest))return {receipt_id:latest.id,evidence:latest.evidence,message:'已有完成回执，已沿用。'};
        const open=unresolved(latest)?latest:conflicting();
        if(open)throw Error(blocked(open));
        let receipt,evidence={},alreadyCompleted;
        try{
          const result=await callExternalTool(current,input,signal,tool,appToken,{
            fetcher:externalFetch,requestApproval:(prompt,requestSignal)=>requestGoogleApproval(grant,prompt,requestSignal,trace),
            onDelivery:value=>trace?.delivery(value),onDispatch:()=>{
              trace?.dispatch();
              if(boardTask)store.taskBoard.coordination.assertOwner(boardTask,grant.context.message,grant.agent.id);
              if(!signature)return;
              const prior=previous();
              if(done(prior)){alreadyCompleted=prior;throw Error('已有完成回执。');}
              const open=unresolved(prior)?prior:conflicting();
              if(open)throw Error(blocked(open));
              receipt=store.tasks.beginReceipt({project:grant.scope,thread:grant.thread.id,message:grant.context?.message??grant.turn,
                job:grant.context?.job,step:grant.context?.step,agent:grant.agent.id,application:connection.name,operation:tool,signature,fingerprint});
            },
            onEvidence:signature?value=>{evidence=value;}:undefined
          });
          const extraSecrets=[];
          if(current.keyEnv&&process.env[current.keyEnv])extraSecrets.push(process.env[current.keyEnv]);
          const wrapped=wrapUntrustedContent(typeof result.content==='string'?result.content:JSON.stringify(result),{source:'connected_app:'+connection.name+':'+tool,extraSecrets});
          const safeResult={...result,...wrapped};
          if(!receipt)return safeResult;
          store.tasks.finishReceipt(receipt.id,'done',evidence);
          return {...safeResult,receipt_id:receipt.id,evidence};
        }catch(error){
          if(alreadyCompleted)return {receipt_id:alreadyCompleted.id,evidence:alreadyCompleted.evidence,message:'已有完成回执，已沿用。'};
          if(receipt){
            const rejected=/授权已失效|政策禁止|已拒绝|拒绝决定|HTTP 4(?:0[01345]|22)/u.test(error.message);
            store.tasks.finishReceipt(receipt.id,rejected?'rejected':'uncertain',{detail:error.message.slice(0,300)});
            if(!rejected)throw Error(blocked(receipt));
          }
          throw error;
        }
      }};
    }
    if(toolName==='create_folder'){
      const parent=localPath(args.parent,true);
      if(!statSync(parent).isDirectory())throw Error('上层路径必须是文件夹。');
      const target=path.join(parent,folderName(args.name));
      return {target:'建立本地文件夹 '+target,changes:false,run:()=>{
        verifyPath(args.parent,parent,true);
        if(existsSync(target)){
          if(!statSync(target).isDirectory())throw Error('同名路径已被文件占用。');
          return {path:target,created:false};
        }
        mkdirSync(target);
        return {path:target,created:true};
      }};
    }
    if(toolName==='list_local_folder'){
      const folder=localPath(args.folder,true);
      if(!statSync(folder).isDirectory())throw Error('指定路径不是文件夹。');
      return {target:'列出本地文件夹 '+folder+' 的项目',changes:false,run:()=>{
        verifyPath(args.folder,folder,true);
        const entries=readdirSync(folder,{withFileTypes:true});
        return {folder,entries:entries.slice(0,100).map(e=>({name:e.name,type:e.isDirectory()?'folder':e.isFile()?'file':'other'})),
          truncated:entries.length>100};
      }};
    }
    if(toolName==='read_local_file'){
      const file=localPath(args.file_path);
      if(isSensitiveLocalPath(file))throw Error('安全策略（4 级）禁止读取密钥、密码、令牌、工作台数据目录或权限系统源码。');
      if(!textFiles.has(path.extname(file).toLowerCase()))throw Error('当前支持 UTF-8 文字档。');
      return {target:'读取本地文件 '+file+' 并交给当前模型',changes:false,run:()=>{
        verifyPath(args.file_path,file);
        if(isSensitiveLocalPath(file))throw Error('安全策略（4 级）禁止读取此敏感文件。');
        return readTextFile(file,file);
      }};
    }
    if(toolName==='run_local_command'){
      const folder=localPath(args.directory,true),exe=executablePath(args.executable);
      if(!statSync(folder).isDirectory())throw Error('工作路径必须是文件夹。');
      const exeBase=path.basename(exe).toLowerCase();
      const commandArgs=(exeBase==='powershell.exe'||exeBase==='pwsh.exe')?['-NoProfile','-NonInteractive',...args.args]:args.args;
      return {forceLevel3:true,target:'[3 级高危] 以 Windows 账户执行 '+JSON.stringify([exe,...commandArgs])+'，工作路径 '+folder+'。此指令有整台电脑的账户访问权。',changes:false,run:signal=>{
        verifyPath(args.directory,folder,true);
        if(executablePath(args.executable)!==exe)throw Error('执行档已变更，请重新提出确认。');
        return runCommand(agent,folder,exe,commandArgs,signal);
      }};
    }
    if(toolName==='generate_image'){
      const prompt=args.prompt.trim();
      if(!prompt||prompt.length>1500||prompt.includes('\0'))throw Error('图片描述请填 1 到 1,500 个字。');
      const ids=[...new Set(args.reference_attachment_ids||grant.context?.visualReferenceIds||[])];
      let images=[];
      if(ids.length){
        if(ids.length>4)throw Error('每轮生图最多使用四张参考图。');
        const threadId=grant.context?.attachmentThread??grant.thread.id;
        const files=ids.map(id=>store.files.getAttachment(threadId,id));
        if(files.some(file=>file.kind!=='image'))throw Error('参考附件必须是图片。');
        images=store.files.context(threadId,files,true).images;
        if(images.length!==files.length)throw Error('有参考图无法作为原图传入。每张图片上限 16 MB，原图总大小上限 24 MB。');
      }
      const target='生成一张图片 · '+prompt+(ids.length?'\n原图附件 '+ids.join('、'):'');
      return {target,changes:false,run:signal=>generateImage(agent,prompt,signal,images)};
    }
    if(toolName==='search_web'){
      const query=args.query.trim();
      if(!query||query.length>500||/[\u0000-\u001f\u007f]/u.test(query))throw Error('搜索词请填 1 到 500 个字。');
      return {target:'对外搜索公开网页：「'+query+'」',changes:false,run:signal=>webSearch(agent,query,signal)};
    }
    if(toolName==='create_project'){
      const title=name(args.name,'项目');
      return {target:'建立项目「'+title+'」',changes:true,run:()=>{
        if(store.catalog().projects.some(p=>p.name===title))throw Error('已有同名项目。');
        const thread=store.createProject(title);
        return {project_id:thread.project,group_chat_id:thread.id,name:title};
      }};
    }
    const project=store.project(args.project_id||scope);
    const fileScope={...project,folder:grant.context?.folder||project.folder};
    const summary='「'+project.name+'」(#'+project.id+')';
    if(toolName==='start_team_job'){
      if(!startTeam||grant.context?.job)throw Error('当前任务环境中无法开启新协作。');
      const goal=args.goal.trim();
      if(!goal||goal.length>18000)throw Error('协作目标最多 18,000 字。');
      const thread=store.catalog().threads.find(item=>item.project===scope&&(!args.group_chat_id||item.id===args.group_chat_id));
      if(!thread)throw Error('找不到当前项目的群聊。');
      const current=grant.context?.boardTask&&store.getAssignedTask(grant.context.boardTask);
      if(current?.request_root)return {target:'为托管任务建立协作子卡',changes:false,run:()=>{
        const members=store.groupAgents(thread).filter(bot=>bot.id!==agent.id&&!bot.paused&&!bot.archived&&bot.tool_enabled).slice(0,args.team_size||4);
        const cards=members.map(bot=>store.taskBoard.createDelegated({parentTask:current.id,project:scope,thread:thread.id,assignee:bot.id,
          content:'协作目标：'+goal+'\n你负责本岗位（'+bot.name+'）对应的部分。依据你的岗位职责提交真实成果、路径与待协调问题，避免重复其他岗位的工作。'})).filter(card=>!card.return_to_parent);
        taskBoardChanged?.();
        return {root_task_id:current.request_root,task_ids:cards.map(card=>card.id),thread_id:thread.id,status:cards.length?'queued':'continue_current_task'};
      }};
      return {target:'在「'+thread.name+'」启动协作：'+goal,changes:false,run:()=>{
        const job=startTeam(thread,goal,args.use_git===true,{effort_mode:args.effort_mode,team_size:args.team_size,time_budget_minutes:args.time_budget_minutes,permissionOrigin:permissionPrincipal(grant)});
        return {job_id:job.id,thread_id:thread.id,status:job.state};
      }};
    }
    if(toolName==='stage_workbench_skill_file'){
      const folder=grant.context?.folder||agent.folder;
      workspacePath(folder,args.destination);
      const file=store.library.file(args.name,args.version,args.path);
      return {target:'复制技能附件 '+args.path+' 到 '+args.destination,changes:false,run:()=>{
        const destination=workspacePath(folder,args.destination,true);
        writeFileSync(destination,file,{flag:'wx'});
        return {file_path:args.destination};
      }};
    }
    if(toolName==='publish_project_artifact'){
      if(typeof args.content===typeof args.file_path)throw Error('请指定文本内容或一个文件路径。');
      if(args.content?.length>48000)throw Error('请将较大的内容保存成工作区文件后发布。');
      return {target:'发布项目成果 '+args.name,changes:false,run:()=>{
        let bytes;
        if(args.file_path!==undefined){
          const file=workspacePath(fileScope.folder,args.file_path),info=statSync(file);
          if(!info.isFile()||info.size>16*1024*1024)throw Error('成果文件须在 16 MB 内。');
          bytes=readFileSync(file);
        }else bytes=Buffer.from(args.content);
        return store.work.publish(scope,{author:agent.id,job:grant.context?.job,step:grant.context?.step,name:args.name,bytes,sourceMessage:grant.context?.message});
      }};
    }
    if(toolName==='write_task_file'){
      if(!grant.context?.folder||args.content.length>48000)throw Error('请在任务工作区内写入至多 48,000 字。');
      if(!hasFullAccess()&&store.memory.protectedPath(args.file_path))throw Error('请通过项目记忆的修改请求更新托管文档。');
      if(!textFiles.has(path.extname(args.file_path).toLowerCase())&&!(grant.context.automation&&/\.(svg|css|tsx|jsx)$/i.test(args.file_path)))throw Error('请选择可写入的 UTF-8 文本或源代码文件。');
      workspacePath(fileScope.folder,args.file_path);
      return {target:'写入任务工作区 '+args.file_path,changes:false,run:()=>{
        grant.signal.throwIfAborted();
        const file=workspacePath(fileScope.folder,args.file_path,true);
        if(grant.context.claimFile){
          grant.context.claimFile(args.file_path);
          const temp=path.join(path.dirname(file),'.'+randomUUID()+'.tmp');
          try{writeFileSync(temp,args.content,{flag:'wx'});renameSync(temp,file);}
          finally{try{unlinkSync(temp);}catch{}}
        }else writeFileSync(file,args.content,'utf8');
        return {file_path:args.file_path};
      }};
    }
    if(toolName==='create_group_chat'){
      const title=name(args.name,'群聊');
      return {target:'在'+summary+'建立群聊「'+title+'」',changes:true,run:()=>{
        if(store.catalog().threads.some(t=>t.project===project.id&&t.name===title))throw Error('这个项目已有同名群聊。');
        const thread=store.createThread(project.id,title);
        return {project_id:project.id,group_chat_id:thread.id,name:title};
      }};
    }
    if(toolName==='read_project_file'){
      if(!hasFullAccess()&&store.memory.protectedPath(args.file_path))throw Error('请通过 read_project_memory 读取角色可见的记忆。');
      let file;
      try{file=resolveProjectFile(fileScope,args.file_path);}catch(error){
        if(error.code)throw Error('找不到可读取的项目文件。');
        throw error;
      }
      return {target:'读取'+summary+'的 '+args.file_path+' 并交给当前模型分析',changes:false,run:()=>readProjectFile(fileScope,args.file_path,file)};
    }
    if(toolName==='run_project_script'){
      if(args.timeout_minutes&&!grant.context?.program&&!hasFullAccess())throw Error('请在自动任务中安排后台程序步骤来设置执行时限。');
      const program=projectScript(fileScope,args.file_path),argv=args.args||[];
      const target='在'+summary+'执行 Node.js 脚本 '+JSON.stringify(args.file_path)+
        (argv.length?'，参数 '+JSON.stringify(argv):'')+(hasFullAccess()?'。完全开放：使用本机文件与网络权限，输出会交给当前模型。':'。可读写该项目，网络关闭，输出会交给当前模型。');
      return {forceLevel3:true,target,changes:false,run:signal=>{
        const current=projectScript(fileScope,args.file_path);
        if(current.folder!==program.folder||current.target!==program.target||current.hash!==program.hash)throw Error('待执行的脚本已变更，请重新提出确认。');
        return runScript(agent,current.folder,current.target,argv,signal,{minutes:args.timeout_minutes,onOutput:grant.context?.programOutput,executionMode});
      }};
    }
    throw Error('未处理的工具操作：'+toolName);
  }
  function settle(id,state,message,result,changed=false){
    const item=pending.get(id);
    if(!item)return;
    pending.delete(id);item.grant.approvals.delete(id);clearTimeout(item.timer);
    item.grant.context?.onActivity?.();
    if(item.draftId!=null)draftToApproval.delete(item.draftId);
    item.cleanup?.();
    item.controller.abort();
    const updated=item.privateReview?null:store.settleToolApproval(id,state,item.auditOverride?.summary&&state==='approved'?item.auditOverride.summary:message,result?.artifact_id);
    if(item.draftId!=null){
      store.audit?.settleDraft(item.draftId,state,item.auditOverride?{note:item.auditOverride.summary}:(state==='approved'?result:{error:message}));
    }
    let auditId=null;
    if(item.toolName){
      const auditArgs=item.auditOverride?.args??item.args??{};
      const auditSummary=item.auditOverride?.summary&&state==='approved'?item.auditOverride.summary:(message+(result?.artifact_id?' [artifact:'+result.artifact_id+']':''));
      auditId=auditRecord(item.grant,item.toolName,item.level??policyForTool(item.toolName).level,auditArgs,state,auditSummary,{
        draftId:item.draftId??null,
        durationMs:item.startedAt?Date.now()-item.startedAt:0
      });
    }
    if(updated)notify('decision',updated,changed);
    else if(item.privateReview&&changed)onChanged?.();
    if(item.choices){
      item.resolve({choice:result?.choice,error:message});
      return;
    }
    finishToolTrace(item.trace,{status:state,result,error:state==='approved'?null:message});
    const outcome=item.isBatch1
      ?toolEnvelope({
        ok:state==='approved',
        tool:item.toolName,
        level:item.level,
        status:state,
        data:state==='approved'?result:null,
        draft_id:item.draftId??null,
        error:state==='approved'?null:message,
        audit_id:auditId,
        limits:item.limits
      })
      :state==='approved'?{status:state,result}:{status:state,error:message};
    const deferred=[...item.grant.deferred.values()].find(entry=>entry.id===id);
    if(deferred)deferred.result=outcome;
    item.resolve(outcome);
  }
  function requestGoogleApproval(grant,{message,choices},signal,trace){
    signal.throwIfAborted();
    grant.signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const card=store.requestToolApproval(grant.thread,grant.agent,'google_authorization',message,false,grant.turn,choices);
      const cancel=()=>settle(card.id,'cancelled','Gmail 授权请求已结束。');
      pending.set(card.id,{grant,choices,controller:new AbortController(),
        cleanup:()=>signal.removeEventListener('abort',cancel),
        resolve:({choice,error})=>{trace?.dispatch();if(choice)resolve(choice);else reject(Error(error));}});
      grant.approvals.add(card.id);
      signal.addEventListener('abort',cancel,{once:true});
      trace?.wait('等待用户确认',card.id);
      notify('turn',card,false);
    });
  }
  async function decide(thread,id,decision){
    const item=pending.get(id);
    if(!item)return false;
    if(item.grant.thread.id!==thread||item.grant.signal.aborted)throw Error('这项确认已失效或不在当前对话。');
    if(item.executing)throw Error('这项操作正在执行。');
    if(item.privateReview)throw Error('这项操作正在由大总管审核。');
    if(item.choices){
      const option=item.choices.find(({value})=>value===decision);
      if(!option)throw Error('无效的 Gmail 授权选项。');
      if(!store.agentToolPolicy(item.grant.agent.project,item.grant.agent.id)?.tool_enabled){
        settle(id,'rejected','Bot 工具权限已撤销。');
        return true;
      }
      settle(id,decision==='DENY_ONCE'?'rejected':'approved',option.label,{choice:decision});
      return true;
    }
    return executeApproval(id,item,decision,'用户');
  }
  async function executeApproval(id,item,decision,reviewer,note=''){
    if(!pending.has(id)||item.executing)return false;
    if(decision==='rejected'){settle(id,'rejected',note||reviewer+'已拒绝。');return true;}
    if(decision!=='approved')throw Error('无效的决定。');
    const policy=store.agentToolPolicy(item.grant.agent.project,item.grant.agent.id);
    if(!policy?.tool_enabled||policy.paused||policy.archived||
      !filterByBotAllowlist([{name:item.toolName}],policy,item.grant.agent).length){
      settle(id,'rejected','Bot 已暂停、归档或工具权限已撤销。');return true;
    }
    if(item.privileged&&store.permissionPolicy?.()!=='tiered'&&store.stewardPermission()!=='full'){
      settle(id,'rejected','大总管的全部权限已收回。');return true;
    }
    item.executing=true;
    clearTimeout(item.timer);
    item.trace?.dispatch();
    try {
      item.controller.signal.throwIfAborted();
      const {context,agent}=item.grant;
      if(context?.boardTask)store.taskBoard.coordination.assertOwner(context.boardTask,context.message,agent.id);
      const result=(await item.operation.run(item.controller.signal))??{};
      const outcome=result.artifact_id?'图片已生成。':Number.isInteger(result.exit_code)?'程序已结束（退出码 '+result.exit_code+'）。':'操作完成。';
      settle(id,'approved',reviewer==='大总管'?'大总管已批准。'+outcome:outcome,result,item.operation.changes);
    }catch(error){
      settle(id,'failed',error.code?'工作台无法执行这项操作。':error.message);
    }
    return true;
  }
  async function decideDraft(draftId,decision){
    const entry=draftToApproval.get(Number(draftId));
    if(!entry)return false;
    return decide(entry.threadId,entry.cardId,decision);
  }
  async function invoke(grant,toolName,args={},trace,executionMode){
    const startedAt=Date.now();
    grant.signal.throwIfAborted();
    if(grants.get(grant.secret)!==grant)throw Error('工具执行已结束。');
    const boardTask=grant.context?.boardTask;
    if(boardTask)store.taskBoard.coordination.assertOwner(boardTask,grant.context.message,grant.agent.id);
    if(grant.context?.boardTransfer&&!transferReviewTools.has(toolName))throw Error('当前私聊只用于核对和确认接手。');
    if(grant.context?.boardFinalize&&!finalizationTools.has(toolName))throw Error('当前仅补录任务结果，不重复执行原任务或外部操作。');
    const definition=definitions.get(toolName);
    const policy=store.agentToolPolicy(grant.agent.project,grant.agent.id);
    const toolPolicy=policyForTool(toolName);
    const level=toolPolicy.level;
    if(!definition||!policy?.tool_enabled||store.permissionPolicy?.()==='tiered'&&toolName==='review_lv3_permission'){
      auditRecord(grant,toolName,level,args,'denied','工具不存在或未授权');
      throw Error('工具不存在或未授权。');
    }
    if(!grant.context?.boardTransfer&&executionMode!=='full'&&grant.agent.id!=='steward'&&policy.allowed_tools){
      let allowed;
      try{allowed=new Set(JSON.parse(policy.allowed_tools));}catch{allowed=null;}
      if(allowed&&!allowed.has(toolName)){
        auditRecord(grant,toolName,level,args,'denied','该工具未在该 Bot 的允许清单内');
        throw Error('工具 '+toolName+' 不在该 Bot 的工具清单内。');
      }
    }
    const privileged=privilegedTools.has(toolName);
    if(executionMode!=='full'&&privileged&&store.permissionPolicy?.()!=='tiered'&&store.stewardPermission()!=='full'){
      auditRecord(grant,toolName,level,args,'denied','当前仅有项目内权限');
      throw Error('当前仅有项目内权限。');
    }
    if(appTools.has(toolName)&&args&&typeof args==='object'&&!Array.isArray(args)){
      if(toolName==='write_office_file')args=normalizeOfficeWrite(args);
      const {properties,required}=definition.inputSchema;
      args=Object.fromEntries(Object.entries(args).filter(([key,value])=>
        value!==null||!Object.hasOwn(properties,key)||required.includes(key)
      ));
    }
    args=normalizeArgAliases(definition,args);
    try{validate(definition,args);}catch(error){
      const status=/permission|approval_mode|tool_enabled/i.test(error.message)?'blocked_level4':'invalid_args';
      auditRecord(grant,toolName,level,args,status,error.message);
      throw error;
    }
    if(grant.context?.localOllamaChat){
      const threadId=args.group_id??args.thread_id??args.group_chat_id;
      if(!localOllamaTools(grant,policy).some(item=>item.name===toolName)||
        (threadId!=null&&threadId!==grant.thread.id)||(args.bot_id!=null&&args.bot_id!==grant.agent.id)||
        (args.project_id!=null&&args.project_id!==grant.scope)){
        auditRecord(grant,toolName,level,args,'denied','该工具或查阅范围不适用于当前聊天');
        throw Error('该工具或查阅范围不适用于当前聊天。');
      }
      if(toolName==='search_chat')args={...args,group_id:grant.thread.id,limit:Math.min(args.limit??12,12)};
      if(toolName==='search_memory')args={...args,project_id:grant.scope,limit:Math.min(args.limit??12,12)};
    }
    if(grant.context?.muse)guardMuseTool(grant.context.muse,grant.scope,toolName,args);
    const usesExecutionMode=Boolean(executionMode);
    const needsUserBoundaryApproval=executionMode==='ask'&&(definition.annotations?.openWorldHint||
      ['search_web','web_search','generate_image','generate_video','call_connected_app'].includes(toolName)||
      (args.project_id!=null&&args.project_id!==grant.scope));
    const key=usesExecutionMode||grant.context?.deferUserApprovals?operationKey([toolName],args):null;
    const requestedThread=args.group_id??args.thread_id??args.group_chat_id;
    if(requestedThread&&toolName!=='read_bot_dialogue'&&typeof store.isBotDialogueMember==='function'){
      const target=store.db?.prepare('SELECT bot_peer_a,bot_peer_b FROM threads WHERE id=?').get(requestedThread);
      if(target?.bot_peer_a&&!store.isBotDialogueMember(target,grant.agent.id)){
        auditRecord(grant,toolName,level,{},'denied','Bot 未参与这段私聊');
        throw Error('只能读取或操作自己参与的 Bot 私聊。');
      }
    }
    const prior=grant.deferred.get(key);
    if(prior)return prior.result??prior.waiting;
    const replay=grant.context?.approvalReplay?.get(key);
    if(replay){
      grant.context.approvalReplay.delete(key);
      return replay.result;
    }
    if(boardTask&&toolName!=='get_task_status'&&toolName!=='update_task_status'){
      const approval=store.taskBoard.pendingToolApproval(grant.context.message);
      if(approval){
        const data={approval_id:approval.id,requires_approval:true};
        return UNIFIED_TOOL_MAP.has(toolName)?toolEnvelope({ok:true,tool:toolName,level,status:'awaiting_approval',data}):
          {status:'awaiting_approval',...data};
      }
    }
    const used=(grant.toolUsage.get(toolName)||0)+1;
    const maxCalls=executionMode==='full'||grant.context?.boardTransfer||boardTask&&toolName==='update_task_status'?null:toolPolicy.maxCallsPerTurn||10;
    if(maxCalls!==null&&used>maxCalls){
      const msg='工具 '+toolName+' 已达本轮调用次数上限（'+maxCalls+' 次）。';
      auditRecord(grant,toolName,level,args,'rate_limited',msg);
      throw Error(msg);
    }
    grant.toolUsage.set(toolName,used);
    const limits={used,max:maxCalls};
    function queueUserApproval(operation,{displayTarget,auditArgs,approvalLevel,isUnified,auto=false,draftStatus=false}){
      const card=store.requestToolApproval(grant.thread,grant.agent,toolName,displayTarget,auto,grant.turn);
      const draftId=operation.draftId??null,auditOverride=operation.auditOverride??null;
      let resolve;
      const promise=new Promise(done=>{resolve=done;});
      pending.set(card.id,{grant,operation,privileged,resolve,controller:new AbortController(),executing:false,
        toolName,level:approvalLevel,args:auditArgs,auditOverride,draftId,startedAt,isBatch1:isUnified,limits,trace});
      grant.approvals.add(card.id);
      if(draftId!=null){
        store.audit?.linkDraftApproval(draftId,card.id);
        draftToApproval.set(draftId,{threadId:grant.thread.id,cardId:card.id});
      }
      const auditId=auto?null:auditRecord(grant,toolName,approvalLevel,auditArgs,
        draftStatus&&draftId!=null?'draft_created':'awaiting_approval',auditOverride?.summary||displayTarget,{draftId});
      if(!auto)trace?.wait('等待用户确认',card.id);
      notify('turn',card,false);
      if(auto){
        decide(grant.thread.id,card.id,'approved').catch(()=>settle(card.id,'failed','无法自动执行。'));
        return promise;
      }
      if(!grant.context?.deferUserApprovals)return promise;
      const data={approval_id:card.id,requires_approval:true};
      const waiting=isUnified?toolEnvelope({ok:true,tool:toolName,level:approvalLevel,status:'awaiting_approval',
        draft_id:draftId,data,audit_id:auditId,limits}):{status:'awaiting_approval',level:approvalLevel,...data};
      grant.deferred.set(key,{id:card.id,tool:toolName,key,target:operation.target||displayTarget,promise,waiting,trace});
      grant.context?.onUserApproval?.();
      return waiting;
    }

    const isDelegated=store.permissionPolicy?.()==='steward_delegated';
    const isHighestTierTool=highestTierTools.has(toolName);
    function trackOperation(operation){
      const effect=boardTask&&operation.run&&workbenchEffect(toolName,args,operation);
      if(!effect)return operation;
      const scope={id:boardTask,message:grant.context.message,actor:grant.agent.id};
      const execute=operation.run;
      return {...operation,run:signal=>store.taskBoard.coordination.runEffect(scope,effect,execute,signal)};
    }
    async function executeDelegatedDirectly(op,effLevel,auditArgs,auditOverride,draftId,isUnified,approvalTag){
      try{
        grant.signal.throwIfAborted();
        const data=await op.run(grant.signal);
        if(draftId!=null){
          store.audit?.settleDraft(draftId,'approved',auditOverride?{note:auditOverride.summary}:data);
        }
        const summary=auditOverride?.summary||`${approvalTag}：${String(op.target||toolName).slice(0,180)}`;
        const auditId=auditRecord(grant,toolName,effLevel,auditArgs,approvalTag==='大总管审核开放'?'approved_by_steward':'approved',summary,{
          draftId:draftId??null,
          durationMs:Date.now()-startedAt
        });
        if(op.changes)onChanged?.();
        if(isUnified){
          return toolEnvelope({ok:true,tool:toolName,level:effLevel,status:'approved',draft_id:draftId??null,data,audit_id:auditId,limits});
        }
        return {status:'approved',result:data};
      }catch(error){
        if(draftId!=null){
          store.audit?.settleDraft(draftId,'failed',{error:error.message});
        }
        const status=/4 级|安全策略|禁止/.test(error.message)?'blocked_level4':/权限拒绝/.test(error.message)?'denied':'error';
        auditRecord(grant,toolName,effLevel,auditArgs,status,error.message,{draftId:draftId??null,durationMs:Date.now()-startedAt});
        throw error;
      }
    }
    function queueForStewardLv3Review(op,auditArgs,draftId,isUnified){
      const purpose=String(args?.purpose||args?.reason||'').trim();
      const req=store.recordStewardLv3Request?.({
        botId:grant.agent.id,
        botName:grant.agent.name,
        toolName,
        target:String(op.target||toolName),
        purpose
      });
      const msg=`该 LV3 工具「${toolName}」已改为由大总管审核开放（不再弹窗打扰用户）。已登记待审申请 #${req?.id??''}，请说明用意并请 @大总管 调用 review_lv3_permission({"bot_id":"${grant.agent.id}","tool_name":"${toolName}","decision":"approve"}) 审核开放后再重试（或传入 "*" 开放全部 LV3 工具）。`;
      const auditId=auditRecord(grant,toolName,3,auditArgs,'awaiting_steward_review',msg,{draftId:draftId??null,durationMs:Date.now()-startedAt});
      if(isUnified){
        return toolEnvelope({
          ok:false,tool:toolName,level:3,status:'awaiting_steward_review',
          draft_id:draftId??null,
          data:{requires_steward_review:true,request_id:req?.id??null,bot_id:grant.agent.id,tool_name:toolName,target:op.target},
          error:msg,audit_id:auditId,limits
        });
      }
      return {status:'awaiting_steward_review',level:3,requires_steward_review:true,request_id:req?.id??null,error:msg};
    }

    function routeOperation(operation,baseLevel,auditArgs,isUnified){
      const level=routedLevel(toolName,args,operation,grant,baseLevel);
      const principal=permissionPrincipal(grant);
      const approvalLevel=executionMode==='ask'&&(level>1||needsUserBoundaryApproval)?3:level;
      const draftId=operation.draftId??null;
      const ownStewardTask=executionMode==='tiered'&&grant.agent.id==='steward'&&principal.id==='steward';
      if(executionMode==='full'||approvalLevel===1||ownStewardTask){
        return executeDelegatedDirectly(operation,level,auditArgs,operation.auditOverride,draftId,isUnified,
          executionMode==='full'?'完全开放 · 直接执行':ownStewardTask?'大总管直接执行':'普通操作直接执行');
      }
      if(grant.approvals.size>=6)throw Error('请先处理已经提出的审批。');
      const bySteward=approvalLevel===2;
      const purpose=redactText(String(args.purpose||args.reason||grant.context?.taskText||'').trim().slice(0,600));
      const auditOverride=operation.auditOverride??null;
      const safeArgs=redactValue(auditArgs);
      const target=redactText(String(operation.target||toolName)).slice(0,3000);
      const payload=JSON.stringify(safeArgs);
      const displayTarget=[
        bySteward?'【次高级 · 大总管审批】':'【最高级 · 需要你批准】',
        '发起 Bot：'+principal.name+(principal.id!==grant.agent.id?' · 执行 Bot：'+grant.agent.name:''),
        '操作与影响：'+target,
        purpose?'用意：'+purpose:'',
        !auditOverride&&payload!=='{}'?'参数：'+payload.slice(0,2400):''
      ].filter(Boolean).join('\n');

      if(!bySteward)return queueUserApproval(operation,{displayTarget,auditArgs,approvalLevel,isUnified});
      const id='steward-'+randomUUID();
      let resolve;
      const promise=new Promise(done=>{resolve=done;});
      const controller=new AbortController();
      const timer=setTimeout(()=>settle(id,'cancelled','等待大总管审核已逾时。'),155_000).unref();
      const item={grant,operation,privileged,timer,resolve,controller,executing:false,
        toolName,level:approvalLevel,args:auditArgs,auditOverride,draftId,startedAt,isBatch1:isUnified,limits,
        privateReview:true,trace};
      pending.set(id,item);
      grant.approvals.add(id);
      trace?.wait('等待大总管审核');
      auditRecord(grant,toolName,approvalLevel,auditArgs,'awaiting_steward_review',auditOverride?.summary||displayTarget,{draftId});
      const review={requestId:id,bot:{id:principal.id,name:principal.name},executor:grant.agent.name,project:grant.scope,tool:toolName,target,purpose,args:safeArgs,
        originalRequest:redactText(String(grant.context?.permissionOrigin?.request||grant.context?.taskText||'').slice(0,2000))};
      Promise.resolve().then(()=>reviewOperation?.(review,controller.signal)).then(result=>{
        if(!pending.has(id))return;
        if(!result)throw Error('大总管审核后端不可用。');
        const note=redactText(String(result.reason||'').slice(0,300));
        auditRecord(grant,toolName,level,auditArgs,result.approved===true?'approved_by_steward':'rejected_by_steward',
          note||'大总管已审核。',{draftId});
        return executeApproval(id,item,result.approved===true?'approved':'rejected','大总管',
          note?'大总管已拒绝。'+note:'大总管已拒绝。');
      }).catch(error=>{
        if(pending.has(id))settle(id,'failed','大总管审核未完成。'+redactText(String(error.message||error)).slice(0,450));
      });
      return promise;
    }

    // 第一、二、三、四批统一工具（含四级权限、动态 1/2/3 分级、草稿加批准、群聊/项目隔离、防自提权、统一结果信封）
    const unifiedSpec=UNIFIED_TOOL_MAP.get(toolName);
    if(executionMode==='full'&&toolName==='request_approval'){
      const auditId=auditRecord(grant,toolName,3,args,'ok','完全开放模式，无需额外审批。');
      return toolEnvelope({ok:true,tool:toolName,level:3,status:'ok',data:{requires_approval:false},audit_id:auditId,limits});
    }
    if(unifiedSpec&&!grant.context?.trial){
      const isBatch3=BATCH3_TOOL_MAP.has(toolName);
      const isBatch4=BATCH4_TOOL_MAP.has(toolName);
      if(isBatch3||isBatch4){
        let action;
        try{
          action=isBatch4
            ?await batch4.resolveAction(toolName,args,grant)
            :await batch3.resolveAction(toolName,args,grant);
          action=trackOperation(action);
        }catch(error){
          const status=/4 级|安全策略|禁止/.test(error.message)?'blocked_level4':/权限拒绝/.test(error.message)?'denied':'error';
          auditRecord(grant,toolName,unifiedSpec.level,args,status,error.message,{durationMs:Date.now()-startedAt});
          throw error;
        }
        const effectiveLevel=action.level;
        const auditArgs=action.auditOverride?.args??args;
        if(usesExecutionMode&&(needsUserBoundaryApproval||routedLevel(toolName,args,action,grant,effectiveLevel)>1)){
          return routeOperation(action,effectiveLevel,auditArgs,true);
        }
        if(effectiveLevel===1){
          try{
            const data=await action.run(grant.signal);
            const inj=data?.injection_detected===true;
            const auditId=auditRecord(
              grant,toolName,1,auditArgs,
              inj?'ok_injection_isolated':'ok',
              action.auditOverride?.summary||(inj?'执行成功（已隔离疑似提示注入：'+data.injection_signals.join(',')+'）':'执行成功'),
              {durationMs:Date.now()-startedAt}
            );
            return toolEnvelope({ok:true,tool:toolName,level:1,status:'ok',data,audit_id:auditId,limits});
          }catch(error){
            const status=/4 级|安全策略|禁止/.test(error.message)?'blocked_level4':/权限拒绝/.test(error.message)?'denied':/代理出口|禁止直连/.test(error.message)?'proxy_blocked':'error';
            auditRecord(grant,toolName,1,auditArgs,status,error.message,{durationMs:Date.now()-startedAt});
            throw error;
          }
        }
        if(isDelegated&&!isHighestTierTool&&!grant.context?.selfTest){
          if(effectiveLevel<=2){
            return await executeDelegatedDirectly(action,effectiveLevel,auditArgs,action.auditOverride,action.draftId,true,'LV2 开放自动执行');
          }
          if(grant.agent.id==='steward'||store.hasStewardLv3Grant?.(grant.agent.id,toolName)){
            return await executeDelegatedDirectly(action,3,auditArgs,action.auditOverride,action.draftId,true,'大总管审核开放');
          }
          return queueForStewardLv3Review(action,auditArgs,action.draftId,true);
        }
        if(grant.approvals.size>=6){
          auditRecord(grant,toolName,effectiveLevel,auditArgs,'rate_limited','待确认事项过多');
          throw Error('请先处理已提出的确认。');
        }
        if(grant.context?.nonBlockingApproval){
          const auditId=auditRecord(grant,toolName,effectiveLevel,auditArgs,action.draftId?'draft_created':'awaiting_approval',action.auditOverride?.summary||action.target,{draftId:action.draftId??null,durationMs:Date.now()-startedAt});
          return toolEnvelope({
            ok:true,tool:toolName,level:effectiveLevel,
            status:action.draftId?'pending_approval':'awaiting_approval',
            draft_id:action.draftId??null,
            data:{target:action.target,requires_approval:true},
            audit_id:auditId,limits
          });
        }
        const displayTarget=formatApprovalTarget(grant,toolName,action.target,args,effectiveLevel===3||isHighestTierTool);
        return queueUserApproval(action,{displayTarget,auditArgs,approvalLevel:effectiveLevel,isUnified:true,draftStatus:true});
      }
      const isBatch2=BATCH2_TOOL_MAP.has(toolName);
      const isBatch5=BATCH5_TOOL_MAP.has(toolName);
      if(unifiedSpec.level===1&&toolName!=='request_approval'){
        const run=()=>isBatch5?batch5.runLevel1(toolName,args,grant)
          :isBatch2?batch2.runLevel1(toolName,args,grant):batch1.runLevel1(toolName,args,grant);
        if(usesExecutionMode&&(needsUserBoundaryApproval||secondaryAdminOperations.has(toolName))){
          return routeOperation({target:definition.description,run,changes:false},1,args,true);
        }
        try{
          const value=await run();
          const {followup,...messages}=value?.followup?value:{};
          const data=followup?messages:value;
          const isImageView=toolName==='view_image';
          const auditArgs=isImageView?{attachment_id:args.attachment_id}:toolName==='send_message'?{target_type:args.target_type,target_id:args.target_id}:args;
          const auditSummary=isImageView?`收到一张图片（附件 ID: ${args.attachment_id}）`:'执行成功';
          const auditId=auditRecord(grant,toolName,1,auditArgs,'ok',auditSummary,{durationMs:Date.now()-startedAt});
          const response=toolEnvelope({ok:true,tool:toolName,level:1,status:'ok',data,audit_id:auditId,limits});
          if(followup&&grant.context?.deferUserApprovals){
            const entry={id:data.message_id,tool:toolName,key,target:data.peer_name,kind:'bot-reply',waiting:response,awaitingReply:true,trace};
            trace?.wait('等待 Bot 回复');
            entry.promise=followup.then(reply=>({
              ...response,
              ok:reply.status==='done',
              status:reply.status,
              data:{...data,...reply},
              error:reply.error||null
            })).finally(()=>{entry.awaitingReply=false;});
            grant.deferred.set(key,entry);
          }
          return response;
        }catch(error){
          const status=/4 级|安全策略|禁止/.test(error.message)?'blocked_level4':/权限拒绝/.test(error.message)?'denied':/上限|频率/.test(error.message)?'rate_limited':'error';
          auditRecord(grant,toolName,1,args,status,error.message,{durationMs:Date.now()-startedAt});
          throw error;
        }
      }
      if(grant.approvals.size>=6){
        auditRecord(grant,toolName,unifiedSpec.level,args,'rate_limited','待确认事项过多');
        throw Error('请先处理已提出的确认。');
      }
      let operation;
      try{
        operation=isBatch5
          ?await batch5.prepareLevel2Or3(toolName,args,grant)
          :isBatch2
            ?await batch2.prepareLevel2(toolName,args,grant)
            :batch1.prepareLevel2Or3(toolName,args,grant);
      }catch(error){
        const status=/4 级|安全策略|禁止/.test(error.message)?'blocked_level4':/权限拒绝/.test(error.message)?'denied':'error';
        auditRecord(grant,toolName,unifiedSpec.level,args,status,error.message,{durationMs:Date.now()-startedAt});
        throw error;
      }
      const effUnifiedLevel=operation.forceLevel3?3:unifiedSpec.level;
      if(usesExecutionMode)return routeOperation(operation,effUnifiedLevel,args,true);
      if(isDelegated&&!isHighestTierTool&&toolName!=='request_approval'&&!grant.context?.selfTest){
        if(effUnifiedLevel<=2){
          return await executeDelegatedDirectly(operation,effUnifiedLevel,args,null,operation.draftId,true,'LV2 开放自动执行');
        }
        if(grant.agent.id==='steward'||store.hasStewardLv3Grant?.(grant.agent.id,toolName)){
          return await executeDelegatedDirectly(operation,3,args,null,operation.draftId,true,'大总管审核开放');
        }
        return queueForStewardLv3Review(operation,args,operation.draftId,true);
      }
      if(grant.context?.nonBlockingApproval){
        const auditId=auditRecord(grant,toolName,unifiedSpec.level,args,operation.draftId?'draft_created':'awaiting_approval',operation.target,{draftId:operation.draftId??null,durationMs:Date.now()-startedAt});
        return toolEnvelope({
          ok:true,tool:toolName,level:unifiedSpec.level,
          status:operation.draftId?'pending_approval':'awaiting_approval',
          draft_id:operation.draftId??null,
          data:{target:operation.target,requires_approval:true},
          audit_id:auditId,limits
        });
      }
      const isHighest=unifiedSpec.level===3||operation.forceLevel3===true;
      const displayTarget=formatApprovalTarget(grant,toolName,operation.target,args,isHighest);
      return queueUserApproval(operation,{displayTarget,auditArgs:args,approvalLevel:unifiedSpec.level,isUnified:true,draftStatus:true});
    }

    const trial=grant.context?.trial;
    if(trial){
      if(toolName==='get_trial_fixture'){
        if(!Object.hasOwn(trial.fixtures,args.key))throw Error('找不到这项模拟数据。');
        return {fixture:trial.fixtures[args.key]};
      }
      if(toolName==='read_workbench_skill_file'&&args.name===trial.name&&args.version===trial.version){
        return {content:readSkillText(store.library.file(args.name,args.version,args.path))};
      }
      throw Error('技能试跑只提供指定版本的技能附件和模拟数据。');
    }
    if(toolName==='get_trial_fixture')throw Error('模拟数据仅在技能试跑中可用。');
    const runDirect=fn=>{
      try{
        const value=fn();
        auditRecord(grant,toolName,1,args,'ok','读取完成',{durationMs:Date.now()-startedAt});
        return value;
      }catch(error){
        auditRecord(grant,toolName,1,args,'error',error.message,{durationMs:Date.now()-startedAt});
        throw error;
      }
    };
    if(toolName==='request_goal_input'){
      return runDirect(()=>{
        if(!grant.context?.waiting)throw Error('当前不是自动任务。');
        const question=args.question.trim();
        if(!question||question.length>500||/[\x00-\x1f]/u.test(question))throw Error('请填写 1 到 500 字的单行问题。');
        return grant.context.waiting(question);
      });
    }
    const shared=resourceRead(store,grant,toolName,args);
    if(shared!==undefined){
      auditRecord(grant,toolName,1,args,'ok','读取共享资源',{durationMs:Date.now()-startedAt});
      return shared;
    }
    if(toolName==='read_bot_dialogue'){
      return runDirect(()=>({
        thread_id:args.thread_id,
        messages:store.botDialogueHistory(args.thread_id,grant.agent.id,{before:args.before_message_id,limit:args.limit})
          .map(message=>({...message,content:wrapUntrustedContent(message.content,{source:'bot-dialogue'}).content}))
      }));
    }
    if(toolName==='get_run_diagnostics')return runDirect(()=>store.diagnostics.get(grant.scope,args.message_id));
    if(toolName==='list_workbench_skills')return runDirect(()=>({skills:store.library.list(args.query||'').slice(0,grant.context?.localOllamaChat?12:100)}));
    if(toolName==='read_workbench_skill')return runDirect(()=>store.library.entry(args.name,args.version));
    if(toolName==='read_workbench_skill_file')return runDirect(()=>({content:readSkillText(store.library.file(args.name,args.version,args.path))}));
    if(toolName==='list_project_knowledge'){
      return runDirect(()=>{
        const query=(args.query||'').trim().toLowerCase();
        return {notes:store.work.notes(grant.scope).filter(item=>(item.title+' '+item.body).toLowerCase().includes(query)).slice(0,20)};
      });
    }
    if(toolName==='read_project_memory'){
      return {documents:store.memory.list(grant.scope,grant.agent.id).map(({id,kind,title,version,body})=>
        ({id,kind,title,version,body:body.slice(0,4800)}))};
    }
    if(toolName==='list_project_artifacts'){
      return runDirect(()=>{
        const query=(args.query||'').trim().toLowerCase();
        return {artifacts:store.work.artifacts(grant.scope).filter(item=>item.name.toLowerCase().includes(query)).slice(0,50)};
      });
    }
    if(toolName==='list_team_jobs'){
      return runDirect(()=>{
        const threads=store.catalog().threads.filter(item=>item.project===grant.scope&&(!args.group_chat_id||item.id===args.group_chat_id));
        const jobs=threads.flatMap(item=>store.work.jobs(item.id)).filter(item=>!args.job_id||item.id===args.job_id)
          .sort((a,b)=>b.id-a.id).slice(0,25)
          .map(({id,thread,goal,state,error,steps})=>({id,thread,goal:goal.slice(0,700),state,error,steps:steps.map(
            ({id,agent,title,state,artifact,error})=>({id,agent,title,state,artifact,error})
          )}));
        return {jobs};
      });
    }
    if(toolName==='list_task_center'){
      return runDirect(()=>{
        const fullAccess=store.stewardPermission()==='full';
        const project=args.project_id||(fullAccess?null:grant.scope);
        if(!fullAccess&&project!==grant.scope)throw Error('当前仅有项目内权限。');
        const {jobs,replies,routines}=store.tasks.dashboard();
        const allowed=item=>!project||item.project===project;
        const attention=new Set(['failed','interrupted','queued']);
        const select=items=>items.filter(item=>allowed(item)&&(!args.needs_attention||attention.has(item.state))).slice(0,20);
        return {jobs:select(jobs),replies:select(replies),routines:select(routines),assigned_tasks:store.listAssignedTasks({projectId:project,assigneeId:grant.agent.id==='steward'?null:grant.agent.id,limit:30}),approvals:store.pendingApprovals().filter(allowed).slice(0,25),
          uncertain:store.tasks.receipts().filter(item=>item.state==='uncertain'&&allowed(item)).slice(0,25)};
      });
    }
    if(toolName==='read_project_artifact'){
      return runDirect(()=>{
        const {bytes,...item}=store.work.artifact(grant.scope,args.artifact_id);
        let text;
        try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw Error('这个成果不是 UTF-8 文本，请下载原文件。');}
        const offset=args.offset??0;
        if(offset>text.length)throw Error('读取起点超过成果长度。');
        let end=Math.min(text.length,offset+(args.limit??24000));
        if(end<text.length&&/^[\uDC00-\uDFFF]$/.test(text[end]))end++;
        return {...item,content:text.slice(offset,end),next_offset:end<text.length?end:null,total_length:text.length};
      });
    }
    if(toolName==='list_task_files'){
      return runDirect(()=>{
        if(!grant.context?.folder)throw Error('当前步骤没有 Git 工作区。');
        const directory=args.directory?workspacePath(grant.context.folder,args.directory):grant.context.folder;
        return {entries:readdirSync(directory,{withFileTypes:true}).filter(item=>!item.name.startsWith('.')&&!/credentials|auth\.json|secret|token|\.env/i.test(item.name)&&(item.isFile()||item.isDirectory()))
          .slice(0,100).map(item=>({name:item.name,kind:item.isDirectory()?'folder':'file'}))};
      });
    }
    if(toolName==='search_workbench')return runDirect(()=>search(args));
    if(toolName==='list_saved_logins')return runDirect(()=>({logins:store.logins().map(({id,name,url})=>({id,name,site:new URL(url).origin}))}));
    if(toolName==='list_connected_apps'){
      return runDirect(()=>{
        if(!args.connection_id)return {apps:store.connections().map(app=>({id:app.id,name:app.name,kind:app.kind,tool:app.tool,tool_count:app.tools?.length}))};
        const app=store.connection(args.connection_id);
        if(!app)throw Error('找不到外部接入。');
        const tools=app.tools||[{name:app.tool}];
        if(!args.tool_name)return {tools:tools.map(({name})=>name)};
        const tool=tools.find(item=>item.name===args.tool_name);
        if(!tool)throw Error('这个应用没有指定的工具。');
        return {tool};
      });
    }
    if(grant.approvals.size>=6){
      auditRecord(grant,toolName,level,args,'rate_limited','待确认事项过多');
      throw Error('请先处理已提出的确认。');
    }
    let operation;
    try{operation=trackOperation(prepare(toolName,args,grant,trace,executionMode));}
    catch(error){
      const status=/4 级|安全策略|禁止/.test(error.message)?'blocked_level4':'error';
      auditRecord(grant,toolName,level,args,status,error.message,{durationMs:Date.now()-startedAt});
      throw error;
    }
    if(trace&&operation.run&&toolName!=='call_connected_app'){
      const execute=operation.run;
      operation.run=signal=>{trace.dispatch();return execute(signal);};
    }
    if(operation.reused){
      auditRecord(grant,toolName,level,args,'reused','沿用已完成回执',{durationMs:Date.now()-startedAt});
      return {status:'approved',result:operation.reused};
    }
    if(usesExecutionMode)return routeOperation(operation,level,args,false);
    // 旧策略兼容
    const mustAsk=privileged||isHighestTierTool||isAlwaysAllowLevel3(toolName,{readOnly:operation.readOnly,forceLevel3:operation.forceLevel3})||operation.forceInteractive===true||operation.confirmation===true;
    const effectiveLevel=(privileged||isHighestTierTool||isAlwaysAllowLevel3(toolName,{readOnly:operation.readOnly,forceLevel3:operation.forceLevel3}))?3:level;
    if(isDelegated&&!isHighestTierTool&&!grant.context?.selfTest){
      if(effectiveLevel<=2){
        return await executeDelegatedDirectly(operation,effectiveLevel,args,null,null,false,'LV2 开放自动执行');
      }
      if(grant.agent.id==='steward'||store.hasStewardLv3Grant?.(grant.agent.id,toolName)){
        return await executeDelegatedDirectly(operation,3,args,null,null,false,'大总管审核开放');
      }
      return queueForStewardLv3Review(operation,args,null,false);
    }
    const auto=!mustAsk&&policy.approval_mode==='auto';
    const displayTarget=formatApprovalTarget(grant,toolName,operation.target,args,privileged||isHighestTierTool||effectiveLevel===3);
    if(grant.context?.nonBlockingApproval){
      auditRecord(grant,toolName,effectiveLevel,args,'awaiting_approval',displayTarget,{durationMs:Date.now()-startedAt});
      return {status:'awaiting_approval',level:effectiveLevel,requires_approval:true,target:displayTarget};
    }
    return queueUserApproval(operation,{displayTarget,auditArgs:args,approvalLevel:effectiveLevel,isUnified:false,auto});
  }
  function withoutDesktopImage(result){
    if(result?.result?.desktopImage){
      const {desktopImage,...metadata}=result.result;
      return {result:{...result,result:metadata},desktopImage,desktopMime:'image/png'};
    }
    if(result?.data?.desktopImage){
      const {desktopImage,...metadata}=result.data;
      return {result:{...result,data:metadata},desktopImage,desktopMime:'image/png'};
    }
    if(result?.data?.mcpImage?.data){
      const {mcpImage,...metadata}=result.data;
      return {result:{...result,data:metadata},desktopImage:mcpImage.data,desktopMime:mcpImage.mimeType||'image/png'};
    }
    return {result};
  }
  function reply(res,id,body){
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,...body}));
  }
  async function handle(req,res,readBody){
    const key=req.headers.authorization?.startsWith('Bearer ')?req.headers.authorization.slice(7):null;
    const grant=grants.get(key);
    if(!grant||grant.signal.aborted){res.writeHead(401).end();return;}
    if(req.method!=='POST'){res.writeHead(405,{'Allow':'POST'}).end();return;}
    let data;
    try{data=await readBody(req);}catch{reply(res,null,{error:{code:-32700,message:'Invalid JSON'}});return;}
    if(!data||data.jsonrpc!=='2.0'||typeof data.method!=='string'){
      reply(res,null,{error:{code:-32600,message:'Invalid request'}});return;
    }
    if(data.id===undefined){res.writeHead(202).end();return;}
    const {id,method,params}=data;
    if(method==='initialize'){
      reply(res,id,{result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'workbench',version:'1.0.0'}}});
    }else if(method==='ping'){
      reply(res,id,{result:{}});
    }else if(method==='tools/list'){
      reply(res,id,{result:{tools:toMcpTools(toolsFor(grant))}});
    }else if(method==='tools/call'){
      let result;
      try{result=await invokeMeasured(grant,params?.name,params?.arguments);}
      catch(error){
        const level=policyForTool(params?.name||'').level;
        const message=error.code?'工作台工具执行失败。':error.message;
        result=UNIFIED_TOOL_MAP.has(params?.name)?toolEnvelope({ok:false,tool:params?.name,level,status:'failed',error:message}):{status:'failed',error:message};
      }
      const {result:metadata,desktopImage,desktopMime}=withoutDesktopImage(result);
      const content=[{type:'text',text:JSON.stringify(metadata)}];
      if(desktopImage)content.push({type:'image',mimeType:desktopMime||'image/png',data:desktopImage});
      reply(res,id,{result:{content,isError:!!result.error||result.ok===false}});
    }else reply(res,id,{error:{code:-32601,message:'Method not found'}});
  }
  return {
    begin,decide,decideDraft,handle,toolsForAgent,
    allToolSpecs:()=>[...definitions.values()],
    resetRateLimits:()=>rateLimiter.reset(),
    stopAllComputerControls:batch4.stopAllComputerControls,
    activeComputerControlCount:batch4.activeComputerControlCount,
    evaluateEventTrigger:batch4.evaluateEventTrigger
  };
}
