export async function openCaseLibrary({request,skill,thread,target}){
  const route='/'+skill+'/cases',query='?'+new URLSearchParams({thread});
  const element=(tag,text='')=>Object.assign(document.createElement(tag),{textContent:text});
  const form=element('form'),list=element('div'),status=element('p');
  form.className='integration-form';status.setAttribute('role','status');
  function input(label,tag,required=false){
    const field=element(tag),wrap=element('label',label);
    field.required=required;wrap.append(field);form.append(wrap);return field;
  }
  const title=input('案例名称','input',true),sample=input('任务指令','textarea',true);
  const expected=input('必须出现（每行一项）','textarea'),forbidden=input('不应出现（每行一项）','textarea');
  const fixtures=input('模拟工具数据（JSON，可选）','textarea'),bot=input('执行 Bot','select',true);
  const connection=input('连接配置变更时重测','select');
  const save=element('button','保存并试跑');save.type='submit';form.append(save);
  const lines=value=>value.split(/\r?\n/).map(text=>text.trim()).filter(Boolean);
  const post=(path,body)=>request(path+query,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  let timer;
  async function load(choices=false){
    clearTimeout(timer);
    const data=await (await request(route+query)).json();
    if(!target.isConnected)return;
    if(choices){
      bot.replaceChildren(...data.bots.map(b=>new Option(b.name,b.id)));save.disabled=!data.bots.length;
      connection.replaceChildren(new Option('仅跟随技能和模型变更',''),...data.connections.map(c=>new Option(c.name,c.id)));
    }
    list.replaceChildren();
    for(const item of data.cases){
      const card=element('section'),report=item.report;
      const state=item.problem||({running:'试跑中',interrupted:'上次试跑中断',failed:'有未通过项',done:'通过'})[report?.state]||'等待试跑';
      card.append(element('h4',item.title),element('p',(item.enabled?'自动重测':'已暂停')+' · '+state));
      for(const part of report?.results||[]){
        card.append(element('p','v'+part.version+' · '+(part.error||part.checks.map(c=>(c.found?'✓ ':'✗ ')+(c.forbidden?'禁止出现 ':'包含 ')+c.text).join('　'))));
      }
      for(const [label,action] of [[item.enabled?'立即重测':'恢复并重测','run'],item.enabled?['暂停','pause']:['启用','enable']]){
        const button=element('button',label);button.type='button';button.disabled=action==='run'&&report?.state==='running';
        button.onclick=async()=>{try{await post(route+'/'+item.id,{action});await load();}catch(error){status.textContent=error.message;}};
        card.append(button);
      }
      list.append(card);
    }
    if(target.closest('dialog')?.open&&data.cases.some(c=>c.enabled&&!c.problem&&(!c.report||c.report.state==='running')))timer=setTimeout(()=>load().catch(e=>{status.textContent=e.message;}),1800);
  }
  form.onsubmit=async event=>{
    event.preventDefault();save.disabled=true;
    try{
      await post(route,{title:title.value,sample:sample.value,bot:bot.value,connection:Number(connection.value)||null,
        expected:lines(expected.value),forbidden:lines(forbidden.value),fixtures:fixtures.value.trim()?JSON.parse(fixtures.value):{}});
      form.reset();status.textContent='案例已保存。';await load();
    }catch(error){status.textContent=error.message;}
    finally{save.disabled=!bot.options.length;}
  };
  target.replaceChildren(form,status,list);
  await load(true);
}
