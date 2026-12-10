import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {execFile,execFileSync} from 'node:child_process';

const text={type:'string'};
const jobs=new Set();
const officeTypes=new Set(['.docx','.xlsx','.pptx','.pdf']);
const script=fileURLToPath(new URL('./office-files.py',import.meta.url));
let python;

export function officeTools(tool){
  return [
    tool('read_office_file','读取项目文件或当前聊天附件的 Word、Excel、PowerPoint、PDF 文本。传 file_path 或 attachment_id。用 start 和 next_start 分页，Excel 可选择 sheet。',{
      file_path:text,attachment_id:text,sheet:text,start:{type:'integer',minimum:1},limit:{type:'integer',minimum:1,maximum:75}
    },[],true),
    tool('write_office_file','创建或更新工作区文档，并自动交付附件。根据 file_path 扩展名选择格式。Word/PDF 的 content 是正文，可另传 title。Excel 的 content 可以是 CSV 或包含 sheets 的 JSON 字符串，可另传 sheet 和 start_cell。PowerPoint 的 content 是 Markdown，每张幻灯片以 ## 标题 开头，后接正文。更新 Word/PPT 为追加，Excel 从指定单元格写入。PDF 支持创建。',{
      action:{type:'string',enum:['create','update']},file_path:text,content:text,title:text,sheet:text,start_cell:text,deliver:{type:'boolean'}
    },['action','file_path','content'])
  ];
}

export function normalizeOfficeWrite(args){
  const {file_name,format,publish,deliver_attachment,sheets,slides,paragraphs,...input}=args;
  input.file_path??=file_name;
  if(typeof input.file_path==='string'&&format!=null&&
    (typeof format!=='string'||path.extname(input.file_path).toLowerCase()!=='.'+format.toLowerCase().replace(/^\./u,''))){
    throw Error('format 必须和文件名扩展名一致。');
  }
  const deliver=publish??deliver_attachment;
  if(input.deliver==null&&deliver!==undefined)input.deliver=deliver;
  const structured=Object.fromEntries(Object.entries({sheets,slides,paragraphs}).filter(([,value])=>value!=null));
  if(input.content==null&&Object.keys(structured).length)input.content=JSON.stringify(structured);
  if(input.content&&typeof input.content==='object')input.content=JSON.stringify(input.content);
  return input;
}

function findPython(){
  const explicit=process.env.WORKBENCH_PYTHON_EXE;
  if(explicit&&path.isAbsolute(explicit)&&existsSync(explicit))return explicit;
  if(python&&existsSync(python))return python;
  if(process.platform!=='win32')return 'python3';
  const powershell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  try{
    const result=execFileSync(powershell,[
      '-NoProfile','-NonInteractive','-Command',
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\\python\\python.exe' }"
    ],{encoding:'utf8',timeout:6000,maxBuffer:65536,windowsHide:true,stdio:['ignore','pipe','ignore']});
    python=result.split(/\r?\n/).map(line=>line.trim()).find(item=>path.isAbsolute(item)&&existsSync(item));
  }catch{}
  if(!python)throw Error('本机缺少工作台文档工具所需的 Python 运行时。');
  return python;
}

function processDocument(request,signal){
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const child=execFile(findPython(),['-I','-X','utf8','-B',script],{
      signal,timeout:25000,maxBuffer:384000,windowsHide:true
    },(error,output)=>{
      if(error){reject(Error(signal.aborted?'文档操作已停止。':'文档工具未完成，请检查本机运行时或文件大小。'));return;}
      try{
        const result=JSON.parse(output);
        if(result.error)throw Error(result.error);
        resolve(result);
      }catch(failure){reject(failure);}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(request),'utf8');
  });
}

export function officeOperation(tool,args,{context,folder,workspacePath,isProtected,attachment}){
  if(!['read_office_file','write_office_file'].includes(tool))return;
  const read=tool==='read_office_file';
  const reference=read&&args.attachment_id?attachment(args.attachment_id):null;
  if(reference&&args.file_path)throw Error('请选择一个项目文件或一个聊天附件。');
  const name=reference?.name??args.file_path;
  if(!name)throw Error('请提供项目文件路径或聊天附件 ID。');
  if(!reference&&isProtected(name))throw Error('项目记忆请通过项目记忆工具访问。');
  const kind=path.extname(name).toLowerCase();
  if(!officeTypes.has(kind))throw Error('文档工具支持 .docx、.xlsx、.pptx 和 .pdf 文件。');
  const location=()=>reference?.path??workspacePath(folder,name,!read&&args.action==='create');
  if(!reference)workspacePath(folder,name);
  if(!read&&(!args.content.trim()||args.content.length>100000))throw Error('文档内容需要填写 1 到 100,000 字。');
  return {target:(read?'读取文档 ':'写入文档 ')+name,changes:false,run:async signal=>{
    const target=location(),key=target.toLowerCase();
    if(read)return processDocument({action:'read',kind,target,sheet:args.sheet?.trim()||undefined,start:args.start,limit:args.limit},signal);
    if(jobs.has(key))throw Error('这个文件正在写入，请稍后再试。');
    jobs.add(key);
    try{
      context?.claimFile?.(name);
      const {content,title}=args;
      const result=await processDocument({
        action:args.action,kind,target,content,title,sheet:args.sheet?.trim()||undefined,
        start_cell:args.start_cell?.trim()||undefined
      },signal);
      const output={file_path:name,bytes:result.bytes};
      if(args.deliver!==false){
        try{
          if(context?.automation&&context.deliver)output.delivery=await context.deliver({source:target,name:path.basename(name),signal});
          else if(context?.publishChat)output.delivery=await context.publishChat(target,path.basename(name));
        }catch(error){output.delivery_error=error.message;}
      }
      return output;
    }finally{jobs.delete(key);}
  }};
}

export async function readOfficeAttachmentText(filePath,fileName,{start=1,limit=60,sheet,signal}={}){
  const kind=path.extname(String(fileName||filePath||'')).toLowerCase();
  if(!officeTypes.has(kind))throw Error('不支持的文档类型：'+kind);
  const ctrl=signal?null:new AbortController();
  const res=await processDocument({action:'read',kind,target:filePath,sheet:sheet?.trim()||undefined,start,limit},signal||ctrl.signal);
  const parts=[];
  if(Array.isArray(res?.items)){
    for(const item of res.items){
      if(typeof item==='string')parts.push(item);
      else if(item&&typeof item==='object')parts.push(item.text??JSON.stringify(item));
    }
  }else if(Array.isArray(res?.rows)){
    for(const row of res.rows)parts.push(Array.isArray(row)?row.join(' | '):String(row));
  }else if(typeof res?.text==='string'){
    parts.push(res.text);
  }else{
    parts.push(JSON.stringify(res));
  }
  return {raw:res,text:parts.join('\n')};
}
