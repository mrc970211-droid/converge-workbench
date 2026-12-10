const terminal=new Set(['done','failed','cancelled','interrupted']);
const quietMs=500;

const speechKey=text=>text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu,'');
const echoKey=text=>speechKey(text).replace(/任务(?:\d+|[零〇一二两兩三四五六七八九十百千万]+)(?=已|正在|等待|执行|$)/gu,'任务');
export function isPlaybackEcho(text,spoken){
  const key=echoKey(text);
  return key.length>=2&&spoken.some(phrase=>echoKey(phrase).includes(key));
}

function readable(text){
  return text.replace(/```[\s\S]*?```/gu,' ').replace(/\[([^\]]+)\]\([^)]+\)/gu,'$1')
    .replace(/[\s#*`]+/gu,' ').trim();
}

async function readSpeech(body,onEvent){
  const reader=body.getReader(),decoder=new TextDecoder();
  let pending='';
  try{
    for(;;){
      const {done,value}=await reader.read();
      pending+=decoder.decode(value,{stream:!done});
      const rows=pending.split('\n');
      pending=rows.pop();
      for(const row of rows)if(row.trim())onEvent(JSON.parse(row));
      if(done)break;
      if(pending.length>24_000)throw Error('收到无法读取的语音片段。');
    }
  }finally{reader.releaseLock();}
}

export function installVoiceChat({composer,request,workspace,stopOtherSpeech}){
  const open=document.createElement('button');
  open.type='button';open.id='voice-open';open.hidden=true;open.textContent='语音通话';
  open.setAttribute('aria-controls','voice-chat');
  open.setAttribute('aria-expanded','false');
  composer.querySelector('#stop-thread').before(open);
  const panel=document.createElement('section');
  panel.id='voice-chat';panel.hidden=true;panel.setAttribute('aria-label','大总管语音通话');
  panel.innerHTML=`
    <div class="voice-head">
      <span id="voice-listen-state" role="status">正在接通…</span>
      <div class="voice-actions">
        <button type="button" id="voice-mic" aria-pressed="false">静音</button>
        <button type="button" id="voice-close">挂断</button>
      </div>
    </div>
    <p id="voice-transcript" class="voice-transcript" hidden></p>
    <p id="voice-partial" class="voice-partial" hidden></p>
    <ul class="voice-jobs" id="voice-jobs" hidden></ul>`;
  composer.before(panel);
  const byId=id=>panel.querySelector('#voice-'+id);
  const mic=byId('mic'),state=byId('listen-state'),transcript=byId('transcript'),partial=byId('partial'),list=byId('jobs');
  const acceptedTasks=[],playQueue=[];
  let room=null,call=null,playback=null;

  function renderCall(){
    open.hidden=!room;
    open.setAttribute('aria-expanded',String(!panel.hidden));
    open.setAttribute('aria-pressed',String(Boolean(call)));
    mic.disabled=!call?.track;
    mic.textContent=call?.muted?'取消静音':'静音';
    mic.setAttribute('aria-pressed',String(Boolean(call?.muted)));
    panel.dataset.listening=String(Boolean(call?.ready&&!call.muted));
  }
  function renderText(session){
    const text=session?.parts.join(' ')||'';
    transcript.textContent=text;transcript.hidden=!text;
    partial.textContent=session?.partial||'';partial.hidden=!partial.textContent;
  }
  function renderJobs(){
    const entries=acceptedTasks.filter(task=>task.thread===room).toReversed();
    list.hidden=entries.length===0;
    list.replaceChildren(...entries.map(task=>{
      const item=document.createElement('li'),label=document.createElement('strong');
      label.textContent='已交办到任务卡 #'+task.task_id;
      item.append(label);
      return item;
    }));
  }
  function stopPlayback(){
    playQueue.length=0;
    if(!playback)return;
    const current=playback;
    playback=null;
    current.controller.abort();
    if(current.source){
      current.source.onended=null;
      current.source.stop();
      current.source.disconnect();
    }
  }
  function endCall(note=''){
    const session=call;
    call=null;
    stopPlayback();
    if(session){
      clearTimeout(session.quiet);
      clearTimeout(session.pollTimer);
      session.controller.abort();
      session.stream?.getTracks().forEach(track=>track.stop());
      void session.context?.close().catch(()=>{});
    }
    renderText(null);
    if(note){state.textContent=note;panel.hidden=false;}
    else panel.hidden=true;
    renderCall();
  }
  function sessionRoute(endpoint,session){
    return '/voice/'+endpoint+'?session='+encodeURIComponent(session.id);
  }
  async function playNext(){
    const session=call;
    if(!session?.ready||session.talking||session.parts.length||session.partial||playback||!playQueue.length)return;
    const {text,after}=playQueue.shift();
    const item={controller:new AbortController(),source:null};
    playback=item;
    const finish=()=>{
      if(playback!==item)return;
      const end=Date.now()+1000;
      for(const recent of session.spoken)recent.until=Math.min(recent.until,end);
      item.source?.disconnect();
      playback=null;
      if(call===session)state.textContent=session.muted?'麦克风已静音':playQueue.length||session.reply?'正在回复…':'正在听';
      after?.();
      void playNext();
    };
    try{
      const response=await request(sessionRoute('speech',session),'POST',{text},session.thread,{signal:item.controller.signal});
      const audio=await session.context.decodeAudioData(await response.arrayBuffer());
      if(playback!==item||call!==session)return;
      const source=session.context.createBufferSource();
      source.buffer=audio;
      source.connect(session.context.destination);
      source.onended=finish;
      source.start();
      item.source=source;
      state.textContent='大总管在说';
      session.spoken.push({text,until:Date.now()+audio.duration*1000+1000});
      session.spoken=session.spoken.slice(-8);
    }catch(error){
      if(playback!==item)return;
      finish();
      if(!playback)state.textContent=error.message||'通话音频播放失败。';
    }
  }
  function enqueue(session,text,after){
    if(call!==session||!text)return;
    const words=readable(text);
    if(!words)return;
    for(let offset=0;offset<words.length;offset+=100){
      if(playQueue.length>=12)break;
      playQueue.push({text:words.slice(offset,offset+100),after:offset+100>=words.length?after:null});
    }
    void playNext();
  }
  function hearReply(session,turn,{status,detail}){
    if(call!==session||session.reply!==turn)return;
    const ended=terminal.has(status);
    if(status==='failed')enqueue(session,detail);
    else if(status!=='interrupted'){
      let tail=detail.slice(turn.spoken);
      while(tail){
        const boundary=tail.search(/[。！？.!?\n]/u);
        const size=boundary>=0&&boundary<100?boundary+1:tail.length>=100?100:ended?tail.length:0;
        if(!size)break;
        enqueue(session,tail.slice(0,size));
        turn.spoken+=size;
        tail=tail.slice(size);
      }
    }
    if(ended){
      session.reply=null;
      if(!playback&&!session.talking)state.textContent=session.muted?'麦克风已静音':'正在听';
      return;
    }
    session.pollTimer=setTimeout(async()=>{
      if(call!==session||session.reply!==turn)return;
      try{
        const response=await request(sessionRoute('turn',session)+'&request='+turn.id,'GET',null,session.thread,{signal:session.controller.signal});
        hearReply(session,turn,await response.json());
      }catch(error){
        if(call===session&&session.reply===turn)state.textContent=error.message;
      }
    },160);
  }
  function interruptReply(session,turn){
    void request(sessionRoute('interrupt',session),'POST',{request_id:turn.id},
      session.thread,{signal:session.controller.signal}).catch(()=>{});
  }
  function barge(session){
    clearTimeout(session.quiet);
    if(!session.talking){
      session.epoch++;
      clearTimeout(session.pollTimer);
      if(session.reply){
        interruptReply(session,session.reply);
        session.reply=null;
      }
      if(playback){
        const interruptTime=Date.now();
        for(const item of session.spoken)item.until=Math.min(item.until,interruptTime+1700);
        stopPlayback();
      }else if(playQueue.length)stopPlayback();
    }
    session.talking=true;
    state.textContent='正在听你说';
  }
  function scheduleSubmit(session){
    clearTimeout(session.quiet);
    if(!session.parts.length){
      if(!playback&&!session.reply)state.textContent=session.muted?'麦克风已静音':'正在听';
      void playNext();
      return;
    }
    session.quiet=setTimeout(()=>{
      if(call!==session||session.muted||session.talking)return;
      const text=session.parts.join(' ').trim(),epoch=session.epoch;
      session.parts=[];renderText(session);
      if(!text)return;
      if(/^(?:嗯+|啊+|哦+|等一下|等一等|等等|停一下|打住)$/u.test(speechKey(text))){
        state.textContent='正在听';
        return;
      }
      const id=crypto.randomUUID(),project=workspace();
      session.submissions=session.submissions.catch(()=>{}).then(async()=>{
        if(call!==session)return;
        const turn={id,spoken:0};
        session.reply=turn;
        const related=acceptedTasks.findLast(task=>task.thread===session.thread);
        try{
          if(!session.talking)state.textContent='正在回复…';
          const response=await request(sessionRoute('turn',session),'POST',
            {text,request_id:id,workspace_project:project,related_request:related?.id},session.thread,{signal:session.controller.signal});
          const data=await response.json();
          if(call!==session)return;
          if(data.task_id){
            if(session.reply===turn)session.reply=null;
            if(!acceptedTasks.some(task=>task.task_id===data.task_id)){
              acceptedTasks.push({id,thread:session.thread,task_id:data.task_id});
              if(acceptedTasks.length>5)acceptedTasks.shift();
              renderJobs();
            }
            const release=()=>void request(sessionRoute('handoff',session),'POST',{request_id:id},
              session.thread,{signal:session.controller.signal}).catch(()=>{});
            if(session.epoch!==epoch){if(data.handoff)release();}
            else enqueue(session,data.direction?'补充要求记下了。':'收到，我来办。',data.handoff?release:null);
          }else if(session.epoch===epoch){
            hearReply(session,turn,data);
          }else{
            if(session.reply===turn)session.reply=null;
            interruptReply(session,turn);
          }
        }catch(error){
          if(call===session&&session.reply===turn){
            session.reply=null;
            state.textContent=error.message;
            if(session.epoch===epoch){
              const reason=error.message;
              enqueue(session,/^(?:项目|没有可使用|大总管|请先|找不到)/u.test(reason)&&reason.length<=75?reason:'这次没处理成功。');
            }
          }
        }
      });
    },quietMs);
  }
  function recognize(session,{type,text}){
    if(call!==session)return;
    if(type==='session'){session.id=text;return;}
    if(type==='ready'){
      if(session.ready)return;
      session.ready=true;
      state.textContent='正在听';
      renderCall();
      enqueue(session,'我在听，你说。');
      return;
    }
    if(type==='error'){endCall(text);return;}
    if(session.muted)return;
    if(type==='speech')barge(session);
    if(type==='partial'){
      session.partial=text;renderText(session);
    }
    if(type==='final'||type==='rejected'){
      session.partial='';session.talking=false;
      const spoken=session.spoken.filter(item=>item.until>Date.now()).map(item=>item.text);
      if(type==='final'&&text&&!isPlaybackEcho(text,spoken))session.parts.push(text);
      renderText(session);scheduleSubmit(session);
    }
  }
  async function upload(session){
    if(session.uploading)return;
    session.uploading=true;
    try{
      while(call===session&&session.pcm.length){
        await request(sessionRoute('audio',session),'POST',session.pcm.shift(),session.thread,
          {signal:session.controller.signal,binary:true});
      }
    }catch(error){
      if(call===session)endCall(error.message);
    }finally{session.uploading=false;}
  }
  async function start(){
    if(!room||call)return;
    stopOtherSpeech();
    if(!navigator.mediaDevices?.getUserMedia||!globalThis.AudioContext){
      endCall('当前窗口无法访问麦克风。');return;
    }
    const session={thread:room,id:null,controller:new AbortController(),ready:false,parts:[],partial:'',talking:false,muted:false,
      epoch:0,quiet:null,pollTimer:null,reply:null,pcm:[],spoken:[],submissions:Promise.resolve()};
    call=session;
    panel.hidden=false;state.textContent='正在接通…';renderCall();renderJobs();
    try{
      session.context=new AudioContext({sampleRate:16000});
      const resumed=session.context.resume().then(()=>true,()=>false);
      session.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      if(call!==session){session.stream.getTracks().forEach(track=>track.stop());return;}
      if(!await resumed)throw Error('无法启动通话音频。');
      await session.context.audioWorklet.addModule('/voice-processor.js');
      if(call!==session)return;
      session.track=session.stream.getAudioTracks()[0];
      const echoModes=session.track.getCapabilities?.().echoCancellation;
      if(Array.isArray(echoModes)&&echoModes.includes('all'))await session.track.applyConstraints({echoCancellation:{ideal:'all'}}).catch(()=>{});
      if(call!==session)return;
      session.track.addEventListener('ended',()=>{if(call===session)endCall('麦克风已断开。');},{once:true});
      const input=session.context.createMediaStreamSource(session.stream);
      const worker=new AudioWorkletNode(session.context,'workbench-voice',{channelCount:1,channelCountMode:'explicit'});
      const silent=session.context.createGain();silent.gain.value=0;
      input.connect(worker).connect(silent).connect(session.context.destination);
      worker.port.onmessage=({data})=>{
        if(call!==session||!session.ready)return;
        if(session.pcm.length>=16){endCall('音频传输跟不上，请重新通话。');return;}
        session.pcm.push(data);void upload(session);
      };
      const response=await request('/voice/listen','POST',null,session.thread,{signal:session.controller.signal});
      await readSpeech(response.body,event=>recognize(session,event));
      if(call===session)endCall('语音通话已断开。');
    }catch(error){
      if(call===session)endCall(error.name==='NotAllowedError'?'请允许工作台使用麦克风，再开始通话。':error.message);
    }
  }

  open.onclick=()=>{if(call)endCall();else void start();};
  byId('close').onclick=()=>endCall();
  mic.onclick=()=>{
    if(!call?.track)return;
    call.muted=!call.muted;
    call.track.enabled=!call.muted;
    if(call.muted){
      clearTimeout(call.quiet);call.parts=[];call.partial='';call.talking=false;
      renderText(call);void playNext();
    }
    state.textContent=call.muted?'麦克风已静音':'正在听';
    renderCall();
  };
  window.addEventListener('pagehide',()=>endCall());
  return {
    setThread(id){
      if(room===id)return;
      endCall();
      room=id;
      renderJobs();renderCall();
    },
    pause(){if(call)endCall('工作台连接中断，恢复后可重新通话。');},
    read(text){
      if(!call?.ready)return false;
      stopPlayback();enqueue(call,text.slice(0,400));return true;
    }
  };
}
