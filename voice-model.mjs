import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const model=process.env.WORKBENCH_VOICE_MODEL?.trim();
const contextOptions={num_ctx:4096};

export function createVoiceModel({port=11434}={}){
  const address='127.0.0.1:'+port,base='http://'+address;
  let startup=null,child=null;
  const online=async()=>{
    try{return (await fetch(base+'/api/version',{signal:AbortSignal.timeout(700)})).ok;}
    catch{return false;}
  };
  function connect(){
    if(!model)throw Error('本机缺少语音对话模型。');
    if(startup)return startup;
    startup=(async()=>{
      if(await online())return;
      if(!child){
        const installed=process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Programs','Ollama','ollama.exe');
        child=spawn(installed&&existsSync(installed)?installed:'ollama',['serve'],{
          windowsHide:true,stdio:'ignore',env:{...process.env,OLLAMA_HOST:address}
        });
        const stopped=()=>{child=null;};
        child.once('error',stopped);
        child.once('exit',stopped);
      }
      for(let attempt=0;child&&attempt<20;attempt++){
        await delay(250);
        if(await online())return;
      }
      throw Error('本机对话服务暂时不可用。');
    })().finally(()=>{startup=null;});
    return startup;
  }
  return {
    async warm(signal){
      await connect();
      const response=await fetch(base+'/api/generate',{
        method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.any([signal,AbortSignal.timeout(90_000)]),
        body:JSON.stringify({model,stream:false,keep_alive:'5m',options:contextOptions})
      });
      await response.body?.cancel();
    },
    async reply(messages,signal,onText){
      await connect();
      const response=await fetch(base+'/api/chat',{
        method:'POST',headers:{'Content-Type':'application/json'},
        signal:AbortSignal.any([signal,AbortSignal.timeout(60_000)]),
        body:JSON.stringify({model,messages,stream:true,think:false,keep_alive:'5m',
          options:{...contextOptions,num_predict:160,temperature:0.35}})
      });
      if(!response.ok){
        await response.body?.cancel();
        throw Error(response.status===404?'本机缺少语音对话模型。':'本机对话服务没有返回回复。');
      }
      let pending='',finished=false;
      for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
        pending+=chunk;
        const lines=pending.split('\n');
        pending=lines.pop();
        for(const line of lines){
          if(!line.trim())continue;
          const event=JSON.parse(line);
          if(event.error)throw Error('本机对话模型执行失败。');
          if(event.message?.content)onText(event.message.content);
          if(event.done)finished=true;
        }
      }
      if(!finished)throw Error('本机对话回复中断了。');
    },
    stop(){child?.kill();}
  };
}
