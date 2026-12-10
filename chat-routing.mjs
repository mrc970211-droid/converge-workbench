const tokenPattern=/(?:^|[^\p{L}\p{N}_@]|(?<=[\p{Script=Han}]))@([^\s@，。！？：、；（）()\[\],.!?:;]+)/gu;
const everyone=name=>['所有人','全体成员','all'].includes(name.toLowerCase());
const handoffPrefix=/(?:发给|發給|发送给|發送給|转交(?:给)?|轉交(?:給)?|交给|交給|提交给|提交給|递交给|遞交給|转发给|轉發給|汇报给|彙報給|交由|交予|送交|抄送|转给|轉給|(?:然后|然後|随后|隨後|之后|之後|完成后|完成後|写完后|寫完後|再)(?:交由|由|让|讓|请|請)?)[\s,，:：]*$|\b(?:send|forward|hand|pass|submit|deliver)\b[^.!?;\n]{0,80}\bto\s*$/iu;
const negated=/(?:不要|不用|不必|别|別|无需|無需|don't|do not)[^。！？!?；;,，]{0,45}$/iu;

import {hasFullAccess} from './execution-policy.mjs';

export function isBotNameQuestion(value){
  const text=value.normalize('NFKC').trim();
  return /^(?:(?:请问|請問)[,、\s]*)?(?:你叫(?:什么|什麼)(?:名字)?|你的名字是(?:什么|什麼)|你是(?:谁|誰)|(?:怎么|怎麼|如何)(?:称|稱)呼你|what(?: is|'s) your name|who are you)[?.!。]*$/iu.test(text);
}

export function isBrevityFeedback(value){
  const text=value.normalize('NFKC').trim();
  return /^(?:(?:你的)?(?:回复|回答)\s*)?(?:太(?:啰[嗦唆]|罗嗦|囉嗦|冗长|长)(?:了)?|(?:请|以后|下次)?\s*(?:再)?(?:简短|精简|简洁)(?:一?点|些))[。.!?…]*$/u.test(text);
}

export function chatReplyLengthIntent(value){
  const text=value.normalize('NFKC').trim();
  const lowerBound=text.match(/(?:不少于|不低于|至少|最少)\s*(\d+)\s*(?:个\s*)?(?:汉字|字符|字)/u)||
    text.match(/(\d+)\s*(?:个\s*)?(?:汉字|字符|字)\s*(?:以上|起)/u);
  const minimum=Number(lowerBound?.[1]||0);
  const followup=/^(?:(?:你)?可以|请|再)?\s*(?:用\s*)?(?:长文本|长文|长一点|长点|详细一点|详细点|展开)(?:\s*(?:回复|回答|说|讲|写))?[。.!！]*$/u.test(text)||
    /^(?:不少于|不低于|至少|最少)\s*\d+\s*(?:个\s*)?(?:汉字|字符|字)[。.!！]*$/u.test(text);
  const expand=Boolean(minimum||followup||
    /(?:详细|展开|具体(?:描述|说|讲|解释)|长(?:文本|文|一点|点)|多(?:写|讲|说)一点|(?:用|写|写到|正文)\s*\d+\s*(?:个\s*)?(?:汉字|字符|字)|[，,]\s*\d+\s*(?:个\s*)?(?:汉字|字符|字)[。.!！]*$)/u.test(text));
  return {expand,followup,minimum:Number.isSafeInteger(minimum)?minimum:0};
}

export function isStandaloneFeeling(value){
  const text=value.normalize('NFKC').trim();
  return /^(?:我)?\s*(?:最近|这阵子|这几天|这段时间|今天|现在|此刻)?\s*(?:我|心里)?\s*(?:真的|就是)?\s*(?:有点|好|很|特别|挺|太)?(?:烦(?:躁|死了)?|难受|累|闷|低落|委屈|焦虑|心烦|压力(?:好|很)?大)(?:[啊呀唉了])*[。.!?…～~]*$/u.test(text);
}

export function latestChatPersona(messages){
  for(let index=messages.length-1;index>=0;index--){
    const message=messages[index];
    if(message.sender!=='user')continue;
    const text=message.content.trim();
    if(/^(?:请)?(?:取消|停止|结束|退出)(?:这个|当前的?|本次)?(?:人设|角色扮演|角色设定)[。.!！\s]*$/u.test(text)||
      /^(?:请)?(?:恢复默认人设|恢复默认角色|别用这个人设了?)[。.!！\s]*$/u.test(text))return null;
    const match=text.match(/(?:^|[，,。！!\s])(?:请)?记住(?:这个|该|这个对话的)?(?:人设|角色设定)[。.!！\s]*$/u);
    if(!match)continue;
    const setting=text.slice(0,match.index).trim();
    if(setting&&setting.length<=1200)return {messageId:message.id,setting};
  }
  return null;
}

const htmlPreviewSkill='web-artifacts-builder';

export function chatHtmlPreviewIntent(value){
  const request=value.normalize('NFKC').trim().replace(/^(?:请帮我|帮我|请)\s*/u,'');
  const skill=request.match(/^(?:使用|调用|用)\s*`?\$?web-artifacts-builder\b`?\s*(?:技能|skill)?\s*/iu);
  const objective=skill?request.slice(skill[0].length):request;
  if(!/^(?:展示|预览|显示|打开)(?:一下)?\s*(?:你(?:的|刚才(?:生成|写)的)|刚才的|上面(?:的|那[个份段])|上一轮的|这[个份段])?\s*`?html`?(?:\s*(?:附件|页面|文件|代码))?(?:\s*[,。]?\s*(?:不要|不用|别)(?:把代码|把源码|文本|以文本|贴代码|贴源码)[^,.。!?]*?)?[.。!?]*$/iu.test(objective))return null;
  return {skill:skill?htmlPreviewSkill:null};
}

export function extractHtmlPreview(value){
  for(const block of Array.from(value.matchAll(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*html[ \t]*\r?\n([\s\S]*?)^[ \t]{0,3}\1[ \t]*(?=\r?$)/gimu)).reverse()){
    const html=block[2].trim();
    if(!/^(?:<!doctype\s+html[^>]*>\s*)?<html[\s>]/iu.test(html)||!/<\/html>$/iu.test(html))continue;
    return html;
  }
  return null;
}

export function assertBotMessageProjectAccess(store,sender,project,sourceProject){
  if(!hasFullAccess()&&sender.id!=='steward'&&project!==sourceProject&&!store.isProjectAssigned(project,sender.id)){
    throw Error('权限拒绝：发起 Bot 未加入目标项目。');
  }
}

export function resolveBotMessageRecipient(store,{sender,targetId,projectId,sourceProject}){
  const bot=store.agentById(targetId,hasFullAccess()?null:projectId??null);
  if(!bot)throw Error('找不到目标 Bot：'+targetId);
  const project=projectId??bot.project;
  assertBotMessageProjectAccess(store,sender,project,sourceProject);
  return {bot,project};
}

export function resolveMessageMentions(content,agents,{aliases=new Map(),implicitExecutor=null}={}){
  const mentions=[];
  for(const match of content.matchAll(tokenPattern)){
    const name=match[1],all=everyone(name);
    const agent=all?null:agents.find(item=>item.name===name)||agents.find(item=>aliases.get(item.id)===name);
    if(!all&&!agent)continue;
    const index=match.index+match[0].indexOf('@'),prefix=content.slice(Math.max(0,index-140),index);
    const transfer=handoffPrefix.test(prefix);
    mentions.push({name,tag:'@'+name,index,agent,role:all?'broadcast':transfer?(negated.test(prefix)?'reference':'handoff'):'executor'});
  }
  const broadcast=mentions.some(item=>item.role==='broadcast');
  if(!broadcast&&!implicitExecutor&&!mentions.some(item=>item.role==='executor')){
    // "把任务交给 @大总管" directly asks that Bot to handle it; there is
    // no upstream executor whose work we need to wait for.
    const first=mentions.find(item=>item.role==='handoff');
    if(first)first.role='executor';
  }
  const executors=[...new Map(mentions.filter(item=>item.role==='executor').map(item=>[item.agent.id,item.agent])).values()];
  const executing=new Set(implicitExecutor?[implicitExecutor]:executors.map(item=>item.id));
  const handoffTargets=broadcast?[]:[...new Map(mentions.filter(item=>item.role==='handoff'&&!executing.has(item.agent.id)).map(item=>[item.agent.id,{id:item.agent.id,name:item.agent.name}])).values()];
  const tags=new Set(mentions.map(item=>item.tag));
  let stripped=content;
  for(const mention of [...mentions].reverse())stripped=stripped.slice(0,mention.index)+stripped.slice(mention.index+mention.tag.length);
  let task=content.trimStart();
  const leadingAll=/^@(?:所有人|全体成员|all)(?=$|[\s，。！？：、；（）()\[\],.!?:;])/iu.exec(task);
  if(leadingAll)task=task.slice(leadingAll[0].length);
  else{
    let changed=true;
    while(changed){
      changed=false;task=task.trimStart();
      for(const tag of tags)if(task.startsWith(tag)&&(!task[tag.length]||/[\s，。！？：、；（）()\[\],.!?:;]/.test(task[tag.length]))){task=task.slice(tag.length);changed=true;}
    }
  }
  return {mentions,executors,handoffTargets,broadcast,task:task.trim(),stripped};
}

export function handoffInstructions(targets){
  if(!targets?.length)return '';
  return '\n本轮先由你完成当前成果。用户指定了后续交接对象，工作台不会让他们并行重复执行此请求：'+
    targets.map(item=>item.name+'（Bot ID: '+item.id+'）').join('、')+
    '。完成后用 send_message（target_type=bot，target_id 为对应 Bot ID）交接真实成果、文件路径和下一步事项；保留用户对保存位置与后续处理的要求。只有收到实际工具回执才能汇报已交接或已保存。';
}
