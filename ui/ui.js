import {makeLivingAvatar,setAvatarState,animateWake} from './living-avatar.js';
import {avatarAppearance} from './avatar-registry.mjs';
import {installBotPanels} from './bot-panels.js';
import {showContextMenu,icon} from './context-menu.js';
import {installIntegrations} from './integrations.js';
import {installVault} from './vault-view.js';
import {installChatTimeline} from './chat-timeline.js';
import {installSkillLibrary} from './skill-library.js';
import {installProjectWork} from './project-work.js';
import {cacheScenarioLabels,inputCacheLabel,installTaskCenter,taskLabels} from './task-center.js';
import {installDurability} from './durability.js';
import {goalFileButton} from './goal-result.js';
import {installCliModelPicker} from './cli-model-picker.js';
import {installChatMedia} from './chat-media.js';
import {installMemoryPanel,installPeerPreferences} from './memory-panel.js';
import {mediaIntent} from './media-intent.js';
import './window-controls.js';
import './interface-zoom.js';

const $=id=>document.getElementById(id);
const workbenchMenu=$('workbench-menu'),workbenchMenuButton=$('workbench-menu-open');
workbenchMenu.addEventListener('toggle',event=>workbenchMenuButton.setAttribute('aria-expanded',String(event.newState==='open')));
workbenchMenu.addEventListener('click',event=>{
  if(event.target.closest('button')&&workbenchMenu.matches(':popover-open'))workbenchMenu.hidePopover();
},{capture:true});
workbenchMenu.addEventListener('keydown',event=>{
  if(!['ArrowUp','ArrowDown','Home','End'].includes(event.key))return;
  const buttons=[...workbenchMenu.querySelectorAll('button:not([hidden]):not(:disabled)')];
  const index=buttons.indexOf(event.target);
  if(index<0)return;
  event.preventDefault();
  const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:
    (index+(event.key==='ArrowUp'?-1:1)+buttons.length)%buttons.length;
  buttons[next]?.focus();
});
const themeKey='workbench-theme',themeChoice=$('settings-theme');
const themeColors=new Map([['navy','#0c111d'],['graphite','#131313'],['light','#f7f8fa']]);
function setTheme(value){
  const theme=themeColors.has(value)?value:'navy';
  document.documentElement.dataset.theme=theme;
  themeChoice.value=theme;
  const meta=document.getElementById('theme-color-meta');
  if(meta)meta.content=themeColors.get(theme);
}
setTheme(localStorage.getItem(themeKey));
themeChoice.onchange=()=>{
  setTheme(themeChoice.value);
  localStorage.setItem(themeKey,themeChoice.value);
};
addEventListener('storage',event=>{if(event.key===themeKey)setTheme(event.newValue);});
const query=new URLSearchParams(location.search);
const chatWindow=document.documentElement.hasAttribute('data-chat-window');
const popupProject=chatWindow?Number(query.get('project')):0;
const recipient=query.get('recipient'),privateThread=Number(query.get('privateThread'));
let privateView=false, navigationVersion=0,openingChat=false;
const token=location.hash.slice(1)||sessionStorage.getItem('workbench-key');
if(location.hash){sessionStorage.setItem('workbench-key',token);history.replaceState(null,'',location.pathname+location.search);}
installSkillLibrary(token,()=>directAgent==='steward'?catalog.find(t=>t.project===workspaceProject)?.id||threadId:threadId);
let threadId=Number(sessionStorage.getItem('workbench-thread'))||1,stream;
let catalog=[],modelCatalog={},currentProject=null;const botDialogues=new Map();const handlers=new Map(),drafts=new Map(),draftRequests=new Map();
const frontendVersion=document.querySelector('meta[name="workbench-version"]')?.content;
const refreshVersion=$('refresh-version'),updateDraftKey='workbench-update-drafts';
let versionMismatch=false;
try{
  for(const [id,draft] of JSON.parse(sessionStorage.getItem(updateDraftKey)||'[]'))drafts.set(id,draft);
}catch{}finally{sessionStorage.removeItem(updateDraftKey);}
refreshVersion.onclick=()=>{
  if(chatMedia.hasDraftAttachments()){
    $('hint').textContent='有尚未发送的附件。移除附件后即可刷新，刷新后可重新添加。';
    return;
  }
  drafts.set(threadId,getInputText());
  sessionStorage.setItem(updateDraftKey,JSON.stringify([...drafts]));
  location.reload();
};
const backendName=id=>modelCatalog[id]?.name||({codex:'Codex',claude:'Claude',gemini:'Gemini'})[id]||'自定义接入';
const liveCatalogs=new Map();
const legacyCodexModels=new Map([['6.2 Astra','gpt-6.2-astra'],['6.2 Sol','gpt-6.2-sol']]);
const modelId=bot=>bot.backend==='codex'?legacyCodexModels.get(bot.model)||bot.model:bot.model;
const modelLabel=(value,backend)=>value==='預設模型'?'默认模型':
  liveCatalogs.get(backend)?.models.find(model=>model.id===modelId({backend,model:value}))?.label||modelCatalog[backend]?.labels?.[value]||value;
const cliNames={codex:'Codex CLI',antigravity:'Antigravity CLI'};
const effortLabels=new Map([['預設','默认'],['None','关闭'],['Minimal','极低'],['Low','低'],['Mid','中'],['High','高'],
  ['XHigh','极高'],['Max','最高'],['Ultra','超高'],['Pro','Pro']]);
const effortLabel=value=>effortLabels.get(value)??value;
const former=new Map(), agents=new Map(), cards=new Map(), busy=new Set();
let directory=[],projects=[],projectSections=[],groupMembersList=[],allBots=[],directAgent=null;
let activityByBot=new Map(),waitingBots=new Set(),workspaceProject=popupProject||Number(sessionStorage.getItem('workspace-project'))||1;
const outcomesByBot=new Map(),readingOutcomes=new Set();
const activityLabels={working:'思考中',streaming:'回复中',waiting:'等待确认',standby:'待命中',sleeping:'睡眠中',done:'完成啦',error:'出现错误'};
const isWorking=state=>state==='working'||state==='streaming';
let focusMessage=Number(query.get('message'))||0;
let connected=false, posting=false, archived=false;
const send=document.querySelector('.send');
const timeline=installChatTimeline($('feed'),$('chat-timeline'),$('timeline-preview'));
function enable(){send.disabled=!connected||posting||archived;}
function el(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;}
function scrollNear(){return $('feed').scrollHeight-$('feed').scrollTop-$('feed').clientHeight<100;}
function bottom(){ $('feed').scrollTop=$('feed').scrollHeight;timeline.refresh(); }
const replyTurns=new Map(),lastModelReply=new Map(),openToolGroups=new Set();
const quotesByThread=new Map(),openedTaskSteps=new Set();
let standaloneTools=null,speaking=null;
function toolGroup(id){
  const container=el('div','tool-results'),details=el('details','tool-log'),entries=el('div','tool-log-entries');
  const summary=el('summary'),attachments=el('div','tool-attachments');
  details.append(summary,entries);container.append(attachments,details);
  details.open=openToolGroups.has(id);
  details.ontoggle=()=>{
    if(details.isConnected)details.open?openToolGroups.add(id):openToolGroups.delete(id);
  };
  return {container,details,summary,entries,attachments};
}
function placeTool(entry,m){
  const pending=m.approval_state==='pending'&&!m.approval_auto;
  renderApproval(entry.body,m);
  if(pending)return;
  const reply=m.turn_id?replyTurns.get(m.turn_id+':'+m.sender):lastModelReply.get(m.sender);
  let group=entry.group;
  if(!group){
    if(reply)group=reply.tools??=toolGroup(reply.card.id);
    else group=standaloneTools??=toolGroup(entry.card.id);
    entry.group=group;
  }
  if(!group.container.isConnected){
    if(reply){
      if(reply.waiting){reply.waiting=false;reply.card.hidden=false;syncWaitingAvatars();}
      reply.card.insertBefore(group.container,reply.actions||null);
    }
    else if(entry.card.isConnected)entry.card.before(group.container);
    else $('feed').append(group.container);
  }
  const later=[...group.entries.children].find(row=>Number(row.dataset.toolMessage)>m.id);
  entry.card.dataset.toolMessage=m.id;
  group.entries.insertBefore(entry.card,later||null);
  group.summary.textContent='工具明细 · '+group.entries.childElementCount+' 项';
  if(m.approval_artifact&&!entry.attachment){
    const image=el('img','tool-image');image.alt='Bot 生成的图片';
    entry.attachment=image;
    group.attachments.append(image);
    change('/artifacts/'+m.approval_artifact,'GET',null,m.thread)
      .then(response=>response.blob()).then(blob=>{
        if(!image.isConnected)return;
        const reader=new FileReader();
        reader.onload=()=>{if(image.isConnected)image.src=reader.result;};
        reader.readAsDataURL(blob);
      }).catch(()=>{if(image.isConnected)image.replaceWith(el('div','error','无法载入生成图片。'));});
  }
}
function setSpeakButton(btn,active){
  const label=active?'停止朗读':'朗读回复';
  btn.title=label;btn.setAttribute('aria-label',label);btn.setAttribute('aria-pressed',String(active));
}
function stopSpeaking(){
  if(!speaking)return;
  const {button}=speaking;speaking=null;
  setSpeakButton(button,false);speechSynthesis.cancel();
}
function speakReply(entry,btn){
  const already=speaking?.id===entry.card.id;
  stopSpeaking();
  if(already)return;
  const lang=/\p{Script=Han}/u.test(entry.text)?'zh':'en';
  const local=globalThis.speechSynthesis?.getVoices().filter(voice=>voice.localService);
  const voice=local?.find(voice=>voice.lang.toLowerCase().startsWith(lang))||local?.[0];
  if(!voice){$('hint').textContent='当前没有可用的本地朗读语音。';return;}
  const utterance=new SpeechSynthesisUtterance(entry.text);
  utterance.voice=voice;utterance.lang=voice.lang;
  const state={id:entry.card.id,button:btn,utterance};
  speaking=state;setSpeakButton(btn,true);
  utterance.onend=utterance.onerror=()=>{
    if(speaking===state){speaking=null;setSpeakButton(state.button,false);}
  };
  speechSynthesis.speak(utterance);
}
function quoteCard(quote){
  const link=el('button','message-quote');link.type='button';
  link.title='跳到原回复';
  link.append(el('strong','',quote.name),el('span','',quote.preview));
  link.onclick=()=>{focusMessage=quote.id;focusCard();};
  return link;
}
function renderComposerQuote(){
  const panel=$('composer-quote'),quote=quotesByThread.get(threadId);
  panel.hidden=!quote;
  panel.replaceChildren();
  if(!quote)return;
  const close=el('button','composer-quote-close','×');close.type='button';close.setAttribute('aria-label','取消引用');
  close.onclick=()=>{quotesByThread.delete(threadId);renderComposerQuote();$('input').focus();};
  panel.append(quoteCard(quote),close);
}
function selectReplyQuote(entry){
  const name=agents.get(entry.sender)?.name||former.get(entry.sender)?.name||directory.find(bot=>bot.id===entry.sender)?.name||'Bot';
  quotesByThread.set(entry.thread,{id:Number(entry.card.id.slice('message-'.length)),sender:entry.sender,name,preview:entry.text.trim().slice(0,180)});
  renderComposerQuote();
  $('input').focus();
}
function showReplyActions(entry){
  if(!entry.reply||entry.running||!entry.text.trim()||entry.actions)return;
  const actions=el('div','reply-actions');
  actions.setAttribute('role','group');actions.setAttribute('aria-label','回复操作');
  function action(name,label,run){
    const btn=el('button');btn.type='button';btn.title=label;btn.setAttribute('aria-label',label);
    btn.append(icon(name));
    btn.onclick=async event=>{try{await run(btn,event);}catch(error){$('hint').textContent=error.message;}};
    actions.append(btn);return btn;
  }
  action('copy','复制回复',async()=>{
    await navigator.clipboard.writeText(entry.text);$('hint').textContent='已复制回复';
  });
  const feedbackKey='workbench-reply-down:'+entry.card.id;
  const dislike=action('down','倒赞',btn=>{
    const selected=btn.getAttribute('aria-pressed')!=='true';
    if(selected)localStorage.setItem(feedbackKey,'1');else localStorage.removeItem(feedbackKey);
    btn.setAttribute('aria-pressed',String(selected));
    $('hint').textContent=selected?'已标记倒赞':'已取消倒赞';
  });
  dislike.setAttribute('aria-pressed',String(localStorage.getItem(feedbackKey)==='1'));
  const speaker=action('speaker','朗读回复',btn=>speakReply(entry,btn));
  if(speaking?.id===entry.card.id)speaking.button=speaker;
  setSpeakButton(speaker,speaking?.id===entry.card.id);
  if(!archived&&!document.body.classList.contains('bot-dialogue'))action('quote','引用这条回复',()=>selectReplyQuote(entry));
  const more=action('more','更多回复操作',(btn,event)=>showContextMenu(menu,[
    menuItem('copy','复制回复链接',async()=>{
      const link=new URL('/',location.origin);
      link.searchParams.set('thread',entry.thread);link.searchParams.set('message',entry.card.id.slice('message-'.length));
      await navigator.clipboard.writeText(link.href);$('hint').textContent='已复制回复链接';
    })
  ],event,btn,error=>{$('hint').textContent=error.message;}));
  more.setAttribute('aria-haspopup','menu');
  entry.actions=actions;entry.card.append(actions);
}
let lastWaitingKey='';
function syncWaitingAvatars(){
  const dock=$('waiting-avatars');
  if(!dock)return;
  const seen=new Set(),waitingBots=[];
  for(const entry of cards.values()){
    if(!entry.waiting||entry.thread!==threadId||!entry.sender||seen.has(entry.sender))continue;
    seen.add(entry.sender);
    const bot=agents.get(entry.sender)||directory.find(item=>item.id===entry.sender)||former.get(entry.sender);
    if(bot)waitingBots.push(bot);
  }
  const key=waitingBots.map(b=>b.id+':'+(b.appearance||'')+':'+(b.picture||'')).join('|');
  if(key===lastWaitingKey){dock.hidden=!waitingBots.length;return;}
  lastWaitingKey=key;
  dock.replaceChildren();
  dock.hidden=!waitingBots.length;
  if(!waitingBots.length)return;
  const group=el('div','waiting-avatar-group');
  waitingBots.forEach((bot,index)=>{
    const item=el('span','waiting-avatar-item');
    item.style.setProperty('--bounce-delay',(index*0.16).toFixed(2)+'s');
    item.title=bot.name+' 正在思考回复…';
    item.setAttribute('aria-label',bot.name+' 正在思考回复');
    const living=makeLivingAvatar(bot,{state:'working',animated:true});
    living.classList.add('waiting-living-avatar');
    item.append(living);
    group.append(item);
  });
  const textWrap=el('span','waiting-thinking-text');
  textWrap.append(el('span','waiting-thinking-label','思考中'));
  const dots=el('span','waiting-thinking-dots');
  dots.setAttribute('aria-hidden','true');
  for(let i=0;i<6;i++){
    const dot=el('span','waiting-dot','.');
    dot.style.setProperty('--dot-index',String(i));
    dots.append(dot);
  }
  textWrap.append(dots);
  dock.append(group,textWrap);
}
const liveTaskTimers=new Set();
const taskStepLabels={running:'进行中',done:'已完成',failed:'失败',interrupted:'已中断',waiting:'等待处理',queued:'待执行',declined:'已拒绝'};
const issueStates=new Set(['failed','interrupted','declined']);
function taskApprovalButton(id,thread){
  const button=el('button','task-step-action','查看确认');
  button.type='button';button.onclick=()=>showApproval({id,thread});
  return button;
}
function renderTaskOverview(view,steps,task){
  const current=steps.findLast(step=>step.approvalId)||steps.findLast(step=>step.state==='waiting')||steps.findLast(step=>step.state==='running');
  const issue=steps.findLast(step=>issueStates.has(step.state));
  const status=task?'任务卡 #'+task.id+' · '+(taskLabels[task.status]||task.status):
    view.running?(current?'当前进度':'Bot 正在继续'):
      issue?'本轮有失败或中断的步骤':'本轮工作步骤已结束';
  const line=el('strong','',status);
  view.overview.replaceChildren(line);
  if(current){
    const row=el('div','task-overview-current',current.title+' · '+(current.stateLabel||taskStepLabels[current.state]));
    if(current.approvalId)row.append(taskApprovalButton(current.approvalId,view.thread));
    view.overview.append(row);
  }else if(task?.retry_at&&task.status==='retry_wait'){
    view.overview.append(el('small','','下次续跑 · '+new Date(task.retry_at).toLocaleString()));
  }else if(task?.last_error&&['blocked','waiting_input','waiting_approval','coordinating'].includes(task.status)){
    view.overview.append(el('small','',task.last_error));
  }else if(!task&&!view.running&&issue){
    view.overview.append(el('small','',issue.title+(issue.note?' · '+issue.note:'')));
  }
}
async function loadWorkSteps(view){
  if(view.loading){view.refresh=true;return;}
  view.loading=true;
  view.lastLoaded=Date.now();
  try{
    const {steps,task}=await (await change('/messages/'+view.id+'/steps','GET',null,view.thread,{signal:AbortSignal.timeout(8000)})).json();
    if(!view.details.isConnected||!view.details.open)return;
    view.empty.hidden=steps.length>0||Boolean(task);
    view.empty.textContent=view.running?'正在记录工作步骤…':'本轮未记录工具调用或技能加载。';
    const revision=JSON.stringify([steps,task,view.running]);
    if(revision===view.revision)return;
    view.revision=revision;
    view.overview.hidden=!steps.length&&!task;
    if(!view.overview.hidden)renderTaskOverview(view,steps,task);
    view.history.hidden=!steps.length;
    view.historyLabel.textContent='全部步骤 · '+steps.length;
    view.list.replaceChildren(...steps.map(step=>{
      const row=el('li');
      const text=el('div','task-step-row');
      const state=step.stateLabel||taskStepLabels[step.state]||step.state;
      text.append(el('span','task-step-title',step.title),el('span','task-step-state',state));
      row.append(text);
      if(step.note&&step.note!==state)row.append(el('small','task-step-note',step.note));
      if(step.approvalId)row.append(taskApprovalButton(step.approvalId,view.thread));
      return row;
    }));
  }catch(error){
    if(view.details.isConnected){
      view.empty.hidden=false;view.empty.textContent=error.name==='TimeoutError'?'读取任务详情超时。':error.message;
    }
  }finally{
    view.loading=false;
    if(view.refresh&&view.details.open&&view.details.isConnected){view.refresh=false;void loadWorkSteps(view);}
  }
}
function taskDuration(ms){
  const seconds=Math.floor(Math.max(0,ms)/1000);
  const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60),rest=seconds%60;
  if(hours)return `${hours} 小时 ${minutes} 分 ${rest} 秒`;
  if(minutes)return `${minutes} 分 ${rest} 秒`;
  return seconds?`${seconds} 秒`:'不到 1 秒';
}
function renderTaskTiming(entry,timing,status){
  if(!Number.isFinite(timing?.started))return;
  if(!entry.taskTiming){
    const node=el('div','task-timing'),label=el('div'),details=el('details');
    const list=el('ol','task-steps'),empty=el('div','task-steps-empty','正在读取工作步骤…');
    const overview=el('div','task-overview'),history=el('details','task-step-history'),historyLabel=el('summary');
    overview.hidden=history.hidden=true;
    history.open=true;
    history.append(historyLabel,list);
    const id=Number(entry.card.id.slice('message-'.length));
    const summary=el('summary','','任务详情');
    details.append(summary,overview,history,empty);
    node.append(label,details);
    entry.card.append(node);
    const view={label,details,summary,list,overview,history,historyLabel,empty,id,thread:entry.thread};
    entry.taskTiming=view;
    details.open=openedTaskSteps.has(id);
    details.ontoggle=()=>{
      if(!details.isConnected)return;
      if(details.open){openedTaskSteps.add(id);void loadWorkSteps(view);}
      else openedTaskSteps.delete(id);
    };
  }
  const view=entry.taskTiming;
  view.summary.textContent=Number.isSafeInteger(timing.tool_calls)?'任务详情 · '+timing.tool_calls+' 次工具调用':'任务详情';
  view.started=timing.started;
  view.running=status==='running';
  if(status==='running'){
    view.label.textContent='已用时 '+taskDuration(Date.now()-timing.started);
    liveTaskTimers.add(view);
    return;
  }
  liveTaskTimers.delete(view);
  const hasEnd=Number.isFinite(timing.ended);
  view.label.textContent=hasEnd?(timing.recovered?'已记录用时至少 ':'用时 ')+taskDuration(timing.ended-timing.started):'用时未记录';
  if(view.details.open&&view.details.isConnected)void loadWorkSteps(view);
}
setInterval(()=>{
  for(const view of liveTaskTimers){
    if(!view.label.isConnected)liveTaskTimers.delete(view);
    else{
      view.label.textContent='已用时 '+taskDuration(Date.now()-view.started);
      if(!document.hidden&&view.details.open&&!view.loading&&Date.now()-(view.lastLoaded||0)>=4000)void loadWorkSteps(view);
    }
  }
},1000);

function add(m){
  $('empty').hidden=true;
  if(m.sender==='system'||m.run_mode==='system-notice'){
    const card=el('article','system-notice');
    card.id='message-'+m.id;
    const body=m.related_thread?botDialogueLink(m):el('div','system-notice-body',m.content||'');
    card.append(body);
    cards.set(m.id,{card,body,error:el('div','error',''),text:m.content||'',thread:m.thread,reply:false,running:false});
    $('feed').append(card);
    return;
  }
  const a=agents.get(m.sender)||former.get(m.sender)||(m.sender==='steward'?directory.find(bot=>bot.id===m.sender):null),card=el('article',a?'agent':'user');
  const runtime={'custom-api':backendName(m.run_backend)+' API','custom-cli':backendName(m.run_backend)+' CLI','codex-cli':cliNames.codex,'antigravity-cli':cliNames.antigravity,'goal-program':'本机程序'}[m.run_mode]||'模拟 / '+backendName(m.run_backend);
  const mediaLabel={'media-image':'图片生成','media-video':'视频生成','media-svg':'SVG 向量图'}[m.run_mode];
  const by=el('div','by',(a?.name||'我')+(mediaLabel?' · '+mediaLabel:
    m.run_model?' · '+runtime+' / '+modelLabel(m.run_model,m.run_backend)+(m.run_effort?' / '+effortLabel(m.run_effort):''):''));
  card.id='message-'+m.id;card.tabIndex=-1;
  if(a){
    const badge=avatarFor(a,'message-avatar',true);
    if(agents.has(a.id))badge.dataset.bot=a.id;
    by.prepend(badge);
  }
  const date=new Date(m.time),stamp=el('time','',date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}));
  stamp.title=date.toLocaleString();by.append(stamp);
  const isWaiting=Boolean(a&&m.status==='running'&&!m.content&&!(m.attachments?.length)&&!m.approval_tool&&!m.approval_target&&!m.error);
  const body=el('div','bubble',m.content||''),error=el('div','error',m.error);
  if(!a&&m.sender==='user'&&m.content&&!m.approval_target)renderUserBubbleWithMentions(body,m.content);
  const entry={card,body,error,text:m.content||'',thread:m.thread,sender:m.sender,reply:!!a&&!m.approval_target,running:m.status==='running',waiting:isWaiting};
  if(isWaiting)card.hidden=true;
  card.append(by);
  if(m.quote)card.append(quoteCard(m.quote));
  card.append(body,error);cards.set(m.id,entry);
  if(m.status==='queued'){
    body.hidden=true;
    entry.queueNote=el('div','reply-queue','已排队 · 上一项完成后继续');
    card.append(entry.queueNote);
  }
  if(m.attachments?.length){
    if(!m.content)body.hidden=true;
    chatMedia.render(card,m.attachments,m.thread,{autoPreview:entry.reply});
  }
  if(m.approval_tool){
    if(m.approval_state==='pending'&&!m.approval_auto)$('feed').append(card);
    placeTool(entry,m);return;
  }
  standaloneTools=null;
  if(m.approval_target)renderApproval(body,m);
  if(m.goal_run){
    const panel=el('details','tool-log'),actions=el('div','actions');
    panel.append(el('summary','','自动任务与交付文件'),actions);
    panel.ontoggle=async()=>{
      if(!panel.open)return;
      actions.replaceChildren();
      try{
        const goal=await (await change('/goals/'+m.goal_run+'?message='+m.id,'GET',null,m.thread)).json();
        const jump=el('button','','打开任务群聊');jump.type='button';
        jump.onclick=()=>connect(goal.thread,{message:goal.record.turn});
        actions.append(jump,...goal.files.map(file=>goalFileButton(goal,file,change,m.thread,message=>{$('hint').textContent=message;})));
        if(goal.thread===m.thread)jump.hidden=true;
      }catch(error){actions.append(el('small','error',error.message));}
    };
    card.append(panel);
  }
  if(entry.reply&&m.turn_id){
    replyTurns.set(m.turn_id+':'+m.sender,entry);
    replyTurns.set(m.id+':'+m.sender,entry);
    lastModelReply.set(m.sender,entry);
  }
  if(entry.reply&&!entry.running&&!entry.text)body.hidden=true;
  if(entry.reply&&(m.timing||entry.running))renderTaskTiming(entry,m.timing||{started:date.getTime()},m.status);
  $('feed').append(card);showReplyActions(entry);timeline.add(m,card);
  if(isWaiting)syncWaitingAvatars();
}
function renderApproval(body,m){
  if(m.approval_tool){
    const google=m.approval_tool==='google_authorization';
    body.replaceChildren(el('strong','',google?'Gmail 授权':'工作台操作'),el('div',google?'google-approval-preview':'',m.approval_target));
  }else{
    body.replaceChildren(el('strong','','模拟写入文件'),el('div','','目标：'+m.approval_target),el('small','','影响范围：仅记录本次模拟决定。'));
  }
  if(m.approval_state!=='pending'){
    const status=m.approval_tool?m.approval_result:(m.approval_state==='approved'?'已允许一次 · 模拟完成':'已拒绝 · 操作取消');
    body.append(el('div','outcome',(m.approval_auto?'自动执行 · ':'')+status));
    return;
  }
  body.append(el('div','outcome',m.approval_auto?'自动执行中':'待确认'));
  if(m.approval_auto)return;
  const actions=el('div','approval-actions');
  const choices=m.approval_google_choices?JSON.parse(m.approval_google_choices).map(({label,value})=>[label,value]):[['允许一次','approved'],['拒绝','rejected']];
  for(const [label,decision] of choices){
    const btn=el('button','',label);
    btn.onclick=async()=>{
      for(const button of actions.children)button.disabled=true;
      try{await change('/approvals/'+m.id,'POST',{decision});}
      catch(e){$('hint').textContent=e.message;for(const button of actions.children)button.disabled=false;}
    };
    actions.append(btn);
  }
  body.append(actions);
}
function focusCard(){
  const card=document.getElementById('message-'+focusMessage);
  if(!card)return;
  focusMessage=0;
  const details=card.closest('details');
  if(details)details.open=true;
  card.scrollIntoView({block:'center'});
  (card.querySelector('.bot-dialogue-link')||card).focus({preventScroll:true});
}
function showApproval(item){
  $('inbox').close();
  if(threadId===item.thread&&connected&&document.getElementById('message-'+item.id)){focusMessage=item.id;focusCard();}
  else connect(item.thread,{message:item.id});
}
function renderInbox(items){
  waitingBots=new Set(items.map(item=>item.agent_id));
  updateBotActivity();
  $('inbox-count').textContent=items.length;
  $('inbox-open').dataset.hasPending=items.length?'true':'false';
  $('inbox-open').setAttribute('aria-label',items.length?'待确认，'+items.length+' 项':'待确认');
  const badge=$('workbench-menu-count');
  badge.textContent=items.length;
  badge.hidden=true;
  workbenchMenuButton.setAttribute('aria-label','工作台菜单');
  $('settings-approval-count').textContent=items.length;
  const list=$('inbox-items');list.replaceChildren();
  for(const item of items){
    const row=el('button','inbox-item');
    row.append(el('strong','',item.target),el('small','',item.project_name+' / '+(item.direct_agent?'私聊':item.thread_name)+' · '+item.agent_name));
    row.onclick=()=>showApproval(item);list.append(row);
  }
  if(!items.length)list.append(el('p','','当前没有待确认的操作。'));
}
$('inbox-open').onclick=()=>$('inbox').showModal();
$('inbox-close').onclick=()=>$('inbox').close();
on('inbox',renderInbox);
function botActivity(id){
  const state=activityByBot.get(id);
  if(waitingBots.has(id))return 'waiting';
  if(isWorking(state))return state;
  return state||(id==='steward'?'standby':'sleeping');
}
function updateBotActivity(){
  $('stop-thread').hidden=!busy.size;$('stop-all').hidden=![...activityByBot.values()].some(isWorking);
  for(const node of document.querySelectorAll('[data-live-bot]')){
    const state=botActivity(node.dataset.liveBot);
    if(node.classList.contains('aw-avatar'))setAvatarState(node,state);
    else node.dataset.state=state;
    if(node.classList.contains('status')||node.id==='peer-activity')node.textContent=activityLabels[state];
    if(node.classList.contains('bot-dot'))node.title=activityLabels[state];
  }
  for(const preview of document.querySelectorAll('[data-preview][data-fallback]')){
    preview.textContent=activityLabels[botActivity(preview.dataset.preview)];
  }
}
function receiveActivity(states){
  activityByBot=new Map(states);
  outcomesByBot.clear();
  for(const [id,,message] of states)if(message)outcomesByBot.set(id,message);
}
function readPrivateOutcome(){
  const message=outcomesByBot.get(directAgent);
  if(!connected||!message||document.hidden||!document.hasFocus()||readingOutcomes.has(message))return;
  const from=threadId;
  readingOutcomes.add(message);
  void change('/avatar-outcome/read','POST',{message},from)
    .catch(error=>{if(threadId===from)$('hint').textContent=error.message;})
    .finally(()=>readingOutcomes.delete(message));
}
addEventListener('focus',readPrivateOutcome);
document.addEventListener('visibilitychange',readPrivateOutcome);
on('activity',states=>{
  receiveActivity(states);
  updateBotActivity();
});
on('bot-preview',({agent,text})=>{
  const bot=directory.find(a=>a.id===agent);if(!bot)return;bot.preview=text;
  for(const preview of document.querySelectorAll('[data-preview]'))if(preview.dataset.preview===agent)setPreviewText(preview,bot);
});
function avatarFor(a,cls,live=false){
  const badge=makeLivingAvatar(a,{state:live?botActivity(a.id):'idle',animated:live&&cls!=='message-avatar'});
  badge.classList.add(cls);
  if(live)badge.dataset.liveBot=a.id;
  return badge;
}
function portraitControl(peer,cls){
  const b=el('button','avatar-header-button');b.type='button';
  if(!chatWindow)b.dataset.bot=peer.id;
  b.setAttribute('aria-label',chatWindow?'与'+peer.name+'的头像互动':'查看'+peer.name+'的详情');
  const avatar=avatarFor(peer,cls,true);b.append(avatar);
  b.onclick=()=>{animateWake(avatar);if(!chatWindow)panels.show(peer);};
  return b;
}
const menu=$('bot-menu');
const roomPrefsKey='workbench-room-preferences';
function loadRoomPrefs(){
  try{return JSON.parse(localStorage.getItem(roomPrefsKey))||{};}catch{return {};}
}
const botKey=id=>'bot:'+id,threadKey=id=>'thread:'+id;
let roomPrefs=loadRoomPrefs();
const roomPref=key=>roomPrefs[key]||{};
const isPinned=(key,initial=false)=>roomPref(key).pinned??initial;
function setRoomPref(key,patch,redraw=true){
  roomPrefs=loadRoomPrefs();
  roomPrefs[key]={...roomPref(key),...patch};
  localStorage.setItem(roomPrefsKey,JSON.stringify(roomPrefs));
  if(redraw)renderNavigation();
}
addEventListener('storage',event=>{if(event.key===roomPrefsKey){roomPrefs=loadRoomPrefs();renderNavigation();}});
const menuItem=(icon,label,run)=>({icon,label,run});
function roomItems(key,initial,query,getId){
  const pinned=isPinned(key,initial),unread=roomPref(key).unread;
  return {
    pin:menuItem(pinned?'unpin':'pin',pinned?'取消置顶':'置顶',()=>setRoomPref(key,{pinned:!pinned})),
    unread:menuItem('unread',unread?'标为已读':'标为未读',()=>setRoomPref(key,{unread:!unread})),
    newWindow:menuItem('window','新窗口',()=>{
      const url=new URL('/',location.origin);url.search=new URLSearchParams(query);url.hash=token;
      url.searchParams.set('view','chat');
      if(query.recipient==='steward')url.searchParams.set('project',workspaceProject);
      window.open(url.href,'_blank','popup,noopener,width=760,height=800');
    }),
    copy:menuItem('copy','复制对话 ID',async()=>{
      await navigator.clipboard.writeText(String(await getId()));$('hint').textContent='已复制对话 ID';
    }),
    hide:menuItem('hide','从侧栏隐藏',()=>setRoomPref(key,{hidden:true}))
  };
}
async function editBotField(id,from,field){
  const bot=agents.get(id)||allBots.find(a=>a.id===id)||(await (await change('/agents','GET',null,from)).json()).find(a=>a.id===id);
  if(!bot)throw Error('这位成员已移除。');
  if(field==='avatar')panels.openAppearance(bot,from);
  else if(field==='avatar-character')panels.openAppearance(bot,from,null,'character');
  else openEditor(bot,field==='backend',field,from);
}
const sectionsFor=project=>projectSections.filter(item=>item.project===project).map(item=>item.name);
const groupThreadFor=project=>catalog.find(thread=>thread.project===project)?.id;
function isInGroup(thread,botId){
  if(!thread||thread.direct_agent)return false;
  if(botId==='steward')return true;
  if(!thread.membership_enforced)return true;
  return groupMembersList.some(m=>m.thread_id===thread.id&&m.agent_id===botId);
}
function botMenuItems(bot,from){
  const steward=bot.id==='steward',room=roomItems(botKey(bot.id),steward,{recipient:bot.id,from},
    async()=>((await (await change('/agents/'+bot.id+'/direct','POST',null,from)).json()).id));
  const edit=(icon,label,field)=>menuItem(icon,label,()=>editBotField(bot.id,from,field));
  const items=[room.pin];
  if(!steward){
    const moveItems=[
      menuItem(bot.unassigned?'check':'folder','未分组（不属任何项目）',()=>change('/agents/'+bot.id+'/section','PUT',{unassigned:true},from))
    ];
    for(const p of projects){
      const inProj=!bot.unassigned&&bot.project===p.id;
      moveItems.push(null,menuItem(inProj&&!(bot.section||'')?'check':'folder',p.name,
        ()=>change('/agents/'+bot.id+'/section','PUT',{project_id:p.id,section:'',unassigned:false},groupThreadFor(p.id)||from)));
      for(const section of sectionsFor(p.id)){
        moveItems.push(menuItem(inProj&&(bot.section||'')===section?'check':'folder','  └ '+section,
          ()=>change('/agents/'+bot.id+'/section','PUT',{project_id:p.id,section,unassigned:false},groupThreadFor(p.id)||from)));
      }
    }
    const targetProject=projects.find(p=>p.id===bot.project)?.id||projects[0]?.id;
    if(targetProject){
      moveItems.push(null,menuItem('addFolder','新建分组并移入',()=>nameRoom('分组',{
        create:true,submit:section=>change('/agents/'+bot.id+'/section','PUT',{project_id:targetProject,section,unassigned:false,create:true},groupThreadFor(targetProject)||from)
      })));
    }
    items.push({icon:'folder',label:'移至',sub:moveItems});
    if(catalog.length){
      const groupItems=catalog.map(t=>{
        const joined=isInGroup(t,bot.id);
        const projName=projects.find(p=>p.id===t.project)?.name;
        const label=projName?t.name+'（'+projName+'）':t.name;
        return menuItem(joined?'check':'text',label,()=>joined
          ?change('/threads/'+t.id+'/members/'+encodeURIComponent(bot.id),'DELETE',null,t.id)
          :change('/threads/'+t.id+'/members','POST',{agent_id:bot.id},t.id));
      });
      items.push({icon:'text',label:'接入群聊',sub:groupItems});
    }
  }
  items.push(room.unread,room.newWindow,null,edit('edit','重新命名 Bot','name'),edit('avatar','头像等级','avatar'),
    {icon:'more',label:'其他设置',sub:[edit('image','更换头像角色','avatar-character'),edit('text','修改角色描述','role'),edit('model','模型与推理强度','backend')]},
    null,room.copy);
  if(!steward)items.push(room.hide,null,{...menuItem('delete','删除 Bot',()=>{
    if(confirm('移除「'+bot.name+'」？对话记录和工作文件夹会保留。'))return change('/agents/'+bot.id,'DELETE',null,from);
  }),danger:true});
  return items;
}
function threadMenuItems(thread){
  const initial=catalog.find(t=>t.project===thread.project)?.id===thread.id;
  const room=roomItems(threadKey(thread.id),initial,{thread:thread.id},()=>thread.id);
  const items=[room.pin,room.unread,room.newWindow,null,
    menuItem('edit','重命名对话',()=>renameRoom('对话','/threads/'+thread.id,thread.name)),room.copy,room.hide];
  items.push(null,{...menuItem('delete','删除群聊',async()=>{
    if(!confirm('删除群聊「'+thread.name+'」？该群聊将从左侧栏移除，历史记录会保留在本地数据库中。'))return;
    const res=await change('/threads/'+thread.id,'DELETE',null,thread.id);
    const data=await res.json();
    if(threadId===thread.id&&data.fallbackThread)connect(data.fallbackThread);
  }),danger:true});
  return items;
}
const renameDialog=$('rename-room'),renameForm=renameDialog.querySelector('form');
function nameRoom(kind,{current='',create=false,submit}){
  $('rename-title').textContent=(create?'新建':'重命名')+kind;
  $('rename-error').hidden=true;
  const input=renameForm.elements.name,save=renameForm.querySelector('.save');
  save.textContent=create?'创建':'保存';
  input.value=current;
  renameForm.onsubmit=async event=>{
    event.preventDefault();
    const name=input.value.trim();
    if(!create&&name===current){renameDialog.close();return;}
    save.disabled=true;
    try{await submit(name);renameDialog.close();}
    catch(error){$('rename-error').textContent=error.message;$('rename-error').hidden=false;}
    finally{save.disabled=false;}
  };
  renameDialog.showModal();input.focus();input.select();
}
function renameRoom(kind,url,current,data={}){
  nameRoom(kind,{current,submit:name=>change(url,'PUT',{...data,name})});
}
function createProjectRoom(){
  nameRoom('项目',{create:true,async submit(name){
    const response=await change('/projects','POST',{name});
    const created=await response.json();
    connect(created.id);
  }});
}
function createRoom(project,isChat){
  const from=groupThreadFor(project);
  if(!from)throw Error('请先新建或选择一个项目。');
  nameRoom(isChat?'群聊':'分组',{create:true,async submit(name){
    const route=isChat?'/threads':'/projects/'+project+'/sections';
    const response=await change(route,'POST',{name},from);
    if(isChat){const created=await response.json();connect(created.id);}
  }});
}
function createRoomItems(project,{global=false}={}){
  const list=[];
  if(global)list.push(menuItem('folder','新建项目',()=>createProjectRoom()));
  list.push(menuItem('avatar','新建 Bot',()=>openCreator(global?null:project)));
  const targetProject=projects.some(p=>p.id===project)?project:projects[0]?.id;
  if(targetProject){
    list.push(menuItem('text','新建群聊',()=>createRoom(targetProject,true)),
      menuItem('addFolder','新建分组',()=>createRoom(targetProject,false)));
  }
  return list;
}
$('rename-cancel').onclick=()=>renameDialog.close();
function showRoomMenu(event){
  const target=event.target.closest('[data-bot],[data-room-thread],[data-directory-project],[data-ungrouped-pool],nav');
  if(!target)return;
  const bot=directory.find(a=>a.id===target.dataset.bot),thread=catalog.find(t=>t.id===Number(target.dataset.roomThread));
  let items;
  if(bot)items=botMenuItems(bot,Number(target.dataset.from)||threadId);
  else if(thread)items=threadMenuItems(thread);
  else if(target.dataset.ungroupedPool){
    items=[menuItem('avatar','新建未分组 Bot',()=>openCreator(null)),menuItem('folder','新建项目',()=>createProjectRoom())];
  }
  else if(target.dataset.directoryProject){
    const project=projects.find(p=>p.id===Number(target.dataset.directoryProject));
    if(!project)return;
    const hasSectionAttr=Object.hasOwn(target.dataset,'directorySection');
    const section=target.dataset.directorySection,url='/projects/'+project.id;
    if(hasSectionAttr){
      if(section){
        items=[
          menuItem('edit','重命名分组',()=>renameRoom('分组',url+'/sections',section,{section})),
          null,
          {...menuItem('delete','删除分组',async()=>{
            if(!confirm('删除分组「'+section+'」？分组内的 Bot 会自动移至「未分组」，不会删除任何成员或聊天记录。'))return;
            await change(url+'/sections','DELETE',{section},groupThreadFor(project.id)||threadId);
          }),danger:true}
        ];
      }else{
        items=[menuItem('addFolder','新建分组',()=>createRoom(project.id,false))];
      }
    }else{
      items=[menuItem('edit','重命名项目',()=>renameRoom('项目',url,project.name)),null,...createRoomItems(project.id)];
      items.push(null,{...menuItem('delete','删除项目',async()=>{
        if(!confirm('删除项目「'+project.name+'」？该项目下的 Bot 会自动移至「未分组」，历史记录和本地文件夹会保留。'))return;
        const res=await change(url,'DELETE',null,groupThreadFor(project.id)||threadId);
        const data=await res.json();
        if(currentProject===project.id&&data.fallbackThread)connect(data.fallbackThread);
      }),danger:true});
    }
  }
  else if(target.matches('nav')){
    const hidden=[
      ...directory.filter(a=>roomPref(botKey(a.id)).hidden).map(a=>menuItem('avatar',a.name,()=>setRoomPref(botKey(a.id),{hidden:false}))),
      ...catalog.filter(t=>roomPref(threadKey(t.id)).hidden).map(t=>menuItem('folder',t.name,()=>setRoomPref(threadKey(t.id),{hidden:false})))
    ];
    items=createRoomItems(workspaceProject,{global:true});
    if(hidden.length)items.push({icon:'hide',label:'已隐藏的对话',sub:hidden});
  }
  if(!items)return;
  event.preventDefault();
  showContextMenu(menu,items,event,target,error=>{$('hint').textContent=error.message;});
}
document.addEventListener('contextmenu',showRoomMenu);
document.addEventListener('keydown',event=>{if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10'))showRoomMenu(event);});
function privateButton(agent,from=threadId){
  const button=el('button','private-button','私聊');
  button.dataset.bot=agent.id;button.dataset.from=from;
  button.type='button';button.setAttribute('aria-label','与'+agent.name+'私聊');
  button.toggleAttribute('data-unread',!!roomPref(botKey(agent.id)).unread);
  button.onclick=()=>{
    animateSidebarButton(button);
    openPrivate(agent.id,from);
  };
  if(agent.id===directAgent)button.setAttribute('aria-current','page');
  return button;
}
async function openPrivate(agentId,from){
  const version=++navigationVersion;
  try{
    const res=await fetch('/agents/'+encodeURIComponent(agentId)+'/direct?thread='+from,{
      method:'POST',headers:{Authorization:'Bearer '+token}
    });
    if(!res.ok)throw Error(await res.text());
    const dm=await res.json();
    if(version===navigationVersion){
      const key=botKey(agentId);
      if(roomPref(key).unread)setRoomPref(key,{unread:false},false);
      connect(dm.id,{replace:chatWindow});return dm;
    }
  }catch(e){if(version===navigationVersion)$('hint').textContent=e.message;}
}
const selectedMentionsByThread=new Map();
const mentionTokenRe=/(?:^|(?<=[\s\p{Script=Han}，。！？：、；（）()\[\],.!?:;]))@([^\s@，。！？：、；（）()\[\],.!?:;]+)/gu;
const partialMentionRe=/(?:^|[\s\u00A0\p{Script=Han}，。！？：、；（）()\[\],.!?:;])(@[^\s@\u00A0]*)$/u;
let lastInputRange=null;
function getSelectedMentions(tid=threadId){
  if(!selectedMentionsByThread.has(tid))selectedMentionsByThread.set(tid,[]);
  return selectedMentionsByThread.get(tid);
}
function findMentionBot(name){
  for(const bot of agents.values())if(bot.name===name)return bot;
  return directory.find(bot=>bot.name===name)||null;
}
function buildMentionBadge(entry,cls='mention-avatar'){
  if(entry.type==='all'){
    const currentRoom=catalog.find(t=>t.id===threadId);
    return groupPortrait(currentRoom,cls);
  }
  const bot=(entry.id&&agents.get(entry.id))||findMentionBot(entry.name);
  if(bot)return avatarFor(bot,cls,true);
  return el('span',cls,'@');
}
function createInlineMentionNode(entry){
  const pill=el('span','mention inline-mention');
  pill.contentEditable='false';
  pill.dataset.mentionToken='@'+entry.name;
  pill.dataset.mentionType=entry.type||'bot';
  if(entry.id)pill.dataset.mentionId=entry.id;
  pill.append(buildMentionBadge(entry,'mention-avatar'),el('span','','@'+entry.name));
  return pill;
}
function serializeInputNode(node,isRoot=false){
  if(node.nodeType===3)return node.data.replace(/\u00A0/g,' ').replace(/\u200B/g,'');
  if(node.nodeType!==1)return '';
  if(node.classList?.contains('inline-mention'))return node.dataset.mentionToken||'';
  if(node.nodeName==='BR')return '\n';
  let out='';
  const children=[...node.childNodes];
  for(let i=0;i<children.length;i++){
    const child=children[i];
    if(child.nodeName==='BR'){
      if(!isRoot&&children.length>1&&i===children.length-1)continue;
      out+='\n';
      continue;
    }
    const isBlock=child.nodeType===1&&(child.nodeName==='DIV'||child.nodeName==='P');
    if(isBlock&&out&&!out.endsWith('\n'))out+='\n';
    out+=serializeInputNode(child,false);
  }
  return out;
}
function getInputText(){
  const input=$('input');
  if(!input)return '';
  const raw=serializeInputNode(input,true).replace(/\r\n/g,'\n');
  if(!input.querySelector('.inline-mention')&&!raw.replace(/\n/g,'').length)return '';
  return raw;
}
function syncInputEmptyState(){
  const input=$('input');
  if(!input)return;
  const hasPill=!!input.querySelector('.inline-mention');
  const empty=!hasPill&&!getInputText();
  if(empty&&input.childNodes.length){
    const onlyBr=[...input.childNodes].every(n=>n.nodeName==='BR'||(n.nodeType===3&&!n.data));
    if(onlyBr)input.replaceChildren();
  }
  input.classList.toggle('is-empty',empty);
}
function setInputDisabled(flag){
  const input=$('input');
  if(!input)return;
  input.disabled=!!flag;
  input.contentEditable=flag?'false':'true';
  input.classList.toggle('is-disabled',!!flag);
}
function setInputPlaceholder(text){
  const input=$('input');
  if(input)input.dataset.placeholder=text||'';
}
function placeCaretAtEnd(node){
  const sel=window.getSelection();
  if(!sel||!node)return;
  const r=document.createRange();
  r.selectNodeContents(node);
  r.collapse(false);
  sel.removeAllRanges();
  sel.addRange(r);
  lastInputRange=r.cloneRange();
}
function saveInputSelection(){
  const input=$('input'),sel=window.getSelection();
  if(input&&sel&&sel.rangeCount&&input.contains(sel.anchorNode)){
    lastInputRange=sel.getRangeAt(0).cloneRange();
  }
}
function getActiveInputRange(){
  const input=$('input'),sel=window.getSelection();
  if(sel&&sel.rangeCount&&input.contains(sel.anchorNode)){
    return sel.getRangeAt(0).cloneRange();
  }
  if(lastInputRange&&input.contains(lastInputRange.startContainer)){
    return lastInputRange.cloneRange();
  }
  const r=document.createRange();
  r.selectNodeContents(input);
  r.collapse(false);
  return r;
}
function setInputText(text){
  const input=$('input');
  if(!input)return;
  input.replaceChildren();
  const value=String(text||'');
  if(value){
    const frag=document.createDocumentFragment();
    const lines=value.replace(/\r\n/g,'\n').split('\n');
    lines.forEach((line,idx)=>{
      if(idx>0)frag.append(document.createElement('br'));
      if(!line)return;
      if(privateView){frag.append(document.createTextNode(line));return;}
      let last=0;
      for(const m of line.matchAll(mentionTokenRe)){
        const tokenName=m[1];
        const isAll=tokenName==='所有人'||tokenName==='全体成员'||tokenName.toLowerCase()==='all';
        const bot=isAll?null:findMentionBot(tokenName);
        if(!isAll&&!bot)continue;
        if(m.index>last)frag.append(document.createTextNode(line.slice(last,m.index)));
        frag.append(createInlineMentionNode(isAll?{type:'all',name:'所有人'}:{type:'bot',id:bot.id,name:bot.name}));
        last=m.index+m[0].length;
      }
      if(last<line.length)frag.append(document.createTextNode(line.slice(last)));
    });
    input.append(frag);
  }
  syncInputEmptyState();
}
function getPartialMentionAtCaret(){
  const input=$('input');
  if(!input)return null;
  const r=getActiveInputRange();
  if(!r.collapsed)return null;
  let node=r.startContainer,offset=r.startOffset;
  if(node.nodeType===1){
    if(offset>0&&node.childNodes[offset-1]?.nodeType===3){
      node=node.childNodes[offset-1];
      offset=node.data.length;
    }else{
      return null;
    }
  }
  if(node.nodeType!==3)return null;
  const before=node.data.slice(0,offset);
  const m=before.match(partialMentionRe);
  if(!m)return null;
  return {node,startOffset:offset-m[1].length,endOffset:offset,token:m[1],query:m[1].slice(1)};
}
function editorHasOtherContent(partial){
  const input=$('input');
  if(input.querySelector('.inline-mention'))return true;
  let text=getInputText();
  if(partial){
    const idx=text.lastIndexOf(partial.token);
    if(idx>=0)text=text.slice(0,idx)+text.slice(idx+partial.token.length);
  }
  return text.trim().length>0;
}
function insertInlineMentionAtCaret(entry,partial){
  const input=$('input');
  const r=document.createRange();
  if(partial){
    r.setStart(partial.node,partial.startOffset);
    r.setEnd(partial.node,partial.endOffset);
  }else{
    const cur=getActiveInputRange();
    r.setStart(cur.startContainer,cur.startOffset);
    r.setEnd(cur.endContainer,cur.endOffset);
  }
  r.deleteContents();
  const pill=createInlineMentionNode(entry);
  const space=document.createTextNode('\u00A0');
  r.insertNode(space);
  r.insertNode(pill);
  const after=document.createRange();
  after.setStart(space,space.data.length);
  after.collapse(true);
  const sel=window.getSelection();
  if(sel){sel.removeAllRanges();sel.addRange(after);}
  lastInputRange=after.cloneRange();
  syncInputEmptyState();
}
function insertPlainTextAtCaret(text){
  const input=$('input');
  const r=getActiveInputRange();
  r.deleteContents();
  const lines=String(text||'').replace(/\r\n/g,'\n').split('\n');
  let lastNode=null;
  const frag=document.createDocumentFragment();
  lines.forEach((line,idx)=>{
    if(idx>0){lastNode=document.createElement('br');frag.append(lastNode);}
    if(line){lastNode=document.createTextNode(line);frag.append(lastNode);}
  });
  r.insertNode(frag);
  if(lastNode){
    const after=document.createRange();
    if(lastNode.nodeType===3)after.setStart(lastNode,lastNode.data.length);
    else after.setStartAfter(lastNode);
    after.collapse(true);
    const sel=window.getSelection();
    if(sel){sel.removeAllRanges();sel.addRange(after);}
    lastInputRange=after.cloneRange();
  }
  syncInputEmptyState();
  input.dispatchEvent(new Event('input'));
}
function isCaretAtStartOfInput(){
  const input=$('input'),sel=window.getSelection();
  if(!sel||!sel.rangeCount||!sel.isCollapsed||!input.contains(sel.anchorNode))return false;
  const cur=sel.getRangeAt(0);
  const probe=document.createRange();
  probe.setStart(input,0);
  probe.setEnd(cur.startContainer,cur.startOffset);
  const frag=probe.cloneContents();
  if(frag.querySelector?.('.inline-mention,br'))return false;
  return !frag.textContent;
}
function renderSelectedMentions(){
  const bar=$('selected-mentions');
  if(!bar)return;
  if(privateView){bar.hidden=true;bar.replaceChildren();return;}
  const list=getSelectedMentions();
  bar.replaceChildren();
  bar.hidden=!list.length;
  list.forEach((entry,idx)=>{
    const chip=el('span','mention selected-mention');
    const avatar=buildMentionBadge(entry,'mention-avatar');
    const label=el('span','','@'+entry.name);
    const remove=el('button','mention-remove','×');
    remove.type='button';
    remove.setAttribute('aria-label','移除 @'+entry.name);
    remove.onclick=()=>{
      list.splice(idx,1);
      renderSelectedMentions();
      $('input').focus();
    };
    chip.append(avatar,label,remove);
    bar.append(chip);
  });
}
function pickMention(entry){
  const input=$('input');
  const partial=getPartialMentionAtCaret();
  const list=getSelectedMentions();
  const hasAllTop=list.some(item=>item.type==='all');
  const hasOther=editorHasOtherContent(partial);
  // 若顶部已有 @所有人，或正在编辑文字中：保持顶部 @ 不变，在光标 @ 位置插入「头像 + 名称」内联标签
  if(hasAllTop||hasOther){
    insertInlineMentionAtCaret(entry,partial);
  }else{
    if(partial){
      const r=document.createRange();
      r.setStart(partial.node,partial.startOffset);
      r.setEnd(partial.node,partial.endOffset);
      r.deleteContents();
      const sel=window.getSelection();
      if(sel){sel.removeAllRanges();sel.addRange(r);}
      lastInputRange=r.cloneRange();
    }
    if(entry.type==='all'){
      list.length=0;
      list.push({type:'all',name:'所有人'});
    }else if(!list.some(item=>item.type==='bot'&&item.id===entry.id)){
      list.push({type:'bot',id:entry.id,name:entry.name});
    }
    renderSelectedMentions();
    syncInputEmptyState();
  }
  $('mentions').classList.remove('suggest');
  input.focus();
  if(lastInputRange&&input.contains(lastInputRange.startContainer)){
    const sel=window.getSelection();
    if(sel){sel.removeAllRanges();sel.addRange(lastInputRange);}
  }
}
function renderUserBubbleWithMentions(bodyEl,text){
  let last=0,matched=false;
  const frag=document.createDocumentFragment();
  for(const m of text.matchAll(mentionTokenRe)){
    const tokenName=m[1];
    const isAll=tokenName==='所有人'||tokenName==='全体成员'||tokenName.toLowerCase()==='all';
    const bot=isAll?null:findMentionBot(tokenName);
    if(!isAll&&!bot)continue;
    matched=true;
    if(m.index>last)frag.append(document.createTextNode(text.slice(last,m.index)));
    const pill=el('span','mention bubble-mention');
    const avatar=isAll?groupPortrait(catalog.find(t=>t.id===threadId),'mention-avatar'):avatarFor(bot,'mention-avatar',false);
    pill.append(avatar,el('span','','@'+(isAll?'所有人':bot.name)));
    frag.append(pill);
    last=m.index+m[0].length;
  }
  if(!matched)return;
  if(last<text.length)frag.append(document.createTextNode(text.slice(last)));
  bodyEl.replaceChildren(frag);
}
function members(){
  $('members').replaceChildren();$('mentions').replaceChildren();$('start-members').replaceChildren();
  const avail=$('available-members');if(avail)avail.replaceChildren();
  if(!privateView&&agents.size>0){
    const allBtn=el('button','mention mention-all');allBtn.type='button';
    allBtn.dataset.mentionName='所有人';
    allBtn.dataset.mentionAlias='all 全体成员';
    allBtn.append(groupPortrait(catalog.find(t=>t.id===threadId),'mention-avatar'),el('span','','@所有人'));
    allBtn.onmousedown=e=>e.preventDefault();
    allBtn.onclick=()=>pickMention({type:'all',name:'所有人'});
    $('mentions').append(allBtn);
  }
  for(const a of agents.values()){
    if(!privateView){
      const shortcut=privateButton(a);shortcut.replaceChildren();
      const initial=avatarFor(a,'initial',true);
      shortcut.append(initial,el('span','',a.name),el('span','shortcut-arrow','→'));
      $('start-members').append(shortcut);
    }
    const rowWrap=el('div','member-row');
    const tile=privateButton(a),avatar=avatarFor(a,'avatar',true);
    const info=el('span','member-info');info.append(el('b','',a.name),el('span','meta',a.backend+' / '+a.model+' / '+a.effort));
    const status=el('span','status',activityLabels[botActivity(a.id)]);status.dataset.liveBot=a.id;status.dataset.state=botActivity(a.id);
    tile.className='member';tile.title=a.role;tile.replaceChildren(avatar,info,status);
    rowWrap.append(tile);
    if(!privateView&&a.id!=='steward'){
      const leave=el('button','group-member-toggle','移出');
      leave.type='button';leave.title='仅从当前群聊移出（保留 Bot 本体）';
      leave.onclick=async()=>{
        try{await change('/threads/'+threadId+'/members/'+encodeURIComponent(a.id),'DELETE',null,threadId);}
        catch(error){$('hint').textContent=error.message;}
      };
      rowWrap.append(leave);
    }
    $('members').append(rowWrap);
    const btn=el('button','mention');btn.type='button';btn.dataset.mentionName=a.name;
    btn.append(avatarFor(a,'mention-avatar',true),el('span','','@'+a.name));
    btn.onmousedown=e=>e.preventDefault();
    btn.onclick=()=>pickMention({type:'bot',id:a.id,name:a.name});
    $('mentions').append(btn);
  }
  renderSelectedMentions();
  if(!privateView&&avail){
    const others=allBots.filter(a=>!agents.has(a.id)&&a.id!=='steward');
    if(others.length){
      avail.append(el('h3','available-members-title','接入其他 Bot 到本群聊'));
      for(const a of others){
        const row=el('div','member-row available-member-row');
        const label=el('span','available-member-name',a.name+(a.unassigned?' · 未分组':''));
        const join=el('button','group-member-toggle join','＋ 接入');
        join.type='button';join.title='接入本群聊（不改变 Bot 原本的项目与分组）';
        join.onclick=async()=>{
          try{await change('/threads/'+threadId+'/members','POST',{agent_id:a.id},threadId);}
          catch(error){$('hint').textContent=error.message;}
        };
        row.append(avatarFor(a,'message-avatar',false),label,join);
        avail.append(row);
      }
    }
  }
  $('roster').replaceChildren();
  for(const a of allBots){
    const row=el('div','roster-row'),title=el('div');title.append(el('strong','',a.name),el('small','',a.backend+(a.unassigned?' · 未分组':'')));
    row.dataset.bot=a.id;
    const edit=el('button','','编辑'),remove=el('button','remove','移除');remove.disabled=busy.has(a.id);
    edit.onclick=()=>openEditor(a);if(a.id==='steward')remove.hidden=true;remove.onclick=async()=>{if(confirm('永久移除 Bot「'+a.name+'」？历史消息和文件夹会保留。'))try{await change('/agents/'+a.id,'DELETE');}catch(e){alert(e.message);}};
    row.append(title,edit,remove);$('roster').append(row);
  }
}
function threadButton(t){
  const b=el('button','chat-link');if(t.id===threadId)b.setAttribute('aria-current','page');
  b.type='button';b.dataset.roomThread=t.id;b.setAttribute('aria-label',t.name);b.toggleAttribute('data-unread',!!roomPref(threadKey(t.id)).unread);
  const groupBots=groupMembersFor(t);
  const copy=el('span','bot-row-copy');
  const title=el('span','bot-row-title',t.name);
  const names=groupBots.slice(0,4).map(a=>a.name).join('、');
  const sub=el('small','bot-preview-text',groupBots.length?groupBots.length+' 位成员'+(names?' · '+names:''):'群聊');
  copy.append(title,sub);
  b.append(groupPortrait(t,'chat-group-portrait'),copy);
  b.onclick=()=>connect(t.id);return b;
}
function setPreviewText(preview,agent){
  const recent=agent.preview||'';
  const simulated=/^【(?:模拟回复|模拟回覆|模擬回覆)】/u.test(recent);
  const previewText=simulated?recent.match(/^本次(?:任务|任務)：([^\n]*)/mu)?.[1]:recent;
  const text=(previewText||agent.description||'').replace(/\s+/g,' ').trim();
  preview.toggleAttribute('data-fallback',!text);
  preview.textContent=text||activityLabels[botActivity(agent.id)];
}
function animateSidebarButton(button){
  for(const avatar of button.querySelectorAll('.living-avatar'))animateWake(avatar);
}
function groupMembersFor(thread){
  const activeBots=directory.filter(a=>a.id!=='steward'&&!a.archived);
  if(thread?.membership_enforced){
    const ids=new Set(groupMembersList.filter(m=>m.thread_id===thread.id).map(m=>m.agent_id));
    return activeBots.filter(a=>ids.has(a.id));
  }
  return activeBots;
}
function groupPortrait(threadOrProject,extraClass=''){
  const thread=typeof threadOrProject==='object'&&threadOrProject?threadOrProject:catalog.find(t=>t.project===threadOrProject);
  const stack=el('span',extraClass?'group-portrait '+extraClass:'group-portrait');
  const bots=groupMembersFor(thread).slice(0,4);
  stack.dataset.count=String(bots.length);
  if(!bots.length){stack.textContent='#';return stack;}
  for(const a of bots){
    const img=document.createElement('img');
    img.className='group-avatar-png';
    img.alt='';img.draggable=false;img.decoding='async';
    if(a.avatar_style==='image'&&a.picture)img.src=a.picture;
    else{
      const {code,level}=avatarAppearance(a);
      img.src='/avatar-export-l1-l6/'+code+'_l'+level+'.png';
    }
    stack.append(img);
  }
  return stack;
}
const sidebarPortraitData=new WeakMap();
let draggedBot;
function removeDropHighlights(){
  for(const node of document.querySelectorAll('[data-drop-active]'))delete node.dataset.dropActive;
}
function makeBotDraggable(button,bot){
  if(bot.id==='steward')return;
  button.draggable=true;
  button.ondragstart=event=>{
    if(event.defaultPrevented)return;
    draggedBot=bot;
    event.dataTransfer.effectAllowed='move';
    event.dataTransfer.setData('application/x-workbench-bot',bot.id);
    event.dataTransfer.setData('text/plain',bot.name);
    button.dataset.botDragging='';
  };
  button.ondragend=()=>{delete button.dataset.botDragging;draggedBot=null;removeDropHighlights();};
}
function makeDropTarget(heading,project,section,{unassigned=false}={}){
  heading.dataset.dropSection=unassigned?'__unassigned__':section;
  const canMove=()=>{
    if(!draggedBot||draggedBot.id==='steward')return false;
    if(unassigned)return !draggedBot.unassigned;
    return Boolean(draggedBot.unassigned)||draggedBot.project!==project||(draggedBot.section||'')!==section;
  };
  heading.ondragover=event=>{
    if(!canMove())return;
    event.preventDefault();
    event.dataTransfer.dropEffect='move';
    heading.dataset.dropActive='';
  };
  heading.ondragleave=()=>{delete heading.dataset.dropActive;};
  heading.ondrop=async event=>{
    delete heading.dataset.dropActive;
    if(!canMove())return;
    event.preventDefault();
    const bot=draggedBot;
    draggedBot=null;removeDropHighlights();
    const payload=unassigned?{unassigned:true}:{project_id:project,section,unassigned:false};
    try{await change('/agents/'+bot.id+'/section','PUT',payload,unassigned?threadId:(groupThreadFor(project)||threadId));}
    catch(error){$('hint').textContent=error.message;}
  };
}
function directoryHeading(project,name,count,section){
  const heading=el('summary','directory-heading');
  if(project!=null)heading.dataset.directoryProject=project;
  if(section!==undefined)heading.dataset.directorySection=section;
  const total=el('span','directory-count',String(count));
  total.setAttribute('aria-label',count+' 个 Bot');
  total.title=count+' 个 Bot';
  const arrow=el('span','directory-arrow');arrow.setAttribute('aria-hidden','true');
  heading.append(el('span','directory-label',name),total,arrow);
  return heading;
}
function botDialogueLink(message){
  const button=el('button','bot-dialogue-link');
  button.type='button';
  const participants=botDialogues.get(message.related_thread)?.participants||[];
  const sender=participants.find(bot=>bot.id===message.related_sender);
  const recipient=sender?participants.find(bot=>bot.id!==sender.id)
    :participants.find(bot=>message.content?.endsWith(' 已发送消息给 '+bot.name));
  const incoming=recipient&&recipient.id===directAgent;
  const counterpart=incoming?participants.find(bot=>bot.id!==recipient.id):recipient;
  const peers=counterpart?[counterpart]:participants;
  if(peers.length){
    button.append(el('span','',incoming?'收到来自':'已发消息给'));
    for(const [index,bot] of peers.entries()){
      if(index)button.append(el('span','','和'));
      const name=el('span','bot-dialogue-recipient');
      name.append(avatarFor(bot,'bot-dialogue-thumb'),el('span','',bot.name));
      button.append(name);
    }
    if(incoming)button.append(el('span','','的消息'));
    button.setAttribute('aria-label','查看与 '+peers.map(bot=>bot.name).join('、')+' 的 Bot 私聊记录');
  }else button.textContent=message.content||'查看 Bot 私聊记录';
  button.title='查看 Bot 私聊记录';
  button.onclick=()=>{
    const origin=new URL(location.href);
    origin.searchParams.set('message',message.id);
    history.replaceState(history.state,'',origin);
    connect(message.related_thread,{from:message.thread,fromMessage:message.id,returnToReceipt:true});
  };
  return button;
}
on('bot-dialogue',dialogue=>botDialogues.set(dialogue.id,dialogue));
function renderNavigation(){
  const container=$('project-groups');
  const oldAvatars=new Map([...document.querySelectorAll('nav [data-portrait-key]')].map(el=>[el.dataset.portraitKey,el]));
  function reuseAvatar(agent,cls){
    const key=cls+':'+agent.id;
    const signature=agent.appearance;
    const previous=oldAvatars.get(key);
    if(previous&&sidebarPortraitData.get(previous)===signature)return previous;
    const avatar=avatarFor(agent,cls,true);
    sidebarPortraitData.set(avatar,signature);avatar.dataset.portraitKey=key;return avatar;
  }
  const expanded=new Map([...container.querySelectorAll('details[data-id]')].map(d=>[d.dataset.id,d.open]));
  const pinned=$('pinned-rooms');
  pinned.replaceChildren();container.replaceChildren();
  const steward=directory.find(a=>a.id==='steward'),stewardThread=catalog.find(t=>t.project===steward?.project)?.id||threadId;
  if(steward&&isPinned(botKey(steward.id),true)){
    const button=privateButton(steward,stewardThread);button.className='pinned-button';
    button.replaceChildren(reuseAvatar(steward,'pinned-avatar'));pinned.append(button);
  }
  const workspaceThreads=catalog.filter(t=>t.project===workspaceProject);
  const featured=workspaceThreads.find((t,i)=>!roomPref(threadKey(t.id)).hidden&&isPinned(threadKey(t.id),i===0));
  if(featured){
    const button=threadButton(featured);button.className='pinned-button';
    button.setAttribute('aria-label',featured.name);
    button.replaceChildren(groupPortrait(featured),el('span','pinned-label',featured.name));
    button.onclick=()=>connect(featured.id);pinned.append(button);
  }
  function renderBotRow(a,from){
    const button=privateButton(a,from),copy=el('span','bot-row-copy'),title=el('span','bot-row-title',a.name);
    const dot=el('span','bot-dot');dot.dataset.liveBot=a.id;dot.dataset.state=botActivity(a.id);
    const preview=el('small','bot-preview-text');preview.dataset.preview=a.id;setPreviewText(preview,a);
    title.append(dot);copy.append(title,preview);
    button.replaceChildren(reuseAvatar(a,'initial'),copy);
    makeBotDraggable(button,a);
    return button;
  }
  const activeProjectIds=new Set(projects.map(p=>p.id));
  for(const p of projects){
    const threads=catalog.filter(t=>t.project===p.id);
    if(!threads.length)continue;
    const group=el('details','project-group');group.dataset.id=String(p.id);
    group.open=expanded.get(group.dataset.id)??p.id===workspaceProject;
    const members=directory.filter(a=>!a.unassigned&&a.project===p.id&&a.id!=='steward');
    const heading=directoryHeading(p.id,p.name,members.length);
    makeDropTarget(heading,p.id,'');
    group.append(heading);
    const chats=el('div','project-chats'),peers=el('div','bot-group');
    if(p.id===workspaceProject){chats.id='chat-list';peers.id='direct-list';}
    const visible=threads.filter(t=>!roomPref(threadKey(t.id)).hidden)
      .sort((a,b)=>Number(isPinned(threadKey(b.id),b===threads[0]))-Number(isPinned(threadKey(a.id),a===threads[0])));
    for(const t of visible)chats.append(threadButton(t));
    const roster=members.filter(a=>!roomPref(botKey(a.id)).hidden);
    const pinnedBots=roster.filter(a=>isPinned(botKey(a.id)));
    const otherBots=roster.filter(a=>!isPinned(botKey(a.id)));
    const named=sectionsFor(p.id);
    const folders=[...new Set([...named,...otherBots.map(a=>a.section||'').filter(Boolean),''])];
    const sections=folders.map(section=>[section,otherBots.filter(a=>(a.section||'')===section)]);
    if(pinnedBots.length)sections.unshift(['',pinnedBots,true]);
    for(const [section,bots,pinnedSection] of sections){
      let rows=peers;
      if(pinnedSection)peers.append(el('small','section-name','置顶'));
      if(!pinnedSection&&section){
        rows=el('details','bot-section');rows.dataset.id=JSON.stringify([p.id,section]);
        rows.open=expanded.get(rows.dataset.id)??true;
        const sectionHeading=directoryHeading(p.id,section,members.filter(a=>(a.section||'')===section).length,section);
        makeDropTarget(sectionHeading,p.id,section);
        rows.append(sectionHeading);
        peers.append(rows);
      }
      for(const a of bots)rows.append(renderBotRow(a,threads[0].id));
    }
    group.append(chats,peers);container.append(group);
  }
  // 独立于所有项目与分组的全局「未分组」Bot 栏（新建未选项目、删除项目或分组后的 Bot 均归入此处）
  const ungroupedBots=directory.filter(a=>a.id!=='steward'&&!roomPref(botKey(a.id)).hidden&&(a.unassigned||!activeProjectIds.has(a.project)));
  const pool=el('details','project-group ungrouped-pool');pool.dataset.id='__ungrouped__';
  pool.open=expanded.get('__ungrouped__')??true;
  const poolHeading=directoryHeading(null,'未分组',ungroupedBots.length);
  poolHeading.dataset.ungroupedPool='1';
  makeDropTarget(poolHeading,null,'',{unassigned:true});
  pool.append(poolHeading);
  const poolPeers=el('div','bot-group');
  for(const a of ungroupedBots)poolPeers.append(renderBotRow(a,threadId));
  pool.append(poolPeers);
  container.append(pool);
}
function renderSearch(){
  const query=$('search-query').value.trim().toLocaleLowerCase();
  const results=$('search-results');results.replaceChildren();
  function item(type,name,project,action){
    if(!(name+' '+project.name).toLocaleLowerCase().includes(query))return;
    const b=el('button','search-hit');b.append(el('strong','',name),el('small','',type+' · '+project.name));
    b.onclick=()=>{$('search').close();action();};results.append(b);
  }
  for(const p of projects){
    const threads=catalog.filter(t=>t.project===p.id);
    item('项目',p.name,p,()=>connect(threads[0].id));
    for(const t of threads)item('群聊',t.name,p,()=>connect(t.id));
    for(const a of directory.filter(a=>a.project===p.id))item('私聊',a.name,p,()=>privateButton(a,threads[0].id).click());
  }
  if(!results.childElementCount)results.append(el('p','','找不到相符的项目、群聊或成员。'));
}
function setNavigation(compact){
  if(chatWindow)return;
  document.body.classList.toggle('nav-compact',compact);
  const label=compact?'展开侧栏':'收起侧栏';
  $('toggle-nav').textContent='';$('toggle-nav').setAttribute('aria-label',label);$('toggle-nav').title=label+' (Ctrl + B)';
  $('toggle-nav').setAttribute('aria-expanded',String(!compact));
  localStorage.setItem('workbench-compact',String(compact));
}
{
  const saved=localStorage.getItem('workbench-compact');
  setNavigation(saved===null?matchMedia('(max-width:680px)').matches:saved==='true');
}
$('toggle-nav').onclick=()=>setNavigation(!document.body.classList.contains('nav-compact'));
{
  const root=document.documentElement;
  const navMin=parseFloat(getComputedStyle(root).getPropertyValue('--nav-min-width'))||112;
  const panels={
    left:{handle:$('resize-left'),css:'--resized-nav',key:'workbench-nav-width',min:navMin,max:530},
    right:{handle:$('resize-right'),css:'--resized-detail',key:'workbench-detail-width',min:256,max:620}
  };
  function syncWidths(changed){
    const left=panels.left,right=panels.right,room=innerWidth-305;
    const both=matchMedia('(min-width:801px)').matches&&!document.body.classList.contains('nav-compact')&&!!document.querySelector('main>aside:not([hidden])');
    const small=innerWidth<=1030;
    const limit=(value,min,max)=>Math.min(Math.max(value,min),Math.max(min,max));
    const minNav=innerWidth<=680?240:left.min;
    let nav=limit(left.preferred|| (small?302:309),minNav,Math.min(left.max,innerWidth-270));
    let detail=limit(right.preferred|| (small?280:333),right.min,Math.min(right.max,innerWidth-270));
    if(both){
      if(changed==='right'){
        nav=Math.min(nav,room-right.min);detail=Math.min(detail,room-nav);
      }else{
        detail=Math.min(detail,room-left.min);nav=Math.min(nav,room-detail);
      }
    }
    const avatarRail=nav<=left.min;
    root.toggleAttribute('data-avatar-rail',avatarRail);
    if(document.body.classList.contains('nav-compact')&&workbenchMenu.matches(':popover-open'))workbenchMenu.hidePopover();
    for(const [panel,width,maximum] of [[left,nav,both?room-detail:innerWidth-270],[right,detail,both?room-nav:innerWidth-270]]){
      if(panel.width!==width){
        panel.width=width;
        root.style.setProperty(panel.css,width+'px');
        panel.handle.setAttribute('aria-valuenow',width);
      }
      const maxWidth=Math.max(panel.min,Math.min(panel.max,maximum));
      if(panel.maxWidth!==maxWidth){
        panel.maxWidth=maxWidth;
        panel.handle.setAttribute('aria-valuemax',maxWidth);
      }
    }
  }
  for(const [side,panel] of Object.entries(panels)){
    const {handle,key,min,max}=panel;
    panel.preferred=Number(localStorage.getItem(key));
    handle.setAttribute('aria-valuemin',min);
    const sign=side==='left'?1:-1;
    const resize=width=>{panel.preferred=Math.min(max,Math.max(min,width));syncWidths(side);};
    const save=()=>{panel.preferred=panel.width;localStorage.setItem(key,String(panel.width));};
    let drag,frame=0;
    const widthAt=x=>drag.width+sign*(x-drag.x);
    function renderDrag(){
      frame=0;
      if(drag)resize(drag.target);
    }
    handle.onpointerdown=event=>{
      if(event.button!==0||document.body.classList.contains('resizing-panels'))return;
      event.preventDefault();handle.focus({preventScroll:true});handle.setPointerCapture(event.pointerId);
      drag={id:event.pointerId,x:event.clientX,width:panel.width,target:panel.width};
      handle.dataset.dragging='';document.body.classList.add('resizing-panels');
    };
    addEventListener('pointermove',event=>{
      if(drag?.id!==event.pointerId)return;
      if(event.pointerType==='mouse'&&!(event.buttons&1)){finish(event);return;}
      drag.target=widthAt(event.clientX);
      if(!frame)frame=requestAnimationFrame(renderDrag);
    },{passive:true});
    const finish=event=>{
      if(!drag||(event.type!=='blur'&&drag.id!==event.pointerId))return;
      if(event.type==='pointerup')drag.target=widthAt(event.clientX);
      if(frame)cancelAnimationFrame(frame);
      renderDrag();
      if(handle.hasPointerCapture(drag.id))handle.releasePointerCapture(drag.id);
      drag=null;delete handle.dataset.dragging;document.body.classList.remove('resizing-panels');save();
    };
    addEventListener('pointerup',finish);
    addEventListener('pointercancel',finish);
    addEventListener('blur',finish);
    handle.onkeydown=event=>{
      if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;
      event.preventDefault();resize(panel.width+sign*(event.key==='ArrowLeft'?-16:16));save();
    };
  }
  let navHidden=document.body.classList.contains('nav-compact');
  const layout=new MutationObserver(changes=>{
    const compact=document.body.classList.contains('nav-compact');
    if(navHidden===compact&&!changes.some(change=>change.attributeName==='hidden'))return;
    navHidden=compact;
    syncWidths();
  });
  layout.observe(document.body,{attributeFilter:['class']});
  for(const panel of document.querySelectorAll('main>aside'))layout.observe(panel,{attributeFilter:['hidden']});
  addEventListener('resize',()=>syncWidths());syncWidths();
}
document.addEventListener('keydown',e=>{
  if(e.isComposing||document.querySelector('dialog[open]')||!(e.ctrlKey||e.metaKey))return;
  if(!chatWindow&&e.key.toLowerCase()==='b'){e.preventDefault();$('toggle-nav').click();}
  if(e.key.toLowerCase()==='i'){e.preventDefault();$('input').focus();}
});
function showSearch(){
  if(document.querySelector('dialog[open]'))return;
  $('search-query').value='';renderSearch();$('search').showModal();$('search-query').focus();
}
$('search-open').onclick=showSearch;$('close-search').onclick=()=>$('search').close();
$('search-query').oninput=renderSearch;
$('search-query').onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)$('search-results').querySelector('button')?.click();};
document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();showSearch();}});
$('simulate-action').onclick=()=>{
  const recipients=directAgent?[agents.get(directAgent)]:[...agents.values()];
  $('request-agent').replaceChildren(...recipients.filter(Boolean).map(a=>new Option(a.name,a.id)));
  $('request-dialog').showModal();
};
$('cancel-request').onclick=()=>$('request-dialog').close();
$('request-form').onsubmit=async e=>{
  e.preventDefault();const a=agents.get($('request-agent').value),target=$('request-target').value.trim();
  if(!a||!target)return;
  const btn=e.submitter||e.currentTarget.querySelector('.save');btn.disabled=true;
  try{await change('/approvals','POST',{agentId:a.id,target});$('request-dialog').close();}
  catch(error){alert(error.message);}finally{btn.disabled=false;}
};
function on(name,fn){handlers.set(name,fn);}
function connect(id,{replace=false,message=0,from=0,fromMessage=0,returnToReceipt=false}={}){
  stopSpeaking();
  ++navigationVersion;focusMessage=message;openingChat=true;
  const key=threadKey(id);
  if(roomPref(key).unread)setRoomPref(key,{unread:false},false);
  const params=new URLSearchParams({thread:id});
  if(from)params.set('from',from);
  if(fromMessage)params.set('fromMessage',fromMessage);
  if(message)params.set('message',message);
  if(chatWindow){
    params.set('view','chat');
    if(popupProject)params.set('project',popupProject);
  }
  const url='/?'+params;
  if(replace||url!==location.pathname+location.search){
    history[replace?'replaceState':'pushState'](replace?history.state:returnToReceipt?{returnToReceipt:true}:null,'',url);
  }
  $('feed').inert=true;$('simulate-action').disabled=true;
  timeline.clear();
  $('mentions').classList.remove('suggest');
  if(matchMedia('(max-width:680px)').matches && stream)setNavigation(true);
  if(stream){stream.close();drafts.set(threadId,getInputText());}
  chatMedia.clearPreviews();
  connected=false;enable();$('connection').textContent='连接中';
  threadId=id;setInputText(drafts.get(id)||'');
  renderSelectedMentions();
  lastWaitingKey='';if($('waiting-avatars')){$('waiting-avatars').hidden=true;$('waiting-avatars').replaceChildren();}
  sessionStorage.setItem('workbench-thread',id);
  const source=new EventSource('/events?key='+encodeURIComponent(token)+'&thread='+id);
  stream=source;
  for(const [name,fn] of handlers)source.addEventListener(name,e=>{
    if(source===stream&&(!versionMismatch||name==='snapshot'))fn(JSON.parse(e.data));
  });
  source.onerror=()=>{if(source!==stream)return;connected=false;enable();$('connection').textContent='连接中断，正在重试…';};
}
function choices(select,list,id){
  select.replaceChildren(...list.map(item=>new Option(item.name,String(item.id),false,item.id===id)));
}
$('projects').onchange=e=>{const t=catalog.find(t=>t.project===Number(e.target.value));if(t)connect(t.id);};
$('threads').onchange=e=>connect(Number(e.target.value));
const integrations=installIntegrations(change,{cliNames,modelId,fetchCliCatalog});
installTaskCenter({change,openMessage:(id,message)=>connect(id,{message})});
let taskReminderTimer;
on('task-reminder',notice=>{
  const reminder=$('task-reminder');
  reminder.textContent=notice.content;
  reminder.hidden=false;
  reminder.onclick=()=>{
    reminder.hidden=true;
    if(threadId===notice.thread){focusMessage=notice.id;focusCard();}
    else connect(notice.thread,{message:notice.id});
  };
  clearTimeout(taskReminderTimer);
  taskReminderTimer=setTimeout(()=>{reminder.hidden=true;},15_000);
});
installDurability({change,groupThread:()=>directAgent?catalog.find(t=>t.project===workspaceProject)?.id:threadId});
installProjectWork({
  change,thread:()=>directAgent==='steward'?catalog.find(t=>t.project===workspaceProject)?.id||threadId:threadId,
  groupThread:()=>directAgent?catalog.find(t=>t.project===workspaceProject)?.id:threadId,
  project:()=>projects.find(p=>p.id===workspaceProject),member:id=>directory.find(bot=>bot.id===id)?.name||id,
  openMessage:(id,message)=>connect(id,{message})
});
on('connection-auth',integrations.authResult);
const modelOptions=()=>Object.keys(modelCatalog).map(id=>new Option(backendName(id),id));
const panels=installBotPanels({
  change,currentThread:()=>threadId,avatarFor,botActivity,activityLabels,backendName,modelLabel,effortLabel,modelOptions,
  openModel:(bot,kind,from)=>openEditor(bot,true,kind==='cli'?'cli':'backend',from),
  openPrivate,getProjects:()=>projects,getSections:sectionsFor
});
function openCreator(project=null){
  if(!connected)return;
  panels.openCreate(project?(groupThreadFor(project)||threadId):threadId,project);
}
$('add-bot').onclick=event=>{
  const target=event.currentTarget;
  showContextMenu(menu,createRoomItems(workspaceProject,{global:true}),event,target,error=>{$('hint').textContent=error.message;});
};
const settings=$('settings'),settingsTabs=[...settings.querySelectorAll('[role=tab]')];
const vault=installVault(change);
settings.addEventListener('close',vault.hide);
let sendKey=localStorage.getItem('workbench-send-key')==='ctrl-enter'?'ctrl-enter':'enter';
const composerHint=()=>archived?'成员已移除，仅供查阅':sendKey==='ctrl-enter'?'Ctrl + Enter 发送 · Enter 换行':'Enter 发送 · Shift + Enter 换行';
function selectSettingsTab(selected){
  for(const tab of settingsTabs){
    const active=tab===selected;
    tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;
    $(tab.getAttribute('aria-controls')).hidden=!active;
  }
  selected.focus({preventScroll:true});
  selected.scrollIntoView({block:'nearest',inline:'nearest'});
  if(selected.id==='settings-tab-computer')void integrations.detectLocalClis();
  if(selected.id==='settings-tab-vault')vault.show();
  if(selected.id==='settings-tab-usage')void showModelUsage();
  else vault.hide();
}
for(const tab of settingsTabs)tab.onclick=()=>selectSettingsTab(tab);
settings.querySelector('.settings-tabs').onkeydown=event=>{
  const index=settingsTabs.indexOf(event.target);
  if(index<0)return;
  const directions={ArrowDown:1,ArrowRight:1,ArrowUp:-1,ArrowLeft:-1};
  const offset=directions[event.key];
  const next=event.key==='Home'?0:event.key==='End'?settingsTabs.length-1:offset?(index+offset+settingsTabs.length)%settingsTabs.length:-1;
  if(next>=0){event.preventDefault();selectSettingsTab(settingsTabs[next]);}
};
$('settings-open').onclick=()=>{settings.showModal();selectSettingsTab(settingsTabs[0]);};
$('settings-close').onclick=()=>settings.close();
$('settings-inbox').onclick=()=>{settings.close();$('inbox-open').click();};
const openPeerPreferences=installPeerPreferences({change,getThread:()=>threadId});
$('settings-peer-preferences').onclick=()=>{settings.close();openPeerPreferences();};
const executionModeInput=$('settings-execution-mode');
const executionModeHint=$('settings-execution-hint');
const executionModeHelp={
  ask:'普通项目操作直接执行。访问工作区以外的文件、使用网络、桌面或外部应用等操作逐次由你确认。',
  tiered:'普通操作直接执行，次高级由大总管审核，最高级由你确认。大总管执行自己的任务时直接调用工具。',
  full:'关闭工作台与 CLI 沙箱；不限制项目目录、命令风险、内网访问和单轮工具次数。Bot 使用当前系统账户的文件、环境变量与网络权限，操作直接执行。'
};
let savedExecutionMode='tiered';
executionModeInput.value=savedExecutionMode;
executionModeHint.textContent=executionModeHelp[savedExecutionMode];
executionModeInput.onchange=async()=>{
  const mode=executionModeInput.value;
  executionModeInput.disabled=true;
  try{
    await change('/settings/execution-mode','PUT',{mode});
    savedExecutionMode=mode;
    executionModeHint.textContent=executionModeHelp[mode];
  }catch(error){
    executionModeInput.value=savedExecutionMode;
    executionModeHint.textContent=error.message;
  }finally{executionModeInput.disabled=false;}
};
const spellcheck=$('settings-spellcheck');
spellcheck.checked=$('input').spellcheck=localStorage.getItem('workbench-spellcheck')!=='off';
spellcheck.onchange=()=>{
  $('input').spellcheck=spellcheck.checked;
  localStorage.setItem('workbench-spellcheck',spellcheck.checked?'on':'off');
};
$('settings-send-key').value=sendKey;
$('settings-send-key').onchange=event=>{
  sendKey=event.target.value;
  localStorage.setItem('workbench-send-key',sendKey);
  $('hint').textContent=composerHint();
};
on('snapshot',s=>{
  versionMismatch=Boolean(s.frontendVersion&&s.frontendVersion!==frontendVersion);
  refreshVersion.hidden=!versionMismatch;
  if(versionMismatch){
    connected=false;enable();$('connection').textContent='工作台已更新，请刷新界面。';
    return;
  }
  if(Object.hasOwn(executionModeHelp,s.executionMode)){
    savedExecutionMode=s.executionMode;
    if(!executionModeInput.disabled){
      executionModeInput.value=savedExecutionMode;
      executionModeHint.textContent=executionModeHelp[savedExecutionMode];
    }
  }
  if(!s.thread.direct_agent&&(!s.projects.some(p=>p.id===s.project.id)||!s.threads.some(t=>t.id===s.thread.id))){
    if(s.threads[0]&&s.threads[0].id!==s.thread.id){connect(s.threads[0].id,{replace:true});return;}
  }
  if(directAgent!==s.thread.direct_agent)cliPicker.close();
  const botDialogue=Boolean(s.thread.bot_peer_a);
  directAgent=s.thread.direct_agent;privateView=!!directAgent;
  document.body.classList.toggle('bot-dialogue',botDialogue);
  $('bot-dialogue-footer').hidden=!botDialogue;
  document.body.classList.toggle('private-view',privateView);
  $('feed').inert=false;archived=false;
  setInputDisabled(false);setInputPlaceholder('输入消息，或用 @ 指派任务…');
  $('input').setAttribute('aria-label','群组消息');$('quick-model').hidden=true;
  $('hint').textContent=composerHint();
  emptyState.querySelector('h2').textContent='想和谁开始工作？';
  emptyState.querySelector('p').textContent='用 @ 提及群组成员，指派第一个任务。';
  modelCatalog=s.modelCatalog;catalog=s.threads;currentProject=s.project.id;
  integrations.update(s.connections||[],s.providers||[],s.oauthApps||[],s.allBots||s.agents||[]);
  if(directAgent!=='steward'){workspaceProject=currentProject;sessionStorage.setItem('workspace-project',workspaceProject);}
  choices($('projects'),s.projects,currentProject);choices($('threads'),s.threads.filter(t=>t.project===currentProject),s.thread.id);
  receiveActivity(s.activity);directory=s.directory;projects=s.projects;projectSections=s.sections||[];groupMembersList=s.groupMembers||[];allBots=s.allBots||s.agents||[];
  $('settings-runtime').textContent=s.stewardLive?'大总管 · '+backendName(s.stewardBackend):'本地模拟';
  $('settings-subscription-source').textContent=cliNames[s.stewardBackend]?'使用本地 '+cliNames[s.stewardBackend]+' 登录':'尚未接入';
  $('settings-project-folder').textContent=projects.find(p=>p.id===workspaceProject)?.folder||s.project.folder;
  botDialogues.clear();
  for(const dialogue of s.botDialogues||[])botDialogues.set(dialogue.id,dialogue);
  if($('search').open)renderSearch();
  document.querySelector('h1').textContent=s.thread.name;$('context').textContent=s.project.name+(s.stewardLive&&s.agents.some(a=>a.id==='steward')?' · 群聊':' · 本地模拟');document.title=s.project.name+' · 群组工作台';connected=true;enable();$('connection').textContent='● 已连接';former.clear();for(const a of s.former||[])former.set(a.id,a);agents.clear();busy.clear();cards.clear();
  for(const a of s.agents)agents.set(a.id,a);for(const id of s.busy)busy.add(id);
  renderInbox(s.inbox||[]);
  if(!chatWindow){renderNavigation();panels.update(agents.get(directAgent),threadId);}
  $('simulate-action').disabled=directAgent?!agents.has(directAgent):!agents.size;
  const hero=emptyState.querySelector('.emblem'),portrait=$('peer-avatar'),activity=$('peer-activity');
  hero.replaceChildren();portrait.replaceChildren();activity.hidden=true;delete activity.dataset.liveBot;
  if(botDialogue){
    const peerIds=[s.thread.bot_peer_a,s.thread.bot_peer_b];
    const label=el('div','bot-dialogue-participants');
    for(const [index,id] of peerIds.entries()){
      if(index)label.append(el('span','bot-dialogue-direction','↔'));
      const peer=agents.get(id)||former.get(id)||{id,name:id,color:'#758099'};
      const item=el('span','bot-dialogue-participant');
      item.append(avatarFor(peer,'bot-dialogue-avatar'),el('span','',peer.name));
      label.append(item);
    }
    portrait.append(label);
    document.title=s.thread.name+' · Bot 私聊';
    $('context').textContent=s.project.name+' · Bot 私聊记录';
    archived=true;setInputDisabled(true);enable();
    $('bot-panel').hidden=true;$('member-panel').hidden=true;
    $('close-bot-dialogue').onclick=()=>{
      if(history.state?.returnToReceipt){history.back();return;}
      const params=new URLSearchParams(location.search);
      const from=Number(params.get('from'));
      const target=from||catalog.find(t=>t.project===currentProject)?.id||catalog[0]?.id;
      if(target&&target!==threadId)connect(target,{message:from?Number(params.get('fromMessage'))||0:0});
    };
  }else if(privateView){
    const id=s.thread.direct_agent,peer=agents.get(id),name=peer?.name||former.get(id)?.name||s.thread.name;
    const provider=peer&&s.providers?.find(item=>item.id===peer.backend);
    const cliName=cliNames[peer?.backend];
    const live=cliName||provider;
    const runtime=provider?provider.name+' '+provider.type.toUpperCase():cliName||backendName(peer?.backend);
    archived=!peer;enable();
    const quick=$('quick-model');quick.hidden=!peer;
    if(peer){
      activity.hidden=false;
      portrait.append(portraitControl(peer,'bot-portrait'));
      activity.dataset.liveBot=peer.id;activity.textContent=activityLabels[botActivity(peer.id)];
      quick.textContent=runtime+' · '+modelLabel(provider&&peer.model==='預設模型'?provider.model:peer.model,peer.backend)+' · '+effortLabel(peer.effort);
      quick.onclick=()=>cliPicker.open(peer,threadId);
    }
    const title=document.querySelector('h1');
    title.textContent=name;
    document.title=name+' · 私聊 · '+s.project.name;
    $('context').textContent=s.project.name+' · 私聊 · '+(live?runtime:'本地模拟');
    setInputPlaceholder(archived?'成员已移除，仅供查阅':chatWindow?'给'+name+'发消息…':'传消息给'+name+'…');
    $('input').setAttribute('aria-label','私聊消息');setInputDisabled(archived);
    emptyState.querySelector('h2').textContent='与'+name+'对话';
    emptyState.querySelector('p').textContent=peer?.id==='steward'?'可直接请我建立项目、群聊、Bot 分组或待办。':'在下方传消息给'+name+'。';
    $('hint').textContent=composerHint();
  }else{
    const avatar=groupPortrait(s.thread);
    if(chatWindow){
      avatar.setAttribute('aria-hidden','true');portrait.append(avatar);
      document.title=s.thread.name+' · 群聊 · '+s.project.name;
    }else{
      const open=el('button','avatar-header-button');open.type='button';open.setAttribute('aria-label','群聊成员');
      open.dataset.roomThread=s.thread.id;
      open.append(avatar);open.onclick=()=>$('manage').click();portrait.append(open);
    }
  }
  members();updateBotActivity();chatMedia.clearPreviews();chatMedia.refresh();
  $('feed').replaceChildren(emptyState);emptyState.hidden=false;timeline.clear();
  replyTurns.clear();lastModelReply.clear();standaloneTools=null;
  s.messages.forEach(add);renderComposerQuote();syncWaitingAvatars();bottom();if(focusMessage)focusCard();
  if(openingChat){
    openingChat=false;
    readPrivateOutcome();
  }
});
const emptyState=$('empty');

on('decision',m=>{
  const c=cards.get(m.id);if(!c)return;
  const follow=scrollNear();
  if(m.approval_tool)placeTool(c,m);else renderApproval(c.body,m);
  if(follow)bottom();else timeline.refresh();
});
on('turn',messages=>{for(const m of messages){add(m);if(m.status==='running')busy.add(m.sender);}members();syncWaitingAvatars();bottom();});
on('reply-start',({id,agent,started})=>{
  const entry=cards.get(id);if(!entry)return;
  entry.queueNote?.remove();
  entry.running=true;
  busy.add(agent);
  renderTaskTiming(entry,{started},'running');
  members();
});
on('attachments',({id,thread,files})=>{
  const entry=cards.get(id);
  if(entry){
    if(entry.waiting){entry.waiting=false;entry.card.hidden=false;syncWaitingAvatars();}
    chatMedia.render(entry.card,files,thread,{autoPreview:entry.reply});timeline.refresh();
  }
});
on('chunk',({id,text})=>{const c=cards.get(id);if(!c)return;const follow=scrollNear();
  if(c.waiting){c.waiting=false;c.card.hidden=false;syncWaitingAvatars();}
  c.text+=text;c.body.textContent=c.text;c.body.hidden=false;if(follow)bottom();else timeline.refresh();});
on('finish',({id,agent,error,status,timing,queued})=>{const c=cards.get(id);if(!c)return;const follow=scrollNear();
  c.queueNote?.remove();
  c.body.textContent=c.text;c.body.hidden=!c.text;c.error.textContent=error;c.running=false;
  if(c.waiting){c.waiting=false;c.card.hidden=!(c.text||error||timing||c.card.querySelector('.tool-results,.chat-attachments'));}
  renderTaskTiming(c,timing,status);
  showReplyActions(c);if(!queued)busy.delete(agent);members();syncWaitingAvatars();if(follow)bottom();else timeline.refresh();});
let editing=null,editingFrom=null,editingField='';
const fields=$('agent-form').elements;
async function fetchCliCatalog(backend,refresh=false){
  const url=new URL('/cli-catalog',location.origin);
  url.searchParams.set('backend',backend);
  if(refresh)url.searchParams.set('refresh','1');
  const data=await (await change(url,'GET')).json();
  if(data.models.length)liveCatalogs.set(backend,data);
  return data;
}
const cliPicker=installCliModelPicker({
  anchor:$('quick-model'),fetchCatalog:fetchCliCatalog,effortLabel,backendName,modelId,
  save:(bot,values,thread)=>change('/agents/'+bot.id,'PUT',values,thread),
  settings:(bot,thread)=>openEditor(bot,true,'backend',thread)
});
async function showModelUsage(){
  const api=$('settings-api-usage'),cli=$('settings-cli-usage');
  try{
    const data=await (await change('/model-usage','GET')).json();
    for(const [area,modes] of [[api,['custom-api']],[cli,['codex-cli','antigravity-cli']]]){
      const rows=data.filter(item=>modes.includes(item.mode));
      area.replaceChildren(...rows.map(item=>{
        const line=document.createElement('div'),name=document.createElement('span'),details=document.createElement('span');
        line.className='settings-row';details.className='settings-value';
        const nameOfModel=modelLabel(item.model||'預設模型',item.backend);
        name.textContent=cliNames[item.backend]?cliNames[item.backend]+' · '+nameOfModel:nameOfModel;
        const usage=item.reported?'实报输入 '+item.input.toLocaleString()+' · 输出 '+item.output.toLocaleString()+
          ' · '+item.reported+'/'+item.runs+' 次有用量数据':'供应商尚未返回 Token 用量';
        details.append(usage,document.createElement('br'),inputCacheLabel(item));
        for(const sample of item.cache_by_scenario||[]){
          if(sample.cache_reports)details.append(document.createElement('br'),
            (cacheScenarioLabels[sample.scenario]||sample.scenario)+' · '+inputCacheLabel(sample));
        }
        line.append(name,details);return line;
      }));
    }
    if(!api.hasChildNodes())api.textContent='尚无 API 运行记录';
    api.append(Object.assign(document.createElement('p'),{textContent:'实际费用请查服务商账单。'}));
  }catch(error){api.textContent=error.message;}
}
async function change(url,method,body,from=threadId,{signal,binary=false}={}){
  if(versionMismatch&&method!=='GET')throw Error('工作台已更新，请先刷新界面。');
  const endpoint=new URL(url,location.origin);
  endpoint.searchParams.set('thread',from);
  const res=await fetch(endpoint,{method,signal,headers:{'Content-Type':binary?'application/octet-stream':'application/json',
    Authorization:'Bearer '+token},body:binary?body:body?JSON.stringify(body):undefined});
  if(!res.ok)throw Error(await res.text()||'操作失败。');return res;
}
const custom='__custom__';
let modelRequest=0;
function renderEfforts(backend,model,value='預設'){
  const live=liveCatalogs.get(backend);
  const target=live?.models.find(item=>item.id===modelId({backend,model}));
  const values=live?['預設',...(target?.efforts||[])]:['預設'];
  if(!values.includes(value)&&value!=='預設'&&!target)values.push(value);
  fields.namedItem('effort').replaceChildren(...values.map(e=>new Option(effortLabel(e),e)));
  fields.namedItem('effort').value=values.includes(value)?value:values[0];
}
function selectModel(){
  const isCustom=$('model-choice').value===custom;
  $('custom-model').hidden=!isCustom;
  fields.namedItem('model').required=isCustom;
}
function renderModelChoices(backend,model,effort){
  const live=liveCatalogs.get(backend);
  const models=backend.startsWith('provider-')?(modelCatalog[backend]?.models||['預設模型']):
    ['預設模型',...(live?.models.map(item=>item.id)||[])];
  const canonical=modelId({backend,model});
  const current=models.includes(canonical)?canonical:custom;
  $('model-choice').replaceChildren(...models.map(name=>new Option(modelLabel(name,backend),name)),new Option('自定义模型…',custom));
  $('model-choice').value=current;
  fields.namedItem('model').value=current===custom?model:'';
  renderEfforts(backend,model,effort);selectModel();
}
function loadModels(backend,model='預設模型',effort='預設'){
  const request=++modelRequest;
  renderModelChoices(backend,model,effort);
  void fetchCliCatalog(backend).then(()=>{
    if(request===modelRequest&&$('editor').open&&fields.namedItem('backend').value===backend)renderModelChoices(backend,model,effort);
  }).catch(()=>{});
}
fields.namedItem('backend').onchange=e=>loadModels(e.target.value);
$('model-choice').onchange=()=>{modelRequest++;selectModel();renderEfforts(fields.namedItem('backend').value,$('model-choice').value);};
fields.namedItem('model').oninput=()=>{modelRequest++;};
fields.namedItem('effort').onchange=()=>{modelRequest++;};
function openEditor(a,modelOnly=false,field='',from=threadId){
  editingField=field;editingFrom=from;
  $('editor').querySelector('.save').disabled=false;
  $('editor').dataset.field=field;
  $('editor').querySelector('details').open=false;
  $('editor').classList.toggle('model-only',modelOnly);
  editing=a?.id||null;
  $('edit-title').textContent=a?'编辑成员':'新增成员';$('form-error').textContent='';
  fields.namedItem('backend').replaceChildren(...modelOptions());
  for(const [key,val] of Object.entries({name:a?.name||'',role:a?.role||'',directory:a?.folder.split(/[\\/]/).pop()||'',backend:a?.backend||'claude',model:a?.model||'預設模型'}))fields.namedItem(key).value=val;
  loadModels(a?.backend||'claude',a?.model,a?.effort);
  const titles={name:'重新命名',role:'角色描述',backend:'模型与推理强度',cli:'CLI'};
  if(field)$('edit-title').textContent=titles[field]+' · '+a.name;
  $('editor').showModal();fields.namedItem(field==='cli'?'backend':field||(modelOnly?'backend':'name')).focus();
}
const ctxWinInput=$('settings-context-window');
if(ctxWinInput){
  change('/settings/general','GET').then(r=>r.json()).then(d=>{if(d?.default_context_window)ctxWinInput.value=String(d.default_context_window);}).catch(()=>{});
  ctxWinInput.onchange=async()=>{
    try{
      const val=Math.max(5,Math.min(200,Number(ctxWinInput.value)||30));
      ctxWinInput.value=String(val);
      await change('/settings/general','PUT',{default_context_window:val});
      if(threadId)await change('/threads/'+threadId+'/context-window','PUT',{window_size:val},threadId);
    }catch(e){$('hint').textContent=e.message;}
  };
}
$('manage').onclick=()=>{
  panels.hide();const aside=$('member-panel');aside.hidden=!aside.hidden;
  $('manage').setAttribute('aria-expanded',String(!aside.hidden));
};
$('configure').onclick=()=>$('manager').showModal();$('close-manager').onclick=()=>$('manager').close();
$('new-agent').onclick=()=>{$('manager').close();openCreator();};$('cancel-edit').onclick=()=>$('editor').close();
$('agent-form').onsubmit=async e=>{
  e.preventDefault();const button=e.currentTarget.querySelector('.save');button.disabled=true;
  const payload=Object.fromEntries(new FormData(e.currentTarget));
  if($('model-choice').value!==custom)payload.model=$('model-choice').value;
  const subsets={name:['name'],role:['role'],backend:['backend','model','effort'],cli:['backend','model','effort']};
  const keys=subsets[editingField];
  const changes=keys?Object.fromEntries(keys.map(k=>[k,payload[k]])):payload;
  try{await change(editing?'/agents/'+editing:'/agents',editing?'PUT':'POST',changes,editingFrom);$('editor').close();}
  catch(err){$('form-error').textContent=err.message;}finally{button.disabled=false;}
};
for(const id of ['stop-thread','stop-all'])$(id).onclick=async()=>{try{await change('/stop','POST',{all:id==='stop-all'});}catch(e){$('hint').textContent=e.message;}};
const form=document.querySelector('.chat form');
const openMemory=installMemoryPanel({change,scope:()=>({thread:threadId,project:directAgent==='steward'?workspaceProject:currentProject})});
const chatMedia=installChatMedia({composer:form.querySelector('.compose'),input:$('input'),current:()=>threadId,token,
  notify:message=>{$('hint').textContent=message;},openMemory});
form.onsubmit=async e=>{
  e.preventDefault();const input=$('input'),rawInput=getInputText(),sentThread=threadId,files=[...chatMedia.items(sentThread)];
  const selected=privateView?[]:[...getSelectedMentions(sentThread)];
  const mentionPrefix=selected.map(item=>'@'+item.name).filter(tag=>!rawInput.includes(tag)).join(' ');
  const content=[mentionPrefix,rawInput.trim()].filter(Boolean).join(' ');
  if((!rawInput.trim()&&!files.length)||send.disabled)return;
  $('mentions').classList.remove('suggest');
  posting=true;enable();
  const quote=quotesByThread.get(sentThread),replyTo=quote?.id;
  const before=draftRequests.get(sentThread);
  const draft=before?.content===content&&before.replyTo===replyTo&&before.files?.length===files.length&&before.files.every((item,index)=>item===files[index])
    ?before:{content,files,replyTo,id:crypto.randomUUID()};
  draftRequests.set(sentThread,draft);
  try{
    const visual=directAgent?agents.get(directAgent)?.backend==='codex':[...agents.values()].some(bot=>bot.backend==='codex'&&(content.includes('@'+bot.name)||content.includes('@所有人')));
    if(mediaIntent(content)?.kind==='slideshow'&&!draft.slideshow)draft.slideshow=await chatMedia.slideshow(sentThread,files);
    const attachments=await chatMedia.upload(sentThread,files,visual);
    const res=await fetch('/messages?thread='+sentThread,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({content,workspaceProject,attachments,requestId:draft.id,slideshow:draft.slideshow,replyTo,zone:Intl.DateTimeFormat().resolvedOptions().timeZone})});
    if(!res.ok)throw new Error(await res.text());
    chatMedia.sent(sentThread,files);draftRequests.delete(sentThread);
    if(quotesByThread.get(sentThread)===quote){quotesByThread.delete(sentThread);if(threadId===sentThread)renderComposerQuote();}
    if(threadId===sentThread&&getInputText()===rawInput){
      setInputText('');
      selectedMentionsByThread.set(sentThread,[]);
      renderSelectedMentions();
      $('mentions').classList.remove('suggest');
    }
    if(drafts.get(sentThread)===rawInput)drafts.delete(sentThread);$('hint').textContent=composerHint();
  }
  catch(e){$('hint').textContent=e.message;}
  finally{posting=false;enable();input.focus();}
};
function updateMentionSuggestions(){
  syncInputEmptyState();
  saveInputSelection();
  const partial=privateView?null:getPartialMentionAtCaret();
  const needle=partial?partial.query.toLowerCase():'';
  for(const b of $('mentions').children){
    const nameMatch=(b.dataset.mentionName||'').toLowerCase().includes(needle);
    const aliasMatch=(b.dataset.mentionAlias||'').toLowerCase().includes(needle);
    b.hidden=!!partial&&!nameMatch&&!aliasMatch;
  }
  $('mentions').classList.toggle('suggest',!privateView&&!!partial);
}
$('input').addEventListener('input',updateMentionSuggestions);
$('input').addEventListener('keyup',saveInputSelection);
$('input').addEventListener('mouseup',saveInputSelection);
$('input').addEventListener('focus',saveInputSelection);
$('input').addEventListener('paste',e=>{
  if(e.clipboardData?.files?.length)return;
  const text=e.clipboardData?.getData('text/plain');
  if(typeof text==='string'){
    e.preventDefault();
    insertPlainTextAtCaret(text);
  }
});
$('mention-open').onmousedown=e=>e.preventDefault();
$('mention-open').onclick=()=>{
  const input=$('input');
  if(input.disabled)return;
  input.focus();
  if(!getPartialMentionAtCaret()){
    const r=getActiveInputRange();
    let needSpace=false;
    if(r.startContainer.nodeType===3&&r.startOffset>0){
      const prevChar=r.startContainer.data[r.startOffset-1];
      needSpace=/[A-Za-z0-9._-]/.test(prevChar);
    }
    insertPlainTextAtCaret((needSpace?' ':'')+'@');
  }else{
    updateMentionSuggestions();
  }
  input.focus();
};
$('input').onkeydown=e=>{
  if(e.key==='Escape'&&$('mentions').classList.contains('suggest')){
    e.preventDefault();
    $('mentions').classList.remove('suggest');
    return;
  }
  if(e.key==='Backspace'&&!e.isComposing&&!privateView){
    const list=getSelectedMentions();
    if(isCaretAtStartOfInput()&&list.length){
      e.preventDefault();
      list.pop();
      renderSelectedMentions();
      return;
    }
  }
  if(e.isComposing||e.key!=='Enter'||e.shiftKey||e.altKey||(sendKey==='ctrl-enter'&&!e.ctrlKey))return;
  e.preventDefault();form.requestSubmit();
};
window.addEventListener('popstate',()=>{
  const params=new URLSearchParams(location.search);
  const id=Number(params.get('thread'))||1;
  connect(id,{replace:true,message:Number(params.get('message'))||0,from:Number(params.get('from'))||0,fromMessage:Number(params.get('fromMessage'))||0});
});
if(recipient)openPrivate(recipient,Number(query.get('from'))||1);
else connect(Number(query.get('thread'))||privateThread||threadId,{replace:true,message:focusMessage,from:Number(query.get('from'))||0,fromMessage:Number(query.get('fromMessage'))||0});

