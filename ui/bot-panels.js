import {makeLivingAvatar,animateWake} from './living-avatar.js';
import {avatarAppearance,avatarCharacters,avatarLevels} from './avatar-registry.mjs';

const $=id=>document.getElementById(id);
const node=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const button=(label,className,fn)=>{
  const b=node('button',className);b.type='button';b.title=label;b.setAttribute('aria-label',label);b.onclick=fn;return b;
};

function enableAvatarDrag(strip){
  let gesture=null,suppressClick=false,frame=0,nextScroll=0;
  const render=()=>{frame=0;strip.scrollLeft=nextScroll;};
  function stop(){
    if(!gesture)return;
    const {events,pointer}=gesture;
    gesture=null;events.abort();
    if(frame){cancelAnimationFrame(frame);render();}
    if(strip.hasPointerCapture(pointer))strip.releasePointerCapture(pointer);
    strip.classList.remove('dragging');
  }
  strip.addEventListener('pointerdown',event=>{
    if(gesture)return;
    suppressClick=false;
    if(event.pointerType!=='mouse'||event.button!==0)return;
    const startX=event.clientX,startScroll=strip.scrollLeft,pointer=event.pointerId;
    const events=new AbortController(),options={signal:events.signal};
    gesture={events,pointer};
    addEventListener('pointermove',move=>{
      if(move.pointerId!==pointer)return;
      if(!(move.buttons&1)){stop();return;}
      const offset=move.clientX-startX;
      if(!suppressClick){
        if(Math.abs(offset)<6)return;
        suppressClick=true;
        strip.setPointerCapture(pointer);
        strip.classList.add('dragging');
      }
      nextScroll=startScroll-offset;
      if(!frame)frame=requestAnimationFrame(render);
    },{...options,passive:true});
    const end=event=>{if(event.pointerId===pointer)stop();};
    addEventListener('pointerup',end,options);
    addEventListener('pointercancel',end,options);
    addEventListener('blur',stop,options);
  });
  strip.addEventListener('click',event=>{
    if(!suppressClick||event.detail===0)return;
    suppressClick=false;event.preventDefault();event.stopImmediatePropagation();
  },true);
  return stop;
}

function prepareAvatarStrip(strip,selected){
  const loadImages=new IntersectionObserver(entries=>{
    for(const {isIntersecting,target} of entries){
      if(!isIntersecting)continue;
      const sprite=target.querySelector('.aw-sprite');
      sprite.src=sprite.dataset.src;
      delete sprite.dataset.src;
      loadImages.unobserve(target);
    }
  },{root:strip,rootMargin:'0px 156px'});
  const animateVisible=new IntersectionObserver(entries=>{
    for(const {isIntersecting,target} of entries)target.classList.toggle('is-visible',isIntersecting);
  },{root:strip});
  for(const choice of strip.children){
    loadImages.observe(choice);animateVisible.observe(choice);
  }
  const center=requestAnimationFrame(()=>{
    if(selected&&strip.clientWidth)strip.scrollLeft=selected.offsetLeft-(strip.clientWidth-selected.offsetWidth)/2;
  });
  const stopDrag=enableAvatarDrag(strip);
  return ()=>{
    loadImages.disconnect();animateVisible.disconnect();cancelAnimationFrame(center);stopDrag();
  };
}

function buildDesigner(container,agent={},mode='levels'){
  const look=avatarAppearance(agent);
  const stage=node('div','avatar-preview'),levels=node('div','avatar-levels');
  stage.setAttribute('role','img');
  levels.setAttribute('role','group');levels.setAttribute('aria-label','头像等级');
  function figure(code,level,state,deferImage=false){
    return makeLivingAvatar({id:agent.id,appearance:{code,level}},{state,animated:true,deferImage});
  }
  function updatePreview(evolving=false){
    const avatar=figure(look.code,look.level,'streaming');
    if(evolving)avatar.classList.add('avatar-evolving');
    stage.replaceChildren(avatar);stage.setAttribute('aria-label','工作中预览 · LV'+look.level);
    for(const choice of levels.children)choice.setAttribute('aria-pressed',String(Number(choice.dataset.level)===look.level));
  }
  let disposeStrip;
  container.replaceChildren(stage);
  if(mode!=='levels'){
    const strip=node('div','avatar-strip');
    strip.setAttribute('role','group');strip.setAttribute('aria-label','头像角色');
    let selected;
    for(const character of avatarCharacters){
      const choice=button(character.name,'avatar-choice',()=>{
        if(look.code===character.code)return;
        selected?.setAttribute('aria-pressed','false');selected=choice;choice.setAttribute('aria-pressed','true');
        look.code=character.code;
        updatePreview();
      });
      choice.dataset.avatarCode=character.code;
      const current=character.code===look.code;
      choice.setAttribute('aria-pressed',String(current));
      if(current)selected=choice;
      choice.append(figure(character.code,1,'standby',true));strip.append(choice);
    }
    container.append(strip);disposeStrip=prepareAvatarStrip(strip,selected);
  }
  if(mode!=='character'){
    for(const level of avatarLevels){
      const label='LV'+level;
      const choice=button(label,'avatar-choice',()=>{
        if(look.level===level)return;
        look.level=level;updatePreview(true);
      });
      choice.dataset.level=level;choice.textContent=label;levels.append(choice);
    }
    container.append(levels);
  }
  updatePreview();
  return {read:()=>({appearance:{...look}}),dispose:()=>disposeStrip?.()};
}

export function installBotPanels({change,currentThread,avatarFor,botActivity,activityLabels,backendName,modelLabel,effortLabel,modelOptions,openModel,openPrivate,getProjects=()=>[],getSections=()=>[]}){
  const panel=$('bot-panel'),dialog=$('appearance-dialog'),create=$('create-bot'),skills=$('skills-dialog');
  let agent=null,previousFrom,requestId=0,editVersion=0,descriptionBusy=false;
  let appearanceSession=null,saving=false,creator=null,outsideDown=false,skillOwner=null;
  const profileError=error=>{$('profile-error').textContent=error.message;};
  const update=(bot,patch,from)=>change('/agents/'+bot.id,'PUT',patch,from);
  function renderName(bot,from){
    const name=$('bot-profile-name');
    if(name.querySelector('input')===document.activeElement)return;
    const edit=button('重新命名 '+bot.name,'profile-name-button',()=>{
      const input=node('input','profile-name-input');input.value=bot.name;input.maxLength=32;input.setAttribute('aria-label','Bot 名称');
      name.replaceChildren(input);input.focus();input.select();
      let done=false;
      const finish=async(save)=>{
        if(done)return;done=true;
        if(save&&input.value.trim()!==bot.name){
          try{await update(bot,{name:input.value.trim()},from);}
          catch(error){profileError(error);}
        }
        if(input.isConnected&&agent?.id===bot.id)renderNameButton();
      };
      input.onkeydown=e=>{
        if(e.isComposing)return;
        if(e.key==='Enter'){e.preventDefault();finish(true);}
        if(e.key==='Escape'){e.preventDefault();finish(false);}
      };
      input.onblur=()=>finish(true);
      function renderNameButton(){if(input.isConnected){name.replaceChildren();renderName(agent,from);}}
    });
    edit.textContent=bot.name;name.replaceChildren(edit);
  }
  async function fetchList(bot,kind,from){
    return (await change('/agents/'+bot.id+'/'+kind,'GET',null,from)).json();
  }
  function taskTime(task){
    if(!task.enabled)return '已暂停';
    if(task.minute===null)return '未计划';
    const prefix=task.week_day===null?'每天':'每周'+'日一二三四五六'[task.week_day];
    return prefix+' '+String(Math.floor(task.minute/60)).padStart(2,'0')+':'+String(task.minute%60).padStart(2,'0');
  }
  function renderRoutines(items,bot,from){
    const content=node('div','routine-list'),heading=node('div','profile-row routine-heading');
    heading.append(node('span','', '待办'),node('span','',String(items.length)));
    const hint=node('p','routine-hint',bot.id==='steward'?'在聊天告诉大总管要新增的待办。':'当前没有待办。');
    if(!items.length)content.append(hint);
    for(const item of items){
      const row=node('div','routine-row'),clock=node('span','routine-clock','?'),text=node('div','routine-text');
      clock.setAttribute('aria-hidden','true');
      const sub=node('small','',taskTime(item));
      if(item.minute!==null){
        const states={queued:'排队中',running:'执行中',done:'已完成',failed:'失败',interrupted:'已中断'};
        sub.title=item.zone;
        if(item.lastRun){
          sub.textContent+=' · '+(states[item.lastRun.state]||item.lastRun.state);
          if(item.lastRun.detail)sub.title+=' · '+item.lastRun.detail;
        }
      }
      text.append(node('strong','',item.title),sub);
      const toggle=node('input','routine-switch');toggle.type='checkbox';toggle.setAttribute('role','switch');
      toggle.checked=!!item.enabled;toggle.setAttribute('aria-label',item.title+' 计划开关');
      toggle.onchange=async()=>{
        toggle.disabled=true;
        try{await change('/agents/'+bot.id+'/routines/'+item.id,'PUT',{enabled:toggle.checked},from);}
        catch(error){toggle.checked=!toggle.checked;profileError(error);}
        finally{toggle.disabled=false;}
      };
      row.append(clock,text,toggle);content.append(row);
    }
    $('bot-routines').replaceChildren(heading,content);
  }
  function refresh(bot,from){
    agent=bot;previousFrom=from;
    const version=++requestId;
    const portrait=avatarFor(bot,'profile-avatar',true);
    $('bot-profile-avatar').replaceChildren(portrait);
    $('bot-profile-avatar').onclick=()=>openAppearance(bot,from,portrait);
    renderName(bot,from);
    const activity=$('bot-profile-state');activity.dataset.liveBot=bot.id;
    const state=botActivity(bot.id);
    activity.dataset.state=state;activity.textContent=activityLabels[state];
    const description=$('bot-description');
    if(document.activeElement!==description)description.value=bot.description||'';
    $('cli-value').textContent=backendName(bot.backend);
    $('model-value').textContent=modelLabel(bot.model,bot.backend)+' · '+effortLabel(bot.effort);
    let fbList=[];try{fbList=Array.isArray(bot.fallback_models)?bot.fallback_models:JSON.parse(bot.fallback_models||'[]');}catch{fbList=[];}
    if($('fallback-value'))$('fallback-value').textContent=fbList.length?fbList.length+' 个备用':'未设置';
    $('bot-cli').onclick=()=>openModel(bot,'cli',from);
    $('bot-model').onclick=()=>openModel(bot,'model',from);
    const execution=$('bot-execution-mode');
    if(!execution.disabled)execution.value=bot.execution_mode||'inherit';
    execution.onchange=async()=>{
      execution.disabled=true;
      try{
        await change('/agents/'+bot.id+'/execution-mode','PUT',{mode:execution.value},from);
      }catch(error){
        if(agent?.id===bot.id){execution.value=agent.execution_mode||'inherit';profileError(error);}
      }finally{
        execution.disabled=false;
        if(agent?.id!==bot.id)execution.value=agent?.execution_mode||'inherit';
      }
    };
    if($('bot-fallback'))$('bot-fallback').onclick=()=>openFallbackDialog(bot,from);
    $('bot-skills').onclick=()=>openSkills(bot,from);
    $('bot-memory').onclick=()=>openSkills(bot,from,'memories');
    Promise.all([fetchList(bot,'routines',from),fetchList(bot,'skills',from),fetchList(bot,'memories',from)]).then(([tasks,items,memories])=>{
      if(version!==requestId||panel.hidden)return;
      renderRoutines(tasks,bot,from);$('skill-count').textContent=items.length+' 项';
      $('memory-count').textContent=memories.length+' 项';
    }).catch(error=>{if(version===requestId)profileError(error);});
  }
  $('bot-description').onblur=async event=>{
    const bot=agent,from=previousFrom,value=event.target.value.trim();
    if(!bot||descriptionBusy||value===(bot.description||''))return;
    descriptionBusy=true;
    try{await update(bot,{description:value},from);}
    catch(error){profileError(error);}
    finally{descriptionBusy=false;}
  };
  function hide(){panel.hidden=true;requestId++;agent=null;document.body.classList.remove('bot-details-open');}
  async function openFallbackDialog(bot,from){
    const dlg=$('fallback-dialog');if(!dlg)return;
    const listEl=$('fallback-list'),errEl=$('fallback-error'),formEl=$('fallback-add-form');
    errEl.textContent='';
    let items=[];
    try{const res=await change('/agents/'+bot.id+'/fallback-models','GET',null,from);items=(await res.json()).fallback_models||[];}catch(e){errEl.textContent=e.message;}
    const renderItems=()=>{
      listEl.replaceChildren();
      if(!items.length){listEl.append(node('p','routine-hint','尚未设置备用模型。'));return;}
      items.forEach((item,idx)=>{
        const row=node('div','routine-row');
        const info=node('div','routine-text');
        info.append(node('strong','',`${idx+1}. ${backendName(item.backend)} / ${modelLabel(item.model,item.backend)}`));
        const del=button('移除','ghost',async()=>{
          items=items.filter((_,i)=>i!==idx);
          try{await change('/agents/'+bot.id+'/fallback-models','PUT',{fallback_models:items},from);renderItems();if($('fallback-value'))$('fallback-value').textContent=items.length?items.length+' 个备用':'未设置';}
          catch(e){errEl.textContent=e.message;}
        });
        del.textContent='移除';
        row.append(info,del);listEl.append(row);
      });
    };
    renderItems();
    formEl.onsubmit=async e=>{
      e.preventDefault();errEl.textContent='';
      const backend=$('fallback-backend').value,model=($('fallback-model').value||'預設模型').trim()||'預設模型';
      const next=[...items,{backend,model,effort:'預設',extra_paid:false}];
      try{
        const res=await change('/agents/'+bot.id+'/fallback-models','PUT',{fallback_models:next},from);
        items=(await res.json()).fallback_models||[];
        renderItems();
        if($('fallback-value'))$('fallback-value').textContent=items.length?items.length+' 个备用':'未设置';
      }catch(err){errEl.textContent=err.message;}
    };
    $('fallback-close').onclick=()=>dlg.close();
    dlg.showModal();
  }
  $('bot-close').onclick=hide;
  function show(bot,from=currentThread()){
    if(!bot)return;
    $('member-panel').hidden=true;$('manage').setAttribute('aria-expanded','false');
    panel.hidden=false;$('profile-error').textContent='';document.body.classList.add('bot-details-open');
    refresh(bot,from);
  }

  function place(){
    const rect=document.querySelector('.chat').getBoundingClientRect();
    const width=dialog.getBoundingClientRect().width;
    const x=Math.max(width/2+8,Math.min(innerWidth-width/2-8,rect.left+rect.width/2));
    dialog.style.setProperty('--dialog-center',x+'px');
  }
  addEventListener('resize',()=>{if(dialog.open)place();});
  function openAppearance(bot,from=currentThread(),avatar,mode='levels'){
    if(dialog.open)return;
    const version=++editVersion;
    if(avatar?.classList.contains('living-avatar'))animateWake(avatar);
    const wait=avatar?135:0;
    setTimeout(()=>{
      if(dialog.open||version!==editVersion||avatar&&!avatar.isConnected)return;
      $('appearance-controls').inert=false;
      appearanceSession?.dispose();
      const designer=buildDesigner($('appearance-controls'),bot,mode);
      appearanceSession={bot,from,...designer,initial:JSON.stringify(designer.read())};
      dialog.setAttribute('aria-label',mode==='character'?'头像角色':'头像等级');
      dialog.querySelector('.appearance-error').textContent='';
      dialog.showModal();place();
    },wait);
  }
  function isOutside(event){
    const r=dialog.getBoundingClientRect();
    return event.target===dialog&&(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom);
  }
  dialog.onpointerdown=e=>{outsideDown=isOutside(e);};
  dialog.onclick=e=>{if(outsideDown&&isOutside(e))saveAppearance();outsideDown=false;};
  dialog.oncancel=e=>{e.preventDefault();saveAppearance();};
  dialog.addEventListener('close',()=>{
    if(!dialog.open){appearanceSession?.dispose();appearanceSession=null;}
  });
  async function saveAppearance(){
    if(saving||!appearanceSession)return;
    const {bot,from,read,initial}=appearanceSession,patch=read();
    if(JSON.stringify(patch)===initial){dialog.close();return;}
    saving=true;$('appearance-controls').inert=true;
    try{await update(bot,patch,from);dialog.close();}
    catch(error){dialog.querySelector('.appearance-error').textContent=error.message;}
    finally{saving=false;$('appearance-controls').inert=false;}
  }

  $('create-close').onclick=()=>create.close();
  create.oncancel=event=>{if($('create-close').disabled)event.preventDefault();};
  create.addEventListener('close',()=>{
    if(!create.open){creator?.dispose();creator=null;}
  });
  function openCreate(from=currentThread(),defaultProjectId=null){
    if(create.open)return;
    const form=$('create-form');form.reset();$('create-error').textContent='';
    form.elements.backend.replaceChildren(...modelOptions());form.elements.backend.value='codex';
    const projSelect=form.elements.project_id,secSelect=form.elements.section,secWrap=$('create-section-wrap');
    const projectsList=getProjects();
    projSelect.replaceChildren(new Option('不所属任何项目（放入未分组）',''),...projectsList.map(p=>new Option(p.name,String(p.id))));
    projSelect.value=defaultProjectId&&projectsList.some(p=>p.id===defaultProjectId)?String(defaultProjectId):'';
    const syncSections=()=>{
      const pid=Number(projSelect.value);
      if(!pid){secWrap.hidden=true;secSelect.replaceChildren(new Option('无分组',''));return;}
      const secs=getSections(pid);
      secSelect.replaceChildren(new Option('直接放在项目下',''),...secs.map(s=>new Option(s,s)));
      secWrap.hidden=secs.length===0;
    };
    projSelect.onchange=syncSections;
    syncSections();
    const starting={appearance:avatarAppearance({id:'writer'})};
    creator?.dispose();
    creator={from,...buildDesigner($('create-appearance'),starting,'create')};
    create.showModal();form.elements.name.focus();
  }
  $('create-form').onsubmit=async event=>{
    event.preventDefault();const form=event.currentTarget,values=Object.fromEntries(new FormData(form));
    const name=values.name.trim(),description=values.description.trim(),submit=form.querySelector('.save');
    if(!name||submit.disabled)return;
    const {from,read}=creator;
    const close=$('create-close');
    submit.disabled=close.disabled=true;
    try{
      const pid=values.project_id?Number(values.project_id):null;
      const placement=pid?{unassigned:false,project_id:pid,section:values.section||''}:{unassigned:true};
      const response=await change('/agents','POST',{...read(),...placement,name,description,role:description||'回复指派给你的任务。',backend:values.backend,model:'預設模型',effort:'預設',avatar:[...name][0]},from);
      const {id}=await response.json();
      if(create.open){
        create.close();
        await openPrivate(id,from);
      }
    }catch(error){$('create-error').textContent=error.message;}
    finally{submit.disabled=close.disabled=false;}
  };

  $('skills-close').onclick=()=>skills.close();
  $('from-personal-to-shared-skills').onclick=()=>{skills.close();$('skill-library-open').click();};
  async function openSkills(bot,from,kind='skills'){
    const itemType=kind==='skills'?'技能':'记忆',owner={bot,from,kind};
    $('skills-error').textContent='';skillOwner=owner;$('skills-form').reset();
    $('skills-title').textContent=itemType+'库 · '+bot.name;
    $('library-name').textContent=itemType+'名称';$('library-content').textContent=itemType+'内容';
    $('skills-form').querySelector('.save').textContent='新增'+itemType;
    $('skill-file').closest('label').hidden=kind!=='skills';
    $('from-personal-to-shared-skills').hidden=kind!=='skills';
    $('skills-list').replaceChildren();
    if(!skills.open)skills.showModal();
    try{
      const items=await fetchList(bot,kind,from);
      if(!skills.open||skillOwner!==owner)return;
      const list=$('skills-list');list.replaceChildren();
      for(const item of items){
        const itemNode=node('details','skill-entry'),summary=node('summary','',item.title),body=node('pre','',item.body);
        const remove=button('移除 '+item.title,'profile-button',async()=>{
          if(!confirm('移除这项'+itemType+'？'))return;
          try{await change('/agents/'+bot.id+'/'+kind+'/'+item.id,'DELETE',null,from);openSkills(bot,from,kind);if(agent?.id===bot.id)refresh(agent,from);}
          catch(error){$('skills-error').textContent=error.message;}
        });
        remove.textContent='移除';itemNode.append(summary,body,remove);list.append(itemNode);
      }
    }catch(error){$('skills-error').textContent=error.message;}
  }
  $('skill-file').onchange=async event=>{
    const file=event.target.files[0];if(!file)return;
    const form=$('skills-form');
    if(file.size>120000){$('skills-error').textContent='技能文件太长。';return;}
    try{
      const body=await file.text();
      if(body.length>30000)throw Error('技能内容上限 30,000 字。');
      form.elements.title.value=(body.match(/^name:\s*(.+)$/m)?.[1]||file.name).replace(/^["']|["']$/g,'').slice(0,72);
      form.elements.body.value=body;
    }catch(error){$('skills-error').textContent=error.message;}
  };
  $('skills-form').onsubmit=async event=>{
    event.preventDefault();const {bot,from,kind}=skillOwner;
    const payload=Object.fromEntries(new FormData(event.currentTarget));
    try{await change('/agents/'+bot.id+'/'+kind,'POST',payload,from);openSkills(bot,from,kind);if(agent?.id===bot.id)refresh(agent,from);}
    catch(error){$('skills-error').textContent=error.message;}
  };

  return {show,hide,openAppearance,openCreate,update(bot,from){
    if(panel.hidden)return;
    if(bot?.id===agent?.id)refresh(bot,from);else hide();
  }};
}
