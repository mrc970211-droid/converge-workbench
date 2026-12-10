import path from 'node:path';
import {tmpdir} from 'node:os';
import {backup,DatabaseSync} from 'node:sqlite';
import {promises as fs} from 'node:fs';
import {createCipheriv,createDecipheriv,createHash,randomBytes,scryptSync} from 'node:crypto';
import {callExternalTool} from './connections.mjs';
import {fillWorkflow} from './task-features.mjs';

const marker=Buffer.from('WORKBENCH-SNAPSHOT-1\n');
const maxArchive=160*1024*1024;
const contentFolders=['workspace','projects','artifacts','goal-work','chat-files'];
const selectedTables=['projects','agents','threads','messages','project_sections','project_notes','project_artifacts','library_skill_versions','team_jobs','workflow_templates','shared_resources','shared_revisions','regression_cases','workflow_events','goal_runs','goal_assets'];
const hasTable=(db,table)=>Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?').get('table',table));
const count=(db,table)=>db.prepare('SELECT count(*) AS n FROM '+table).get().n;
const recordCounts=db=>Object.fromEntries(selectedTables.filter(table=>hasTable(db,table)).map(table=>[table,count(db,table)]));
const inside=(root,file)=>{
  const rel=path.relative(root,file);
  return rel!==''&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);
};
const sha=value=>createHash('sha256').update(value).digest('hex');
const gmail=connection=>connection?.oauth&&['https://gmailmcp.googleapis.com/mcp/v1','https://gmailmcp.googleapis.com/mcp/v1self'].includes(connection.endpoint);
function absolute(value){
  if(typeof value!=='string'||!path.isAbsolute(value)||value.length>1000||value.startsWith('\\\\'))throw Error('请输入本机绝对路径。');
  return path.resolve(value);
}
function password(value){
  if(typeof value!=='string'||value.length<10||value.length>200)throw Error('快照密码需要 10 到 200 个字符。');
  return value;
}
async function rootPath(dir){
  const resolved=await fs.realpath(dir);
  if(path.relative(dir,resolved)!=='')throw Error('所选目录包含链接，请选择实际目录。');
  return resolved;
}
async function walk(root,base,visit){
  await rootPath(root);
  const entries=await fs.readdir(root,{withFileTypes:true});
  for(const entry of entries){
    const source=path.join(root,entry.name),name=path.posix.join(base,entry.name);
    if(entry.isSymbolicLink())continue;
    if(entry.isDirectory())await walk(source,name,visit);
    else if(entry.isFile())await visit(source,name);
  }
}
function checkDatabase(db){
  if(db.prepare('PRAGMA integrity_check').all().some(row=>row.integrity_check!=='ok')||db.prepare('PRAGMA foreign_key_check').get()){
    throw Error('快照数据库完整性检查失败。');
  }
}
function trimCredentials(db){
  const reauthorize=[];
  db.exec('PRAGMA secure_delete=ON;BEGIN');
  try{
    if(hasTable(db,'connections')){
      for(const row of db.prepare('SELECT id,config FROM connections').all()){
        const config=JSON.parse(row.config);
        if(config.oauth){
          reauthorize.push(config.name||config.kind||'OAuth 应用');
          db.prepare('DELETE FROM connections WHERE id=?').run(row.id);
        }
      }
    }
    for(const table of ['app_credentials','saved_logins'])if(hasTable(db,table))db.exec('DELETE FROM '+table);
    if(hasTable(db,'routines'))db.exec('UPDATE routines SET enabled=0');
    if(hasTable(db,'workflow_events'))db.exec('UPDATE workflow_events SET enabled=0');
    if(hasTable(db,'regression_cases'))db.exec('UPDATE regression_cases SET enabled=0');
    if(hasTable(db,'goal_runs'))db.exec('UPDATE goal_runs SET paused=1');
    db.exec('COMMIT;VACUUM;PRAGMA journal_mode=DELETE');
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  return reauthorize;
}
async function withTemporary(run){
  const dir=await fs.mkdtemp(path.join(tmpdir(),'workbench-snapshot-'));
  try{return await run(dir);}finally{
    // Only remove the locally generated scratch folder, never a path supplied by the user.
    if(inside(tmpdir(),dir)&&path.basename(dir).startsWith('workbench-snapshot-'))await fs.rm(dir,{recursive:true,force:true});
  }
}
function validFile(name){
  return typeof name==='string'&&name.startsWith('data/')&&contentFolders.includes(name.split('/')[1])&&name.split('/').length>=3&&
    name.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/[\\:*?"<>|\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part));
}
async function makeSnapshot({store,root},input){
  const dest=absolute(input.file),secret=password(input.password);
  if(inside(root,dest)||path.extname(dest).toLowerCase()!=='.agentbackup')throw Error('请保存到工作台外的 .agentbackup 文件。');
  await rootPath(path.dirname(dest));
  return withTemporary(async folder=>{
    const dbFile=path.join(folder,'workbench.sqlite');
    await backup(store.db,dbFile);
    const copy=new DatabaseSync(dbFile);
    let reauthorize,counts;
    try{reauthorize=trimCredentials(copy);checkDatabase(copy);counts=recordCounts(copy);}finally{copy.close();}
    const sqlite=await fs.readFile(dbFile),files=[];
    let size=sqlite.length;
    if(size>maxArchive)throw Error('数据库超过快照大小上限。');
    for(const dir of contentFolders){
      const source=path.join(root,'data',dir);
      if(!(await fs.stat(source).catch(()=>null))?.isDirectory())continue;
      await walk(source,'data/'+dir,async(file,name)=>{
        if(!validFile(name))throw Error('快照发现无法跨电脑恢复的文件名。');
        if(dir==='goal-work'&&name.endsWith('.tmp'))return;
        const info=await fs.stat(file);
        size+=info.size;
        if(size>maxArchive||files.length>=25000)throw Error('快照超过 160 MB 或 25,000 个文件。');
        const bytes=await fs.readFile(file);
        if(bytes.length!==info.size)throw Error('工作区文件在备份时有变更，请稍后重新备份。');
        files.push({name,digest:sha(bytes),data:bytes.toString('base64')});
      });
    }
    const archive={oldRoot:root,counts,reauthorize,files,sqlite:sqlite.toString('base64'),digest:sha(sqlite)};
    const salt=randomBytes(16),nonce=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',scryptSync(secret,salt,32),nonce);
    cipher.setAAD(marker);
    const payload=Buffer.concat([cipher.update(JSON.stringify(archive),'utf8'),cipher.final()]);
    await fs.writeFile(dest,Buffer.concat([marker,salt,nonce,cipher.getAuthTag(),payload]),{flag:'wx',mode:0o600});
    return {file:dest,counts,reauthorize,files:files.length};
  });
}
async function loadArchive(input){
  const file=absolute(input.file),secret=password(input.password);
  const info=await fs.lstat(file);
  if(!info.isFile()||info.size>Math.ceil(maxArchive*1.45))throw Error('快照文件无效或超过上限。');
  const bytes=await fs.readFile(file),p=marker.length;
  if(!bytes.subarray(0,p).equals(marker)||bytes.length<=p+44)throw Error('不是支持的工作台快照。');
  let data;
  try{
    const decipher=createDecipheriv('aes-256-gcm',scryptSync(secret,bytes.subarray(p,p+16),32),bytes.subarray(p+16,p+28));
    decipher.setAAD(marker);decipher.setAuthTag(bytes.subarray(p+28,p+44));
    data=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(p+44)),decipher.final()]).toString('utf8'));
  }catch{throw Error('密码错误或快照已损坏。');}
  if(!path.isAbsolute(data.oldRoot)||!Array.isArray(data.files)||data.files.length>25000)throw Error('快照内容无效。');
  const sqlite=Buffer.from(data.sqlite,'base64'),names=new Set(['data/workbench.sqlite']);
  if(sha(sqlite)!==data.digest)throw Error('快照数据库校验失败。');
  data.files=data.files.map(file=>{
    if(!validFile(file.name)||names.has(file.name.toLowerCase()))throw Error('快照包含无效或重复文件路径。');
    names.add(file.name.toLowerCase());
    const body=Buffer.from(file.data,'base64');
    if(sha(body)!==file.digest)throw Error('快照工作区文件校验失败。');
    return {name:file.name,body};
  });
  return {...data,sqlite};
}
function rebase(db,oldRoot,dest){
  const original=path.join(oldRoot,'data'),target=path.join(dest,'data');
  for(const table of ['projects','agents','former_agents']){
    if(!hasTable(db,table))continue;
    for(const {id,folder} of db.prepare('SELECT id,folder FROM '+table).all()){
      const fallback=path.join(target,'workspace',table+'-'+sha(String(id)).slice(0,12));
      const relative=typeof folder==='string'&&inside(original,folder)?path.relative(original,folder):null;
      const replacement=relative&&['workspace','projects'].includes(relative.split(path.sep)[0])?path.join(target,relative):fallback;
      db.prepare('UPDATE '+table+' SET folder=? WHERE id=?').run(replacement,id);
    }
  }
  if(hasTable(db,'project_repositories'))db.exec('DELETE FROM project_repositories');
  if(hasTable(db,'team_jobs')){
    for(const {id,data,state} of db.prepare('SELECT id,data,state FROM team_jobs').all()){
      const job=JSON.parse(data);
      if(!job.useGit)continue;
      delete job.repository;
      delete job.gitBase;
      for(const step of job.steps||[]){delete step.gitCommit;delete step.folder;delete step.base;if(step.handoff){delete step.handoff.commit;delete step.handoff.folder;}}
      db.prepare('UPDATE team_jobs SET data=?,state=? WHERE id=?').run(JSON.stringify(job),['planning','running'].includes(state)?'interrupted':state,id);
    }
  }
}
async function restoreSnapshot(root,input,verify){
  const data=await loadArchive(input);
  return withTemporary(async temporary=>{
    const working=path.join(temporary,'workbench.sqlite');
    await fs.writeFile(working,data.sqlite,{flag:'wx'});
    const db=new DatabaseSync(working);
    let counts;
    const dest=verify?null:absolute(input.destination);
    try{
      checkDatabase(db);
      counts=recordCounts(db);
      if(JSON.stringify(counts)!==JSON.stringify(data.counts))throw Error('快照记录数量与数据库不一致。');
      if(dest)rebase(db,data.oldRoot,dest);
      checkDatabase(db);
    }finally{db.close();}
    if(dest){
      if(inside(root,dest)||path.relative(root,dest)==='')throw Error('请选择工作台目录外的全新目录。');
      await rootPath(path.dirname(dest));
      await fs.mkdir(dest);
      await fs.mkdir(path.join(dest,'data'));
      await fs.copyFile(working,path.join(dest,'data','workbench.sqlite'));
      for(const {name,body} of data.files){
        const target=path.join(dest,...name.split('/'));
        await fs.mkdir(path.dirname(target),{recursive:true});
        await fs.writeFile(target,body,{flag:'wx'});
      }
      for(const name of await fs.readdir(root)){
        if(!(/^[-a-z0-9]+\.(?:mjs|ps1)$/iu.test(name)||['Start.cmd','text-only.toml','使用說明.txt'].includes(name)))continue;
        const file=path.join(root,name);
        if((await fs.lstat(file)).isFile())await fs.copyFile(file,path.join(dest,name));
      }
      await fs.cp(path.join(root,'ui'),path.join(dest,'ui'),{recursive:true,force:false,errorOnExist:true});
    }
    return {verified:true,folder:dest,counts,reauthorize:data.reauthorize,files:data.files.length};
  });
}

function eventConfig(store,thread,input){
  const {template,kind}=input;
  if(thread.direct_agent||!Number.isSafeInteger(template))throw Error('请在群聊选择本项目的工作流。');
  const definition=store.tasks.workflow(thread.project,template);
  const values=input.values??{};
  const sample={...values};
  for(const key of ['event_id','event_name'])if(Object.hasOwn(definition.parameters,key))sample[key]='测试';
  fillWorkflow(definition,sample);
  const common={template,kind,values};
  if(kind==='folder'){
    if(typeof input.source!=='string'||input.source.length>120||path.isAbsolute(input.source)||input.source.split(/[\\/]/).some(p=>!p||p==='..'||p==='.')&&input.source!=='.'){
      throw Error('请输入项目文件夹内的相对路径，使用 . 可监视项目根目录。');
    }
    return {...common,source:input.source};
  }
  if(kind==='sheet'){
    const id=Number(input.source);
    if(!Number.isSafeInteger(id)||store.work.resources.read(thread.project,id).kind!=='sheet')throw Error('请选择当前项目的共享表格。');
    return {...common,source:id};
  }
  if(kind==='gmail'){
    const connection=store.connection(Number(input.source));
    const query=String(input.query||'').trim();
    if(!gmail(connection)||!query||query.length>240){
      throw Error('请填写已授权的 Gmail 连接编号和明确的搜索条件。');
    }
    return {...common,source:connection.id,query};
  }
  throw Error('请选择事件来源。');
}

export function createDurability({store,root,appToken,launch}){
  const {db}=store;
  db.exec(`CREATE TABLE IF NOT EXISTS workflow_events(
    id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),thread INTEGER NOT NULL REFERENCES threads(id),
    config TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,initialized INTEGER NOT NULL DEFAULT 0,problem TEXT);
    CREATE TABLE IF NOT EXISTS workflow_event_seen(trigger INTEGER NOT NULL REFERENCES workflow_events(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL, name TEXT NOT NULL, job INTEGER,PRIMARY KEY(trigger,event_key));`);
  const seen=db.prepare('INSERT OR IGNORE INTO workflow_event_seen VALUES(?,?,?,NULL)');
  const records=db.prepare('SELECT * FROM workflow_events WHERE project=? ORDER BY id DESC');
  let busy=false,snapshotBusy=false;
  const gmailCheck=new Map();
  async function collect(item,config){
    if(config.kind==='folder'){
      const root=await rootPath(store.project(item.project).folder),folder=path.resolve(root,config.source);
      if(path.relative(root,folder)!==''&&!inside(root,folder))throw Error('目录超出项目范围。');
      await rootPath(folder);
      const files=(await fs.readdir(folder,{withFileTypes:true})).filter(e=>e.isFile()&&!e.name.startsWith('.'));
      if(files.length>10000)throw Error('监视目录文件太多，请选择较小目录。');
      return files.map(({name})=>({key:sha(name.toLowerCase()),id:name,name}));
    }
    if(config.kind==='sheet'){
      const current=store.work.resources.read(item.project,config.source),out=[];
      const head=db.prepare('SELECT max(CAST(event_key AS INTEGER)) AS version FROM workflow_event_seen WHERE trigger=?').get(item.id).version||0;
      for(let version=Math.max(1,item.initialized?head+1:current.version);version<=current.version;version++){
        out.push({key:String(version),id:String(version),name:current.name+' v'+version});
      }
      return out;
    }
    const connection=store.connection(config.source),entries=[];
    if(!gmail(connection))throw Error('Gmail 连接已移除，请重新设置触发器。');
    let next='',pages=0;
    const tokens=new Set();
    const signal=AbortSignal.timeout(60000);
    do{
      if(++pages>30||tokens.has(next))throw Error('Gmail 搜索未完整分页，请缩小搜索范围。');
      tokens.add(next);
      let page;
      await callExternalTool(connection,{query:config.query,pageSize:100,...(next?{pageToken:next}:{})},signal,'search_threads',appToken,{
        onPacket(result){
          const options=[result.structuredContent,...(result.content||[]).filter(part=>part.type==='text').map(part=>{
            try{return JSON.parse(part.text);}catch{return null;}
          })];
          page=options.flatMap(value=>[value,value?.data,value?.result]).find(value=>Array.isArray(value?.threads));
        }
      });
      if(!page)throw Error('Gmail 未提供可核验的邮件串清单或需要额外授权。');
      next=page.nextPageToken??page.next_page_token??'';
      for(const thread of page.threads){
        const id=thread.id??thread.threadId??thread.thread_id;
        if(typeof id!=='string'||!id)throw Error('Gmail 返回的部分邮件串缺少 ID。');
        entries.push({key:sha(id),id,name:'Gmail 邮件串 '+id});
      }
    }while(next);
    return entries;
  }
  async function tick(){
    if(busy)return;
    busy=true;
    try{
      for(const item of db.prepare('SELECT * FROM workflow_events WHERE enabled=1 ORDER BY id').all()){
        const config=JSON.parse(item.config);
        if(config.kind==='gmail'){
          if((gmailCheck.get(item.id)||0)>Date.now()-60000)continue;
          gmailCheck.set(item.id,Date.now());
        }
        try{
          const entries=await collect(item,config);
          const fresh=db.prepare('SELECT * FROM workflow_events WHERE id=? AND enabled=1').get(item.id);
          if(!fresh)continue;
          let launched=0;
          for(const entry of entries){
            if(launched>=4)break;
            db.exec('BEGIN IMMEDIATE');
            try{
              const inserted=seen.run(item.id,entry.key,entry.name);
              if(inserted.changes&&fresh.initialized){
                const thread=store.thread(item.thread),template=store.tasks.workflow(item.project,config.template),values={...config.values};
                if(Object.hasOwn(template.parameters,'event_id'))values.event_id=entry.id;
                if(Object.hasOwn(template.parameters,'event_name'))values.event_name=entry.name;
                const job=launch(thread,config.template,values,'事件触发「'+template.name+'」 · '+entry.name);
                db.prepare('UPDATE workflow_event_seen SET job=? WHERE trigger=? AND event_key=?').run(job,item.id,entry.key);
                launched++;
              }
              db.exec('COMMIT');
            }catch(error){db.exec('ROLLBACK');throw error;}
          }
          db.prepare('UPDATE workflow_events SET initialized=1,problem=NULL WHERE id=?').run(item.id);
        }catch(error){db.prepare('UPDATE workflow_events SET problem=? WHERE id=?').run(error.message,item.id);}
      }
    }finally{busy=false;}
  }
  return {
    tick,keepAlive:()=>Boolean(db.prepare('SELECT 1 FROM workflow_events WHERE enabled=1 LIMIT 1').get()),
    async request(method,route,thread,input){
      if(route==='/durability/events'){
        if(method==='POST'){
          const config=eventConfig(store,thread,input);
          db.prepare('INSERT INTO workflow_events(project,thread,config) VALUES(?,?,?)').run(thread.project,thread.id,JSON.stringify(config));
          void tick();
        }else if(method!=='GET')throw Error('不支持此操作。');
        return {templates:store.tasks.workflows(thread.project),items:records.all(thread.project).map(({config,...item})=>({...item,...JSON.parse(config),
          recent:db.prepare('SELECT name,job FROM workflow_event_seen WHERE trigger=? AND job IS NOT NULL ORDER BY job DESC LIMIT 6').all(item.id)})),
          connections:store.connections().filter(gmail).map(({id,name})=>({id,name}))};
      }
      const item=route.match(/^\/durability\/events\/(\d+)$/);
      if(item&&method==='POST'){
        const enabled=input.enabled;
        if(typeof enabled!=='boolean'||!db.prepare('UPDATE workflow_events SET enabled=? WHERE id=? AND project=?').run(Number(enabled),Number(item[1]),thread.project).changes)
          throw Error('找不到当前项目的触发器。');
        if(enabled)void tick();
        return {enabled};
      }
      if(method!=='POST'||!['/durability/backup','/durability/verify','/durability/restore'].includes(route))throw Error('未知的快照操作。');
      if(snapshotBusy)throw Error('已有快照操作进行中。');
      snapshotBusy=true;
      try{
        if(route==='/durability/backup')return await makeSnapshot({store,root},input);
        return await restoreSnapshot(root,input,route==='/durability/verify');
      }finally{snapshotBusy=false;}
    }
  };
}
