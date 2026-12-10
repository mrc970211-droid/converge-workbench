const $=id=>document.getElementById(id);
function node(tag,text){
  const element=document.createElement(tag);
  if(text!==undefined)element.textContent=text;
  return element;
}
export function installVault(change){
  const list=$('vault-logins'),form=$('vault-form'),status=$('vault-status');
  const fields=form.elements;
  let editing=null,version=0;
  async function perform(operation){
    status.textContent='';
    try{await operation();}
    catch(error){status.textContent=error.message;}
  }
  function closeForm(){
    ++version;editing=null;form.reset();form.hidden=true;
  }
  function openForm(record){
    closeForm();status.textContent='';
    editing=record?.id||null;
    const current=version;
    fields.namedItem('name').value=record?.name||'';
    fields.namedItem('url').value=record?.url||'';
    fields.namedItem('password').required=!record;
    fields.namedItem('password').placeholder=record?'留空保留当前密码':'';
    form.querySelector('.save').disabled=!!record;
    form.hidden=false;fields.namedItem('name').focus();
    if(record)perform(async()=>{
      const response=await change('/vault/logins/'+record.id+'/secret','POST');
      const {username}=await response.json();
      if(version===current){
        if(!fields.namedItem('username').value)fields.namedItem('username').value=username;
        form.querySelector('.save').disabled=false;
      }
    });
  }
  async function load(){
    const records=await (await change('/vault/logins','GET')).json();
    list.replaceChildren();
    if(!records.length){list.append(node('p','尚未保存登录数据。'));return;}
    for(const record of records){
      const row=node('div'),info=node('span'),actions=node('span');
      row.className='vault-row';actions.className='vault-actions';
      info.append(node('strong',record.name),node('small',new URL(record.url).hostname));
      const base='/vault/logins/'+record.id;
      function button(label,run){
        const button=node('button',label);button.type='button';button.onclick=()=>perform(run);actions.append(button);
      }
      button('打开登录页',async()=>{
        await change(base+'/open','POST');status.textContent='已在浏览器打开登录页。';
      });
      button('复制账号',async()=>{
        const {username}=await (await change(base+'/secret','POST')).json();
        await navigator.clipboard.writeText(username);status.textContent='已复制账号。';
      });
      button('复制密码',async()=>{
        const {password}=await (await change(base+'/secret','POST')).json();
        await navigator.clipboard.writeText(password);status.textContent='已复制密码。';
      });
      button('编辑',()=>openForm(record));
      button('移除',async()=>{
        if(!confirm('移除「'+record.name+'」的本地登录数据？'))return;
        await change(base,'DELETE');if(editing===record.id)closeForm();
        await load();status.textContent='已移除登录数据。';
      });
      row.append(info,actions);list.append(row);
    }
  }
  $('vault-add').onclick=()=>openForm();
  $('vault-cancel').onclick=closeForm;
  form.onsubmit=event=>{
    event.preventDefault();
    const id=editing,current=version,save=form.querySelector('.save');
    const fieldsToSave=Object.fromEntries(new FormData(form));
    save.disabled=true;
    perform(async()=>{
      try{
        await change('/vault/logins'+(id?'/'+id:''),id?'PUT':'POST',fieldsToSave);
        if(current===version)closeForm();
        await load();status.textContent='已加密保存登录数据。';
      }finally{save.disabled=false;}
    });
  };
  return {show:()=>perform(load),hide:closeForm};
}
