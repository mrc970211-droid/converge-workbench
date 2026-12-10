import path from 'node:path';
import {readFileSync,statSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';

const endpoint='https://generativelanguage.googleapis.com/v1beta/';
const maximum=128*1024*1024;
const imageTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};
const identifier=/^[A-Za-z0-9_-]{1,250}$/u;
const output=interaction=>interaction?.output_video||
  interaction?.steps?.filter(step=>step.type==='model_output').flatMap(step=>step.content||[])
    .find(part=>part.type==='video'&&(part.data||part.uri));

async function bounded(response,max){
  if(Number(response.headers.get('content-length'))>max)throw Error('Gemini Omni 的视频超过本地附件上限。');
  const blocks=[];
  let length=0;
  if(!response.body)throw Error('Gemini Omni 返回了空结果。');
  for await(const block of response.body){
    length+=block.length;
    if(length>max)throw Error('Gemini Omni 的视频超过本地附件上限。');
    blocks.push(block);
  }
  return Buffer.concat(blocks,length);
}

export async function generateOmniVideo(prompt,references,signal,options={}){
  const key=options.key??process.env.WORKBENCH_GEMINI_VIDEO_API_KEY;
  if(!key)throw Error('Gemini Omni 视频生成尚未授权。需要为工作台配置 Gemini API 项目密钥。');
  const download=options.fetch??fetch,wait=options.wait??pause;
  const taskSignal=AbortSignal.any([signal,AbortSignal.timeout(6*60*1000)]);
  const auth={'x-goog-api-key':key};
  async function call(route,body){
    const res=await download(endpoint+route,{method:body?'POST':'GET',signal:taskSignal,redirect:'error',
      headers:{...auth,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
    if(!res.ok){
      await res.body?.cancel();
      if([401,403].includes(res.status))throw Error('Gemini API 项目没有生成视频的权限，请检查授权及计费设置。');
      if(res.status===429)throw Error('Gemini API 视频额度不足或请求过于频繁。');
      throw Error('Gemini Omni 生成请求失败（HTTP '+res.status+'）。');
    }
    return JSON.parse((await bounded(res,Math.ceil(maximum*4/3)+1048576)).toString('utf8'));
  }
  let input=prompt,referenceBytes=0;
  if(references.length){
    input=[{type:'text',text:prompt}];
    for(const reference of references.slice(0,4)){
      const length=statSync(reference).size,mime=imageTypes[path.extname(reference).toLowerCase()];
      if(!mime||referenceBytes+length>12*1024*1024)continue;
      referenceBytes+=length;
      input.push({type:'image',mime_type:mime,data:readFileSync(reference).toString('base64')});
    }
  }
  let result=await call('interactions',{model:'gemini-omni-1.2-flash',input,response_format:{type:'video'}});
  while(['in_progress','queued','pending'].includes(result.status)){
    if(!identifier.test(result.id||''))throw Error('Gemini Omni 返回了无效的任务 ID。');
    await wait(3500,undefined,{signal:taskSignal});
    result=await call('interactions/'+result.id);
  }
  const video=output(result);
  if(!video||result.status&&result.status!=='completed')throw Error('Gemini Omni 未返回可交付的视频。');
  if(typeof video.data==='string'){
    const bytes=Buffer.from(video.data,'base64');
    if(!bytes.length||bytes.length>maximum||bytes.toString('ascii',4,8)!=='ftyp')throw Error('Gemini Omni 未返回有效的 MP4。');
    return bytes;
  }
  const file=/^(?:https:\/\/generativelanguage\.googleapis\.com\/v1beta\/)?files\/([A-Za-z0-9_-]{1,250})$/u.exec(video.uri||'');
  if(!file)throw Error('Gemini Omni 返回了无法下载的视频地址。');
  const route='files/'+file[1];
  for(;;){
    const metadata=await call(route);
    if(metadata.state==='ACTIVE')break;
    if(!['PROCESSING','STATE_UNSPECIFIED'].includes(metadata.state))throw Error('Gemini Omni 的视频文件处理失败。');
    await wait(3500,undefined,{signal:taskSignal});
  }
  let response=await download(endpoint+route+':download?alt=media',{headers:auth,signal:taskSignal,redirect:'manual'});
  if([301,302,303,307,308].includes(response.status)){
    const location=response.headers.get('location');
    await response.body?.cancel();
    const target=new URL(location||'',endpoint);
    if(target.protocol!=='https:'||target.username||target.password||target.port||
      !/(^|\.)(?:googleapis\.com|googleusercontent\.com)$/iu.test(target.hostname))
      throw Error('Gemini Omni 的下载地址不属于 Google 文件服务。');
    response=await download(target.href,{signal:taskSignal,redirect:'error'});
  }
  if(!response.ok){await response.body?.cancel();throw Error('Gemini Omni 的 MP4 下载失败。');}
  const bytes=await bounded(response,maximum);
  if(bytes.toString('ascii',4,8)!=='ftyp')throw Error('Gemini Omni 未返回有效的 MP4。');
  return bytes;
}
