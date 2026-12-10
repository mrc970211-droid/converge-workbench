import {installSharedResources} from './project-resources.js';
const labels={planning:'规划中',running:'执行中',done:'完成',failed:'有待处理',interrupted:'已中断',queued:'待执行',skipped:'已跳过'};

export function installProjectWork({change,thread,groupThread,project,member,openMessage}){
  const $=id=>document.getElementById(id);
  const dialog=$('project-work-dialog'),status=$('project-work-status');
  const notesForm=$('project-note-form'),repoForm=$('project-repository'),teamForm=$('team-start');
  const workflowForm=$('workflow-save'),workflowSection=$('workflow-section'),workflowList=$('workflow-list');
  const element=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
  let context,editing,timer,generation=0,artifactKey='',templateKey='',jobOptions='';
  installSharedResources({change,thread:()=>context,dialog,status});

  function action(label,handler){
    const button=element('button',label);
    button.type='button';
    button.onclick=async()=>{
      button.disabled=true;
      status.textContent='';
      try{await handler();}
      catch(error){status.textContent=error.message;}
      finally{button.disabled=false;}
    };
    return button;
  }

  const request=(suffix='',method='GET',body=null)=>change('/project-work'+suffix,method,body,context);
  const fields=form=>Object.fromEntries(new FormData(form));

  function renderJobs(jobs){
    const list=$('team-jobs');
    const expanded=new Map([...list.children].map(item=>[item.dataset.job,item.open]));
    list.replaceChildren(...jobs.map(job=>{
      const row=element('details',''),steps=element('ol',''),actions=element('div','');
      row.dataset.job=job.id;
      row.open=expanded.get(String(job.id))??['running','planning'].includes(job.state);
      actions.className='actions';
      const update=async(action,step)=>{
        await request('/jobs/'+job.id,'POST',{action,step});
        await refresh();
      };
      if(['running','planning'].includes(job.state))actions.append(action('停止',()=>update('stop')));
      if(['interrupted','failed'].includes(job.state))actions.append(action('继续',()=>update('resume')));
      if(job.state==='done')actions.append(action('保存为模板',()=>{
        workflowSection.open=true;
        workflowForm.elements.job.value=job.id;
        workflowForm.elements.name.value=job.goal.slice(0,100);
        workflowForm.elements.name.focus();
      }));
      for(const step of job.steps){
        const item=element('li',step.title+' · '+member(step.agent)+' · '+labels[step.state]);
        if(step.error)item.append(element('p',step.error));
        if(step.message)item.append(action('看回复',()=>{dialog.close();openMessage(context,step.message);}));
        if(!['running','planning'].includes(job.state))item.append(action('重做这一步',()=>update('redo',step.id)));
        steps.append(item);
      }
      row.append(element('summary','#'+job.id+' · '+labels[job.state]+' · '+job.goal.slice(0,70)));
      if(job.error)row.append(element('p',job.error));
      row.append(steps,actions);
      return row;
    }));
    if(!jobs.length)list.append(element('p','当前群聊还没有协作任务。'));
    const completed=jobs.filter(job=>job.state==='done');
    const signature=completed.map(job=>job.id).join(',');
    if(jobOptions!==signature||!workflowForm.elements.job.options.length){
      jobOptions=signature;
      const select=workflowForm.elements.job,selected=select.value;
      select.replaceChildren(new Option(completed.length?'选择已完成的协作':'当前群聊还没有已完成的协作',''),
        ...completed.map(job=>new Option('#'+job.id+' · '+job.goal.slice(0,55),job.id)));
      if(completed.some(job=>String(job.id)===selected))select.value=selected;
    }
  }

  function caption(text,input){
    const label=element('label','');
    label.append(element('span',text),input);
    return label;
  }

  function renderWorkflows(items){
    const signature=items.map(item=>item.id).join(',');
    if(signature===templateKey&&workflowList.hasChildNodes())return;
    templateKey=signature;
    workflowList.replaceChildren(...items.map(template=>{
      const details=element('details',''),form=element('form',''),actions=element('div','');
      form.className='integration-form';actions.className='actions';
      details.append(element('summary',template.name+' · #'+template.id),form);
      const inputFor=new Map();
      for(const [key,sample] of Object.entries(template.parameters)){
        const input=element('input','');input.value=sample;input.required=true;input.maxLength=2000;
        inputFor.set(key,input);form.append(caption(key,input));
      }
      const values=()=>Object.fromEntries([...inputFor].map(([key,input])=>[key,input.value]));
      const time=element('input','');time.type='time';
      const week=element('select','');
      week.append(new Option('每天',''),...[...'日一二三四五六'].map((day,index)=>new Option('每周'+day,index)));
      const schedule=element('details','');schedule.append(element('summary','设置定时'),caption('当地时间',time),caption('重复',week));
      const run=async actionName=>{
        if(!form.reportValidity())return;
        const body={action:actionName,values:values()};
        if(actionName==='schedule'){
          if(!time.value)throw Error('请选择运行时间。');
          const [hour,minute]=time.value.split(':').map(Number);
          Object.assign(body,{minute:hour*60+minute,weekDay:week.value===''?null:Number(week.value),
            zone:Intl.DateTimeFormat().resolvedOptions().timeZone});
        }
        const data=await (await request('/workflows/'+template.id,'POST',body)).json();
        status.textContent=actionName==='schedule'?'已保存定时计划':'已启动协作 #'+data.id;
        await refresh();
      };
      actions.append(action('运行',()=>run('run')),action('复制群聊命令',async()=>{
        const params=values();
        await navigator.clipboard.writeText('/工作流 '+template.id+(Object.keys(params).length?' '+JSON.stringify(params):''));
        status.textContent='已复制工作流命令';
      }));
      schedule.append(action('保存计划',()=>run('schedule')));
      form.onsubmit=event=>event.preventDefault();
      form.append(actions,schedule);
      return details;
    }));
    if(!items.length)workflowList.append(element('p','这个项目还没有工作流模板。'));
  }

  async function download(item){
    const response=await request('/artifacts/'+item.id);
    const url=URL.createObjectURL(await response.blob()),anchor=document.createElement('a');
    anchor.href=url;
    anchor.download=item.name;
    anchor.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }

  function renderArtifacts(items){
    const list=$('project-artifacts');
    const expanded=new Set([...list.querySelectorAll('details[open]')].map(item=>item.dataset.name));
    const groups=new Map();
    for(const item of items){
      if(!groups.has(item.name))groups.set(item.name,[]);
      groups.get(item.name).push(item);
    }
    list.replaceChildren(...[...groups].map(([name,versions])=>{
      const row=element('details','');
      row.dataset.name=name;
      row.open=expanded.has(name);
      row.append(element('summary',name+' · 最新 v'+versions[0].version));
      for(const item of versions){
        const line=element('p','v'+item.version+' · '+member(item.author)+(item.job?' · 协作 #'+item.job+' / 步骤 '+item.step:'')+' ');
        line.append(action('下载',()=>download(item)));
        if(/\.(txt|md|csv|json|diff|patch)$/i.test(item.name)){
          line.append(action('预览',async()=>{
            const response=await request('/artifacts/'+item.id);
            const text=await response.text();
            const preview=element('pre',text.slice(0,48000));
            line.querySelector('pre')?.remove();
            line.append(preview);
          }));
        }
        row.append(line);
      }
      return row;
    }));
    if(!items.length)list.append(element('p','这个项目还没有成果。'));
  }

  function edit(note){
    editing=note;
    notesForm.elements.title.value=note?.title||'';
    notesForm.elements.body.value=note?.body||'';
    $('project-note-cancel').hidden=!editing;
    if(editing)notesForm.elements.title.focus();
  }

  function renderNotes(items){
    const list=$('project-notes');
    list.replaceChildren(...items.map(item=>{
      const row=element('details',''),actions=element('div','');
      actions.className='actions';
      if(item.source_message)actions.append(action('查看来源',()=>{dialog.close();openMessage(item.source_thread,item.source_message);}));
      actions.append(action('编辑',()=>edit(item)),action('版本记录',async()=>{
        const history=await (await request('/notes/'+item.id)).json();
        const entries=history.map((version,index)=>{
          const entry=element('div','');
          entry.append(element('pre','v'+version.version+' · '+(version.retired?'已撤销':index===0?'当前有效':'已被替代')+
            ' · '+new Date(version.authored_at).toLocaleString()+'\n'+version.title+'\n'+version.body));
          if(version.source_message)entry.append(action('打开该版原话',()=>{dialog.close();openMessage(version.source_thread,version.source_message);}));
          return entry;
        });
        row.querySelector('.note-history')?.remove();
        const container=element('div','');
        container.className='note-history';
        container.append(...entries);
        row.append(container);
      }),action('撤销',async()=>{
        if(!confirm('撤销项目知识「'+item.title+'」？'))return;
        await request('/notes/'+item.id,'PUT',{retired:true,expectedVersion:item.version});await refresh(true);
      }));
      row.append(element('summary',item.title+' · v'+item.version),element('pre',item.body),actions);
      return row;
    }));
    if(!items.length)list.append(element('p','这个项目还没有共同约定。'));
  }

  async function refresh(full=false){
    const revision=++generation;
    const data=await (await request()).json();
    if(!dialog.open||revision!==generation)return;
    renderJobs(data.jobs);
    renderWorkflows(data.workflows||[]);
    const nextArtifactKey=data.artifacts.map(item=>item.id).join(',');
    if(full||artifactKey!==nextArtifactKey){
      artifactKey=nextArtifactKey;
      renderArtifacts(data.artifacts);
    }
    if(full){
      renderNotes(data.notes);
      repoForm.elements.folder.value=data.repository;
    }
  }

  function submit(form,handler){
    form.onsubmit=async event=>{
      event.preventDefault();
      const button=form.querySelector('[type=submit]');
      button.disabled=true;
      status.textContent='';
      try{await handler(fields(form));}
      catch(error){status.textContent=error.message;}
      finally{button.disabled=false;}
    };
  }
  submit(teamForm,async({goal,git,priority,mode,size,minutes})=>{
    const target=groupThread();
    if(!target)throw Error('请先打开项目的群聊。');
    await change('/messages','POST',{content:(git?'/协作git ':'/协作 ')+'['+priority+'] ['+mode+','+size+','+minutes+'] '+goal},target);
    teamForm.reset();
    await refresh();
  });
  submit(workflowForm,async({job,name,samples})=>{
    const entries=samples.split(/\r?\n/).filter(line=>line.trim()).map(line=>{
      const split=line.indexOf('=');
      if(split<1)throw Error('参数格式为 英文名=当前示例值。');
      return [line.slice(0,split).trim(),line.slice(split+1).trim()];
    });
    if(new Set(entries.map(([key])=>key)).size!==entries.length)throw Error('参数名称重复。');
    await request('/workflows','POST',{jobId:Number(job),name,samples:Object.fromEntries(entries)});
    workflowForm.reset();status.textContent='已保存工作流模板。';
    await refresh();
  });
  submit(notesForm,async values=>{
    await request('/notes'+(editing?'/'+editing.id:''),editing?'PUT':'POST',{...values,expectedVersion:editing?.version});
    edit();await refresh(true);
  });
  submit(repoForm,async values=>{
    await request('/repository','PUT',values);
    status.textContent='已保存 Git 仓库设置。';
    await refresh(true);
  });
  $('project-note-cancel').onclick=()=>edit();
  $('project-work-close').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{clearInterval(timer);generation++;});
  $('project-work-open').onclick=async()=>{
    context=groupThread()||thread();
    if(!context)return;
    $('project-work-title').textContent='项目资料'+(project()?' · '+project().name:'');
    status.textContent='';
    edit();teamForm.reset();
    dialog.showModal();
    try{await refresh(true);}
    catch(error){status.textContent=error.message;}
    if(dialog.open)timer=setInterval(()=>refresh().catch(error=>{status.textContent=error.message;}),2000);
  };
}
