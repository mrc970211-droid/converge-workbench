import {randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream,mkdirSync,openSync,readSync,closeSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';

import {classifyAttachmentKind} from './input-capabilities.mjs';

const maxBytes=128*1024*1024;
const idPattern=/^[a-f0-9-]{36}$/u;
const types={png:'image/png',jpg:'image/jpeg',gif:'image/gif',webp:'image/webp',svg:'image/svg+xml',mp4:'video/mp4',
  webm:'video/webm',mov:'video/quicktime',mp3:'audio/mpeg',wav:'audio/wav',m4a:'audio/mp4',ogg:'audio/ogg',flac:'audio/flac',pdf:'application/pdf'};
const textExtensions=new Set(['.txt','.md','.csv','.tsv','.json','.xml','.yaml','.yml','.toml','.log',
  '.js','.mjs','.ts','.py','.css','.html','.sql','.srt','.vtt','.ini','.ps1','.sh']);
const visualImages=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const officeFiles=new Set(['.docx','.xlsx','.pptx','.pdf']);

export function identifyAttachmentFormat(header,name=''){
  if(header.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return 'png';
  if(header.subarray(0,3).toString('hex')==='ffd8ff')return 'jpg';
  if(/^GIF8[79]a$/u.test(header.toString('ascii',0,6)))return 'gif';
  if(header.toString('ascii',0,4)==='RIFF'&&header.toString('ascii',8,12)==='WEBP')return 'webp';
  if(header.toString('ascii',0,4)==='RIFF'&&header.toString('ascii',8,12)==='WAVE')return 'wav';
  if(header.subarray(0,5).toString('ascii')==='%PDF-')return 'pdf';
  if(header.toString('ascii',0,3)==='ID3'||(header.length>=2&&header[0]===0xff&&(header[1]&0xe0)===0xe0))return 'mp3';
  if(header.toString('ascii',0,4)==='OggS')return 'ogg';
  if(header.toString('ascii',0,4)==='fLaC')return 'flac';
  if(header.toString('ascii',4,8)==='ftyp'){
    const brand=header.toString('ascii',8,12);
    if(brand==='qt  ')return 'mov';
    if(brand==='M4A '||path.extname(String(name)).toLowerCase()==='.m4a')return 'm4a';
    return 'mp4';
  }
  if(header.subarray(0,4).toString('hex')==='1a45dfa3'&&header.includes(Buffer.from('webm')))return 'webm';
  const ext=path.extname(String(name||'')).toLowerCase();
  if(['.mp3','.wav','.m4a','.ogg','.flac'].includes(ext))return ext.slice(1);
  return 'file';
}
function filename(value){
  const result=String(value||'').trim();
  if(!result||result.length>180||/[\\/\x00-\x1f\x7f]/u.test(result)||result==='.'||result==='..')throw Error('无效的附件名称。');
  return result;
}

export function chatFiles(db,root){
  db.exec(`CREATE TABLE IF NOT EXISTS chat_files(
    id TEXT PRIMARY KEY,thread INTEGER NOT NULL REFERENCES threads(id),message INTEGER REFERENCES messages(id),
    name TEXT NOT NULL,format TEXT NOT NULL,size INTEGER NOT NULL,created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_files_message ON chat_files(message);
    CREATE TABLE IF NOT EXISTS chat_video_frames(
      file TEXT NOT NULL REFERENCES chat_files(id) ON DELETE CASCADE,frame INTEGER NOT NULL,
      timestamp REAL NOT NULL,size INTEGER NOT NULL,PRIMARY KEY(file,frame));
    CREATE TABLE IF NOT EXISTS chat_media_requests(
      thread INTEGER NOT NULL REFERENCES threads(id),request TEXT NOT NULL,message INTEGER NOT NULL REFERENCES messages(id),
      task_id INTEGER,PRIMARY KEY(thread,request));
    CREATE TABLE IF NOT EXISTS chat_file_analyses(
      file_id TEXT PRIMARY KEY REFERENCES chat_files(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      ocr_text TEXT NOT NULL DEFAULT '',
      visual_description TEXT NOT NULL DEFAULT '',
      extracted_text TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );`);
  if(!db.prepare('PRAGMA table_info(chat_media_requests)').all().some(field=>field.name==='task_id')){
    db.exec('ALTER TABLE chat_media_requests ADD COLUMN task_id INTEGER');
  }
  const folder=path.join(root,'chat-files');
  const physical=row=>path.join(folder,row.id+'.'+row.format);
  const listed=row=>({id:row.id,name:row.name,bytes:row.size,type:types[row.format]||'application/octet-stream'});
  const list=db.prepare('SELECT * FROM chat_files WHERE thread=? AND message IS NOT NULL ORDER BY rowid');
  const attached=db.prepare('SELECT * FROM chat_files WHERE id=? AND thread=? AND message IS NOT NULL');
  const uploadable=db.prepare('SELECT * FROM chat_files WHERE id=? AND thread=? AND message IS NULL');
  const messageLimits=db.prepare('SELECT count(*) total,coalesce(sum(size),0) bytes FROM chat_files WHERE thread=? AND message=?');
  const framesFor=db.prepare('SELECT * FROM chat_video_frames WHERE file=? ORDER BY frame');
  const framePath=(id,frame)=>path.join(folder,id+'-frame-'+frame+'.jpg');
  const mediaRequest=db.prepare('SELECT message,task_id FROM chat_media_requests WHERE thread=? AND request=?');
  return {
    hasMediaRequest:(thread,id)=>typeof id==='string'&&idPattern.test(id)&&!!mediaRequest.get(thread,id),
    requestTurn:(thread,id)=>typeof id==='string'&&idPattern.test(id)?mediaRequest.get(thread,id):null,
    markMediaRequest(thread,id,message,taskId=null){
      if(typeof id==='string'&&idPattern.test(id))db.prepare('INSERT INTO chat_media_requests(thread,request,message,task_id) VALUES(?,?,?,?)')
        .run(thread,id,message,taskId);
    },
    linkRequestTask(thread,id,taskId){
      if(typeof id==='string'&&idPattern.test(id))db.prepare('UPDATE chat_media_requests SET task_id=? WHERE thread=? AND request=?')
        .run(taskId,thread,id);
    },
    async upload(thread,name,req,verifiedFormat){
      name=filename(name);
      const bytes=Number(req.headers['content-length']);
      if(!Number.isSafeInteger(bytes)||bytes<0||bytes>maxBytes)throw Error('单个附件上限为 128 MB。');
      mkdirSync(folder,{recursive:true});
      const id=randomUUID(),temp=path.join(folder,id+'.part');
      let seen=0,header=Buffer.alloc(0),target;
      try{
        await pipeline(req,new Transform({transform(chunk,encoding,done){
          seen+=chunk.length;
          if(seen>bytes)return done(Error('附件大小异常。'));
          if(header.length<128)header=Buffer.concat([header,chunk.subarray(0,128-header.length)]);
          done(null,chunk);
        }}),createWriteStream(temp,{flags:'wx'}));
        if(seen!==bytes)throw Error('附件未完整上传。');
        const row={id,thread,name,format:verifiedFormat||identifyAttachmentFormat(header,name),size:seen,created:Date.now()};
        target=physical(row);
        renameSync(temp,target);
        db.prepare('INSERT INTO chat_files VALUES(?,?,NULL,?,?,?,?)').run(id,thread,name,row.format,seen,row.created);
        return listed(row);
      }catch(error){
        for(const file of [temp,target])if(file)try{rmSync(file,{force:true});}catch{}
        throw error;
      }
    },
    existingTurn(thread,content,ids,replyTo=null){
      if(!Array.isArray(ids)||!ids.length||ids.length>8||new Set(ids).size!==ids.length||
        ids.some(id=>typeof id!=='string'||!idPattern.test(id)))return false;
      const rows=ids.map(id=>attached.get(id,thread));
      if(rows.some(row=>!row||row.message!==rows[0]?.message))return false;
      const message=rows[0].message;
      return messageLimits.get(thread,message).total===ids.length&&!!db.prepare(
        "SELECT 1 FROM messages WHERE thread=? AND id=? AND sender='user' AND content=? AND reply_to_id IS ?").get(thread,message,content,replyTo);
    },
    associate(thread,message,ids){
      if(!Array.isArray(ids)||ids.length>8||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!idPattern.test(id)))throw Error('每条消息最多可发送 8 个附件。');
      const files=ids.map(id=>uploadable.get(id,thread));
      if(files.some(item=>!item))throw Error('附件不在当前对话，或已发送。');
      if(!files.length)return [];
      const used=messageLimits.get(thread,message);
      if(used.total+files.length>8||files.reduce((total,item)=>total+item.size,used.bytes)>256*1024*1024){
        throw Error('一条消息最多 8 个附件，合计上限 256 MB。');
      }
      const update=db.prepare('UPDATE chat_files SET message=? WHERE id=? AND thread=? AND message IS NULL');
      for(const file of files)update.run(message,file.id,thread);
      return files.map(listed);
    },
    async publish(thread,message,source,name){
      const info=statSync(source);
      if(!info.isFile()||info.size>maxBytes)throw Error('请选择 128 MB 以内的文件。');
      const stream=createReadStream(source);
      stream.headers={'content-length':String(info.size)};
      const uploaded=await this.upload(thread,name,stream);
      try{return this.associate(thread,message,[uploaded.id])[0];}
      catch(error){this.discard(thread,uploaded.id);throw error;}
    },
    async publishVideo(thread,message,bytes){
      return this.publishBytes(thread,message,bytes,'生成的视频.mp4');
    },
    async publishSvg(thread,message,bytes,name){
      return this.publishBytes(thread,message,bytes,name,'svg');
    },
    async publishBytes(thread,message,bytes,name,verifiedFormat){
      const uploaded=await this.stageBytes(thread,bytes,name,verifiedFormat);
      try{return this.associate(thread,message,[uploaded.id])[0];}
      catch(error){this.discard(thread,uploaded.id);throw error;}
    },
    stageBytes(thread,bytes,name,verifiedFormat){
      const stream=Readable.from([bytes]);
      stream.headers={'content-length':String(bytes.length)};
      return this.upload(thread,name,stream,verifiedFormat);
    },
    isDraftClip(thread,id){
      return typeof id==='string'&&idPattern.test(id)&&uploadable.get(id,thread)?.format==='webm';
    },
    samples(thread,id,frames){
      const row=uploadable.get(id,thread);
      if(!row||!types[row.format]?.startsWith('video/'))throw Error('找不到可添加画面的待发送视频。');
      if(!Array.isArray(frames)||frames.length<1||frames.length>5||framesFor.all(id).length)throw Error('每段视频最多添加 5 张画面。');
      const images=frames.map(frame=>{
        if(!Number.isFinite(frame?.timestamp)||frame.timestamp<0||frame.timestamp>86400||
          typeof frame.jpeg!=='string'||frame.jpeg.length>260000||!/^[a-z0-9+/]+={0,2}$/iu.test(frame.jpeg))throw Error('视频画面无效。');
        const bytes=Buffer.from(frame.jpeg,'base64');
        if(identifyAttachmentFormat(bytes)!=='jpg')throw Error('视频画面需要 JPEG 编码。');
        return {timestamp:frame.timestamp,bytes};
      });
      const insert=db.prepare('INSERT INTO chat_video_frames VALUES(?,?,?,?)'),written=[];
      db.exec('SAVEPOINT save_chat_frames');
      try{
        for(const [index,{timestamp,bytes}] of images.entries()){
          const file=framePath(id,index);
          writeFileSync(file,bytes,{flag:'wx'});written.push(file);insert.run(id,index,timestamp,bytes.length);
        }
        db.exec('RELEASE save_chat_frames');
      }catch(error){
        db.exec('ROLLBACK TO save_chat_frames; RELEASE save_chat_frames');
        for(const path of written)rmSync(path,{force:true});
        throw error;
      }
    },
    discard(thread,id){
      const row=uploadable.get(id,thread);
      if(!row)return;
      rmSync(physical(row),{force:true});
      for(const frame of framesFor.all(id))rmSync(framePath(id,frame.frame),{force:true});
      db.prepare('DELETE FROM chat_files WHERE id=? AND thread=? AND message IS NULL').run(id,thread);
    },
    listFiles(thread){
      return db.prepare('SELECT id,name,format,size,message FROM chat_files WHERE thread=? ORDER BY rowid DESC LIMIT 100').all(thread)
        .map(row=>({
          id:row.id,name:row.name,format:row.format,bytes:row.size,
          type:types[row.format]||'application/octet-stream',
          kind:classifyAttachmentKind(row.name,row.format),
          message_id:row.message,draft:row.message===null
        }));
    },
    listAttached(thread,afterMessageId=0){
      return db.prepare('SELECT f.*,m.sender,a.kind AS a_kind,a.source AS a_source FROM chat_files f JOIN messages m ON m.id=f.message LEFT JOIN chat_file_analyses a ON a.file_id=f.id WHERE f.thread=? AND f.message>? ORDER BY f.message ASC,f.rowid ASC')
        .all(thread,Number(afterMessageId)||0)
        .map(row=>({
          id:row.id,
          thread:row.thread,
          message_id:row.message,
          sender:row.sender,
          name:row.name,
          format:row.format,
          bytes:row.size,
          type:types[row.format]||'application/octet-stream',
          kind:classifyAttachmentKind(row.name,row.format),
          path:physical(row),
          has_analysis:Boolean(row.a_kind)
        }));
    },
    getAttachment(thread,id){
      const row=typeof id==='string'&&idPattern.test(id)?attached.get(id,thread):null;
      if(!row)throw Error('权限拒绝：当前群聊中找不到该附件（只能读取当前群聊的附件）。');
      return {
        id:row.id,
        thread:row.thread,
        message_id:row.message,
        name:row.name,
        format:row.format,
        bytes:row.size,
        type:types[row.format]||'application/octet-stream',
        kind:classifyAttachmentKind(row.name,row.format),
        path:physical(row)
      };
    },
    getAnalysis(fileId){
      return db.prepare('SELECT * FROM chat_file_analyses WHERE file_id=?').get(fileId)||null;
    },
    saveAnalysis({file_id,kind,ocr_text='',visual_description='',extracted_text='',source='',width=0,height=0}){
      const now=new Date().toISOString();
      db.prepare(`INSERT INTO chat_file_analyses(file_id,kind,ocr_text,visual_description,extracted_text,source,width,height,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(file_id) DO UPDATE SET kind=excluded.kind,ocr_text=excluded.ocr_text,visual_description=excluded.visual_description,
          extracted_text=excluded.extracted_text,source=excluded.source,width=excluded.width,height=excluded.height,updated_at=excluded.updated_at`)
        .run(file_id,kind,String(ocr_text||''),String(visual_description||''),String(extracted_text||''),String(source||''),Number(width)||0,Number(height)||0,now);
      return this.getAnalysis(file_id);
    },
    hydrate(thread,messages){
      const files=new Map();
      for(const row of list.all(thread)){
        if(!files.has(row.message))files.set(row.message,[]);
        files.get(row.message).push(listed(row));
      }
      return messages.map(m=>files.has(m.id)?{...m,attachments:files.get(m.id)}:m);
    },
    officeSource(thread,id){
      const row=idPattern.test(id)&&attached.get(id,thread);
      if(!row||!officeFiles.has(path.extname(row.name).toLowerCase()))throw Error('当前聊天中找不到该文档附件。');
      return {name:row.name,path:physical(row)};
    },
    context(thread,files,inlineImages){
      let textBudget=20000,visualBytes=0;
      const images=[],summaries=[];
      for(const file of files||[]){
        const row=attached.get(file.id,thread);
        if(!row)continue;
        const location=physical(row);
        const label={id:file.id,name:file.name,bytes:file.bytes,type:file.type};
        if(inlineImages&&images.length<10&&visualImages.has(file.type)&&file.bytes<=16*1024*1024&&visualBytes+file.bytes<=24*1024*1024){
          images.push(location);visualBytes+=file.bytes;
          label.analysis='已作为视觉输入提供';
        }else if(inlineImages&&file.type.startsWith('video/')){
          const timestamps=[];
          for(const frame of framesFor.all(row.id)){
            if(images.length>=10||visualBytes+frame.size>24*1024*1024)break;
            images.push(framePath(row.id,frame.frame));visualBytes+=frame.size;timestamps.push(frame.timestamp);
          }
          if(timestamps.length)label.analysis='视觉输入包含 '+timestamps.join('、')+' 秒处的视频画面；只提供画面';
        }else if(textExtensions.has(path.extname(row.name).toLowerCase())&&textBudget>0){
          const limit=Math.min(textBudget,row.size),buffer=Buffer.alloc(limit),fd=openSync(location,'r');
          try{
            const n=readSync(fd,buffer,0,limit,0);
            label.text=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,n),{stream:n<row.size});
            if(label.text.includes('\0'))delete label.text;
            else{label.truncated=n<row.size;textBudget-=n;}
          }catch{}finally{closeSync(fd);}
        }
        if(!label.text&&!label.analysis)label.analysis=officeFiles.has(path.extname(row.name).toLowerCase())
          ?'可用 read_office_file，传入此附件 ID 读取内容':'仅收到文件信息，未解析内容';
        summaries.push(label);
      }
      return {images,summaries};
    },
    serve(thread,id,req,res){
      const row=attached.get(id,thread);
      if(!row)return false;
      const media=types[row.format],size=row.size;
      let start=0,end=size-1,status=200;
      if(media&&req.headers.range&&size){
        const match=/^bytes=(\d+)-(\d*)$/u.exec(req.headers.range);
        if(!match||Number(match[1])>=size||match[2]&&Number(match[2])<Number(match[1])){
          res.writeHead(416,{'Content-Range':'bytes */'+size}).end();return true;
        }
        start=Number(match[1]);end=match[2]?Math.min(size-1,Number(match[2])):size-1;status=206;
      }
      const safeName=encodeURIComponent(row.name).replace(/['()*]/gu,ch=>'%'+ch.charCodeAt(0).toString(16).toUpperCase());
      const stream=size?createReadStream(physical(row),{start,end}):null;
      const headers={'Content-Type':media||'application/octet-stream','Content-Length':Math.max(0,end-start+1),
        'Content-Disposition':(media&&row.format!=='svg'?'inline':'attachment')+"; filename*=UTF-8''"+safeName,'X-Content-Type-Options':'nosniff'};
      if(row.format==='svg')headers['Content-Security-Policy']="sandbox; default-src 'none'; style-src 'unsafe-inline'";
      if(media)headers['Accept-Ranges']='bytes';
      if(status===206)headers['Content-Range']='bytes '+start+'-'+end+'/'+size;
      if(!stream){res.writeHead(status,headers).end();return true;}
      stream.once('open',()=>{res.writeHead(status,headers);stream.pipe(res);});
      stream.once('error',()=>{if(!res.headersSent)res.writeHead(404).end();else res.destroy();});
      res.once('close',()=>stream.destroy());
      return true;
    }
  };
}
