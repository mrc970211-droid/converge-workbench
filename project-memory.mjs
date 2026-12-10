import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import path from 'node:path';

const now=()=>new Date().toISOString();
const slug=value=>value.replace(/[^\p{L}\p{N}_-]/gu,'-').slice(0,45)||'记录';
const maxLength=64000;
const limitedText=(value,max)=>Array.from(String(value||'')).slice(0,max).join('');

function managedFile(root,relative){
  const parts=relative.split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'))throw Error('记忆路径无效。');
  const home=realpathSync(root);
  let location=home;
  for(const [index,part] of parts.entries()){
    location=path.join(location,part);
    if(existsSync(location)){
      if(lstatSync(location).isSymbolicLink())throw Error('记忆目录不能包含文件链接。');
      const resolved=path.relative(home,realpathSync(location));
      if(resolved.startsWith('..')||path.isAbsolute(resolved))throw Error('记忆文件超出项目目录。');
    }else if(index<parts.length-1)mkdirSync(location);
  }
  return location;
}

function template(name,kind){
  if(kind==='project')return '# '+name+' 项目记忆\n\n## 目标\n\n## 重要决定\n\n## 规则\n\n## 当前进度\n\n## 子项目\n';
  if(kind==='plan')return '# '+name+' 分工与规格\n\n| 任务 | 负责人 | 输入 | 输出 | 完成标准 | 状态 |\n| --- | --- | --- | --- | --- | --- |\n';
  if(kind==='sub')return '# '+name+' 子项目记忆\n\n## 范围\n\n## 进度\n\n## 待办\n\n## 已知问题\n';
  return '# '+name+' 工作笔记\n\n## 角色\n\n## 任务记录\n\n## 经验与后续事项\n';
}

// Preserve the full revision in SQLite and derive a bounded, deterministic reading copy.
function compact(content){
  const lines=content.split('\n');
  if(lines.length<=300)return content;
  const head=lines.slice(0,24);
  const tail=lines.slice(-68);
  return [...head,'','> 已保留早期内容的历史版本。以下为最近的记录。','',...tail].join('\n');
}

export function projectMemory(db){
  db.exec(`CREATE TABLE IF NOT EXISTS memory_documents(
    id TEXT PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),kind TEXT NOT NULL,key TEXT NOT NULL,
    path TEXT NOT NULL,title TEXT NOT NULL,owner TEXT,version INTEGER NOT NULL DEFAULT 0,UNIQUE(project,kind,key));
    CREATE TABLE IF NOT EXISTS memory_versions(
    doc TEXT NOT NULL REFERENCES memory_documents(id),version INTEGER NOT NULL,body TEXT NOT NULL,created TEXT NOT NULL,
    actor TEXT NOT NULL,source INTEGER,reason TEXT NOT NULL,PRIMARY KEY(doc,version));
    CREATE UNIQUE INDEX IF NOT EXISTS memory_source_once ON memory_versions(doc,source) WHERE source IS NOT NULL;`);
  db.exec(`CREATE TABLE IF NOT EXISTS quarantined_memory_documents(
      id TEXT PRIMARY KEY,project INTEGER NOT NULL,kind TEXT NOT NULL,key TEXT NOT NULL,
      path TEXT NOT NULL,title TEXT NOT NULL,owner TEXT,version INTEGER NOT NULL,quarantined_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quarantined_memory_versions(
      doc TEXT NOT NULL REFERENCES quarantined_memory_documents(id),version INTEGER NOT NULL,body TEXT NOT NULL,
      created TEXT NOT NULL,actor TEXT NOT NULL,source INTEGER,reason TEXT NOT NULL,PRIMARY KEY(doc,version));`);
  const orphanDocuments='SELECT m.id FROM memory_documents m WHERE NOT EXISTS(SELECT 1 FROM projects p WHERE p.id=m.project)';
  db.exec('SAVEPOINT quarantine_unlinked_memory');
  try{
    db.prepare(`INSERT INTO quarantined_memory_documents SELECT *,? FROM memory_documents WHERE id IN (${orphanDocuments})`).run(now());
    db.exec(`INSERT INTO quarantined_memory_versions SELECT * FROM memory_versions WHERE doc IN (${orphanDocuments});
      DELETE FROM memory_versions WHERE doc IN (${orphanDocuments});
      DELETE FROM memory_documents WHERE id IN (${orphanDocuments});
      RELEASE quarantine_unlinked_memory`);
  }catch(error){
    db.exec('ROLLBACK TO quarantine_unlinked_memory; RELEASE quarantine_unlinked_memory');
    throw error;
  }
  const projectRow=db.prepare('SELECT * FROM projects WHERE id=?');
  const known=db.prepare('SELECT * FROM memory_documents WHERE project=? AND kind=? AND key=?');
  const latest=db.prepare('SELECT * FROM memory_versions WHERE doc=? AND version=?');
  const find=db.prepare('SELECT * FROM memory_documents WHERE project=? AND id=?');
  function ensureDocument(project,kind,key,title,owner=null){
    const saved=known.get(project.id,kind,key);
    if(saved){
      const file=managedFile(project.folder,saved.path);
      if(!existsSync(file))writeFileSync(file,latest.get(saved.id,saved.version).body,{flag:'wx'});
      return saved;
    }
    const id=randomUUID();
    const relative=kind==='project'?'memory/project.md':kind==='plan'?'PLAN.md':
      'memory/'+(kind==='agent'?'agents':'sub')+'/'+slug(title)+'-'+id.slice(0,8)+'.md';
    const file=managedFile(project.folder,relative);
    const body=existsSync(file)?limitedText(readFileSync(file,'utf8'),maxLength):template(title,kind);
    db.prepare('INSERT INTO memory_documents VALUES(?,?,?,?,?,?,?,1)').run(id,project.id,kind,key,relative,title,owner);
    db.prepare('INSERT INTO memory_versions VALUES(?,1,?,? ,?,NULL,?)').run(id,body,now(),'workbench','创建记忆');
    if(!existsSync(file))writeFileSync(file,body,{flag:'wx'});
    return known.get(project.id,kind,key);
  }
  function project(id){
    const row=projectRow.get(id);
    if(!row)throw Error('找不到项目。');
    mkdirSync(row.folder,{recursive:true});
    return row;
  }
  function ensure(id){
    const row=project(id);
    ensureDocument(row,'project','',row.name);
    ensureDocument(row,'plan','',row.name);
    for(const {id:agent,name} of db.prepare('SELECT id,name FROM agents WHERE project=?').iterate(id)){
      ensureDocument(row,'agent',agent,name,agent);
    }
    for(const {name} of db.prepare('SELECT name FROM project_sections WHERE project=?').iterate(id)){
      ensureDocument(row,'sub',name,name);
    }
    return row;
  }
  const current=doc=>({...doc,...latest.get(doc.id,doc.version)});
  function savedDocuments(id,actor){
    const agent=actor&&db.prepare('SELECT id,section FROM agents WHERE id=? AND project=?').get(actor,id);
    return db.prepare("SELECT * FROM memory_documents WHERE project=? ORDER BY CASE kind WHEN 'project' THEN 0 WHEN 'plan' THEN 1 WHEN 'sub' THEN 2 ELSE 3 END,title").all(id)
      .filter(doc=>!actor||doc.kind==='project'||doc.kind==='plan'||(doc.kind==='agent'&&doc.owner===actor)||
        (doc.kind==='sub'&&(doc.owner===actor||doc.key===agent?.section)))
      .map(doc=>current(doc));
  }
  function list(id,actor){
    ensure(id);
    return savedDocuments(id,actor);
  }
  function publish(row,doc,body){
    const file=managedFile(row.folder,doc.path),temp=file+'.'+randomUUID()+'.tmp';
    try{writeFileSync(temp,body,{flag:'wx'});renameSync(temp,file);}
    finally{rmSync(temp,{force:true});}
  }
  function change(id,docId,{body,expected,actor='user',source=null,approved=false,reason='更新记忆'}){
    const row=ensure(id),doc=find.get(id,docId);
    if(!doc)throw Error('找不到这份项目记忆。');
    if(actor!=='user'&&!approved&&doc.owner!==actor&&!(actor==='steward'&&['plan','project'].includes(doc.kind))){
      throw Error('当前 Bot 无权写入这份记忆，请提交修改请求。');
    }
    if(typeof body!=='string'||!body.trim()||body.length>maxLength)throw Error('记忆内容需在 64,000 字以内。');
    if(source!==null&&db.prepare('SELECT 1 FROM memory_versions WHERE doc=? AND source=?').get(doc.id,source))return current(doc);
    if(expected!==doc.version)throw Error('记忆已有新版本，请刷新后再提交。');
    const timestamp=now(),next=doc.version+1,reading=compact(body);
    db.exec('SAVEPOINT write_project_memory');
    try{
      const write=db.prepare('INSERT INTO memory_versions VALUES(?,?,?,?,?,?,?)');
      write.run(doc.id,next,body,timestamp,actor,source,reason);
      if(reading!==body)write.run(doc.id,next+1,reading,timestamp,actor,null,'整理为阅读摘要，原文保存在上一版本');
      db.prepare('UPDATE memory_documents SET version=? WHERE id=?').run(next+Number(reading!==body),doc.id);
      publish(row,doc,reading);
      db.exec('RELEASE write_project_memory');
    }catch(error){db.exec('ROLLBACK TO write_project_memory; RELEASE write_project_memory');throw error;}
    return current(find.get(id,docId));
  }
  return {
    ensure,list,savedDocuments,change,
    history(id,doc){
      if(!find.get(id,doc))throw Error('找不到这份项目记忆。');
      return db.prepare('SELECT version,created,actor,source,reason FROM memory_versions WHERE doc=? ORDER BY version DESC').all(doc);
    },
    version(id,doc,version){
      if(!find.get(id,doc))throw Error('找不到这份项目记忆。');
      const row=latest.get(doc,version);
      if(!row)throw Error('找不到该历史版本。');
      return row;
    },
    assign(id,docId,owner){
      const doc=find.get(id,docId);
      if(!doc||doc.kind!=='sub')throw Error('请选择子项目记忆。');
      if(owner!==null&&!db.prepare('SELECT 1 FROM agents WHERE project=? AND id=?').get(id,owner))throw Error('请选择同项目的 Bot。');
      db.prepare('UPDATE memory_documents SET owner=? WHERE id=?').run(owner,doc.id);
      return current(find.get(id,docId));
    },
    rename(id,kind,key,title,newKey=key){
      db.prepare('UPDATE memory_documents SET key=?,title=? WHERE project=? AND kind=? AND key=?').run(newKey,title,id,kind,key);
    },
    record(id,agent,source,{title,output}){
      ensure(id);const doc=known.get(id,'agent',agent);
      if(!doc)return;
      const snapshot=current(doc);
      const item='\n\n### '+now().slice(0,10)+' '+limitedText(title,160).replace(/[\r\n]/g,' ')+'\n'+
        limitedText(output,900)+'\n\n来源消息 #'+source+'\n';
      return change(id,doc.id,{body:snapshot.body+item,expected:doc.version,actor:agent,source,reason:'已验收的任务回执'});
    },
    protectedPath(relative){
      const pieces=relative.replaceAll('\\','/').toLowerCase().split('/').filter(part=>part&&part!=='.');
      return pieces.some(part=>part==='memory'||part==='plan.md');
    }
  };
}
