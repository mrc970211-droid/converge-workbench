import path from 'node:path';
import {mkdirSync,realpathSync,lstatSync,createReadStream,createWriteStream,statSync,readFileSync} from 'node:fs';
import {rename,unlink,writeFile} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {createHash,randomBytes,randomUUID} from 'node:crypto';

export function goalFiles(db,dataFolder){
  db.exec(`CREATE TABLE IF NOT EXISTS goal_assets(
    id INTEGER PRIMARY KEY,goal INTEGER NOT NULL REFERENCES goal_runs(id),step INTEGER NOT NULL,
    message INTEGER NOT NULL REFERENCES messages(id),name TEXT NOT NULL,entry TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS goal_program_results(message INTEGER PRIMARY KEY REFERENCES messages(id),
    exit_code INTEGER NOT NULL,truncated INTEGER NOT NULL)`);
  const root=path.join(dataFolder,'goal-work');
  const tickets=new Map();
  const lookup=db.prepare('SELECT * FROM goal_assets WHERE goal=? AND id=?');
  function folder(goal,kind='workspace'){
    const child=path.join(root,String(goal),kind);
    mkdirSync(child,{recursive:true});
    const resolved=realpathSync(child);
    if(path.relative(child,resolved)!=='')throw Error('任务工作目录不能使用链接。');
    return resolved;
  }
  function list(goal,message){
    return db.prepare('SELECT id,goal,step,message,name,bytes,sha256 FROM goal_assets WHERE goal=? AND message=? ORDER BY id DESC').all(goal,message);
  }
  async function publish({goal,step,message,name,source,signal}){
    const before=lstatSync(source);
    if(!before.isFile()||before.size<1)throw Error('交付内容需要是非空文件。');
    name=name.trim();
    if(!name||name.length>150||/[\u0000-\u001f\\/:*?"<>|]/u.test(name)||/[ .]$/u.test(name))throw Error('交付文件名称无效。');
    const directory=folder(goal,'deliveries'),entry=randomUUID();
    const temporary=path.join(directory,entry+'.tmp'),target=path.join(directory,entry);
    let bytes=0,committed=false,moved=false;
    const hash=createHash('sha256');
    const digest=new Transform({transform(chunk,encoding,callback){
      bytes+=chunk.length;
      if(bytes>before.size)return callback(Error('源文件在交付时发生变化。'));
      hash.update(chunk);callback(null,chunk);
    }});
    try{
      await pipeline(createReadStream(source),digest,createWriteStream(temporary,{flags:'wx'}),{signal});
      const after=lstatSync(source);
      if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||bytes!==before.size)throw Error('源文件在交付时发生变化。');
      signal.throwIfAborted();
      await rename(temporary,target);
      moved=true;
      signal.throwIfAborted();
      const sha256=hash.digest('hex');
      const row=db.prepare('INSERT INTO goal_assets(goal,step,message,name,entry,bytes,sha256,created) VALUES(?,?,?,?,?,?,?,?) RETURNING id')
        .get(goal,step,message,name,entry,bytes,sha256,new Date().toISOString());
      committed=true;
      return {goal,id:row.id,name,bytes,sha256};
    }finally{
      if(!committed)await unlink(moved?target:temporary).catch(()=>{});
    }
  }
  function ticket(goal,id){
    if(!lookup.get(goal,id))throw Error('找不到这项交付文件。');
    const now=Date.now();
    for(const [key,item] of tickets)if(item.expires<=now)tickets.delete(key);
    if(tickets.size>=1000)throw Error('下载请求过多，请稍候。');
    const key=randomBytes(24).toString('hex');
    tickets.set(key,{goal,id,expires:now+60_000});
    return '/goal-download/'+key;
  }
  async function publishText({goal,step,message,name,bytes,signal}){
    const source=path.join(folder(goal),'managed-'+randomUUID()+'.tmp');
    try{
      await writeFile(source,bytes,{flag:'wx',signal});
      return await publish({goal,step,message,name,source,signal});
    }finally{await unlink(source).catch(()=>{});}
  }
  function readSvg(goal,id){
    const item=lookup.get(goal,id);
    if(!item||!/\.svg$/iu.test(item.name)||item.bytes>384*1024||!/^[a-f\d-]{36}$/u.test(item.entry))return null;
    const source=path.join(folder(goal,'deliveries'),item.entry);
    const info=lstatSync(source);
    if(!info.isFile()||info.size!==item.bytes)return null;
    const bytes=readFileSync(source);
    if(createHash('sha256').update(bytes).digest('hex')!==item.sha256)return null;
    return bytes.toString('utf8');
  }
  function download(key,res){
    const ticket=tickets.get(key);
    if(!ticket||ticket.expires<=Date.now()){tickets.delete(key);return false;}
    tickets.delete(key);
    const item=lookup.get(ticket.goal,ticket.id);
    if(!item||!/^[a-f\d-]{36}$/u.test(item.entry))return false;
    let file;
    try{
      file=path.join(folder(item.goal,'deliveries'),item.entry);
      const info=lstatSync(file);
      if(!info.isFile()||info.isSymbolicLink()||statSync(file).size!==item.bytes)return false;
    }catch{return false;}
    const name=encodeURIComponent(item.name).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':item.bytes,'Content-Disposition':"attachment; filename*=UTF-8''"+name,
      'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    createReadStream(file).on('error',()=>res.destroy()).pipe(res);
    return true;
  }
  return {folder,publish,publishText,readSvg,list,ticket,download,
    saveProgram(message,{exit_code,truncated}){
      db.prepare('INSERT INTO goal_program_results VALUES(?,?,?)').run(message,exit_code,Number(!!truncated));
    },
    program:message=>db.prepare('SELECT exit_code,truncated FROM goal_program_results WHERE message=?').get(message)};
}
