import path from 'node:path';

export const INPUT_TYPES=Object.freeze(['text','image','pdf','office','plain_text','audio']);

// 权威「后端 × 输入类型」能力与传递策略矩阵
// 今后新增任何输入类型或后端，必须在此登记明确传递方式，否则覆盖率测试将失败。
export const INPUT_CAPABILITY_MATRIX=Object.freeze({
  codex:{
    label:'Codex CLI',
    text:{mode:'native_text',supportsNative:true,note:'通过 stdin 原生传入'},
    image:{mode:'native_multimodal',supportsNative:true,note:'通过 codex exec --image <file>... 随消息直传原图，并支持 view_image 工具'},
    pdf:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 提取隔离文本 + read_chat_attachment / read_office_file'},
    office:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 提取隔离文本 + read_chat_attachment / read_office_file'},
    plain_text:{mode:'extracted_text',supportsNative:false,note:'工作台读取 UTF-8 并以 <untrusted_data> 隔离 + read_chat_attachment'},
    audio:{mode:'system_transcribed',supportsNative:false,note:'工作台音频转写/元信息降级并标明「由系统转述」'}
  },
  antigravity:{
    label:'Antigravity CLI',
    text:{mode:'native_text',supportsNative:true,note:'通过 stream-json 原生传入'},
    image:{mode:'mcp_multimodal',supportsNative:true,note:'通过 1 级 MCP 工具 view_image 返回 {type:"image",mimeType,data} 原图，并附转述/OCR 兜底'},
    pdf:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 提取隔离文本 + read_chat_attachment / read_office_file'},
    office:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 提取隔离文本 + read_chat_attachment / read_office_file'},
    plain_text:{mode:'extracted_text',supportsNative:false,note:'工作台读取 UTF-8 并以 <untrusted_data> 隔离 + read_chat_attachment'},
    audio:{mode:'system_transcribed',supportsNative:false,note:'工作台音频转写/元信息降级并标明「由系统转述」'}
  },
  'provider:api':{
    label:'OpenAI 兼容 API',
    text:{mode:'native_text',supportsNative:true,note:'通过 messages 原生传入'},
    image:{mode:'native_multimodal',supportsNative:true,note:'通过 OpenAI image_url (data URI) 随消息直传原图；纯文本模型报错时自动降级为系统转述'},
    pdf:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 提取隔离文本 + read_chat_attachment'},
    office:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 提取隔离文本 + read_chat_attachment'},
    plain_text:{mode:'extracted_text',supportsNative:false,note:'工作台读取 UTF-8 并以 <untrusted_data> 隔离 + read_chat_attachment'},
    audio:{mode:'system_transcribed',supportsNative:false,note:'工作台音频转写/元信息降级并标明「由系统转述」'}
  },
  claude:{
    label:'Claude CLI',
    text:{mode:'native_text',supportsNative:true,note:'通过 stdin 原生传入'},
    image:{mode:'system_transcribed',supportsNative:false,note:'自动调用视觉描述与本地 WinRT OCR 转述，并标明「由系统转述，非原图」'},
    pdf:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 自动提取正文（<untrusted_data> 隔离）随消息传入'},
    office:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 自动提取正文（<untrusted_data> 隔离）随消息传入'},
    plain_text:{mode:'extracted_text',supportsNative:false,note:'工作台读取 UTF-8（<untrusted_data> 隔离）随消息传入'},
    audio:{mode:'system_transcribed',supportsNative:false,note:'工作台音频转写/元信息降级并标明「由系统转述」'}
  },
  gemini:{
    label:'Gemini CLI',
    text:{mode:'native_text',supportsNative:true,note:'通过 stdin 原生传入'},
    image:{mode:'system_transcribed',supportsNative:false,note:'自动调用视觉描述与本地 WinRT OCR 转述，并标明「由系统转述，非原图」'},
    pdf:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 自动提取正文（<untrusted_data> 隔离）随消息传入'},
    office:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 自动提取正文（<untrusted_data> 隔离）随消息传入'},
    plain_text:{mode:'extracted_text',supportsNative:false,note:'工作台读取 UTF-8（<untrusted_data> 隔离）随消息传入'},
    audio:{mode:'system_transcribed',supportsNative:false,note:'工作台音频转写/元信息降级并标明「由系统转述」'}
  },
  'provider:cli':{
    label:'自定义 CLI / 模拟后端',
    text:{mode:'native_text',supportsNative:true,note:'通过 stdin / 模拟引擎传入'},
    image:{mode:'system_transcribed',supportsNative:false,note:'自动调用视觉描述与本地 WinRT OCR 转述，并标明「由系统转述，非原图」'},
    pdf:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 自动提取正文（<untrusted_data> 隔离）随消息传入'},
    office:{mode:'extracted_text',supportsNative:false,note:'工作台通过 office-files.py 自动提取正文（<untrusted_data> 隔离）随消息传入'},
    plain_text:{mode:'extracted_text',supportsNative:false,note:'工作台读取 UTF-8（<untrusted_data> 隔离）随消息传入'},
    audio:{mode:'system_transcribed',supportsNative:false,note:'工作台音频转写/元信息降级并标明「由系统转述」'}
  }
});

const IMAGE_FORMATS=new Set(['png','jpg','jpeg','webp','gif']);
const AUDIO_FORMATS=new Set(['mp3','wav','m4a','ogg','flac','aac']);
const OFFICE_EXTS=new Set(['.docx','.xlsx','.pptx']);
const TEXT_EXTS=new Set(['.txt','.md','.csv','.tsv','.json','.xml','.yaml','.yml','.toml','.log',
  '.js','.mjs','.cjs','.ts','.py','.css','.html','.sql','.srt','.vtt','.ini','.ps1','.sh']);

export function backendCapabilityKey(agent){
  if(agent?.provider?.type==='api')return 'provider:api';
  if(agent?.provider?.type==='cli')return 'provider:cli';
  const backend=String(agent?.backend||'').trim();
  if(Object.hasOwn(INPUT_CAPABILITY_MATRIX,backend))return backend;
  if(/^provider[-:]/.test(backend))return 'provider:api';
  return 'provider:cli';
}

export function getBackendInputCapability(agent,inputType){
  const key=backendCapabilityKey(agent);
  const row=INPUT_CAPABILITY_MATRIX[key]||INPUT_CAPABILITY_MATRIX['provider:cli'];
  return row[inputType]||{mode:'system_transcribed',supportsNative:false,note:'默认系统转述降级'};
}

export function backendSupportsNativeImage(agent){
  const cap=getBackendInputCapability(agent,'image');
  return cap.mode==='native_multimodal';
}

export function backendSupportsMcpImage(agent){
  const cap=getBackendInputCapability(agent,'image');
  return cap.mode==='mcp_multimodal';
}

export function classifyAttachmentKind(name,format=''){
  const fmt=String(format||'').toLowerCase();
  const ext=path.extname(String(name||'')).toLowerCase();
  if(IMAGE_FORMATS.has(fmt)||['.png','.jpg','.jpeg','.webp','.gif'].includes(ext))return 'image';
  if(ext==='.pdf'||fmt==='pdf')return 'pdf';
  if(OFFICE_EXTS.has(ext))return 'office';
  if(AUDIO_FORMATS.has(fmt)||['.mp3','.wav','.m4a','.ogg','.flac','.aac'].includes(ext))return 'audio';
  if(TEXT_EXTS.has(ext)||fmt==='svg'||ext==='.svg')return 'plain_text';
  return 'plain_text';
}

export function validateInputCapabilityMatrix(){
  const missing=[];
  for(const [backend,caps] of Object.entries(INPUT_CAPABILITY_MATRIX)){
    for(const type of INPUT_TYPES){
      const entry=caps?.[type];
      if(!entry||!entry.mode||typeof entry.supportsNative!=='boolean'){
        missing.push(`${backend}.${type}`);
      }
    }
  }
  return {complete:missing.length===0,missing};
}
