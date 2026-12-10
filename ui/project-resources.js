const node=(tag,label='')=>Object.assign(document.createElement(tag),{textContent:label});
function labeled(label,input){
  const wrapper=node('label',label);
  wrapper.append(input);
  return wrapper;
}

export function installSharedResources({change,thread,dialog,status}){
  const section=node('details');
  section.id='project-shared-files';
  const list=node('div'),editor=node('div'),form=node('form'),name=node('input'),kind=node('select');
  const heading=node('summary','共享文档与表格');
  name.maxLength=80;name.required=true;
  kind.append(new Option('表格','sheet'),new Option('文档','document'));
  const create=node('button','新建');
  create.type='submit';
  form.className='integration-form';
  form.append(labeled('资料名称',name),labeled('类型',kind),create);
  section.append(heading,form,list,editor);
  dialog.querySelector('#project-note-form').closest('details').before(section);
  const endpoint='/project-resources/files';
  const request=(path='',method='GET',data=null,current=thread())=>change(endpoint+path,method,data,current);
  let generation=0,selection=0;
  const isCurrent=(context,cycle)=>dialog.open&&thread()===context&&generation===cycle;
  function action(label,run){
    const button=node('button',label);button.type='button';
    button.onclick=async()=>{
      button.disabled=true;
      try{await run();}catch(error){status.textContent=error.message;}
      finally{button.disabled=false;}
    };
    return button;
  }
  async function refresh(context,cycle){
    const items=await (await request('','GET',null,context)).json();
    if(!isCurrent(context,cycle))return;
    list.replaceChildren(...items.map(item=>action(item.name+' · v'+item.version+(item.conflicts?' · '+item.conflicts+' 处冲突':''),()=>open(item.id))));
  }
  async function open(id){
    const token=++selection,context=thread(),cycle=generation;
    const record=await (await request('/'+id,'GET',null,context)).json();
    if(!isCurrent(context,cycle)||selection!==token)return;
    const redraw=async()=>{
      if(!isCurrent(context,cycle)||selection!==token)return;
      await refresh(context,cycle);
      if(isCurrent(context,cycle)&&selection===token)await open(id);
    };
    const download=action('下载当前版本',async()=>{
      const result=await request('/'+id+'/download/'+record.version,'GET',null,context);
      const href=URL.createObjectURL(await result.blob()),anchor=node('a');
      anchor.href=href;anchor.download=record.name+(record.kind==='sheet'?'.csv':'.md');anchor.click();
      setTimeout(()=>URL.revokeObjectURL(href),2000);
    });
    const fields=node('select'),key=node('input'),body=node('textarea'),reason=node('input');
    fields.append(new Option('新增',''),...Object.keys(record.fields).map(k=>new Option(k,k)));
    key.maxLength=120;body.maxLength=24000;reason.maxLength=500;reason.placeholder='说明这次改动';
    fields.onchange=()=>{key.value=fields.value;body.value=record.fields[fields.value]??'';};
    const write=async remove=>{
      if(!key.value.trim())throw Error('请填写单元格或章节。');
      if(remove&&!Object.hasOwn(record.fields,key.value))throw Error('请先选中要删除的内容。');
      const result=await (await request('/'+id,'PATCH',{base:record.version,
        fields:{[key.value]:remove?null:body.value},reason:reason.value||'在项目资料中编辑'},context)).json();
      status.textContent=result.conflicts.length?'有重叠修改，两个版本已保留。':'已保存到 v'+result.version;
      await redraw();
    };
    const panel=node('div');
    panel.className='integration-form';
    panel.append(node('h4',record.name+' · v'+record.version),node('p',record.file),download,
      labeled('选择内容',fields),labeled(record.kind==='sheet'?'单元格（例如 A1）':'章节名',key),labeled('内容',body),
      labeled('修改说明',reason),action('保存修改',()=>write(false)),action('删除选中内容',()=>write(true)));
    for(const conflict of record.conflicts){
      const box=node('details'),custom=node('textarea');
      const describe=value=>value===null?'（无）':value;
      box.append(node('summary','冲突 #'+conflict.id+' · '+conflict.field),
        node('pre','读取时\n'+describe(conflict.original)+'\n\n当前版本\n'+describe(record.fields[conflict.field]??null)+
        '\n\n'+conflict.author+' 提议\n'+describe(conflict.proposed)+'\n\n原因\n'+conflict.reason));
      const resolve=async choice=>{
        await request('/'+id+'/conflicts','POST',{base:record.version,conflict:conflict.id,choice,value:custom.value},context);
        await redraw();
      };
      box.append(action('保留当前',()=>resolve('keep')),action('采用提案',()=>resolve('proposed')),
        labeled('合并后的内容',custom),action('采用合并内容',()=>resolve('custom')));
      panel.append(box);
    }
    editor.replaceChildren(panel);
  }
  form.onsubmit=async event=>{
    event.preventDefault();
    const context=thread(),cycle=generation;
    create.disabled=true;
    try{
      const record=await (await request('','POST',{name:name.value,kind:kind.value},context)).json();
      if(!isCurrent(context,cycle))return;
      form.reset();await refresh(context,cycle);await open(record.id);
    }catch(error){status.textContent=error.message;}
    finally{create.disabled=false;}
  };
  section.ontoggle=()=>{
    if(section.open&&dialog.open)refresh(thread(),generation).catch(error=>{status.textContent=error.message;});
  };
  dialog.addEventListener('close',()=>{generation++;selection++;section.open=false;list.replaceChildren();editor.replaceChildren();form.reset();});
}
