import {renderCliQuota} from './cli-model-picker.js';

const appGroups={
  '通讯':[
    'Gmail','Outlook','Slack','Microsoft Teams','Discord','Telegram','WhatsApp','Zoom','X'
  ],
  '文件与云端':[
    'Google Drive','Google Docs','Google Sheets','Google Slides','OneDrive','SharePoint','Microsoft Word','Microsoft Excel','Microsoft PowerPoint','Dropbox','Box','Notion','Airtable'
  ],
  '项目与开发':[
    'GitHub','GitLab','Bitbucket','Linear','Jira','Confluence','Asana','Trello','ClickUp','Monday.com','Jenkins','Vercel','Figma','Canva'
  ],
  '行事历':['Google Calendar','Outlook Calendar','Calendly','Todoist','Microsoft To Do'],
  '浏览器':['Google Chrome','Microsoft Edge','Mozilla Firefox'],
  '其他':['Salesforce','HubSpot','Shopify','Stripe','Zendesk','Zapier','n8n','Make']
};
const googleApps=new Set(['Gmail','Google Drive','Google Docs','Google Sheets','Google Slides','Google Calendar']);
const setupLinks={
  Slack:['Slack 要求先为工作台注册并配置 Slack 应用，才能弹出工作区授权。','https://docs.slack.dev/ai/slack-mcp-server/'],
  Outlook:['工作台需要先在 Microsoft 注册应用，才能请求 Outlook 邮件授权。','https://learn.microsoft.com/en-us/outlook/rest/get-started'],
  'Microsoft Teams':['工作台需要先注册 Microsoft 应用并配置 Teams 权限。','https://learn.microsoft.com/en-us/graph/auth-register-app-v2']
};
const $=id=>document.getElementById(id);
function element(tag,text,className){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(className)node.className=className;
  return node;
}
function button(label,click){
  const node=element('button',label);
  node.type='button';node.onclick=click;
  return node;
}
async function saveForm(event,error,save){
  event.preventDefault();
  const form=event.currentTarget,submit=form.querySelector('[type=submit],.save');
  error.textContent='';submit.disabled=true;
  try{await save(Object.fromEntries(new FormData(form)));}
  catch(err){error.textContent=err.message;}
  finally{submit.disabled=false;}
}

export function connectedModels(providers,bots,cliNames,modelId,installedClis=[]){
  const byProvider=new Map(providers.map(provider=>[provider.id,provider]));
  const rows=new Map();
  function modelRow(backend,model){
    const key=JSON.stringify([backend,model]);
    if(!rows.has(key)){
      const provider=byProvider.get(backend);
      rows.set(key,{backend,name:model??provider?.name??cliNames[backend],provider:provider?.model===model?provider:null,steward:false});
    }
    return rows.get(key);
  }
  for(const provider of providers)modelRow(provider.id,provider.model);
  for(const bot of bots){
    const provider=byProvider.get(bot.backend);
    if(!provider&&!Object.hasOwn(cliNames,bot.backend))continue;
    const selected=modelId(bot);
    const model=!selected||selected==='預設模型'?provider?.model??null:selected;
    const row=modelRow(bot.backend,model);
    if(bot.id==='steward')row.steward=true;
  }
  for(const backend of installedClis){
    if(Object.hasOwn(cliNames,backend)&&!bots.some(bot=>bot.backend===backend))modelRow(backend,null);
  }
  return [...rows.values()].sort((a,b)=>Number(b.steward)-Number(a.steward));
}

export function installIntegrations(change,{cliNames,modelId,fetchCliCatalog}){
  const dialog=$('apps-dialog'),search=$('app-search'),catalog=$('app-catalog'),browser=$('apps-browser');
  const appForm=$('app-form'),appError=$('app-error'),providerForm=$('provider-form'),providerError=$('provider-error');
  const detail=$('app-details'),status=$('app-status'),authLink=$('app-auth-link');
  let apps=[],oauthApps=new Set(),editingApp=null,editingProvider=null;
  let savedProviders=[],modelBots=[],installedClis=[],detectingClis=false;
  const cliQuotas=new Map();
  const pendingApps=new Set();
  appForm.elements.kind.replaceChildren(...Object.keys(appGroups).map(name=>new Option(name,name)));
  function showCatalog(){
    appForm.hidden=detail.hidden=true;browser.hidden=false;appError.textContent='';editingApp=null;renderApps();
  }
  function editApp(app){
    appForm.reset();editingApp=app.id??null;
    for(const field of ['name','kind','endpoint','tool','keyEnv']){
      appForm.elements.namedItem(field).value=field==='tool'&&app.discovered?'':app[field]??'';
    }
    $('app-form-title').textContent=app.name||'自定义应用';
    appError.textContent='';browser.hidden=detail.hidden=true;appForm.hidden=false;
    appForm.elements.namedItem(app.id?'endpoint':app.name?'endpoint':'name').focus();
  }
  function showDetails(app){
    const google=googleApps.has(app.name),github=app.name==='GitHub',setup=Object.hasOwn(setupLinks,app.name)?setupLinks[app.name]:null;
    browser.hidden=appForm.hidden=true;detail.hidden=false;appError.textContent='';
    $('app-detail-name').textContent=app.name;
    $('app-detail-summary').textContent=google
      ?'首次连接需要从 Google Cloud 建立工作台专用的桌面应用客户端。下载 JSON 并导入后，便可直接在浏览器登录授权。'
      :github
        ?'粘贴 GitHub Personal Access Token（建议使用 Fine-grained PAT，仅勾选需要的仓库权限）。Token 会以本机 Windows DPAPI 加密保存，不写入明文，Bot 与日志均无法读取；连接后会自动拉取 GitHub 官方 MCP 工具。'
        :setup?.[0]||'工作台当前尚未提供这个应用的浏览器授权。';
    $('google-app-setup').hidden=!google;
    const githubForm=$('github-app-setup');
    githubForm.hidden=!github;
    if(github){githubForm.reset();$('github-app-token').focus();}
    const docs=$('app-detail-docs');
    docs.hidden=!setup;
    if(setup)docs.href=setup[1];
    if(!github)$('app-detail-back').focus();
  }
  async function authorize(app){
    appError.textContent='';pendingApps.add(app.name);renderApps();
    status.textContent=app.name+' · 正在打开浏览器…';authLink.hidden=true;
    try{
      const response=await change('/connections/oauth/start','POST',{name:app.name});
      const {launchUrl}=await response.json();
      if(!pendingApps.has(app.name))return;
      status.textContent=app.name+' · 请在浏览器完成登录授权。';
      authLink.href=launchUrl;authLink.hidden=false;
    }
    catch(error){authResult({name:app.name,error:error.message});}
  }
  function authResult({name,error}){
    pendingApps.delete(name);
    authLink.hidden=true;
    status.textContent=error?name+' · '+error:name+' 已连接。';
    if(dialog.open&&!browser.hidden)renderApps();
  }
  function renderAppGroup(title,entries){
    if(!entries.length)return;
    const section=element('section',undefined,'app-group'),grid=element('div',undefined,'app-grid');
    section.append(element('h3',title),grid);catalog.append(section);
    for(const app of entries){
      const row=element('div',undefined,'app-row');
      const logo=element('span',app.name.split(/\s+/).slice(0,2).map(word=>Array.from(word)[0]).join('').toUpperCase(),'app-monogram');
      logo.setAttribute('aria-hidden','true');
      const manual=app.id&&!app.oauth;
      const githubToken=app.name==='GitHub'&&!manual;
      const ready=oauthApps.has(app.name)&&!manual,waiting=ready&&pendingApps.has(app.name);
      let action='查看连接状态',badge=googleApps.has(app.name)?'首次设置':'查看详情',activate=()=>showDetails(app);
      if(githubToken){
        action=badge=app.oauth?'更换 Token':'连接 Token';
        activate=()=>showDetails(app);
      }else if(ready){
        action=waiting?'等待授权':app.oauth?'重新授权':'连接';
        badge=waiting?'等待授权…':action;
        activate=()=>authorize(app);
      }else if(manual){
        action=badge='编辑';
        activate=()=>editApp(app);
      }
      const open=button('',activate);
      open.className='app-main';
      open.disabled=waiting;
      open.setAttribute('aria-label',action+' '+app.name);
      open.append(logo,element('span',app.name,'app-name'),element('span',badge,(ready||githubToken)&&!waiting?'app-action':'app-state'));
      row.append(open);
      if(app.oauth)open.querySelector('.app-name').append(element('small','已连接','app-linked'));
      if(waiting){
        const cancel=button('取消',async()=>{
          try{
            await change('/connections/oauth/cancel','POST',{name:app.name});
            if(pendingApps.has(app.name))authResult({name:app.name,error:'已取消授权。'});
          }catch(error){appError.textContent=error.message;}
        });
        cancel.setAttribute('aria-label','取消 '+app.name+' 授权');row.append(cancel);
      }else if(app.id){
        const label=app.oauth?'断开':'移除';
        const remove=button(label,async()=>{
          if(!confirm((app.oauth?'断开「':'移除「')+app.name+'」的连接？'))return;
          try{await change('/connections/'+app.id,'DELETE');}
          catch(error){appError.textContent=error.message;}
        });
        remove.setAttribute('aria-label',label+' '+app.name);row.append(remove);
      }
      grid.append(row);
    }
  }
  function renderApps(){
    catalog.replaceChildren();
    const query=search.value.trim().toLowerCase();
    const ready=[],other=[];
    for(const [kind,names] of Object.entries(appGroups)){
      const configured=apps.filter(app=>app.kind===kind);
      const unconfigured=names.filter(name=>!configured.some(app=>app.name.toLowerCase()===name.toLowerCase()&&(app.oauth||name==='GitHub'||!oauthApps.has(name)))).map(name=>({kind,name}));
      const entries=[...configured,...unconfigured].filter(app=>(app.name+' '+kind).toLowerCase().includes(query));
      const rest=[];
      for(const app of entries)(app.id||app.name==='GitHub'||oauthApps.has(app.name)?ready:rest).push(app);
      other.push([kind,rest]);
    }
    renderAppGroup('可连接和已接入',ready);
    for(const [kind,entries] of other)renderAppGroup(kind,entries);
    if(!catalog.children.length)catalog.append(element('p','找不到符合的应用。'));
  }
  $('apps-open').onclick=()=>{search.value='';showCatalog();dialog.showModal();};
  $('apps-close').onclick=()=>dialog.close();
  search.oninput=renderApps;
  $('app-add').onclick=()=>editApp({kind:'其他'});
  $('app-cancel').onclick=()=>{showCatalog();search.focus();};
  $('app-detail-back').onclick=()=>{showCatalog();search.focus();};
  const googleFile=$('google-app-file'),googleImport=$('google-app-import');
  googleImport.onclick=()=>googleFile.click();
  googleFile.onchange=async()=>{
    const file=googleFile.files[0];
    if(!file)return;
    googleImport.disabled=true;appError.textContent='';
    try{
      if(file.size>24000)throw Error('请选择 Google Cloud 下载的桌面应用 JSON 档。');
      let data;
      try{data=JSON.parse(await file.text());}catch{throw Error('无法读取 JSON 档，请选取 Google Cloud 下载的授权档。');}
      await change('/connections/oauth/google-client','POST',data);
      status.textContent='Google 应用已可打开浏览器授权。';
      if(dialog.open&&!detail.hidden){showCatalog();search.focus();}
    }catch(error){appError.textContent=error.message;}
    finally{googleFile.value='';googleImport.disabled=false;}
  };
  $('github-app-setup').onsubmit=event=>saveForm(event,appError,async values=>{
    status.textContent='GitHub · 正在验证 Token 并拉取官方工具…';
    const response=await change('/connections/github-token','POST',{token:values.token});
    const result=await response.json();
    $('github-app-setup').reset();
    status.textContent='GitHub 已连接（已自动发现 '+(result.toolCount||0)+' 项官方工具）。';
    showCatalog();search.focus();
  });
  appForm.onsubmit=event=>saveForm(event,appError,async values=>{
    await change('/connections'+(editingApp?'/'+editingApp:''),editingApp?'PUT':'POST',values);
    showCatalog();search.focus();
  });
  function updateProviderFields(){
    const api=providerForm.elements.type.value==='api';
    for(const [id,hidden] of [['provider-api-fields',!api],['provider-cli-fields',api]]){
      const group=$(id);group.hidden=hidden;
      for(const field of group.querySelectorAll('input, textarea'))field.disabled=hidden;
    }
  }
  function editProvider(provider={}){
    providerForm.reset();editingProvider=provider.id??null;
    for(const field of ['name','type','model','endpoint','keyEnv','executable','args']){
      const value=field==='args'?provider.args?.join('\n'):provider[field];
      if(value!==undefined)providerForm.elements.namedItem(field).value=value;
    }
    providerError.textContent='';providerForm.hidden=false;updateProviderFields();providerForm.elements.namedItem('name').focus();
  }
  $('provider-add').onclick=()=>editProvider();
  $('provider-cancel').onclick=()=>{providerForm.hidden=true;providerError.textContent='';};
  providerForm.elements.type.onchange=updateProviderFields;
  providerForm.onsubmit=event=>saveForm(event,providerError,async values=>{
    if(values.type==='cli')values.args=JSON.stringify(values.args.split(/\r?\n/).map(line=>line.trim()).filter(Boolean));
    await change('/providers'+(editingProvider?'/'+editingProvider:''),editingProvider?'PUT':'POST',values);
    providerForm.hidden=true;
  });
  function renderModels(){
    const list=$('provider-list');
    list.replaceChildren();
    for(const {name,backend,provider} of connectedModels(savedProviders,modelBots,cliNames,modelId,installedClis)){
      const row=element('div',undefined,'settings-row connected-model');
      row.append(element('strong',name,'connected-model-name'));
      if(Object.hasOwn(cliNames,backend)){
        const quota=element('div',undefined,'connected-model-quota');
        renderCliQuota(quota,cliQuotas.get(backend),{compact:true});
        row.append(quota);
      }
      if(provider){
        const actions=element('div',undefined,'connected-model-actions');
        actions.append(button('编辑',()=>editProvider(provider)),button('移除',async()=>{
          if(!confirm('移除「'+provider.name+'」的接入设置？'))return;
          try{
            await change('/providers/'+provider.id,'DELETE');
            if(editingProvider===provider.id)providerForm.hidden=true;
          }catch(error){providerError.textContent=error.message;}
        }));
        row.append(actions);
      }
      list.append(row);
    }
    if(!list.children.length)list.append(element('p','还没有配置模型。'));
  }
  return {
    authResult,
    async detectLocalClis(){
      if(detectingClis)return;
      detectingClis=true;
      const errorNote=$('cli-detection-error');
      errorNote.hidden=true;
      try{
        const response=await change('/cli-backends','GET');
        ({installed:installedClis}=await response.json());
        renderModels();
      }catch(error){
        errorNote.textContent='本机 CLI 检测失败：'+error.message;
        errorNote.hidden=false;
      }
      try{
        const backends=new Set([...installedClis,...modelBots.map(bot=>bot.backend)].filter(backend=>Object.hasOwn(cliNames,backend)));
        await Promise.all([...backends].map(async backend=>{
          const data=await fetchCliCatalog(backend).catch(()=>({status:'unavailable'}));
          cliQuotas.set(backend,data);
          renderModels();
        }));
      }finally{detectingClis=false;}
    },
    update(connections,providers,available,bots){
      apps=connections;
      oauthApps=new Set(available);
      if(dialog.open&&!browser.hidden)renderApps();
      savedProviders=providers;
      modelBots=bots;
      renderModels();
    }
  };
}
