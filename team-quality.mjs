const levels={quick:'Low',balanced:'Mid',deep:'High'};

export function routingFor(goal,options={},available){
  let mode=options.effort_mode;
  if(mode===undefined){
    mode=/交叉核验|深度|多方案|全面审查|全面審查|独立验证/.test(goal)?'deep':
      /^(?:请|帮我|請|幫我)?(?:查一封|找一封|查询一条|翻译这句|翻譯這句)/.test(goal)?'quick':'balanced';
  }
  if(!Object.hasOwn(levels,mode))throw Error('协作强度应为 quick、balanced 或 deep。');
  const count=options.team_size;
  if(count!==undefined&&(!Number.isInteger(count)||count<1||count>Math.min(8,available)))throw Error('指定人数超过当前可用 Bot 数量或八个步骤上限。');
  const budget=options.time_budget_minutes;
  if(budget!==undefined&&(!Number.isInteger(budget)||budget<1||budget>1440))throw Error('协作时限为 1 至 1440 分钟。');
  return {mode,size:count??null,limit:count??Math.min(available,mode==='quick'?1:8),effort:levels[mode],minutes:budget??null};
}

export function readChecks(input){
  if(input===undefined)return [];
  if(!Array.isArray(input)||input.length>8)throw Error('验收条件最多八项。');
  return input.map(check=>{
    if(!check||!['artifact','contains','json_rows','gmail_coverage','goal_file','receipt','program_exit'].includes(check.type))throw Error('未知的验收条件。');
    if(['gmail_coverage','program_exit'].includes(check.type))return {type:check.type};
    if(check.type==='receipt'){
      if(typeof check.operation!=='string'||!/^[\p{L}\p{N}_.-]{1,128}$/u.test(check.operation))throw Error('验收需要外部工具名称。');
      return {type:'receipt',operation:check.operation};
    }
    const name=String(check.file||'');
    if((!name&&check.type!=='contains')||name.length>150)throw Error('验收需要有效的成果名称。');
    if(check.type==='contains'){
      if(typeof check.text!=='string'||!check.text.trim()||check.text.length>1000)throw Error('验收词须为 1 到 1000 字。');
      return {type:'contains',file:name,text:check.text};
    }
    if(['artifact','goal_file'].includes(check.type))return {type:check.type,file:name};
    if(!Array.isArray(check.columns)||!check.columns.length||check.columns.length>20||
      check.columns.some(key=>typeof key!=='string'||!key.trim()||key.length>80))throw Error('JSON 数据验收需要有效的必填列。');
    const min=check.min??1;
    if(!Number.isSafeInteger(min)||min<0||min>1000000||check.unique!==undefined&&!check.columns.includes(check.unique)){
      throw Error('JSON 数据验收的数量或唯一列无效。');
    }
    return {type:'json_rows',file:name,columns:[...new Set(check.columns)],min,unique:check.unique||null};
  });
}

export function verifyDelivery(checks,output,files,read,mail=[],{assets=[],receipts=[],program}={}){
  const results=[];
  for(const check of checks){
    if(check.type==='program_exit'){
      results.push({type:check.type,passed:program?.exit_code===0,detail:Number.isInteger(program?.exit_code)?
        '本机程序退出码 '+program.exit_code:'没有可核验的程序退出记录'});
      continue;
    }
    if(check.type==='goal_file'){
      const file=assets.find(item=>item.name===check.file);
      results.push({type:check.type,passed:!!file,detail:file?'已保存 '+file.name+' · '+file.bytes+' 字节':'缺少交付文件 '+check.file,asset:file?.id});
      continue;
    }
    if(check.type==='receipt'){
      const receipt=receipts.find(item=>item.operation===check.operation);
      const file=check.operation==='publish_project_artifact'?
        files.find(item=>!/^协作-\d+-步骤-\d+\.md$/u.test(item.name)):check.operation==='deliver_goal_file'?assets[0]:null;
      results.push({type:check.type,passed:!!(receipt||file),detail:receipt?'已查到 '+check.operation+' 的回执 #'+receipt.id:
        file?'已核实实际交付文件 '+file.name:'缺少 '+check.operation+' 的成功回执'});
      continue;
    }
    if(check.type==='gmail_coverage'){
      const complete=Boolean(mail.length)&&mail.every(item=>item.complete);
      results.push({type:check.type,passed:complete,detail:mail.length?mail.map(item=>
        '已核实 '+item.pages+' 页，'+item.uniqueThreads+' 个不同邮件串'+(item.estimate!=null?'，服务估算 '+item.estimate:'')+'，'+(item.complete?'已到末页':item.reason||'尚未到末页')).join('；'):'缺少可核实的 Gmail 完整分页记录'});
      continue;
    }
    const artifact=files.find(item=>item.name===check.file);
    const record={type:check.type,file:check.file,artifact:artifact?.id,version:artifact?.version,passed:false};
    if(check.file&&!artifact){record.detail='本次交付缺少成果 '+check.file;}
    else if(check.type==='artifact'){record.passed=true;record.detail='已读取成果记录';}
    else{
      const content=artifact?read(artifact.id).bytes.toString('utf8'):output;
      if(check.type==='contains'){
        record.passed=content.includes(check.text);
        record.detail=(record.passed?'包含':'缺少')+'验收文本「'+check.text+'」';
      }else{
        try{
          const rows=JSON.parse(content);
          if(!Array.isArray(rows))throw Error('成果应为 JSON 记录数组。');
          const missing=rows.filter(row=>!row||typeof row!=='object'||check.columns.some(key=>
            !Object.hasOwn(row,key)||row[key]==null||typeof row[key]==='string'&&!row[key].trim())).length;
          const distinct=check.unique?new Set(rows.map(row=>row?.[check.unique])).size:rows.length;
          record.passed=rows.length>=check.min&&!missing&&distinct===rows.length;
          record.detail='实际 '+rows.length+' 行，要求至少 '+check.min+' 行，缺字段 '+missing+' 行'+
            (check.unique?'，按 '+check.unique+' 去重 '+distinct+' 行':'');
        }catch(error){record.detail=error.message;}
      }
    }
    results.push(record);
  }
  return results;
}

export function reviewTargets(text,upstream){
  const editable=upstream.filter(step=>step.kind!=='review');
  const line=text.split(/\r?\n/).find(line=>/^\s*(?:返工步骤|返工步驟)\s*[：:]/u.test(line));
  if(!line&&editable.length===1)return editable;
  const ids=line?.split(/[：:]/,2)[1].trim().split(/[,，、\s]+/).map(Number);
  if(!ids?.length||ids.some(id=>!editable.some(step=>step.id===id)))throw Error('请在复核中指明负责返工的上游步骤，例如「返工步骤：2,3」。');
  return editable.filter(step=>ids.includes(step.id));
}
