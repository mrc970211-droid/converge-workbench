import {createHash} from 'node:crypto';
import {crc32,inflateRawSync} from 'node:zlib';
import {posix} from 'node:path';

export const maxSkillUpload=16*1024*1024;
const maxFile=4*1024*1024,maxTotal=12*1024*1024,maxEntries=128;
const slugPattern=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const utf8=new TextDecoder('utf-8',{fatal:true});

function fileName(value){
  const parts=value.split('/');
  if(value.length>240||parts.some(part=>!part||part==='.'||part==='..'||/[\\:*?"<>|\x00-\x1f]/.test(part)||/[ .]$/.test(part))){
    throw Error('技能包含有无效路径。');
  }
  return value;
}

export function readSkillText(bytes){
  try{
    const text=utf8.decode(bytes);
    if(!text.includes('\0')&&text.length<=48000)return text;
  }catch{}
  throw Error('该文件无法作为技能文本读取。');
}

function yamlValue(header,key){
  const lines=header.split('\n');
  const line=lines.findIndex(item=>item.startsWith(key+':'));
  if(line<0)return '';
  const value=lines[line].slice(key.length+1).trim();
  if(/^[>|][-+]?\s*(?:#.*)?$/.test(value)){
    const block=[];
    for(const part of lines.slice(line+1)){
      if(part&&!/^\s/.test(part))break;
      block.push(part.trim());
    }
    return block.join(value[0]==='>'?' ':'\n').trim();
  }
  if(value.startsWith('"')){
    const quoted=value.match(/^"(?:[^"\\]|\\.)*"/)?.[0];
    if(quoted)return JSON.parse(quoted);
  }
  if(value.startsWith("'")){
    const quoted=value.match(/^'(?:[^']|'')*'/)?.[0];
    if(quoted)return quoted.slice(1,-1).replaceAll("''","'");
  }
  return value.replace(/\s+#.*$/,'');
}

function zipFiles(bytes){
  let end=bytes.length-22;
  const minimum=Math.max(0,end-65535);
  for(;end>=minimum;end--){
    if(bytes.readUInt32LE(end)===0x06054b50&&end+22+bytes.readUInt16LE(end+20)===bytes.length)break;
  }
  if(end<minimum||bytes.readUInt16LE(end+4)||bytes.readUInt16LE(end+6))throw Error('无法读取 ZIP 技能包。');
  const count=bytes.readUInt16LE(end+10),start=bytes.readUInt32LE(end+16);
  if(!count||count>maxEntries||bytes.readUInt16LE(end+8)!==count||start+bytes.readUInt32LE(end+12)!==end){
    throw Error('ZIP 技能包目录无效或包含过多文件。');
  }
  const files=[];
  let total=0,position=start;
  for(let index=0;index<count;index++){
    if(position+46>end||bytes.readUInt32LE(position)!==0x02014b50)throw Error('ZIP 技能包目录损坏。');
    const flags=bytes.readUInt16LE(position+8),method=bytes.readUInt16LE(position+10);
    const checksum=bytes.readUInt32LE(position+16),compressed=bytes.readUInt32LE(position+20);
    const size=bytes.readUInt32LE(position+24),length=bytes.readUInt16LE(position+28);
    const attributes=bytes.readUInt32LE(position+38),offset=bytes.readUInt32LE(position+42);
    const nameEnd=position+46+length;
    const next=nameEnd+bytes.readUInt16LE(position+30)+bytes.readUInt16LE(position+32);
    if(next>end||bytes.readUInt16LE(position+34)||flags&1||((attributes>>>16)&0xf000)===0xa000){
      throw Error('技能包不支持加密、分卷或符号链接。');
    }
    const name=utf8.decode(bytes.subarray(position+46,nameEnd));
    position=next;
    if(name.endsWith('/')){fileName(name.slice(0,-1));continue;}
    fileName(name);
    total+=size;
    if(size>maxFile||total>maxTotal||(method!==0&&method!==8)||offset+30>start||bytes.readUInt32LE(offset)!==0x04034b50){
      throw Error('ZIP 技能包文件超出限制或格式不受支持。');
    }
    const data=offset+30+bytes.readUInt16LE(offset+26)+bytes.readUInt16LE(offset+28);
    if(data+compressed>start)throw Error('ZIP 技能包文件损坏。');
    const raw=bytes.subarray(data,data+compressed);
    const content=method===0?raw:inflateRawSync(raw,{maxOutputLength:Math.max(1,size)});
    if(content.length!==size||crc32(content)!==checksum)throw Error('ZIP 文件校验失败。');
    files.push([name,content]);
  }
  return files;
}

export async function importSkill(bytes,contentType){
  const type=contentType?.split(';')[0];
  let files;
  if(type==='application/zip')files=zipFiles(bytes);
  else if(type==='multipart/form-data'){
    const form=await new Response(bytes,{headers:{'Content-Type':contentType}}).formData();
    if([...form].length>maxEntries)throw Error('技能包文件太多。');
    files=[];
    for(const [name,file] of form){
      if(!name.startsWith('file:')||typeof file==='string'||file.size>maxFile)throw Error('技能包文件格式无效。');
      files.push([fileName(name.slice(5)),Buffer.from(await file.arrayBuffer())]);
    }
  }else if(type==='text/markdown')files=[['SKILL.md',bytes]];
  else throw Error('请选择 SKILL.md、技能文件夹或 ZIP。');

  files=files.filter(([name])=>!name.startsWith('__MACOSX/')&&!['.DS_Store','Thumbs.db'].includes(posix.basename(name)));
  const roots=files.filter(([name])=>posix.basename(name)==='SKILL.md');
  if(roots.length!==1)throw Error('每次导入一个技能包，包内需要一份 SKILL.md。');
  const folder=posix.dirname(roots[0][0]);
  if(folder!=='.'){
    const prefix=folder+'/';
    if(!files.every(([name])=>name.startsWith(prefix)))throw Error('请把所有技能文件放在 SKILL.md 所在目录内。');
    files=files.map(([name,data])=>[name.slice(prefix.length),data]);
  }
  const seen=new Set();
  let total=0;
  for(const [name,data] of files){
    const key=fileName(name).toLowerCase();
    total+=data.length;
    if(seen.has(key)||data.length>maxFile||total>maxTotal)throw Error('技能包文件重名或超出大小限制。');
    seen.add(key);
  }
  const body=readSkillText(roots[0][1]);
  const header=body.replace(/\r\n/g,'\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1];
  if(!header)throw Error('请在 SKILL.md 开头填写 name 和 description。');
  const name=yamlValue(header,'name'),description=yamlValue(header,'description');
  if(!slugPattern.test(name)||name.length>64||!description||description.length>1024){
    throw Error('技能需要有效的 name 和 description。name 用小写字母、数字和连字符。');
  }
  files.sort(([a],[b])=>a.localeCompare(b,'en'));
  const digest=createHash('sha256').update(JSON.stringify(files.map(([file,data])=>[file,createHash('sha256').update(data).digest('hex')]))).digest('hex');
  return {name,description,body,digest,files};
}

export function skillLibrary(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_skill_versions(
      name TEXT NOT NULL,version INTEGER NOT NULL,description TEXT NOT NULL,body TEXT NOT NULL,
      digest TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(name,version)
    );
    CREATE TABLE IF NOT EXISTS library_skill_files(
      name TEXT NOT NULL,version INTEGER NOT NULL,path TEXT NOT NULL,bytes BLOB NOT NULL,
      PRIMARY KEY(name,version,path),
      FOREIGN KEY(name,version) REFERENCES library_skill_versions(name,version) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS library_skill_active(
      name TEXT PRIMARY KEY,version INTEGER NOT NULL,
      FOREIGN KEY(name,version) REFERENCES library_skill_versions(name,version)
    );
    INSERT OR IGNORE INTO library_skill_active(name,version) SELECT name,max(version) FROM library_skill_versions GROUP BY name;
  `);
  if(!db.prepare('PRAGMA table_info(library_skill_active)').all().some(col=>col.name==='disabled')){
    db.exec('ALTER TABLE library_skill_active ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
  }
  const revision=db.prepare('SELECT * FROM library_skill_versions WHERE name=? ORDER BY version DESC');
  const active=db.prepare('SELECT version,disabled FROM library_skill_active WHERE name=?');
  const files=db.prepare('SELECT path,length(bytes) AS size FROM library_skill_files WHERE name=? AND version=? ORDER BY path');
  function entry(name,version){
    const versions=revision.all(name);
    const activeRow=active.get(name);
    const activeVersion=activeRow?.version;
    const selected=versions.find(item=>item.version===(version??activeVersion));
    if(!selected)throw Error('找不到技能或版本。');
    const {digest,...item}=selected;
    return {...item,activeVersion,disabled:Boolean(activeRow?.disabled),files:files.all(name,item.version),versions:versions.map(({version,created_at})=>({version,created_at}))};
  }
  return {
    list(query='',{includeDisabled=false}={}){
      const term=query.trim().toLowerCase();
      const filterDisabled=includeDisabled?'':'WHERE coalesce(a.disabled,0)=0';
      return db.prepare(`SELECT s.name,s.version,s.description,s.created_at,coalesce(a.disabled,0) AS disabled,
        (SELECT max(v.version) FROM library_skill_versions v WHERE v.name=s.name) AS latestVersion FROM library_skill_versions s
        JOIN library_skill_active a ON a.name=s.name AND a.version=s.version
        ${filterDisabled}
        ORDER BY s.name`).all().filter(item=>!term||item.name.includes(term)||item.description.toLowerCase().includes(term));
    },
    entry,
    activate(name,version){
      entry(name,version);
      db.prepare('UPDATE library_skill_active SET version=?,disabled=0 WHERE name=?').run(version,name);
      return {name,version,disabled:false};
    },
    disable(name){
      entry(name);
      db.prepare('UPDATE library_skill_active SET disabled=1 WHERE name=?').run(name);
      return {name,disabled:true};
    },
    enable(name){
      entry(name);
      db.prepare('UPDATE library_skill_active SET disabled=0 WHERE name=?').run(name);
      return {name,disabled:false};
    },
    file(name,version,file){
      const result=db.prepare('SELECT bytes FROM library_skill_files WHERE name=? AND version=? AND path=?').get(name,version,file);
      if(!result)throw Error('找不到技能附件。');
      return Buffer.from(result.bytes);
    },
    install(pkg){
      const previous=revision.all(pkg.name),current=previous[0];
      const duplicate=previous.find(item=>item.digest===pkg.digest);
      if(duplicate){
        db.prepare('UPDATE library_skill_active SET disabled=0 WHERE name=?').run(pkg.name);
        return {name:pkg.name,version:duplicate.version,unchanged:true,activeVersion:active.get(pkg.name)?.version};
      }
      const version=(current?.version??0)+1;
      db.exec('BEGIN');
      try{
        db.prepare('INSERT INTO library_skill_versions VALUES(?,?,?,?,?,?)').run(pkg.name,version,pkg.description,pkg.body,pkg.digest,new Date().toISOString());
        const insert=db.prepare('INSERT INTO library_skill_files VALUES(?,?,?,?)');
        for(const [file,data] of pkg.files)insert.run(pkg.name,version,file,data);
        if(!current)db.prepare('INSERT INTO library_skill_active(name,version,disabled) VALUES(?,?,0)').run(pkg.name,version);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      return {name:pkg.name,version,activeVersion:active.get(pkg.name)?.version};
    },
    references(task){
      const text=task.replace(/```[\s\S]*?```/g,'');
      const known=new Set(this.list().map(skill=>skill.name));
      const mentions=text.matchAll(/(?:^|[^\w$])\$([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])|(?:共享技能|工作台技能)\s*[`"“]?([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])|(?:使用|调用|用)\s*[`"“]?([a-z0-9]+(?:-[a-z0-9]+)*)[`"”]?\s*(?:技能|skill\b)/giu);
      return [...new Set(Array.from(mentions,match=>(match[1]||match[2]||match[3]).toLowerCase()))]
        .filter(name=>known.has(name)).slice(0,2).map(name=>entry(name));
    }
  };
}
