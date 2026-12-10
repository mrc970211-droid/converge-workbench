import {redactText,redactValue,containsScreenshotOrImageData} from './tool-security.mjs';

export const retryDelays=[30_000,120_000,300_000];
export const taskLeaseMs=120_000;
export const recoveryStates=['retry_wait','finalize_pending','waiting_input','waiting_approval'];
export const finalizationTools=new Set(['get_task_status','update_task_status','get_run_diagnostics','list_project_artifacts','read_project_artifact']);

export function recoveryKind(reason,requested){
  const value=String(reason||'');
  if(/已停止|用户.*停止|取消|权限.*收紧|权限拒绝|安全策略|用户.*拒绝|授权被拒|审批.*拒绝|拒绝.*审批|rejected|cancelled/iu.test(value))return 'manual';
  if(/回执|结果待核对|结果不确定|状态不明/iu.test(value))return 'input';
  if(requested)return requested;
  if(/等待.*审批|等待.*批准|需要.*批准|awaiting_approval/iu.test(value))return 'approval';
  if(/需要登录|尚未登录|登录.*失效|授权.*失效|未接入|缺少必要资料|\b(?:401|403)\b/iu.test(value))return 'input';
  if(/超时|网络|连接中断|连接失败|无法连到|回复中断|未传回完整|暂时无法|暂不可用|服务不可用|HTTP\s*5\d\d|ECONNRESET|ECONNREFUSED|ETIMEDOUT|429|频率|额度|quota|rate.limit|工作台已关闭|心跳失联/iu.test(value))return 'retryable';
  return 'manual';
}

const evidenceFields={file:'path',message:'id',receipt:'id',attachment:'id',artifact:'id'};
function checkpointEvidence(item){
  if(typeof item==='string'&&item.length<=1000)return redactText(item);
  if(item&&typeof item==='object'&&typeof item.type==='string'&&Object.hasOwn(evidenceFields,item.type)){
    const key=evidenceFields[item.type],reference=item[key];
    if((typeof reference==='string'&&reference.trim()&&reference.length<=900)||
      (key==='id'&&Number.isSafeInteger(reference)&&reference>0)){
      const encoded=JSON.stringify(redactValue({type:item.type,[key]:reference}));
      if(encoded.length<=1000)return encoded;
    }
  }
  throw Error('检查点 evidence 每项须为至多 1000 字的文本或有效的文件、消息、附件、成果或回执引用。');
}

export function checkpointJson(value){
  if(typeof value==='string'){
    try{value=JSON.parse(value);}catch{throw Error('checkpoint_json 必须是 JSON 对象。');}
  }
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('检查点必须是 JSON 对象。');
  const output={},references={};
  for(const [key,item] of Object.entries(value)){
    if(key==='completed'||key==='remaining'){
      if(!Array.isArray(item)||item.length>100||item.some(text=>typeof text!=='string'||text.length>1000))throw Error('检查点 '+key+' 必须是至多 100 项的文本数组，每项至多 1000 字。');
      output[key]=item.map(text=>redactText(text));
    }else if(key==='evidence'){
      if(!Array.isArray(item)||item.length>100)throw Error('检查点 evidence 必须是至多 100 项的数组。');
      output.evidence=item.map(checkpointEvidence);
    }else if(key==='next_action'){
      if(typeof item!=='string'||item.length>2000)throw Error('检查点下一步最多 2000 字。');
      output[key]=redactText(item);
    }else if(key==='references'){
      if(!item||typeof item!=='object'||Array.isArray(item))throw Error('检查点 references 须为引用名称与值组成的对象。');
      for(const [name,reference] of Object.entries(item)){
        if(!/^[a-zA-Z][a-zA-Z0-9_]{0,49}$/u.test(name))throw Error('检查点引用名称须为 50 字以内的字母、数字或下划线。');
        references[name]=reference;
      }
    }else if(key==='export_task_id'||key==='next_owner'){
      if(item!=null)references[key]=item;
    }else throw Error('检查点不支持字段 '+key+'。');
  }
  const entries=Object.entries(references);
  if(entries.length>20||entries.some(([,item])=>!(typeof item==='string'&&item.length<=300)&&!Number.isSafeInteger(item))){
    throw Error('检查点 references 最多 20 项，每项须为 300 字以内的文本或整数。');
  }
  if(entries.length)output.references=redactValue(references);
  const json=JSON.stringify(output);
  if(json.length>16000||containsScreenshotOrImageData(json))throw Error('检查点最多 16000 字，不能保存图片或截图数据。');
  return json;
}
