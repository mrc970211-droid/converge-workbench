import {openCaseLibrary} from './case-library.js';
export function installSkillLibrary(token,currentThread=()=>1){
  const $=id=>document.getElementById(id);
  const dialog=$('skill-library-dialog'),status=$('skill-library-status'),list=$('shared-skills');
  const form=$('skill-import'),packageInput=$('skill-package'),directory=$('skill-directory'),search=$('skill-search');
  const create=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
  let revision=0;

  async function request(path='',options={}){
    const response=await fetch('/skill-library'+path,{
      ...options,headers:{Authorization:'Bearer '+token,...options.headers}
    });
    if(!response.ok)throw Error(await response.text()||'技能库请求失败。');
    return response;
  }

  async function download(item,file){
    try{
      const response=await request('/'+item.name+'/'+item.version+'/file?'+new URLSearchParams({path:file.path}));
      const url=URL.createObjectURL(await response.blob()),link=document.createElement('a');
      link.href=url;
      link.download=file.path.split('/').at(-1);
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(error){status.textContent=error.message;}
  }

  async function comparison(item,target){
    const form=create('form',''),results=create('div',''),actions=create('div','');
    form.className='integration-form';actions.className='actions';
    const route='/'+item.name+'/trials',query='?'+new URLSearchParams({thread:currentThread()});
    const field=(title,input)=>{
      const label=create('label','');label.append(create('span',title),input);form.append(label);
    };
    const choice=value=>{
      const select=create('select','');
      select.append(...item.versions.map(({version})=>new Option('v'+version,version,false,version===value)));
      return select;
    };
    const baseline=choice(item.activeVersion),candidate=choice(item.versions.find(row=>row.version!==item.activeVersion).version);
    const bot=create('select',''),sample=create('textarea',''),expected=create('textarea',''),fixtures=create('textarea','');
    const {bots,trials}=await (await request(route+query)).json();
    bot.append(...bots.map(peer=>new Option(peer.name+' · '+peer.model,peer.id)));
    sample.required=true;sample.maxLength=12000;
    expected.placeholder='每行写一个预期出现的词或短句';
    fixtures.placeholder='例如 {"orders":[{"id":"A01","status":"待处理"}]}';
    fixtures.maxLength=24000;
    field('基准版本',baseline);field('对比版本',candidate);field('执行 Bot',bot);
    field('测试样例',sample);field('预期输出（选填）',expected);field('模拟工具数据 JSON（选填）',fixtures);
    const run=create('button','试跑两个版本');
    run.type='submit';run.disabled=!bots.length;
    if(!bots.length)results.append(create('p','当前项目没有可用于试跑的 Codex 或 API Bot。'));
    actions.append(run);form.append(actions);
    target.replaceChildren(form,results);
    let poll,rendered='',inFlight=false;
    const list=(items)=>{
      const state=JSON.stringify(items.map(entry=>[entry.id,entry.state,entry.results.length]));
      if(state===rendered)return;
      rendered=state;
      const open=new Set([...results.querySelectorAll('details[open]')].map(row=>row.dataset.trial));
      results.replaceChildren(...items.map((trial,index)=>{
        const row=create('details','');
        row.dataset.trial=trial.id;
        row.open=open.has(String(trial.id))||index===0;
        const names={running:'进行中',done:'完成',failed:'有错误',interrupted:'已中断'};
        row.append(create('summary','试跑 #'+trial.id+' · v'+trial.baseline+' / v'+trial.candidate+' · '+names[trial.state]));
        if(trial.error)row.append(create('p',trial.error));
        if(trial.state==='running'){
          const stop=create('button','停止试跑');stop.type='button';
          stop.onclick=async()=>{
            try{await request(route+'/'+trial.id+query,{method:'DELETE'});}
            catch(error){status.textContent=error.message;}
          };
          row.append(stop);
        }
        const columns=create('div','');columns.className='trial-results';
        for(const result of trial.results){
          const card=create('section',''),output=create('pre',result.error||result.output);
          output.className='trial-output';
          card.append(create('h4','v'+result.version),create('p',(result.elapsed/1000).toFixed(1)+' 秒 · '+result.toolCalls+' 次工具'));
          for(const check of result.checks)card.append(create('p',(check.found?'命中 · ':'未命中 · ')+check.text));
          card.append(output);
          columns.append(card);
        }
        row.append(columns);return row;
      }));
      if(!items.length)results.append(create('p',bots.length?'还没有试跑记录。':'当前项目没有可用于试跑的 Codex 或 API Bot。'));
    };
    async function refresh(){
      if(inFlight||!dialog.open||!target.isConnected)return;
      inFlight=true;
      try{
        const data=await (await request(route+query)).json();
        if(!target.isConnected||!dialog.open)return;
        list(data.trials);
        clearTimeout(poll);
        if(data.trials.some(item=>item.state==='running'))poll=setTimeout(refresh,1400);
      }catch(error){status.textContent=error.message;}
      finally{inFlight=false;}
    }
    list(trials);
    if(trials.some(item=>item.state==='running'))poll=setTimeout(refresh,1400);
    form.onsubmit=async event=>{
      event.preventDefault();run.disabled=true;
      try{
        const data=fixtures.value.trim()?JSON.parse(fixtures.value):{};
        await request(route+query,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
          baseline:Number(baseline.value),candidate:Number(candidate.value),bot:bot.value,sample:sample.value,fixtures:data,
          expected:expected.value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)
        })});
        status.textContent='已开始试跑。';
        await refresh();
      }catch(error){status.textContent=error.message;}
      finally{run.disabled=false;}
    };
  }

  async function details(skill,target){
    const render=item=>{
      const description=create('p',item.description);
      const content=create('pre',item.body);
      const select=create('select','');
      select.setAttribute('aria-label','技能版本');
      for(const {version} of item.versions){
        const option=create('option','版本 '+version+(version===item.activeVersion?' · 使用中':''));
        option.value=version;
        option.selected=version===item.version;
        select.append(option);
      }
      select.onchange=async()=>{
        try{
          const version=select.value;
          const next=await (await request('/'+skill.name+'/'+version)).json();
          if(select.value===version)render(next);
        }catch(error){status.textContent=error.message;}
      };
      const attachments=item.files.map(file=>{
        const button=create('button','下载 '+file.path);
        button.type='button';
        button.className='skill-attachment';
        button.onclick=()=>download(item,file);
        return button;
      });
      const controls=create('div','');controls.className='actions';
      if(item.version!==item.activeVersion){
        const activate=create('button','切换到 v'+item.version);
        activate.type='button';
        activate.onclick=async()=>{
          try{
            await request('/'+item.name+'/'+item.version,{method:'PUT'});
            status.textContent=item.name+' 已切换至 v'+item.version;
            await details(skill,target);
            const row=target.closest('details').querySelector('summary');
            row.textContent=item.name+' · 使用中 v'+item.version;
          }catch(error){status.textContent=error.message;}
        };
        controls.append(activate);
      }
      const compare=create('div','');
      if(item.versions.length>1){
        const open=create('button','比较版本');
        open.type='button';
        open.onclick=async()=>{
          try{await comparison(item,compare);open.hidden=true;}
          catch(error){status.textContent=error.message;}
        };
        controls.append(open);
      }
      const cases=create('details',''),caseBody=create('div','');
      cases.append(create('summary','回归案例'),caseBody);
      cases.ontoggle=()=>{if(cases.open&&!caseBody.hasChildNodes())openCaseLibrary({request,skill:item.name,thread:currentThread(),target:caseBody}).catch(error=>{status.textContent=error.message;});};
      target.replaceChildren(description,select,controls,content,...attachments,compare,cases);
    };
    render(await (await request('/'+skill.name)).json());
  }

  async function load(){
    const version=++revision;
    try{
      const items=await (await request('?'+new URLSearchParams({q:search.value}))).json();
      if(version!==revision)return;
      list.replaceChildren();
      if(!items.length)list.append(create('p',search.value?'没有匹配的技能。':'还没有共享技能。'));
      for(const item of items){
        const row=create('details',''),section=create('div','');
        row.className='skill-entry';
        row.append(create('summary',item.name+' · 使用中 v'+item.version+
          (item.latestVersion>item.version?' · 最新 v'+item.latestVersion:'')),section);
        row.ontoggle=()=>{
          if(row.open&&!section.hasChildNodes())details(item,section).catch(error=>{status.textContent=error.message;});
        };
        list.append(row);
      }
    }catch(error){if(version===revision)status.textContent=error.message;}
  }

  packageInput.onchange=()=>{if(packageInput.files.length)directory.value='';};
  directory.onchange=()=>{if(directory.files.length)packageInput.value='';};
  search.oninput=load;
  $('skill-library-open').onclick=()=>{
    status.textContent='';
    if(!dialog.open)dialog.showModal();
    load();
  };
  $('skill-library-close').onclick=()=>dialog.close();
  form.onsubmit=async event=>{
    event.preventDefault();
    const button=form.querySelector('button'),file=packageInput.files[0];
    const files=[...directory.files];
    if(!file&&!files.length){status.textContent='请选择要导入的技能。';return;}
    if((file?.size??files.reduce((sum,item)=>sum+item.size,0))>16*1024*1024){
      status.textContent='技能包超出 16 MB 上传限制。';return;
    }
    button.disabled=true;
    status.textContent='正在导入…';
    try{
      let body=file,headers={};
      if(file)headers['Content-Type']=file.name.toLowerCase().endsWith('.zip')?'application/zip':'text/markdown';
      else{
        body=new FormData();
        for(const item of files)body.append('file:'+item.webkitRelativePath,item);
      }
      const result=await (await request('',{method:'POST',headers,body})).json();
      status.textContent=(result.unchanged?'已存在 ':'已导入 ')+result.name+' · v'+result.version+
        (result.activeVersion!==result.version?'，当前使用 v'+result.activeVersion:'');
      form.reset();
      search.value='';
      await load();
    }catch(error){status.textContent=error.message;}
    finally{button.disabled=false;}
  };
}
