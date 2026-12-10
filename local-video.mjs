import http from 'node:http';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';

const maxBytes=24*1024*1024;
const ratios={'16:9':[1280,720],'9:16':[720,1280],'1:1':[720,720]};
const color=/^#[0-9a-f]{6}$/iu;

export function videoStoryboardPrompt(prompt,referenceCount){
  return '为工作台本地代码渲染制作分镜。只输出合法 JSON，格式为 '+
    '{"aspect":"16:9","scenes":[{"seconds":4,"title":"标题","caption":"字幕","background":"#101728","accent":"#77ffd0","motion":"orbit","image":0}]}。\n'+
    '支持 16:9、9:16、1:1，最多 8 个场景，总长 1 至 30 秒。motion 可用 orbit（轨道光点）、waves（波形）、pan（平移）、zoom（缩放）。标题可空。'+
    'image 为参考图索引（从 0 开始，可省略），提供 '+referenceCount+' 张参考图。有参考图时按用户要求使用。'+
    '渲染只支持程序动画、参考图运镜与文字。用短标题和配色表达用户要求，时长和比例优先贴合需求。\n用户要求：'+prompt;
}

export function parseVideoStoryboard(raw,referenceCount=0){
  const source=raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu,'$1');
  let plan;
  try{plan=JSON.parse(source);}catch{throw Error('反重力未返回有效的本地视频分镜 JSON。');}
  if(!plan||!Object.hasOwn(ratios,plan.aspect)||!Array.isArray(plan.scenes)||!plan.scenes.length||plan.scenes.length>8)throw Error('本地视频分镜需要有效比例和 1 至 8 个场景。');
  const scenes=plan.scenes.map(scene=>{
    if(!scene||!Number.isFinite(scene.seconds)||scene.seconds<1||scene.seconds>30)throw Error('视频场景时长须为 1 至 30 秒。');
    const image=Number.isInteger(scene.image)&&scene.image>=0&&scene.image<referenceCount?scene.image:null;
    return {seconds:scene.seconds,title:String(scene.title??'').slice(0,45),caption:String(scene.caption??'').slice(0,80),image,
      background:color.test(scene.background)?scene.background:'#101728',accent:color.test(scene.accent)?scene.accent:'#77ffd0',
      motion:['orbit','waves','pan','zoom'].includes(scene.motion)?scene.motion:'orbit'};
  });
  if(scenes.reduce((sum,scene)=>sum+scene.seconds,0)>30)throw Error('本地渲染单段视频最长 30 秒。');
  return {size:ratios[plan.aspect],scenes};
}

// Runs inside a temporary headless browser. Storyboard fields are data, never code.
async function recordVideo({size:[width,height],scenes,images}){
  const canvas=document.createElement('canvas');
  canvas.width=width;canvas.height=height;document.body.append(canvas);
  const ctx=canvas.getContext('2d');
  const bitmaps=await Promise.all(images.map(async src=>{
    if(!src)return null;
    const image=new Image();image.src=src;await image.decode();return image;
  }));
  const mime=['video/mp4;codecs=avc1.42001f','video/webm;codecs=vp8'].find(type=>MediaRecorder.isTypeSupported(type));
  if(!mime)throw Error('本机 Edge 不支持视频编码。');
  const stream=canvas.captureStream(24),chunks=[];
  try{
    const recorder=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:2400000});
    const recorded=new Promise((resolve,reject)=>{
      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
      recorder.onerror=()=>reject(Error('本地编码失败。'));
      recorder.onstop=()=>resolve(new Blob(chunks,{type:mime.split(';')[0]}));
    });
    const total=scenes.reduce((sum,scene)=>sum+scene.seconds,0);
    function draw(elapsed){
      let start=0,scene=scenes.at(-1);
      for(const next of scenes){scene=next;if(elapsed<start+next.seconds)break;start+=next.seconds;}
      const t=Math.max(0,Math.min(1,(elapsed-start)/scene.seconds));
      ctx.fillStyle=scene.background;ctx.fillRect(0,0,width,height);
      const image=bitmaps[scene.image];
      if(image){
        const scale=Math.max(width/image.width,height/image.height)*(1.04+(scene.motion==='zoom'?0.18*t:0.05));
        const w=image.width*scale,h=image.height*scale;
        const pan=scene.motion==='pan'?(t-.5)*Math.min(w-width,width*.12):0;
        ctx.drawImage(image,(width-w)/2+pan,(height-h)/2,w,h);
      }else{
        const centerX=width*(.5+.13*Math.sin(t*6.283)),centerY=height*.42;
        const glow=ctx.createRadialGradient(centerX,centerY,0,centerX,centerY,height*.66);
        glow.addColorStop(0,scene.accent+'85');glow.addColorStop(1,scene.accent+'00');
        ctx.fillStyle=glow;ctx.fillRect(0,0,width,height);
        for(let i=0;i<36;i++){
          const angle=i*2.399+t*3, radius=(.13+i/110)*Math.min(width,height);
          const x=scene.motion==='waves'?width*i/35:centerX+Math.cos(angle)*radius;
          const y=scene.motion==='waves'?centerY+Math.sin(i*.37+t*10)*height*.16:centerY+Math.sin(angle)*radius*.5;
          ctx.fillStyle=scene.accent;ctx.globalAlpha=.25+i/64;
          ctx.beginPath();ctx.arc(x,y,2+i%5,0,Math.PI*2);ctx.fill();
        }
        ctx.globalAlpha=1;
      }
      if(scene.title||scene.caption){
        const overlay=ctx.createLinearGradient(0,height*.5,0,height);
        overlay.addColorStop(0,'#00000000');overlay.addColorStop(1,'#000000b8');
        ctx.fillStyle=overlay;ctx.fillRect(0,height*.5,width,height*.5);
        ctx.fillStyle='#ffffff';ctx.font=`bold ${Math.round(Math.min(width,height)*.073)}px sans-serif`;
        ctx.fillText(scene.title,width*.075,height*.79,width*.85);
        ctx.fillStyle='#efefef';ctx.font=`${Math.round(Math.min(width,height)*.035)}px sans-serif`;
        ctx.fillText(scene.caption,width*.075,height*.865,width*.85);
      }
    }
    draw(0);recorder.start(250);
    const started=performance.now();
    await new Promise(resolve=>{
      function frame(now){
        const elapsed=(now-started)/1000;
        if(elapsed>=total){resolve();return;}
        draw(elapsed);requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    recorder.stop();
    const blob=await recorded;
    await fetch('result',{method:'POST',body:blob});
  }finally{for(const track of stream.getTracks())track.stop();}
}

export function localVideoBrowser(){
  return [process.env.WORKBENCH_VIDEO_BROWSER,...[process.env['ProgramFiles(x86)'],process.env.ProgramFiles,process.env.LOCALAPPDATA]
    .filter(Boolean).map(folder=>path.join(folder,'Microsoft','Edge','Application','msedge.exe'))].find(file=>file&&existsSync(file));
}

export async function renderLocalVideo(plan,references,signal,{browser=localVideoBrowser()}={}){
  if(!browser)throw Error('本地代码渲染需要 Edge，或设置 WORKBENCH_VIDEO_BROWSER 指向 Chromium。');
  const lifetime=AbortSignal.any([signal,AbortSignal.timeout(50000)]);
  lifetime.throwIfAborted();
  const images=[];
  for(const file of references){
    const mime={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif'}[path.extname(file).slice(1).toLowerCase()];
    if(!mime||(await stat(file)).size>8*1024*1024){images.push(null);continue;}
    images.push(`data:${mime};base64,${(await readFile(file)).toString('base64')}`);
  }
  const fixture={...plan,images};
  const profile=await mkdtemp(path.join(tmpdir(),'converge-video-'));
  const key='/'+randomUUID()+'/';
  const result=Promise.withResolvers();
  const server=http.createServer(async(req,res)=>{
    try{
      if(req.url===key&&req.method==='GET'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; script-src 'self'; connect-src 'self'; img-src data:"});
        res.end('<!doctype html><meta charset="utf-8"><body><script src="render.js"></script>');return;
      }
      if(req.url===key+'render.js'&&req.method==='GET'){
        res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});
        res.end(`(${recordVideo.toString()})(${JSON.stringify(fixture)}).catch(error=>fetch('error',{method:'POST',body:String(error.message)}));`);return;
      }
      if(req.method!=='POST'||![key+'result',key+'error'].includes(req.url)){res.writeHead(404).end();return;}
      const blocks=[];let length=0;
      for await(const data of req){
        length+=data.length;if(length>maxBytes)throw Error('生成视频超过本地渲染大小上限。');blocks.push(data);
      }
      const bytes=Buffer.concat(blocks,length);
      if(req.url===key+'error')throw Error('本地视频渲染失败。'+bytes.toString('utf8').slice(0,300));
      const extension=bytes.toString('ascii',4,8)==='ftyp'?'mp4':bytes.subarray(0,4).toString('hex')==='1a45dfa3'?'webm':null;
      if(!extension||bytes.length<256)throw Error('本地渲染没有产生有效视频（'+bytes.length+' 字节）。');
      res.writeHead(204).end();result.resolve({bytes,extension});
    }catch(error){res.destroy();result.reject(error);}
  });
  let child;
  const cancel=()=>result.reject(lifetime.reason);
  lifetime.addEventListener('abort',cancel,{once:true});
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    if(lifetime.aborted)cancel();
    else{
      child=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--disable-renderer-backgrounding',
        '--autoplay-policy=no-user-gesture-required','--user-data-dir='+profile,`http://127.0.0.1:${server.address().port}${key}`],
        {windowsHide:true,stdio:'ignore'});
      child.once('error',result.reject);
      child.once('exit',()=>result.reject(Error('本地渲染浏览器提前退出。')));
    }
    return await result.promise;
  }finally{
    lifetime.removeEventListener('abort',cancel);
    server.close();server.closeAllConnections();
    child?.kill();
    await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:150}).catch(()=>{});
  }
}
