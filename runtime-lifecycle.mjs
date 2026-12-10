import {appendFileSync,existsSync,mkdirSync,readFileSync,renameSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {redactText} from './tool-security.mjs';

export function runtimeToken(file){
  try{
    const saved=JSON.parse(readFileSync(file,'utf8'));
    if(/^[a-f0-9]{64}$/u.test(saved.token))return saved.token;
  }catch{}
  return randomBytes(32).toString('hex');
}

export function writeRuntime(file,record){
  mkdirSync(path.dirname(file),{recursive:true});
  const temporary=file+'.'+process.pid+'.tmp';
  writeFileSync(temporary,JSON.stringify(record),{mode:0o600});renameSync(temporary,file);
}

export function runtimeLogger(root){
  const file=path.join(root,'data','runtime-events.jsonl');
  return (event,details={})=>{
    try{
      mkdirSync(path.dirname(file),{recursive:true});
      if(existsSync(file)&&statSync(file).size>4*1024*1024)renameSync(file,file+'.previous');
      const safe=JSON.parse(JSON.stringify(details,(_key,value)=>typeof value==='string'?redactText(value).replace(/[a-f0-9]{64}/giu,'[redacted]').slice(0,7000):value));
      appendFileSync(file,JSON.stringify({time:new Date().toISOString(),pid:process.pid,event,...safe})+'\n');
    }catch{} // Logging must never become a second service failure.
  };
}

export function safeRequestHandler(handler,log=()=>{}){
  return async(req,res)=>{
    const normalize=error=>error instanceof Error?error:Error(error==null?'未知请求异常':String(error));
    const streamError=value=>{
      const error=normalize(value);
      if((req.aborted||res.destroyed)&&['ECONNRESET','ECONNABORTED','EPIPE','ERR_STREAM_PREMATURE_CLOSE'].includes(error.code))return;
      log('http_stream_error',{code:error.code,message:error.message});
    };
    req.on('error',streamError);res.on('error',streamError);
    try{await handler(req,res);}
    catch(value){
      const error=normalize(value);
      let route;try{route=new URL(req.url,'http://127.0.0.1').pathname;}catch{route='[invalid URL]';}
      log('http_request_error',{method:req.method,route,code:error.code,message:error.message,stack:error.stack});
      if(res.destroyed||res.writableEnded)return;
      if(!res.headersSent){
        res.writeHead(500,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});
        res.end('这次请求处理失败，后台仍在运行。请重试；详情已记入本地故障日志。');
      }else res.end();
    }
  };
}
