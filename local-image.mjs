import {randomInt,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {identifyAttachmentFormat} from './chat-files.mjs';

const endpoint='http://127.0.0.1:8188';
const maxImageBytes=16*1024*1024;
const imageTypes={png:'image/png',jpg:'image/jpeg',webp:'image/webp',gif:'image/gif'};
const node=(class_type,inputs)=>({class_type,inputs});
const json=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});

async function comfy(route,signal,options={}){
  let response;
  try{response=await fetch(endpoint+route,{...options,signal,redirect:'error'});}
  catch(error){
    signal.throwIfAborted();
    if(error.cause?.code==='ECONNREFUSED')throw Error('ComfyUI 未启动。请双击桌面 ComfyUI 快捷方式，启动后重试。');
    throw Error('无法连接本机 ComfyUI。');
  }
  if(!response.ok){
    await response.body?.cancel();
    throw Error(`ComfyUI 请求失败（HTTP ${response.status}）。`);
  }
  return response;
}

async function uploadReference(path,signal){
  const image=await readFile(path,{signal});
  const format=identifyAttachmentFormat(image);
  if(image.length>maxImageBytes||!Object.hasOwn(imageTypes,format)){
    throw Error('参考图须为 16 MB 以内的 PNG、JPEG、WebP 或 GIF。');
  }
  const name=`${randomUUID()}.${format}`;
  const form=new FormData();
  form.append('image',new Blob([image],{type:imageTypes[format]}),name);
  form.append('subfolder','Converge');
  const saved=await (await comfy('/upload/image',signal,{method:'POST',body:form})).json();
  if(saved.name!==name||saved.subfolder!=='Converge'||saved.type!=='input'){
    throw Error('ComfyUI 未确认已保存参考图。');
  }
  return `Converge/${name}`;
}

function zImageWorkflow(text,prefix,reference){
  return {
    1:node('UNETLoader',{unet_name:'z_image_int8_convrot.safetensors',weight_dtype:'default'}),
    2:node('CLIPLoader',{clip_name:'qwen_3_4b_fp4_mixed.safetensors',type:'lumina2',device:'default'}),
    3:node('VAELoader',{vae_name:'ae.safetensors'}),
    4:node('CLIPTextEncode',{clip:['2',0],text}),
    5:node('CLIPTextEncode',{clip:['2',0],text:''}),
    6:node('ModelSamplingAuraFlow',{model:['1',0],shift:3}),
    9:reference?node('VAEEncode',{pixels:['15',0],vae:['3',0]})
      :node('EmptySD3LatentImage',{width:1024,height:1024,batch_size:1}),
    11:node('KSampler',{model:['6',0],positive:['4',0],negative:['5',0],latent_image:['9',0],
      seed:randomInt(2**32),steps:28,cfg:4,sampler_name:'res_multistep',scheduler:'simple',denoise:reference?0.45:1}),
    12:node('VAEDecode',{samples:['11',0],vae:['3',0]}),
    ...(reference?{
      14:node('LoadImage',{image:reference}),
      15:node('ImageScaleToTotalPixels',{image:['14',0],upscale_method:'lanczos',megapixels:1,resolution_steps:8})
    }:{}),
    13:node('SaveImage',{images:['12',0],filename_prefix:`Converge/${prefix}`})
  };
}

function fluxEditWorkflow(text,reference,prefix){
  const size={width:['17',0],height:['17',1]};
  return {
    1:node('UNETLoader',{unet_name:'flux-2-klein-4b-nvfp4.safetensors',weight_dtype:'default'}),
    2:node('CLIPLoader',{clip_name:'qwen_3_4b_fp4_flux2.safetensors',type:'flux2',device:'default'}),
    3:node('VAELoader',{vae_name:'flux2-vae.safetensors'}),
    4:node('CLIPTextEncode',{clip:['2',0],text}),
    5:node('ConditioningZeroOut',{conditioning:['4',0]}),
    6:node('CFGGuider',{model:['1',0],positive:['19',0],negative:['20',0],cfg:1}),
    7:node('KSamplerSelect',{sampler_name:'euler'}),
    8:node('Flux2Scheduler',{steps:4,...size}),
    9:node('EmptyFlux2LatentImage',{...size,batch_size:1}),
    10:node('RandomNoise',{noise_seed:randomInt(2**32)}),
    11:node('SamplerCustomAdvanced',{noise:['10',0],guider:['6',0],sampler:['7',0],sigmas:['8',0],latent_image:['9',0]}),
    12:node('VAEDecode',{samples:['11',0],vae:['3',0]}),
    13:node('SaveImage',{images:['12',0],filename_prefix:`Converge/${prefix}`}),
    15:node('LoadImage',{image:reference}),
    16:node('ImageScaleToTotalPixels',{image:['15',0],upscale_method:'nearest-exact',megapixels:1,resolution_steps:1}),
    17:node('GetImageSize',{image:['16',0]}),
    18:node('VAEEncode',{pixels:['16',0],vae:['3',0]}),
    19:node('ReferenceLatent',{conditioning:['4',0],latent:['18',0]}),
    20:node('ReferenceLatent',{conditioning:['5',0],latent:['18',0]})
  };
}

export async function renderLocalImage(prompt,referencePath,signal,{imageModel}={}){
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(120_000)]);
  const prefix=randomUUID();
  let id;
  try{
    const reference=referencePath?await uploadReference(referencePath,deadline):null;
    const useZImage=imageModel==='z-image-base'||!reference;
    const graph=useZImage?zImageWorkflow(prompt,prefix,reference):fluxEditWorkflow(prompt,reference,prefix);
    const queued=await (await comfy('/prompt',deadline,json({prompt:graph}))).json();
    if(!/^[a-f0-9-]{36}$/u.test(queued.prompt_id))throw Error('ComfyUI 未返回有效任务编号。');
    id=queued.prompt_id;
    let result;
    while(!result){
      await delay(500,undefined,{signal:deadline});
      const history=await (await comfy(`/history/${id}`,deadline)).json();
      result=history[id];
    }
    const output=result.outputs?.[13]?.images?.[0];
    if(result.status?.status_str!=='success'||output?.type!=='output'||output.subfolder!=='Converge'||
      !output.filename?.startsWith(prefix+'_')||!/^[-a-f0-9_]+\.png$/u.test(output.filename)){
      throw Error('ComfyUI 未返回图片。请在 ComfyUI 的历史记录中查看失败原因。');
    }
    const query=new URLSearchParams({filename:output.filename,subfolder:'Converge',type:'output'});
    const response=await comfy(`/view?${query}`,deadline);
    const size=Number(response.headers.get('content-length'));
    if(size<=0||size>maxImageBytes){await response.body?.cancel();throw Error('ComfyUI 图片大小无效。');}
    const bytes=Buffer.from(await response.arrayBuffer());
    if(bytes.length!==size||identifyAttachmentFormat(bytes)!=='png')throw Error('ComfyUI 返回的图片无效。');
    return {bytes,model:useZImage?'Z-Image Base':'FLUX.2 [klein] 4B'};
  }catch(error){
    if(id&&deadline.aborted){
      await comfy('/queue',AbortSignal.timeout(1500),json({delete:[id]})).catch(()=>{});
    }
    signal.throwIfAborted();
    if(deadline.aborted)throw Error('本地生图超时。请查看 ComfyUI 队列后再试。');
    throw error;
  }
}
