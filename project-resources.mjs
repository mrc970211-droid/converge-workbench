import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,lstatSync,realpathSync,linkSync,unlinkSync,writeFileSync,readFileSync} from 'node:fs';

const cell=/^([A-Z]{1,2})([1-9]\d{0,3})$/;
const now=()=>new Date().toISOString();
const valueAt=(fields,key)=>Object.hasOwn(fields,key)?fields[key]:null;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function text(value,label,limit){
  if(typeof value!=='string'||!value.trim()||value.trim().length>limit)throw Error(label+'无效。');
  return value.trim();
}
function columnIndex(column){
  return [...column].reduce((sum,letter)=>sum*26+letter.charCodeAt(0)-64,0)-1;
}
function validateFields(kind,values){
  if(!values||typeof values!=='object'||Array.isArray(values))throw Error('请提供按单元格或章节名索引的内容。');
  const fields=Object.create(null);
  for(const [raw,value] of Object.entries(values)){
    const key=kind==='sheet'?raw.toUpperCase():raw.trim();
    if(Object.hasOwn(fields,key)||!key||key.length>120||/[\u0000-\u001F]/u.test(key)||
       ['__proto__','prototype','constructor'].includes(key)||(kind==='sheet'&&!cell.test(key)))throw Error('单元格或章节名无效或重复。');
    if(value!==null&&(typeof value!=='string'||value.length>24000))throw Error('每项内容最多 24,000 字，删除请传 null。');
    fields[key]=value;
  }
  if(JSON.stringify(fields).length>512000||Object.keys(fields).length>5000)throw Error('每份共享资料最多 5,000 项、512,000 字。');
  return fields;
}
function exportBytes(resource,fields){
  if(resource.kind==='document')return Buffer.from('# '+resource.name+'\n\n'+Object.entries(fields)
    .map(([section,body])=>'## '+section+'\n\n'+body+'\n').join('\n'));
  let width=0,height=0;
  const grid=new Map();
  for(const [key,value] of Object.entries(fields)){
    const [,col,row]=key.match(cell),x=columnIndex(col),y=Number(row)-1;
    width=Math.max(width,x+1);height=Math.max(height,y+1);
    grid.set(y+':'+x,/[",\r\n]/u.test(value)?'"'+value.replaceAll('"','""')+'"':value);
  }
  if(width*height>500000)throw Error('表格范围超过 500,000 格，请分表保存。');
  const rows=Array.from({length:height},(_,y)=>Array.from({length:width},(_,x)=>grid.get(y+':'+x)||'').join(','));
  return Buffer.from('\uFEFF'+rows.join('\r\n')+(height?'\r\n':''));
}

// Each published revision is a separate file. An external editor never races a rename over its open document.
function materialize(folder,resource,version,fields){
  mkdirSync(folder,{recursive:true});
  const root=realpathSync(folder);
  const directory=path.join(root,'协作资料');
  try{mkdirSync(directory);}catch(error){if(error.code!=='EEXIST')throw error;}
  if(lstatSync(directory).isSymbolicLink()||realpathSync(directory)!==directory)throw Error('共享资料目录不能是链接。');
  const bytes=exportBytes(resource,fields);
  const file=path.join(directory,resource.id+'-'+resource.name.replace(/[\\/:*?"<>|\x00-\x1f]/gu,'_').slice(0,48)+
    '-v'+version+'-'+digest(bytes).slice(0,12)+(resource.kind==='sheet'?'.csv':'.md'));
  const temporary=path.join(directory,'.'+randomUUID()+'.tmp');
  writeFileSync(temporary,bytes,{flag:'wx'});
  try{
    try{linkSync(temporary,file);}
    catch(error){
      if(error.code!=='EEXIST')throw error;
      if(!lstatSync(file).isFile()||!readFileSync(file).equals(bytes))throw Error('同名的版本文件已被外部修改，原文件已保留。');
    }
  }finally{unlinkSync(temporary);}
  return path.relative(folder,file);
}

export function projectResources(db,work){
  db.exec([
    'CREATE TABLE IF NOT EXISTS shared_resources(id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),name TEXT NOT NULL,kind TEXT NOT NULL,UNIQUE(project,name))',
    'CREATE TABLE IF NOT EXISTS shared_revisions(resource INTEGER NOT NULL REFERENCES shared_resources(id),version INTEGER NOT NULL,fields TEXT NOT NULL,author TEXT NOT NULL,reason TEXT NOT NULL,file TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(resource,version))',
    'CREATE TABLE IF NOT EXISTS shared_conflicts(id INTEGER PRIMARY KEY,resource INTEGER NOT NULL REFERENCES shared_resources(id),base INTEGER NOT NULL,seen INTEGER NOT NULL,field TEXT NOT NULL,proposed TEXT,author TEXT NOT NULL,reason TEXT NOT NULL,created TEXT NOT NULL,resolved INTEGER,resolved_by TEXT)',
    'CREATE INDEX IF NOT EXISTS conflict_resource ON shared_conflicts(resource,resolved)',
  ].join(';'));
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  function meta(project,id){
    const resource=db.prepare('SELECT * FROM shared_resources WHERE project=? AND id=?').get(project,id);
    if(!resource)throw Error('共享资料不在这个项目。');
    return resource;
  }
  function revision(resource,version){
    const row=version===undefined?db.prepare('SELECT * FROM shared_revisions WHERE resource=? ORDER BY version DESC LIMIT 1').get(resource):
      db.prepare('SELECT * FROM shared_revisions WHERE resource=? AND version=?').get(resource,version);
    if(!row)throw Error('找不到所读的资料版本。');
    return {...row,fields:JSON.parse(row.fields)};
  }
  function append(resource,version,author,reason,fields){
    const folder=db.prepare('SELECT folder FROM projects WHERE id=?').get(resource.project).folder;
    validateFields(resource.kind,fields);
    const file=materialize(folder,resource,version,fields);
    db.prepare('INSERT INTO shared_revisions VALUES(?,?,?,?,?,?,?)').run(resource.id,version,JSON.stringify(fields),author,reason,file,now());
    return version;
  }
  function conflictList(id){
    return db.prepare('SELECT c.*,b.fields AS original,s.fields AS observed FROM shared_conflicts c JOIN shared_revisions b ON b.resource=c.resource AND b.version=c.base JOIN shared_revisions s ON s.resource=c.resource AND s.version=c.seen WHERE c.resource=? AND c.resolved IS NULL ORDER BY c.id').all(id)
      .map(({original,observed,...row})=>({...row,original:valueAt(JSON.parse(original),row.field),observed:valueAt(JSON.parse(observed),row.field)}));
  }
  return {
    list(project){
      return db.prepare('SELECT r.*,max(v.version) AS version,(SELECT count(*) FROM shared_conflicts WHERE resource=r.id AND resolved IS NULL) AS conflicts FROM shared_resources r JOIN shared_revisions v ON v.resource=r.id WHERE r.project=? GROUP BY r.id ORDER BY r.id DESC').all(project);
    },
    read(project,id,version){
      const resource=meta(project,id),data=revision(id,version);
      return {...resource,...data,conflicts:conflictList(id)};
    },
    create(project,{name,kind,fields={}},author){
      name=text(name,'资料名称',80);
      if(/[\u0000-\u001F]/u.test(name)||!['sheet','document'].includes(kind))throw Error('请选择共享文档或表格，并填写有效名称。');
      return transaction(()=>{
        if(db.prepare('SELECT 1 FROM shared_resources WHERE project=? AND name=?').get(project,name))throw Error('同名共享资料已存在，请读取当前版本。');
        const resource=db.prepare('INSERT INTO shared_resources(project,name,kind) VALUES(?,?,?) RETURNING *').get(project,name,kind);
        const initial=validateFields(kind,fields);
        for(const key of Object.keys(initial))if(initial[key]===null)delete initial[key];
        append(resource,1,author,'建立资料',initial);
        return this.read(project,resource.id);
      });
    },
    patch(project,id,{base,fields,reason},author){
      reason=text(reason,'修改说明',500);
      if(!Number.isSafeInteger(base)||base<1)throw Error('修改时必须提供读取的版本。');
      return transaction(()=>{
        const resource=meta(project,id),old=revision(id,base),head=revision(id),next=Object.assign(Object.create(null),head.fields);
        const changes=validateFields(resource.kind,fields),applied=[],conflicts=[];
        for(const [field,proposed] of Object.entries(changes)){
          const current=valueAt(next,field),initial=valueAt(old.fields,field);
          if(current===proposed)continue;
          if(current!==initial){
            const existing=db.prepare('SELECT id FROM shared_conflicts WHERE resource=? AND base=? AND seen=? AND field=? AND proposed IS ? AND author=? AND resolved IS NULL').get(id,base,head.version,field,proposed,author);
            const row=existing||db.prepare('INSERT INTO shared_conflicts(resource,base,seen,field,proposed,author,reason,created) VALUES(?,?,?,?,?,?,?,?) RETURNING id')
              .get(id,base,head.version,field,proposed,author,reason,now());
            conflicts.push(row.id);
          }else{
            if(proposed===null)delete next[field];else next[field]=proposed;
            applied.push(field);
          }
        }
        const version=applied.length?append(resource,head.version+1,author,reason,next):head.version;
        return {id,version,applied,conflicts};
      });
    },
    resolve(project,id,{conflict,base,choice,value},author){
      return transaction(()=>{
        const resource=meta(project,id),head=revision(id);
        if(base!==head.version)throw Error('资料已有更新，请重新读取再处理冲突。');
        const row=db.prepare('SELECT * FROM shared_conflicts WHERE resource=? AND id=? AND resolved IS NULL').get(id,conflict);
        if(!row||!['keep','proposed','custom'].includes(choice))throw Error('冲突已处理或选项无效。');
        const selected=choice==='keep'?valueAt(head.fields,row.field):choice==='proposed'?row.proposed:value;
        validateFields(resource.kind,{[row.field]:selected});
        const next=Object.assign(Object.create(null),head.fields);
        if(selected===null)delete next[row.field];else next[row.field]=selected;
        const version=selected===valueAt(head.fields,row.field)?base:append(resource,base+1,author,'处理冲突 #'+row.id,next);
        db.prepare('UPDATE shared_conflicts SET resolved=?,resolved_by=? WHERE id=?').run(version,author,row.id);
        return {id,version,conflict,resolved:true};
      });
    },
    recordDecision(project,{title,body,expected,sourceThread=null,sourceMessage=null}){
      title=text(title,'决定主题',120);body=text(body,'决定内容',8000);
      const normalize=value=>value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
      return transaction(()=>{
        if(sourceMessage!==null){
          const source=db.prepare('SELECT m.sender,t.project,t.direct_agent FROM messages m JOIN threads t ON t.id=m.thread WHERE m.id=? AND m.thread=?').get(sourceMessage,sourceThread);
          if(source?.sender!=='user'||(source.project!==project&&source.direct_agent!=='steward'))throw Error('项目决定必须引用当前对话中的用户消息。');
        }
        const matches=work.notes(project).filter(n=>normalize(n.title)===normalize(title));
        const current=matches[0];
        if(expected!==undefined&&expected!==(current?.version||0))throw Error('决定已有更新，请读取最新版本后再修改。');
        // Retain duplicate legacy threads as retired history before choosing the current topic.
        for(const duplicate of matches.slice(1))work.saveNote(project,{id:duplicate.id,retired:true,sourceThread,sourceMessage});
        if(current?.body===body)return current;
        return work.saveNote(project,{id:current?.id,title:current?.title||title,body,sourceThread,sourceMessage});
      });
    }
  };
}

export function resourceToolDefinitions(tool){
  const str={type:'string'},id={type:'integer',minimum:1},base={type:'integer',minimum:0};
  return [
    tool('list_shared_resources','列出本项目共享文档与表格、版本及待处理冲突。',{},[],true),
    tool('read_shared_resource','读取一个共享版本。fields 是单元格或章节，next_offset 可续读。',{id,version:id,offset:base},['id'],true),
    tool('create_shared_resource','建立本项目协作文档或表格，初始内容用 JSON 对象表示。',{name:str,kind:{type:'string',enum:['sheet','document']},fields_json:str},['name','kind']),
    tool('patch_shared_resource','按读到的 base 版本提交。fields_json 例如 {"A1":"值"} 或 {"章节":"正文"}，null 删除；无冲突部分合并，重叠部分保留供处理。',{id,base:id,fields_json:str,reason:str},['id','base','fields_json','reason']),
    tool('resolve_shared_conflict','用最新版本号处理本项目的一处冲突。keep 保留当前，proposed 采用待合并提案，custom 填入新值。',{id,base:id,conflict:id,choice:{type:'string',enum:['keep','proposed','custom']},value:str},['id','base','conflict','choice']),
    tool('record_project_decision','用户明确更改约定时，以相同主题及已读版本创建新决定，引用当前用户原话。先用 list_project_knowledge 查现行版本，新增主题传 expected=0。',{title:str,body:str,expected:base},['title','body','expected'])
  ];
}
function parseFields(raw){
  try{return JSON.parse(raw);}catch{throw Error('请提供有效的字段 JSON 对象。');}
}
export function resourceRead(store,grant,name,args){
  const resources=store.work.resources;
  if(name==='list_shared_resources')return {resources:resources.list(grant.scope)};
  if(name==='read_shared_resource'){
    const {fields,conflicts,...record}=resources.read(grant.scope,args.id,args.version);
    const entries=Object.entries(fields),start=args.offset??0,chunk=[];
    let size=0;
    for(const entry of entries.slice(start)){
      if(chunk.length&&(size+entry[1].length>24000||chunk.length>=200))break;
      chunk.push(entry);size+=entry[1].length;
    }
    return {...record,fields:Object.fromEntries(chunk),total_fields:entries.length,
      next_offset:start+chunk.length<entries.length?start+chunk.length:null,
      conflicts:conflicts.map(({id,field,base,seen,author,reason})=>({id,field,base,seen,author,reason}))};
  }
}
export function resourceOperation(store,grant,name,args){
  const resources=store.work.resources,project=grant.scope,author=grant.agent.id;
  if(name==='create_shared_resource')return {target:'新建共享资料「'+args.name+'」',changes:true,run:()=>{
    const {id,name,version,file}=resources.create(project,{...args,fields:parseFields(args.fields_json??'{}')},author);
    return {id,name,version,file};
  }};
  if(name==='patch_shared_resource')return {target:'修改共享资料 #'+args.id+' · '+args.reason,changes:true,
    run:()=>resources.patch(project,args.id,{...args,fields:parseFields(args.fields_json)},author)};
  if(name==='resolve_shared_conflict')return {target:'处理共享资料 #'+args.id+' 的冲突 #'+args.conflict,changes:true,
    run:()=>resources.resolve(project,args.id,args,author)};
  if(name==='record_project_decision')return {target:'更新项目决定「'+args.title+'」',changes:true,run:()=>{
    let source=store.message(grant.thread.id,grant.turn??0);
    if(source?.sender!=='user'&&source?.turn_id)source=store.message(grant.thread.id,source.turn_id);
    if(source?.sender!=='user')throw Error('没有可引用的用户消息。');
    return resources.recordDecision(project,{...args,sourceThread:grant.thread.id,sourceMessage:source.id});
  }};
}

export async function resourceHttp({store,thread,url,req,res,readBody}){
  const send=(status,body)=>{
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(body));
  };
  const route=/^\/project-resources\/files(?:\/([1-9]\d*)(?:\/(conflicts|download)(?:\/([1-9]\d*))?)?)?$/.exec(url.pathname);
  if(!route)return send(404,{error:'未知资料接口。'});
  try{
    const resources=store.work.resources,project=thread.project,id=Number(route[1]),kind=route[2];
    if(req.method==='GET'&&!id)return send(200,resources.list(project));
    if(req.method==='POST'&&!id)return send(201,resources.create(project,await readBody(req),'user'));
    if(req.method==='GET'&&id){
      const version=route[3]?Number(route[3]):url.searchParams.has('version')?Number(url.searchParams.get('version')):undefined;
      const record=resources.read(project,id,version);
      if(kind==='download'){
        const filename=encodeURIComponent(path.basename(record.file));
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+filename,'Cache-Control':'no-store'});
        return res.end(exportBytes(record,record.fields));
      }
      if(!kind)return send(200,record);
    }
    if(req.method==='PATCH'&&id&&!kind)return send(200,resources.patch(project,id,await readBody(req),'user'));
    if(req.method==='POST'&&kind==='conflicts')return send(200,resources.resolve(project,id,await readBody(req),'user'));
    return send(405,{error:'该操作不支持。'});
  }catch(error){
    // Match the existing change() helper's text/plain validation error contract.
    res.writeHead(400,{'Content-Type':'text/plain; charset=utf-8'});
    res.end(error.message);
  }
}
