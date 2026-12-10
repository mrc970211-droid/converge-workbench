const image=/图片|圖片|图像|圖像|插画|插畫|照片|海报|海報|壁纸|壁紙|封面|表情包|头像|頭像|image|picture|illustration|poster|wallpaper|artwork|portrait|photo/i;
const video=/视频|視頻|影片|短片|动画|動畫|动图|動圖|\bvideo\b|\banimation\b|\bclip\b|\bgif\b/i;
const vector=/\bsvg\b|向量图|向量圖|矢量图|矢量圖|\bvector (?:graphic|illustration|image|drawing)\b/i;
const create=/生成|產生|产生|创作|創作|制作|製作|做成|拼成|拼接|合成|转成|轉成|转为|轉為|变成|變成|合併|合并|帮.{0,3}做|幫.{0,3}做|做[个個一张張段支部]|[画畫](?:个|個|一|些|几|幾|张|張)|绘制|繪製|设计|設計|改成|修图|修圖|编辑|編輯|\bgenerate\b|\bcreate\b|\bmake\b|\bturn[\s\S]{0,100}into\b|\brender\b|\bdraw\b|\bproduce\b|\bdesign\b|\bedit\b/i;

const requestImage=/^(?:(?:请给|請給|给|給)我|我(?:想)?要)\s*(?:一|两|兩|几|幾)?[张張幅][^。！？\n]*/u;

function textDeliverable(text){
  const document=/(?:写|寫|撰写|撰寫|编写|編寫|出|输出|輸出|生成|制定|整理|修改|优化|優化|策划|策劃|拆解|设计|設計)[^。！？!?；;\n]{0,55}(?:策划书|策劃書|策划案|策劃案|计划书|計劃書|任务书|任務書|任务拆解|任務拆解|方案|需求文档|需求文檔|报告|報告|口播稿|口播笔稿|口播筆稿|分镜|分鏡|脚本|腳本|提示词|提示詞|代码|代碼|程式)/iu;
  const software=/(?:开发|開發|搭建|实现|實現|设计|設計|创建|創建|做|写|寫|build|develop|design|create)[^。！？!?；;\n]{0,70}(?:工作台|工作流|平台|软件|軟件|网站|網站|应用|應用|工具|系统|系統|\bapp\b|\bwebsite\b|\bplatform\b|\bworkflow\b)(?=$|[\s,，。.!?！？;；:：]|的(?:方案|需求|原型|设计|設計))/iu;
  const english=/\b(?:write|draft|outline|plan|analyze|explain|improve)\b[^.!?;\n]{0,70}\b(?:proposal|plan|script|prompt|report|specification|code|requirements|storyboard)\b/iu;
  return document.test(text)||software.test(text)||english.test(text);
}

function classifyMedia(value){
  const text=value.normalize('NFKC').trim().replace(/^(@[^\s，,]+[\s，,]*)+/u,'');
  const zImageCommand=/^\/z-?image(?:\s+base\b)?\s+([\s\S]+)$/iu.exec(text);
  if(zImageCommand)return {kind:'image',prompt:zImageCommand[1],engine:'comfyui',imageModel:'z-image-base'};
  const zImageRequest=/^(?:请\s*|帮我\s*)?(?:使用|用|调用|本机|本地)\s*z[- ]?image(?:\s*base\b)?\s*[,，:]?\s*([\s\S]*)$/iu.exec(text);
  if(zImageRequest){
    const prompt=zImageRequest[1].trim();
    if((/^(?:生成|创作|绘制|画(?!风)|做|重绘|编辑|改成|把|图生图|文生图)/u.test(prompt)||
      (requestImage.test(prompt)&&image.test(prompt)))&&
      !/(?:怎么|如何|能否|是否|会不会|吗[?？。]?$)/u.test(prompt)){
      return {kind:'image',prompt,engine:'comfyui',imageModel:'z-image-base'};
    }
    return null;
  }
  const localImage=/^\/本地生图\s+([\s\S]+)$/u.exec(text);
  if(localImage)return {kind:'image',prompt:localImage[1],engine:'comfyui'};
  if(/^\/(生成图片|生成視頻|生成视频)\s+/u.test(text)){
    const [,type,prompt]=/^\/(生成图片|生成視頻|生成视频)\s+([\s\S]+)$/u.exec(text);
    return {kind:type==='生成图片'?'image':'video',prompt,explicit:true};
  }
  if(!text||/^\//u.test(text))return null;
  if(textDeliverable(text))return null;
  if(/^(?:请|請)?(?:教我|解釋|解释|分析|查询|查詢|如何|怎样|怎樣|怎么|怎麼|为什[么麼]|爲什麽|为什么|what\b|why\b|how\b|explain\b|show me how\b)/iu.test(text)
    ||/(?:不要|不用|不必|别|別|无需|無需)\s*(?:帮我|幫我)?(?:生成|制作|製作|画|畫)|\b(?:don't|do not)\s+(?:create|generate|make|draw)\b/iu.test(text)
    ||/^(?:帮我|幫我|请|請)?\s*(?:写|寫|改|优化|優化|给我|給我).{0,22}(?:提示[词詞]|脚本|腳本|程式|代码|代碼)|^(?:write|draft|improve)\b.{0,36}\b(?:script|prompt|code)\b/iu.test(text))return null;
  if(/(?:支持|能否|是否|会不会|會不會).{0,8}(?:生成|制作|製作).{0,12}(?:吗|嗎|[?？])$/iu.test(text)
    ||/\b(?:support|capable of)\b.{0,20}\b(?:generat|creat)/iu.test(text))return null;
  const directDraw=/^(?:(?:请|請|帮我|幫我|给我|給我|给|給|可以|能不能|麻烦|麻煩|can you)\s*)*(?:[画畫](?![风風面质質布幅法笔筆手展室册冊框])|绘制|繪製|draw\b)/i.test(text);
  const motion=/(?:让|讓|使).{0,24}(?:动起来|動起來)|^(?:please\s+)?animate\b/i.test(text);
  if(vector.test(text)&&(create.test(text)||directDraw||/^(?:请|請|给我|給我)?\s*(?:写|寫|输出|輸出|导出|導出|保存|write\b|export\b|save\b)/iu.test(text)))return {kind:'svg',prompt:text};
  if(!create.test(text)&&!directDraw&&!motion&&!(requestImage.test(text)&&image.test(text)))return null;
  const cover=/(?:视频|視頻|影片|短片)(?:的)?\s*(?:封面|海报|海報|缩略图|縮略圖|截图|截圖)|\bvideo\s+(?:thumbnail|cover|poster)\b/i.test(text);
  if(motion||!cover&&video.test(text)&&/(?:生成|创作|創作|制作|製作|做|拼|合|转|轉|变|變|拍|animate|generate|create|make|render|produce|turn)/i.test(text)){
    const slideshow=/(?:幻灯片|幻燈片|轮播|輪播|拼接|相册|相冊|slideshow|montage)/i.test(text);
    return {kind:slideshow?'slideshow':'video',prompt:text};
  }
  if(image.test(text)||directDraw||/(?:生成|做|產生|产生|创作|創作)\s*(?:一|两|兩)?[张張幅]|(?:这张|這張)图.{0,8}(?:改成|修成)|(?:这张|這張)圖.{0,8}(?:改成|修成)/iu.test(text)){
    if(/(?:描述|看看|识别|識別|分析|讲讲|講講|说明|說明|总结|總結).{0,7}(?:这|這|那个|那個|附上的)?图片|\b(?:describe|analyze|read|identify)\b.{0,18}\b(?:image|picture)\b/iu.test(text))return null;
    return {kind:'image',prompt:text};
  }
  return null;
}

export function mediaIntent(value){
  const intent=classifyMedia(value);
  // The composer only needs immediate commands and locally assembled slideshows.
  // The server separately recognizes natural video requests for code rendering.
  if(!intent||intent.kind==='video'&&!intent.explicit)return null;
  if(intent.engine==='comfyui')return intent;
  return {kind:intent.kind,prompt:intent.prompt};
}

export function naturalVideoRequest(value){
  const intent=classifyMedia(value);
  return intent?.kind==='video'&&!intent.explicit?{kind:'video',prompt:intent.prompt}:null;
}

export function visualImageWork(value,{kind,hasImage=false,quotedImageId=null}={}){
  if(kind&&kind!=='image')return null;
  const text=String(value||'').normalize('NFKC');
  const previous=/(?:上一张|上一張|上张图|上張圖|之前那张图|之前那張圖|刚才那张图|剛才那張圖|这张图|這張圖|这版图|這版圖|原图|原圖|上次出图|上次出圖)/u.test(text)||
    /(?:上一版|上个版本|上個版本|这个版本|這個版本)[^。！？\n]{0,22}(?:画风|畫風|画面|畫面|预览图|預覽圖|头像|頭像|构图|構圖|空间感|空間感)/u.test(text);
  const feedback=/(?:画风|畫風|构图|構圖|画面|畫面|空间[感干]|空間感|头像元素|頭像元素)[^。！？\n]{0,40}(?:可以|保留|检查|檢查|太平|不够|不夠|没有|沒有|没加|沒加|改|补|補)|(?:检查|檢查|看一下|保留|调整|調整|参考|參考)[^。！？\n]{0,28}(?:画风|畫風|画面|畫面|空间感|空間感|成品图|成品圖|参考图|參考圖)/u.test(text);
  const exactAvatars=/(?:本工作台|当前工作台|工作台的|我们的|我們的|原生|原始|真实|真實|现有|現有)[^。！？\n]{0,18}(?:头像|頭像|角色素材)|(?:头像|頭像)(?:源文件|源檔案)/u.test(text);
  const ignorePrevious=/(?:不再|不要|不用|别|別)[^。！？\n]{0,18}(?:参考|參考|沿用|使用)[^。！？\n]{0,12}(?:上一|旧版|舊版|原图|原圖)/u.test(text);
  if(!previous&&!feedback&&!exactAvatars&&!quotedImageId&&!(kind==='image'&&hasImage))return null;
  return {comparePrevious:!ignorePrevious&&(previous||feedback||exactAvatars&&!hasImage),
    quotedImageId,exactAvatars};
}
