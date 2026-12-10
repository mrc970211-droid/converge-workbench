function make(tag,text){
  const node=document.createElement(tag);
  if(text)node.textContent=text;
  return node;
}
const kinds={project:'项目总记忆',plan:'分工与规格',sub:'子项目',agent:'Bot 工作笔记'};

export function installPeerPreferences({change,getThread}){
  const dialog=make('dialog');dialog.className='project-memory-dialog';
  dialog.setAttribute('aria-label','我的偏好');
  const title=make('h2','我的偏好'),header=make('header'),close=make('button','×');
  close.type='button';close.setAttribute('aria-label','关闭');close.onclick=()=>dialog.close();
  header.append(title,close);
  const form=make('form'),body=make('textarea'),controls=make('footer'),save=make('button','保存偏好');
  const status=make('p');status.setAttribute('role','status');
  body.id='peer-preferences-content';body.setAttribute('aria-label','偏好内容');body.maxLength=2400;body.rows=7;
  save.type='submit';save.id='save-peer-preferences';
  controls.append(save);
  form.append(make('p','用于你发起的对话和任务。可保存常用语言、交付格式或工作习惯。清空并保存可移除偏好。'),body,controls,status);
  dialog.append(header,form);document.body.append(dialog);
  let version,thread,request=0;
  async function load(){
    const stamp=++request;
    try{
      const saved=await (await change('/peer-preferences','GET',null,thread)).json();
      if(stamp!==request)return;
      version=saved.version;body.value=saved.preferences;status.textContent='';save.disabled=false;
    }catch(error){if(stamp===request)status.textContent=error.message;}
  }
  form.onsubmit=async event=>{
    event.preventDefault();
    if(save.disabled||version==null)return;
    save.disabled=true;
    const stamp=request;
    try{
      const saved=await (await change('/peer-preferences','PUT',{preferences:body.value,version},thread)).json();
      if(stamp===request){version=saved.version;body.value=saved.preferences;status.textContent='已保存。';}
    }catch(error){if(stamp===request)status.textContent=error.message;}
    finally{if(stamp===request)save.disabled=false;}
  };
  dialog.onclose=()=>{if(!dialog.open)request++;};
  return ()=>{
    thread=getThread();version=null;body.value='';status.textContent='正在读取偏好…';save.disabled=true;
    dialog.showModal();void load();
  };
}

export function installMemoryPanel({change,scope}){
  const dialog=make('dialog');dialog.className='project-memory-dialog';
  dialog.setAttribute('aria-label','项目记忆');
  const header=make('header'),title=make('h2','项目记忆'),close=make('button','×');
  close.type='button';close.setAttribute('aria-label','关闭');close.onclick=()=>dialog.close();
  header.append(title,close);
  const form=make('form');
  const target=make('select');target.setAttribute('aria-label','记忆文档');
  const location=make('small'),body=make('textarea');body.rows=15;body.setAttribute('aria-label','记忆内容');
  const version=make('select');version.setAttribute('aria-label','版本历史');
  const owner=make('select');owner.setAttribute('aria-label','子项目负责人');
  const status=make('p');status.setAttribute('role','status');
  const save=make('button','保存新版本');save.type='submit';
  const controls=make('footer');controls.append(owner,version,save);
  form.append(target,location,body,controls,status);
  dialog.append(header,form);document.body.append(dialog);
  let docs=[],agents=[],current,context,request=0;
  const url=(id='',params={})=>'/project-memory'+(id?'/'+id:'')+'?'+new URLSearchParams({project:context.project,...params});
  async function call(id='',method='GET',payload,params={}){
    return (await change(url(id,params),method,payload,context.thread)).json();
  }
  async function select(id){
    current=docs.find(item=>item.id===id);
    if(!current)return;
    const stamp=++request;
    body.value=current.body;location.textContent=current.path+' · v'+current.version;
    owner.hidden=current.kind!=='sub';
    owner.replaceChildren(new Option('未指定负责人',''),...agents.map(agent=>new Option(agent.name,agent.id)));
    owner.value=current.owner||'';
    version.replaceChildren(new Option('版本历史',''));
    try{
      const versions=await call(id);
      if(stamp!==request)return;
      version.append(...versions.map(item=>new Option('v'+item.version+' · '+item.created.slice(0,10)+' · '+item.reason,item.version)));
    }catch(error){if(stamp===request)status.textContent=error.message;}
  }
  target.onchange=()=>void select(target.value);
  version.onchange=async()=>{
    if(!current||!version.value)return;
    const selected=current;
    try{
      const saved=await call(selected.id,'GET',undefined,{version:version.value});
      if(current===selected){body.value=saved.body;status.textContent='已载入历史内容。保存会创建新版本。';}
    }catch(error){status.textContent=error.message;}
  };
  owner.onchange=async()=>{
    try{
      const selected=current;
      const saved=await call(selected.id,'PUT',{owner:owner.value||null});
      docs=docs.map(item=>item.id===saved.id?saved:item);
      if(current===selected)current=saved;
      status.textContent='负责人已更新。';
    }catch(error){status.textContent=error.message;}
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    if(!current)return;
    save.disabled=true;
    const selected=current;
    try{
      const saved=await call(selected.id,'PUT',{body:body.value,expected:selected.version});
      docs=docs.map(item=>item.id===saved.id?saved:item);
      if(current===selected)await select(saved.id);
      status.textContent='已保存 v'+saved.version+'。';
    }catch(error){status.textContent=error.message;}
    finally{save.disabled=false;}
  };
  return async()=>{
    context=scope();current=null;status.textContent='正在读取项目记忆…';save.disabled=true;
    target.replaceChildren();body.value='';location.textContent='';version.replaceChildren();owner.hidden=true;
    dialog.showModal();
    try{
      ({documents:docs,agents}=await call());
      target.replaceChildren(...docs.map(item=>new Option(kinds[item.kind]+(item.kind==='sub'||item.kind==='agent'?' · '+item.title:''),item.id)));
      if(docs.length)await select(docs[0].id);
      status.textContent='';save.disabled=!docs.length;
    }catch(error){status.textContent=error.message;}
  };
}
