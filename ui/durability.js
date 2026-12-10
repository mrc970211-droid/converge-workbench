function node(tag,text=''){return Object.assign(document.createElement(tag),{textContent:text});}
function label(text,input){const field=node('label',text);field.append(input);return field;}
export function installDurability({change,groupThread}){
  const dialog=document.getElementById('project-work-dialog'),status=document.getElementById('project-work-status');
  const events=node('details'),snapshots=node('details'),form=node('form'),list=node('div');
  const template=node('select'),kind=node('select'),source=node('input'),query=node('input'),values=node('textarea');
  const timer={id:null};
  events.append(node('summary','事件触发'),form,list);
  snapshots.append(node('summary','备份与恢复'));
  dialog.append(events,snapshots);
  form.className='integration-form';
  template.required=source.required=true;
  for(const [id,text] of [['folder','目录新增文件'],['sheet','共享表格更新'],['gmail','Gmail 新邮件串']])kind.append(new Option(text,id));
  values.placeholder='{}';
  const queryLabel=label('Gmail 搜索条件',query);queryLabel.hidden=true;
  const save=node('button','启用事件触发');save.type='submit';
  const examples=node('p');
  form.append(label('工作流',template),label('事件来源',kind),label('目录路径或来源编号',source),queryLabel,
    examples,label('工作流固定参数（JSON）',values),save);
  const endpoint='/durability/events';
  let config,sequence=0;
  function display(){
    const examplesByKind={folder:'输入相对于本项目的目录，例如 来稿，输入 . 表示项目根目录。',
      sheet:'输入本项目共享表格编号。',gmail:'输入 Gmail 连接编号 '+(config?.connections.map(c=>c.name+' #'+c.id).join('、')||'（尚未连接）')+'。'};
    examples.textContent=examplesByKind[kind.value];
    queryLabel.hidden=kind.value!=='gmail';
    query.required=kind.value==='gmail';
    const chosen=config?.templates.find(t=>String(t.id)===template.value);
    if(chosen){
      const keys=Object.keys(chosen.parameters).filter(key=>!['event_id','event_name'].includes(key));
      values.placeholder=JSON.stringify(Object.fromEntries(keys.map(key=>[key,chosen.parameters[key]])));
    }
  }
  kind.onchange=template.onchange=display;
  async function load(){
    const seq=++sequence,current=groupThread();
    if(!current)return;
    const result=await (await change(endpoint,'GET',null,current)).json();
    if(seq!==sequence||!dialog.open||groupThread()!==current)return;
    config=result;
    const selected=template.value;
    template.replaceChildren(...config.templates.map(t=>new Option(t.name,t.id)));
    if(config.templates.some(t=>String(t.id)===selected))template.value=selected;
    save.disabled=!config.templates.length;
    list.replaceChildren();
    for(const item of config.items){
      const box=node('details'),heading=node('summary',(config.templates.find(t=>t.id===item.template)?.name||'工作流')+' · '+(item.enabled?'已启用':'已暂停'));
      box.append(heading,node('p',item.problem||(!item.initialized?'正在读取当前来源，用于建立基准。':'正在监视新事件。')));
      for(const recent of item.recent)box.append(node('p',recent.name+' · 协作 #'+recent.job));
      const toggle=node('button',item.enabled?'暂停':'启用');toggle.type='button';
      toggle.onclick=async()=>{
        toggle.disabled=true;
        try{await change(endpoint+'/'+item.id,'POST',{enabled:!item.enabled},current);await load();}
        catch(error){status.textContent=error.message;}
        finally{toggle.disabled=false;}
      };
      box.append(toggle);list.append(box);
    }
    display();
  }
  const refresh=()=>load().catch(error=>{status.textContent=error.message;});
  events.ontoggle=()=>{
    clearInterval(timer.id);
    if(events.open&&dialog.open){void refresh();timer.id=setInterval(()=>{if(!list.contains(document.activeElement))void refresh();},6000);}
  };
  dialog.addEventListener('close',()=>{clearInterval(timer.id);events.open=false;snapshots.open=false;});
  form.onsubmit=async event=>{
    event.preventDefault();save.disabled=true;
    try{
      await change(endpoint,'POST',{template:Number(template.value),kind:kind.value,source:source.value.trim(),query:query.value,
        values:values.value.trim()?JSON.parse(values.value):{}},groupThread());
      status.textContent='已建立触发器。';await load();
    }catch(error){status.textContent=error.message;}
    finally{save.disabled=!template.options.length;}
  };
  const operation=node('form'),file=node('input'),password=node('input'),destination=node('input'),result=node('pre');
  operation.className='integration-form';file.required=password.required=true;password.type='password';password.minLength=10;
  file.placeholder='C:\\备份\\工作台.agentbackup';destination.placeholder='C:\\还原后的工作台';
  const actions=node('div');actions.className='actions';
  for(const [mode,title] of [['backup','创建加密快照'],['verify','检查快照'],['restore','恢复到新目录']]){
    const button=node('button',title);button.type='submit';button.value=mode;actions.append(button);
  }
  operation.append(label('快照文件绝对路径',file),label('快照密码',password),label('恢复目录（仅恢复时填写）',destination),actions,result);
  snapshots.append(operation);
  dialog.addEventListener('close',()=>{password.value='';});
  operation.onsubmit=async event=>{
    event.preventDefault();
    const button=event.submitter;
    for(const action of actions.children)action.disabled=true;
    result.textContent='正在处理…';
    try{
      const data=await (await change('/durability/'+button.value,'POST',{file:file.value.trim(),password:password.value,
        destination:destination.value.trim()},groupThread())).json();
      const names={projects:'项目',agents:'Bot',threads:'对话',messages:'消息',project_notes:'决定版本',
        project_artifacts:'成果',library_skill_versions:'技能版本',team_jobs:'协作',workflow_templates:'工作流',
        shared_resources:'共享资料',shared_revisions:'共享版本',regression_cases:'回归案例',workflow_events:'触发器'};
      result.textContent=[data.folder?'已恢复到 '+data.folder+'，可运行新目录里的 Start.cmd。':data.file?'快照已写入 '+data.file:'快照已通过完整性校验。',
        Object.entries(data.counts).map(([key,value])=>(names[key]||key)+' '+value).join(' · '),
        '工作区文件 '+data.files+' 项',data.reauthorize.length?'需要重新授权 '+data.reauthorize.join('、'):'',
        data.folder?'定时任务、触发器与自动回归已暂停。保险库凭证需重新保存。':''].filter(Boolean).join('\n');
      password.value='';
    }catch(error){result.textContent=error.message;}
    finally{for(const action of actions.children)action.disabled=false;}
  };
}
