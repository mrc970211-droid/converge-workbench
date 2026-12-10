import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

const limit=384*1024;
const namespace='http://www.w3.org/2000/svg';
const checkXml=String.raw`
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$text = [Console]::In.ReadToEnd()
$settings = [System.Xml.XmlReaderSettings]::new()
$settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
$settings.XmlResolver = $null
$settings.MaxCharactersInDocument = 393216
$doc = [System.Xml.XmlDocument]::new()
$doc.XmlResolver = $null
$ns = 'http://www.w3.org/2000/svg'
try {
  $reader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($text),$settings)
  try { $doc.Load($reader) } finally {$reader.Dispose()}
  if ($doc.DocumentElement.LocalName -cne 'svg' -or $doc.DocumentElement.NamespaceURI -ne $ns) { exit 2 }
  $allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($name in 'svg','title','desc','defs','g','path','circle','ellipse','rect','polygon','polyline','line',
    'linearGradient','radialGradient','stop','clipPath','pattern','mask','symbol','use','text','tspan','textPath',
    'filter','feBlend','feColorMatrix','feComponentTransfer','feComposite','feConvolveMatrix','feDiffuseLighting',
    'feDisplacementMap','feDistantLight','feDropShadow','feFlood','feFuncA','feFuncB','feFuncG','feFuncR','feGaussianBlur',
    'feMerge','feMergeNode','feMorphology','feOffset','fePointLight','feSpecularLighting','feSpotLight','feTile','feTurbulence','marker'){
    [void]$allowed.Add($name)
  }
  foreach($el in $doc.GetElementsByTagName('*')){
    if($el.NamespaceURI -ne $ns -or !$allowed.Contains($el.LocalName)){exit 3}
    foreach($a in $el.Attributes){
      if($a.NamespaceURI -eq 'http://www.w3.org/2000/xmlns/'){
        if($a.Value -notin $ns,'http://www.w3.org/1999/xlink'){exit 3}
        continue
      }
      if($a.NamespaceURI -eq 'http://www.w3.org/XML/1998/namespace'){
        if($a.LocalName -notin 'space','lang'){exit 3}
        continue
      }
      if($a.NamespaceURI -and $a.NamespaceURI -ne 'http://www.w3.org/1999/xlink'){exit 3}
      if($a.LocalName -match '^(?:on|src)' -or $a.LocalName -eq 'base'){exit 3}
      if($a.LocalName -eq 'href'){
        if($a.Value -notmatch '^#[A-Za-z_][\w.:-]*$'){exit 3}
        continue
      }
      $value = [regex]::Replace($a.Value,"url\(\s*['""]?#[A-Za-z_][\w.:-]*['""]?\s*\)",'')
      if($value -match '(?i)url\s*\(|@import|javascript\s*:|data\s*:|https?\s*:|\\|/\*'){exit 3}
    }
  }
  exit 0
} catch { exit 2 }
`;

export function svgName(text,fallback='生成的向量图.svg'){
  return text.match(/(?:^|[^\p{L}\p{N}_.-])([\p{L}\p{N}_-](?:[\p{L}\p{N}_.-]{0,130})\.svg)\b/iu)?.[1]||fallback;
}

export function svgMarkup(text){
  const fenced=String(text).match(/\x60\x60\x60(?:svg|xml)?\s*([\s\S]*?<svg\b[\s\S]*?<\/svg\s*>)\s*\x60\x60\x60/iu)?.[1];
  const value=(fenced||String(text)).match(/<svg\b[\s\S]*<\/svg\s*>/iu)?.[0];
  if(!value||Buffer.byteLength(value)>limit)throw Error('模型没有返回一份完整可保存的 SVG。');
  if(/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/iu.test(value))throw Error('SVG 包含外部声明，无法在工作台预览。');
  const header=value.match(/^<svg\b[^>]*>/iu)?.[0];
  if(!header)throw Error('SVG 起始标记无效。');
  return /\sxmlns\s*=/iu.test(header)?value:value.replace(/^<svg\b/iu,'<svg xmlns="'+namespace+'"');
}

export async function validatedSvg(text,signal){
  signal?.throwIfAborted();
  const svg=svgMarkup(text);
  const shell=path.join(process.env.SystemRoot||'C:/Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const child=spawn(shell,['-NoProfile','-NonInteractive','-Command',checkXml],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const stop=()=>child.kill();
  signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(stop,8000);
  try{
    const done=once(child,'close');
    child.stdin.on('error',()=>{});
    child.stdin.end(svg,'utf8');
    const [code]=await done;
    signal?.throwIfAborted();
    if(code===3)throw Error('SVG 使用了无法安全预览的元素或外部资源。');
    if(code!==0)throw Error('SVG 未通过 XML 格式校验。');
    return Buffer.from(svg,'utf8');
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',stop);}
}
