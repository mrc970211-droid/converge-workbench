const limit=128*1024*1024;
function button(text,action){
  const value=document.createElement('button');
  value.type='button';value.textContent=text;value.onclick=action;
  return value;
}
const size=bytes=>bytes>=1024*1024?(bytes/(1024*1024)).toFixed(1)+' MB':
  bytes>=1024?Math.round(bytes/1024)+' KB':bytes+' B';

function eventWithin(element,event,timeout){
  return new Promise((resolve,reject)=>{
    const done=error=>{
      clearTimeout(id);element.removeEventListener(event,success);element.removeEventListener('error',failure);
      error?reject(error):resolve();
    };
    const success=()=>done(),failure=()=>done(Error('无法解码视频。'));
    const id=setTimeout(()=>done(Error('无法及时读取视频画面。')),timeout);
    element.addEventListener(event,success);element.addEventListener('error',failure);
  });
}

async function videoSamples(file){
  const video=document.createElement('video'),url=URL.createObjectURL(file);
  video.preload='auto';video.muted=true;video.playsInline=true;
  try{
    const ready=eventWithin(video,'loadeddata',4500);
    video.src=url;await ready;
    if(!video.videoWidth)return [];
    const canvas=document.createElement('canvas'),ratio=Math.min(1,560/Math.max(video.videoWidth,video.videoHeight));
    canvas.width=Math.max(1,Math.round(video.videoWidth*ratio));canvas.height=Math.max(1,Math.round(video.videoHeight*ratio));
    const bounded=Number.isFinite(video.duration)&&video.duration>0;
    const context=canvas.getContext('2d'),count=bounded?(video.duration>=4?4:2):1,frames=[];
    for(let index=0;index<count;index++){
      const timestamp=bounded?Number((Math.min(video.duration,3600)*(index+.5)/count).toFixed(2)):0;
      if(Math.abs(video.currentTime-timestamp)>.01){
        const seek=eventWithin(video,'seeked',1400);video.currentTime=timestamp;
        try{await seek;}catch{break;}
      }
      context.drawImage(video,0,0,canvas.width,canvas.height);
      const jpeg=canvas.toDataURL('image/jpeg',.72).split(',')[1];
      if(jpeg&&jpeg.length<260000)frames.push({timestamp,jpeg});
    }
    return frames;
  }finally{video.removeAttribute('src');video.load();URL.revokeObjectURL(url);}
}

async function makeClip(images,progress){
  if(!window.MediaRecorder||!HTMLCanvasElement.prototype.captureStream)throw Error('当前浏览器无法导出短片。');
  const codec=['video/webm;codecs=vp9','video/webm;codecs=vp8','video/webm'].find(type=>MediaRecorder.isTypeSupported(type));
  if(!codec)throw Error('当前浏览器不支持录制 WebM。');
  const bitmaps=[];
  let stream;
  try{
    for(const {file} of images)bitmaps.push(await createImageBitmap(file));
    const canvas=document.createElement('canvas'),context=canvas.getContext('2d');
    if(!bitmaps.length||!context)throw Error('请先添加图片。');
    const tall=bitmaps[0].height>bitmaps[0].width;
    canvas.width=tall?720:1280;canvas.height=tall?1280:720;
    function draw(bitmap){
      context.fillStyle='#10131c';context.fillRect(0,0,canvas.width,canvas.height);
      const scale=Math.min(canvas.width/bitmap.width,canvas.height/bitmap.height);
      const width=bitmap.width*scale,height=bitmap.height*scale;
      context.drawImage(bitmap,(canvas.width-width)/2,(canvas.height-height)/2,width,height);
    }
    draw(bitmaps[0]);
    stream=canvas.captureStream(30);
    const recorder=new MediaRecorder(stream,{mimeType:codec,videoBitsPerSecond:3000000});
    const chunks=[];
    const ended=new Promise((resolve,reject)=>{
      recorder.ondataavailable=event=>{if(event.data.size)chunks.push(event.data);};
      recorder.onerror=()=>reject(Error('短片录制失败。'));
      recorder.onstop=()=>resolve();
    });
    recorder.start(250);
    let problem;
    try{
      for(const [index,bitmap] of bitmaps.entries()){
        progress('正在生成短片 '+(index+1)+' / '+bitmaps.length+'…');
        const started=performance.now();
        do{
          draw(bitmap);stream.getVideoTracks()[0]?.requestFrame?.();
          await new Promise(resolve=>setTimeout(resolve,67));
        }while(performance.now()-started<1700);
      }
    }catch(error){problem=error;}
    finally{if(recorder.state!=='inactive')recorder.stop();}
    await ended;
    if(problem)throw problem;
    const clip=new File(chunks,'图片短片.webm',{type:'video/webm'});
    if(!clip.size)throw Error('浏览器未导出视频，请重试。');
    return clip;
  }finally{
    stream?.getTracks().forEach(track=>track.stop());
    bitmaps.forEach(bitmap=>bitmap.close());
  }
}

export function installChatMedia({composer,input,current,token,notify,openMemory}){
  const drafts=new Map(),objects=new Set(),cleanups=new Set();
  const picker=document.createElement('input');
  picker.type='file';picker.multiple=true;picker.hidden=true;picker.setAttribute('aria-label','选择附件');
  const tray=document.createElement('div');tray.className='chat-file-tray';tray.hidden=true;
  composer.prepend(tray,picker);
  const actions=document.createElement('div');actions.className='chat-file-actions';actions.setAttribute('popover','auto');
  const add=button('＋',()=>{actions.showPopover();const box=add.getBoundingClientRect();
    actions.style.left=Math.max(8,Math.min(box.left,innerWidth-174))+'px';
    actions.style.bottom=innerHeight-box.top+8+'px';
  });
  add.className='chat-add-file';add.setAttribute('aria-label','附件和媒体');add.title='附件和媒体';
  composer.querySelector('.tools').prepend(add);
  composer.append(actions);
  function option(name,action){
    return button(name,()=>{actions.hidePopover();action();});
  }
  actions.append(option('添加文件',()=>picker.click()),option('项目记忆',openMemory));
  const entries=thread=>drafts.get(thread)||[];
  function filesFor(thread,items){
    for(const previous of entries(thread)){
      if(previous.preview&&!items.includes(previous)){URL.revokeObjectURL(previous.preview);delete previous.preview;}
    }
    drafts.set(thread,items);
    if(thread!==current())return;
    tray.replaceChildren(...items.map(item=>{
      const wrap=document.createElement('div');wrap.className='chat-file-chip';
      const text=document.createElement('span');text.textContent=item.file.name+' · '+size(item.file.size);
      wrap.title=text.textContent;
      const remove=button('×',()=>{
        if(item.upload)void fetch('/chat-files/'+item.upload.id+'?thread='+thread,{method:'DELETE',headers:{Authorization:'Bearer '+token}}).catch(()=>{});
        filesFor(thread,entries(thread).filter(other=>other!==item));
      });
      remove.setAttribute('aria-label','移除 '+item.file.name);
      if(item.file.type.startsWith('image/')||/\.(?:png|jpe?g|webp|gif|avif|bmp|svg)$/iu.test(item.file.name)){
        item.preview??=URL.createObjectURL(item.file);
        const image=document.createElement('img');
        image.alt=item.file.name;
        image.addEventListener('load',()=>wrap.classList.add('chat-file-thumb'),{once:true});
        image.addEventListener('error',()=>image.remove(),{once:true});
        image.src=item.preview;
        wrap.append(image);
      }
      wrap.append(text,remove);return wrap;
    }));
    tray.hidden=!items.length;
  }
  function addFiles(list,thread=current()){
    if(input.disabled)return;
    const items=[...entries(thread)];
    let total=items.reduce((previous,item)=>previous+item.file.size,0);
    for(const file of list){
      if(items.length>=8||total+file.size>256*1024*1024||file.size>limit){
        notify('每条最多 8 个附件，单个 128 MB，合计 256 MB。');
        continue;
      }
      items.push({file});total+=file.size;
    }
    filesFor(thread,items);
  }
  async function slideshow(thread,items){
    const images=items.filter(item=>item.file.type.startsWith('image/'));
    if(!images.length)throw Error('请先拖入要拼接的图片。');
    const clip=await makeClip(images,notify);
    return (await upload(thread,[{file:clip}]))[0];
  }
  picker.onchange=()=>{addFiles(picker.files);picker.value='';};
  composer.addEventListener('dragover',event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault();});
  composer.addEventListener('drop',event=>{
    if(event.dataTransfer.files.length){event.preventDefault();addFiles(event.dataTransfer.files);}
  });
  input.addEventListener('paste',event=>{
    if(event.clipboardData.files.length){event.preventDefault();addFiles(event.clipboardData.files);}
  });
  async function upload(thread,items,sendFrames=false){
    for(const item of items){
      if(item.upload)continue;
      notify('正在上传 '+item.file.name+'…');
      const query=new URLSearchParams({thread,name:item.file.name});
      const res=await fetch('/chat-files?'+query,{method:'POST',headers:{Authorization:'Bearer '+token},body:item.file});
      if(!res.ok)throw Error(await res.text());
      item.upload=await res.json();
      if(sendFrames&&item.upload.type.startsWith('video/')){
        try{
          const frames=await videoSamples(item.file);
          if(frames.length)await fetch('/chat-files/'+item.upload.id+'/frames?thread='+thread,{method:'POST',
            headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({frames})});
        }catch{}
      }
    }
    return items.map(item=>item.upload.id);
  }
  async function fetchFile(thread,item,signal){
    const res=await fetch('/chat-files/'+item.id+'?thread='+thread,{headers:{Authorization:'Bearer '+token},signal});
    if(!res.ok)throw Error(await res.text());
    return res.blob();
  }
  function render(card,items,thread,{autoPreview=false}={}){
    if(!items?.length)return;
    const list=document.createElement('div');list.className='chat-message-files';
    for(const item of items){
      const box=document.createElement('div');box.className='chat-file-box';
      const line=document.createElement('div');line.className='chat-file-caption';
      const name=document.createElement('span');name.textContent=item.name+' · '+size(item.bytes);
      const lifetime=new AbortController();
      const {signal}=lifetime;
      cleanups.add(()=>lifetime.abort());
      function whenVisible(action){
        const observer=new IntersectionObserver(entries=>{
          if(signal.aborted||!entries.some(entry=>entry.isIntersecting))return;
          observer.disconnect();action();
        });
        observer.observe(box);
        signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
      }
      let pending;
      async function getSource(){
        if(!pending)pending=fetchFile(thread,item,signal).then(blob=>{
          if(signal.aborted||!box.isConnected)return;
          const source=URL.createObjectURL(blob);objects.add(source);return source;
        }).catch(error=>{pending=null;throw error;});
        return pending;
      }
      const download=button('下载',async()=>{
        try{
          const url=await getSource();
          if(!url)return;
          const link=document.createElement('a');link.href=url;link.download=item.name;link.click();
        }catch(error){if(!signal.aborted)notify(error.message);}
      });
      if(item.type.startsWith('image/')){
        const image=document.createElement('img');image.alt=item.name;image.loading='lazy';box.append(image);
        whenVisible(()=>{
          void getSource().then(url=>{if(url)image.src=url;}).catch(()=>{image.hidden=true;});
        });
      }
      if(item.type.startsWith('video/')){
        const play=button('播放',async()=>{
          try{
            const url=await getSource();
            if(!url)return;
            const video=document.createElement('video');video.controls=true;video.playsInline=true;video.src=url;
            video.addEventListener('error',()=>notify('浏览器无法播放此编码，可以下载原文件。'));
            signal.addEventListener('abort',()=>{video.pause();video.remove();},{once:true});
            box.insertBefore(video,line);play.remove();void video.play().catch(()=>{});
          }catch(error){if(!signal.aborted)notify(error.message);}
        });
        line.append(play);
      }
      box.append(line);
      if(/\.html$/iu.test(item.name)){
        const panel=document.createElement('div');
        panel.className='chat-html-panel';panel.hidden=true;
        const code=document.createElement('pre');code.hidden=true;
        let preview,html;
        const previewTab=button('Preview',()=>select(false));
        const codeTab=button('Code',()=>select(true));
        function releasePreview(){
          preview?.remove();
          preview=null;
        }
        function select(showCode){
          code.hidden=!showCode;
          if(showCode)releasePreview();
          else if(!preview&&html!==undefined){
            const frame=document.createElement('iframe');
            frame.title=item.name+' 预览';
            frame.setAttribute('sandbox','allow-scripts');
            frame.addEventListener('load',()=>{
              if(preview===frame)frame.contentWindow?.postMessage({type:'converge-html-preview',html},'*');
            },{once:true});
            preview=frame;
            frame.src='/chat-html-preview';
            code.before(frame);
          }
          previewTab.setAttribute('aria-pressed',String(!showCode));
          codeTab.setAttribute('aria-pressed',String(showCode));
        }
        const open=button('预览 HTML',async()=>{
          if(!panel.hidden){collapse();return;}
          open.disabled=true;
          try{
            if(item.bytes>16*1024*1024)throw Error('预览支持 16 MB 以内的 HTML，可下载原文件。');
            const source=await (await fetchFile(thread,item,signal)).text();
            if(signal.aborted||!box.isConnected)return;
            html=source;code.textContent=html;
            select(false);
            panel.hidden=false;open.textContent='收起预览';
          }catch(error){if(!signal.aborted)notify(error.message);}
          finally{open.disabled=false;}
        });
        const toolbar=document.createElement('div');
        toolbar.className='chat-html-toolbar';
        function setFullscreen(expanded){
          if(!expanded){
            if(panel.matches(':popover-open'))panel.hidePopover();
            panel.removeAttribute('popover');
          }else{
            panel.setAttribute('popover','manual');
            panel.showPopover();
          }
          fullscreen.textContent=expanded?'退出全屏':'全屏';
          fullscreen.setAttribute('aria-expanded',String(expanded));
        }
        const fullscreen=button('全屏',()=>{
          setFullscreen(!panel.matches(':popover-open'));
          fullscreen.focus();
        });
        function collapse(){
          setFullscreen(false);releasePreview();
          html=undefined;code.textContent='';
          panel.hidden=true;open.textContent='预览 HTML';
        }
        signal.addEventListener('abort',collapse,{once:true});
        panel.addEventListener('keydown',event=>{
          if(event.key==='Escape'&&panel.matches(':popover-open')){
            event.preventDefault();setFullscreen(false);fullscreen.focus();
          }
        });
        fullscreen.setAttribute('aria-expanded','false');
        toolbar.append(previewTab,codeTab,fullscreen);
        panel.append(toolbar,code);
        line.append(open);
        box.append(panel);
        if(autoPreview && item.bytes<=16*1024*1024){
          whenVisible(()=>{
            if(panel.hidden&&!open.disabled&&html===undefined)open.click();
          });
        }
        download.textContent='导出 HTML';
      }
      line.prepend(name);line.append(download);list.append(box);
    }
    card.append(list);
  }
  return {items:entries,upload,slideshow,render,refresh:()=>filesFor(current(),entries(current())),
    sent:(thread,sent)=>filesFor(thread,entries(thread).filter(item=>!sent.includes(item))),
    hasDraftAttachments:()=>[...drafts.values()].some(items=>items.length>0),
    clearPreviews(){
      for(const cleanup of cleanups)cleanup();
      cleanups.clear();
      for(const url of objects)URL.revokeObjectURL(url);
      objects.clear();
    }
  };
}
