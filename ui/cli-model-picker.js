const statuses={
  missing:'本机未找到此 CLI。',unavailable:'暂时无法读取 CLI 模型，请检查登录和网络。',
  unsupported:'此后端还未提供工作台可读取的模型目录。',custom:'模型由此接入的配置提供。'
};
const quotaNames={'Gemini Models':'Gemini 模型','Claude and GPT models':'Claude 与 GPT 模型'};
const quotaGroupName=name=>quotaNames[name]||name||'额度';
const quotaPercent=value=>value>0&&value<1?'<1%':Math.round(value)+'%';
const quotaResetFormat=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});

export function quotaDetails(data,now=Date.now()){
  const groups=(data?.quota||[]).filter(group=>group.windows.length).map(({name,windows})=>({
    name,
    windows:windows.map(({label,remaining,reset})=>({
      label,remaining,percent:quotaPercent(remaining),
      resetText:reset>now?quotaResetFormat.format(reset)+' 重置':''
    }))
  }));
  if(groups.length)return {groups};
  if(!data)return {groups,status:'正在查询额度…'};
  if(data.quotaStatus==='verification-required')return {groups,status:'需验证账号'};
  return {groups,status:data.status==='ready'?'未返回额度':'额度暂不可读'};
}

function node(tag,className,text){
  const value=document.createElement(tag);
  if(className)value.className=className;
  if(text)value.textContent=text;
  return value;
}
function button(className,text,action){
  const value=node('button',className,text);
  value.type='button';
  value.addEventListener('click',action);
  return value;
}
export function renderCliQuota(target,data,{compact=false}={}){
  const {groups,status}=quotaDetails(data);
  if(!groups.length){
    target.append(compact?node('span','connected-model-quota-status',status):node('p','cli-menu-note','当前 CLI 未返回剩余额度。'));
    return;
  }
  for(const group of groups){
    const section=node('section','cli-quota-group');
    if(!compact||group.name&&group.name!=='Codex')section.append(node('strong','',quotaGroupName(group.name)));
    const windows=node('div','cli-quota-windows');
    for(const item of group.windows){
      const row=node('div','cli-quota-row');
      const text=node('div','cli-quota-period');
      text.append(node('span','',item.label));
      if(item.resetText)text.append(node('small','',item.resetText));
      const amount=node('span','cli-quota-amount',item.percent);
      const gauge=node('i','cli-quota-gauge');
      gauge.style.setProperty('--cli-remaining',String(item.remaining)+'%');
      if(item.remaining<20)gauge.classList.add('limited');
      gauge.setAttribute('aria-hidden','true');
      amount.append(gauge);
      row.append(text,amount);windows.append(row);
    }
    section.append(windows);
    target.append(section);
  }
}

export function installCliModelPicker({anchor,fetchCatalog,save,settings,effortLabel,backendName,modelId}){
  const menu=node('div','cli-picker');
  menu.setAttribute('popover','auto');
  menu.setAttribute('role','dialog');
  menu.setAttribute('aria-label','选择 CLI 模型');
  menu.id='cli-model-picker';
  anchor.setAttribute('aria-controls',menu.id);
  anchor.setAttribute('aria-expanded','false');
  anchor.setAttribute('aria-haspopup','dialog');
  const list=node('section','cli-picker-card cli-picker-models');
  const detail=node('section','cli-picker-card cli-picker-detail');
  detail.hidden=true;
  menu.append(list,detail);
  document.body.append(menu);
  let active,version=0,data,view,saving=false;
  function position(){
    if(!menu.matches(':popover-open'))return;
    const r=anchor.getBoundingClientRect(),width=menu.offsetWidth;
    menu.style.left=Math.max(10,Math.min(r.left,innerWidth-width-10))+'px';
    menu.style.bottom=Math.max(10,innerHeight-r.top+8)+'px';
    menu.style.setProperty('--cli-menu-max',Math.max(100,r.top-18)+'px');
  }
  function close(){
    if(menu.matches(':popover-open'))menu.hidePopover();
    active=null;version++;anchor.setAttribute('aria-expanded','false');
  }
  function showDetail(kind,title){
    view=kind;
    detail.replaceChildren(node('h3','cli-picker-title',title));
    detail.hidden=false;
    position();
  }
  function showQuota(){
    showDetail('quota','剩余额度');
    if(!data)detail.append(node('p','cli-menu-note','正在读取 CLI 额度…'));
    else{
      renderCliQuota(detail,data);
      if(data.checkedAt){
        const time=new Date(data.checkedAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
        detail.append(node('div','cli-quota-time',(data.source?data.source+' · ':'')+time+' 更新'));
      }
    }
    position();
  }
  async function select(model,effort){
    if(saving||!active)return;
    const selection=active;
    saving=true;
    try{await save(selection.bot,{model,effort},selection.thread);if(active===selection)close();}
    catch(error){if(active===selection)detail.append(node('p','cli-menu-error',error.message));}
    finally{saving=false;}
  }
  function showEfforts(model){
    if(!active)return;
    showDetail(model.id,model.label);
    const {bot}=active;
    const choices=['預設',...model.efforts];
    const group=node('div','cli-effort-list');
    for(const level of choices){
      const selected=modelId(bot)===model.id&&bot.effort===level;
      const name=level==='預設'&&model.defaultEffort?'默认 · '+effortLabel(model.defaultEffort):effortLabel(level);
      const row=button('cli-picker-row',name,()=>select(model.id,level));
      if(selected)row.append(node('span','cli-menu-check','✓'));
      group.append(row);
    }
    detail.append(group);
  }
  function render(){
    if(!active)return;
    const {bot,thread}=active;
    list.replaceChildren(node('h3','cli-picker-title','模型'));
    const options=node('div','cli-model-list');
    if(!data)options.append(node('p','cli-menu-note','正在读取 '+backendName(bot.backend)+'…'));
    else if(data.models.length){
      for(const model of [{id:'預設模型',label:'CLI 默认模型',efforts:[]},...data.models]){
        const selected=modelId(bot)===model.id;
        const row=button('cli-picker-row','',()=>showEfforts(model));
        const title=node('span','cli-model-name',model.label);
        if(selected&&bot.effort!=='預設')title.append(node('small','',effortLabel(bot.effort)));
        row.append(title,node('span',selected?'cli-menu-check':'cli-menu-chevron',selected?'✓':'›'));
        row.addEventListener('pointerenter',event=>{if(event.pointerType==='mouse'&&view!==model.id)showEfforts(model);});
        options.append(row);
      }
    }else options.append(node('p','cli-menu-note',statuses[data.status]||statuses.unavailable));
    list.append(options);
    const footer=node('div','cli-picker-footer');
    const usage=button('cli-picker-row','剩余额度',showQuota);
    usage.append(node('span','cli-menu-chevron','›'));
    usage.addEventListener('pointerenter',event=>{if(event.pointerType==='mouse'&&view!=='quota')showQuota();});
    footer.append(usage,button('cli-picker-row cli-menu-settings','后端设置',()=>{close();settings(bot,thread);}));
    const status=node('div','cli-picker-status');
    status.append(node('span','',data?.plan||backendName(bot.backend)),button('cli-refresh','刷新',()=>load(true)));
    list.append(footer,status);
    position();
  }
  async function load(force=false){
    const request=++version,bot=active?.bot;
    if(!bot)return;
    const wasQuota=view==='quota';
    data=null;render();
    if(wasQuota)showQuota();
    try{
      const result=await fetchCatalog(bot.backend,force);
      if(request!==version||!active)return;
      data=result;render();
      if(view==='quota')showQuota();
    }catch{
      if(request!==version||!active)return;
      data={status:'unavailable',models:[],quota:[]};render();
      if(view==='quota')showQuota();
    }
  }
  function open(bot,thread){
    if(menu.matches(':popover-open')){close();return;}
    active={bot,thread};data=null;view=null;detail.hidden=true;
    menu.showPopover();anchor.setAttribute('aria-expanded','true');
    void load();
  }
  menu.addEventListener('toggle',event=>{if(event.newState==='closed'&&!menu.matches(':popover-open'))close();});
  addEventListener('resize',position);
  return {open,close};
}
