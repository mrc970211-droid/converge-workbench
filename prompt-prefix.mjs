import {createHash} from 'node:crypto';

export const comparePromptKeys=(left,right)=>left<right?-1:left>right?1:0;
export const promptText=value=>String(value??'').replace(/\r\n?/gu,'\n');

export function stableJson(value){
  return JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)
    ?Object.fromEntries(Object.keys(item).sort(comparePromptKeys).map(name=>[name,item[name]])):item);
}

const digest=value=>createHash('sha256').update(value).digest('hex');

export function modelSelection(agent){
  const provider=agent.provider;
  return {
    backend:agent.backend,model:agent.model,effort:agent.effort,
    ...(provider?{provider_version:digest(stableJson({
      type:provider.type,endpoint:provider.endpoint,model:provider.model,key:provider.keyEnv,
      executable:provider.executable,args:provider.args
    }))}:{})
  };
}

export function capturePromptPrefix({agent,configured,model,tools=[],sections,tried=[]}){
  return {
    version:1,selection:modelSelection(agent),configured,model,mode:agent.runMode,tried:[...tried].slice(-20),
    execution_mode:agent.executionMode??null,
    sections:[['tools',stableJson(tools)],['role',agent.role],...sections]
      .map(([name,value])=>{
        const text=promptText(value);
        return {name,hash:digest(text),bytes:Buffer.byteLength(text)};
      })
  };
}

export function comparePromptPrefix(previous,current,{ownerChanged=false}={}){
  if(!previous||previous.version!==current.version)return {scenario:'start',common_bytes:0,common_sections:0,rebuild_from:'tools'};
  const sameModel=stableJson(previous.selection)===stableJson(current.selection)&&previous.model===current.model&&
    previous.mode===current.mode;
  if(ownerChanged||!sameModel){
    return {scenario:ownerChanged?'handoff':'switched',common_bytes:0,common_sections:0,rebuild_from:'tools'};
  }
  let index=0,bytes=0;
  if(previous.execution_mode===current.execution_mode){
    for(const segment of current.sections){
      const old=previous.sections[index];
      if(!old||segment.name!==old.name||segment.hash!==old.hash)break;
      index++;
      bytes+=segment.bytes;
    }
  }
  return {scenario:'same_model',common_bytes:bytes,common_sections:index,rebuild_from:current.sections[index]?.name??null};
}
