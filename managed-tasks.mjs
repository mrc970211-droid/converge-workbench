import path from 'node:path';
import {homedir} from 'node:os';
import {existsSync,statSync,realpathSync,openSync,readSync,closeSync} from 'node:fs';
import {identifyAttachmentFormat} from './chat-files.mjs';
import {resolveProjectScopedPath,redactText} from './tool-security.mjs';
import {withExecutionMode} from './execution-policy.mjs';

export const managedStates=['waiting_children','verifying','coordinating'];
export const coordinationDelay=10*60_000;

export function isManagedRequest(value){
  const text=String(value||'').normalize('NFKC').trim().replace(/^(?:@[^\s，,]+[\s，,]*)+/u,'');
  if(/^\/任务(?:\s|$)/u.test(text))return true;
  if(!text||/^\//u.test(text)&&!/^\/生成/u.test(text))return false;
  if(/^(?:你好|您好|谢谢|謝謝|收到|好的|明白|ok|hello|hi)[!！。,.，\s]*$/iu.test(text))return false;
  if(/^(?:我想(?:知道|了解)|can you explain|could you explain)/iu.test(text))return false;
  if(/(?:是什么|是什麼|什么意思|有(?:哪些|什么|什麼)(?:建议|建議|限制|规则|規則)|如何生成|怎么工作|怎麼工作)/u.test(text)&&!/^(?:帮我|幫我|请|請|给我|給我|我要|我想)/u.test(text))return false;
  if(/^(?:(?:能不能|能否|可以)(?:帮我|幫我)?|can you|could you)[\s\S]{0,25}(?:开发|開發|修复|修復|生成|制作|製作|写|寫|搭建|保存|执行|執行|\b(?:build|fix|create|write|save|implement)\b)/iu.test(text))return true;
  if(/^(?:请|請)?(?:你觉得|你覺得|有什么建议|有什麼建議|怎么|怎麼|如何|为什么|為什麼|这是什么意思|這是什麼意思|是否|能否|能不能|可以吗|what\b|why\b|how\b|can you\b)/iu.test(text))return false;
  return /(?:帮我|幫我|请|請|给我|給我|我想(?:要)?做|开发|開發|优化|優化|修复|修復|修改|检查|檢查|核验|核驗|生成|制作|製作|绘制|繪製|画|畫|动起来|動畫|保存|整理|配置|搭建|实现|實現|策划|策劃|写|寫|撰写|设计|設計|部署|发布|發佈|交接|交付|验收|驗收|分派|执行|執行|完成|继续|繼續|\b(?:build|implement|fix|create|generate|write|save|deploy|test|check|continue|draw|animate)\b)/iu.test(text);
}

export function deliveryRequirements(objective){
  const desktop=/(?:保存|存放|放|写入|寫入|存|导出|導出)[\s\S]{0,35}(?:桌面|\bdesktop\b)|\b(?:save|export)\b[\s\S]{0,50}\bdesktop\b/iu.test(objective);
  const file=desktop||/(?:策划书|策劃書|任务书|任務書|\.docx\b|\.pdf\b|\.xlsx\b|\.pptx\b)|(?:导出|導出|保存)[^。！？!?]{0,25}(?:文件|文档|文檔)|(?:开发|開發|搭建|实现|實現|修复|修復|优化|優化|编写|編寫)[^。！？!?]{0,20}(?:代码|代碼|脚本|腳本|程序|网站|網站|应用|應用|软件|軟件|工作台)/iu.test(objective);
  const codeFile=/(?:写|寫|编写|編寫|做|开发|開發|创建|創建|搭建|实现|實現|\b(?:write|create|build|implement)\b)[^。！？!?；;\n]{0,40}(?:脚本|腳本|程序|网站|網站|软件|軟件|\b(?:script|website|application|app|dashboard)\b)/iu.test(objective);
  const documentFile=/(?:生成|制作|製作|导出|導出|保存|输出|輸出|\b(?:generate|create|export|save)\b)[^。！？!?；;\n]{0,50}(?:\b(?:PDF|DOCX?|XLSX?|PPTX?|Word|Excel|PowerPoint)\b|文档|文檔)/iu.test(objective);
  const exportedFile=objective.split(/[。！？!?；;\n]/u).some(clause=>{
    const requested=/(?:生成|制作|创建|输出|导出|保存|交付|下载|\b(?:create|export|save|deliver)\b)[^，,]{0,35}(?:文件|\bfile\b)/iu.exec(clause);
    return requested&&!/(?:不需要|不要|不用|无需|無需|不必|别|別|\bdo not|\bdon't)/iu.test(clause.slice(0,requested.index));
  });
  return {desktop,file:file||codeFile||documentFile||exportedFile};
}

export function requestsIndependentReview(value){
  const review=/(?:安排|需要|请|請|必须|必須|加一道)\s*(?:独立|獨立|第三方|人工)\s*(?:验收|驗收|审查|審查|复核|複核)|(?:请|請|让|讓|交给|交給|交由|由)\s*(?:@[^\s，,：:]+\s+|@?大[总總]管)\s*(?:来|來)?\s*(?:独立|獨立)?\s*(?:验收|驗收|审查|審查|复核|複核)/u;
  return String(value||'').split(/[，,。！？!?；;\n]/u).some(clause=>{
    const match=review.exec(clause);
    return match&&!/(?:不要|不用|无需|無需|不必|别|別|取消|不\s*$)/u.test(clause.slice(0,match.index));
  });
}

function requiredMedia(context,objective){
  if(/(?:导出|輸出|输出|保存|交付|生成|制作|渲染|下载|export|deliver|render)[^。！？!?\n]{0,40}\bmp4\b|\bmp4\b\s*(?:视频|視頻|成片|文件)/iu.test(objective)){
    return {label:'MP4 视频',formats:['mp4']};
  }
  switch(context.media?.kind){
    case 'video':case 'slideshow':return {label:'视频',formats:['mp4','mov','webm']};
    case 'image':return {label:'图片',formats:['png','jpg','gif','webp','svg']};
    case 'svg':return {label:'SVG 图像',formats:['svg']};
    default:return null;
  }
}

function deliveryFileFormat(file,name=file){
  const buffer=Buffer.alloc(512),fd=openSync(file,'r');
  try{
    const header=buffer.subarray(0,readSync(fd,buffer,0,buffer.length,0));
    if(path.extname(name).toLowerCase()==='.svg'&&/<svg(?:\s|>)/u.test(header.toString('utf8')))return 'svg';
    return identifyAttachmentFormat(header,name);
  }finally{closeSync(fd);}
}

export function explicitTaskProject(text){
  const matches=[...String(text||'').matchAll(/(?:项目|項目|\bproject)\s*#\s*(\d+)/giu)];
  const ids=[...new Set(matches.filter(match=>!/(?:不要|别|排除|不操作)[^。！？!?；;]{0,20}$/u.test(text.slice(Math.max(0,match.index-30),match.index))).map(match=>Number(match[1])))];
  return ids.length===1&&Number.isSafeInteger(ids[0])&&ids[0]>0?ids[0]:null;
}

export function managedRecoveryKind(reason,requested){
  const text=String(reason||'');
  if(/用户.*(?:停止|取消|拒绝)|审批.*拒绝|授权被拒|^已停止(?:[。.!！\s]|$)|权限.*收紧|授权已撤回|cancelled|rejected/iu.test(text))return 'manual';
  if(/回执|结果待核对|结果不确定|状态不明/iu.test(text))return 'input';
  if(/需要登录|尚未登录|登录.*失效|缺少.*(?:密钥|资料|信息)|需要.*(?:密钥|资料)|authentication required|not authenticated|login required|missing.*api.*key|\b(?:401|403)\b/iu.test(text))return 'input';
  if(/等待.*(?:审批|批准)|awaiting_approval/iu.test(text))return 'approval';
  if(requested==='input'||requested==='approval')return requested;
  if(/超时|超过.*分钟|timeout|HTTP\s*5\d\d|网络|ECONN|429|额度|quota|rate.limit/iu.test(text))return 'retryable';
  if(/权限拒绝|工具.*(?:不存在|未授权|不在|不可用)|参数|缺少必要参数|invalid_args|not found|未提交.*结果|未提交.*结论/iu.test(text))return 'coordinate';
  return requested==='retryable'?'retryable':'coordinate';
}

export function verifyTaskEvidence(store,task,value,{automatic=false,currentReply=null}={}){
  if(typeof value==='string'&&value.length>20000)throw Error('验收证据最多 20000 字。');
  let items=value;
  if(typeof value==='string')try{items=JSON.parse(value);}catch{throw Error('evidence_json 必须是 JSON 数组。');}
  if(!Array.isArray(items)||items.length>30||!automatic&&!items.length)throw Error('验收必须提供 1 至 30 项真实证据。');
  const project=store.project(task.project_id),root=store.getAssignedTask(task.request_root)||task;
  const context=JSON.parse(root.request_context||'{}');
  const source=automatic&&root.source_message&&context.sourceThread?store.message(context.sourceThread,root.source_message):null;
  const objective=source?.content||context.objective||root.description;
  const requirements=deliveryRequirements(objective),media=automatic?requiredMedia(context,objective):null;
  const relatedMessage=id=>store.db.prepare(`SELECT id,thread,sender,status,content FROM messages WHERE id=? AND
    (id IN (SELECT message FROM task_attempts WHERE task IN (SELECT id FROM assigned_tasks WHERE request_root=?))
    OR id IN (SELECT publication_reply FROM assigned_tasks WHERE request_root=?))`).get(id,root.id,root.id);
  const verify=item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))throw Error('证据格式无效。');
    if(item.type==='file'){
      if(typeof item.path!=='string'||!item.path.trim()||item.path.length>4096)throw Error('文件证据必须提供实际路径。');
      const {target}=withExecutionMode(root.execution_mode,()=>resolveProjectScopedPath(project.folder,item.path));
      if(!existsSync(target))throw Error('验收文件不存在：'+item.path);
      const info=statSync(target);
      if(!info.isFile()||info.size===0)throw Error('验收文件必须是非空的普通文件：'+item.path);
      return {type:'file',path:realpathSync(target),bytes:info.size,modified:info.mtimeMs,...(media?{format:deliveryFileFormat(target)}:{})};
    }
    if(item.type==='message'){
      if(!Number.isSafeInteger(item.id)||item.id<1)throw Error('消息证据必须提供消息 ID。');
      const row=relatedMessage(item.id);
      if(row?.status==='running'&&row.id===currentReply)return null;
      if(!row||row.status!=='done'||!row.content.trim()||['user','system'].includes(row.sender))throw Error('消息证据必须是本任务已完成的实际 Bot 成果。');
      const content=row.content.trim();
      if(content.length<40&&/^(?:已完成|完成了?|好的|稍后|我会|接下来|正在|任务已|稍等|done\b)/iu.test(content)||
        automatic&&/^(?:我会|稍后|正在处理|未完成|(?:抱歉[，,\s]*)?(?:我)?(?:无法|不能)(?:完成|继续|执行|交付)|I will\b)/iu.test(content)){
        throw Error('状态、失败说明或承诺不能代替实际成果内容。');
      }
      return {type:'message',id:row.id,thread:row.thread,characters:row.content.length};
    }
    if(item.type==='attachment'){
      const message=Number.isSafeInteger(item.message)?relatedMessage(item.message):null;
      if(!message||message.status!=='done'&&!(message.id===currentReply&&message.status==='running')||typeof item.id!=='string'){
        throw Error('附件证据必须属于本任务的成果消息。');
      }
      const file=store.files.getAttachment(message.thread,item.id),info=statSync(file.path);
      if(file.message_id!==message.id)throw Error('附件未关联到指定成果消息。');
      if(!info.isFile()||!info.size)throw Error('附件成果不存在或为空。');
      if(automatic&&file.bytes!==info.size)throw Error('附件大小和交付记录不一致，请重新发布完整文件。');
      return {type:'file',attachment:item.id,message:message.id,path:realpathSync(file.path),bytes:info.size,modified:info.mtimeMs,
        ...(media?{format:file.format==='file'?deliveryFileFormat(file.path,file.name):file.format}:{})};
    }
    if(item.type==='receipt'){
      if(!Number.isSafeInteger(item.id)||item.id<1)throw Error('回执证据必须提供回执 ID。');
      const row=store.db.prepare(`SELECT id,state FROM operation_receipts WHERE id=? AND message IN
        (SELECT message FROM task_attempts WHERE task IN (SELECT id FROM assigned_tasks WHERE request_root=?))`).get(item.id,root.id);
      if(!row||!['done','confirmed'].includes(row.state))throw Error('外部操作必须提供本任务已完成或已核对的回执。');
      return {type:'receipt',id:row.id,state:row.state};
    }
    throw Error('证据类型仅支持 file、message、attachment、receipt，不能用文字承诺代替成果。');
  };
  const verified=[];
  let invalid;
  for(const item of items){
    try{
      const proof=verify(item);
      if(proof)verified.push(proof);
    }catch(error){
      if(!automatic||String(error.code||'').startsWith('ERR_SQLITE'))throw error;
      invalid??=error;
    }
  }
  const hasFiles=verified.some(item=>item.type==='file');
  if(task.id===root.id&&(requirements.file||context.media||media||automatic&&items.some(item=>!item?.optional&&['file','attachment'].includes(item?.type)))&&!hasFiles){
    const detail=automatic&&invalid?' '+invalid.message:'';
    throw Error('本任务要求实际文件或媒体成果，请提交存在且非空的交付文件或附件。'+detail);
  }
  if(media&&!verified.some(item=>item.type==='file'&&media.formats.includes(item.format)))throw Error('交付成果需要实际的'+media.label+'，现有文件格式不符合要求。');
  if(!verified.length&&!currentReply)throw invalid||Error('缺少可核验的实际成果。请提交完整成果消息、文件、附件或外部操作回执。');
  if(task.id===root.id&&requirements.desktop){
    const desktopAlias=path.resolve(process.env.USERPROFILE||homedir(),'Desktop');
    const desktop=existsSync(desktopAlias)?realpathSync(desktopAlias):desktopAlias;
    if(!verified.some(item=>item.type==='file'&&path.relative(desktop,item.path)&&!path.relative(desktop,item.path).startsWith('..')&&!path.isAbsolute(path.relative(desktop,item.path)))){
      throw Error('用户要求保存到桌面，验收证据中必须包含桌面内的实际成果文件。');
    }
  }
  return JSON.stringify(verified);
}

export function managedTaskPrompt(task,root,{automaticDelivery=false}={}){
  const context=JSON.parse(root.request_context||'{}');
  return '\n本任务由工作台持续托管，主卡 #'+root.id+'，当前卡 #'+task.id+'。用户要求：'+redactText(context.objective||root.description)+
    (context.user_addendum?'\n用户最新补充：'+context.user_addendum:'')+
    '\n模型一轮结束不代表任务完成。每批工作保存检查点。联系其他 Bot 或正式交接时，工作台会原子创建关联子卡；工具返回排队即代表已建卡，不要循环催促。'+
    '\n提交 done 时必须有真实 result；提供 evidence_json，例如 [{"type":"file","path":"实际成果路径"}] 或 [{"type":"message","id":已完成的本任务成果消息ID}]，媒体附件用 [{"type":"attachment","message":成果消息ID,"id":"附件ID"}]，外部操作用 receipt 的 id。禁止只写承诺或伪造路径。文件、软件或媒体交付必须有真实文件证据。'+
    (automaticDelivery?'\n完成后直接在本轮交付实际成果。先发布应供下载的附件，再提交 done 和真实结果，文字成果写在本轮最终回复里。工作台会自动核验并记录在原主卡上。'+
      (root.review_outcome==='needs_followup'?'\n本次仅补齐验收缺项：'+redactText(root.last_error||root.progress)+
        '\n检查并复用已经提交的成果、检查点与回执，不重复执行已经成功的外部操作。':''):
      task.id===root.id?'\n你负责最终验收和交付。先检查全部子卡结果、实际文件与原始要求；符合要求才提交 review_outcome=passed、result 和 evidence_json。发现缺项用 review_outcome=needs_followup、followup_details 明确缺项，工作台生成修复子卡。保存位置必须符合用户要求。':'')+
    (task.run_kind==='coordinate'?'\n当前由协调器接管故障。先查诊断及工具参数，选择可用替代工具、已配置模型或执行者，保存具体 next_action；修复后提交 pending 返回原负责人续办。缺少真实登录/密钥/必要资料则 waiting_input，明确只需用户完成的动作。不得反复原样重试同一失败。':'');
}
