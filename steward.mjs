const weekdays='日一二三四五六';
const chineseDigits='零一二三四五六七八九';
function number(value){
  if(/^\d+$/.test(value))return Number(value);
  if(value==='兩'||value==='两')return 2;
  if(value==='半')return 30;
  if(!value.includes('十'))return chineseDigits.indexOf(value);
  const [tens,units]=value.split('十');
  return (tens?chineseDigits.indexOf(tens):1)*10+(units?chineseDigits.indexOf(units):0);
}
function timezone(value){
  try{return new Intl.DateTimeFormat('en-US',{timeZone:value||undefined}).resolvedOptions().timeZone;}
  catch{return Intl.DateTimeFormat().resolvedOptions().timeZone;}
}
export function formatSchedule(weekDay,minute){
  if(minute===null)return '未计划';
  return (weekDay===null?'每天':'每周'+weekdays[weekDay])+' '+String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
}
export function parseRoutine(text,zone){
  const intent=text.match(/^(?:[請请]\s*|[幫帮]我\s*)?(?:新增|建立|添加)(?:一[個个項项])?\s*(?:待[辦办]|代[辦办])[：:\s]*(.+)$/u);
  const taskText=(intent?intent[1]:text).trim();
  const schedule=taskText.match(/^(?:[請请]\s*)?(每天|每日|每[週周星期]{1,2}([日天一二三四五六]))\s*(晚上|下午|中午|上午|早上|凌晨)?\s*([\d一二三四五六七八九十兩两零]+)\s*(?::(\d{2})|[點点時时]\s*(半|[\d一二三四五六七八九十零]+)?\s*分?)\s*[，,、：:\s]+\s*(.+)$/u);
  if(schedule){
    const [, ,day,period,h,minutes,wordMinutes,title]=schedule;
    let hour=number(h), min=minutes?Number(minutes):wordMinutes?number(wordMinutes):0;
    if(hour<0||hour>23||min<0||min>59||period&&hour>12)throw Error('计划时间无效。');
    if(['晚上','下午','中午'].includes(period)&&hour<12)hour+=12;
    if(['上午','早上','凌晨'].includes(period)&&hour===12)hour=0;
    return {weekDay:day?weekdays.indexOf(day==='天'?'日':day):null,minute:hour*60+min,title:title.replace(/[。！]+$/u,''),zone:timezone(zone)};
  }
  return intent?{weekDay:null,minute:null,title:taskText.replace(/[。！]+$/u,''),zone:timezone(zone)}:null;
}

const unquote=text=>text.trim().replace(/^[「『“"']|[」』”"']$/gu,'');
const validName=(text,label)=>{
  const name=unquote(text).trim();
  if(!name||name.length>80)throw Error(label+'名称请填 1 至 80 字。');
  return name;
};
export function stewardCommand(store,thread,content,{scope,zone,routineOnly=false}={}){
  const trimmed=content.trim(), target=Number(scope)||thread.project;
  const routine=parseRoutine(trimmed,zone);
  if(routine){
    if(!routine.title||routine.title.length>180)throw Error('待办内容限 1 至 180 字。');
    store.project(target);
    store.createRoutine(thread.direct_agent,target,thread.id,routine);
    return '已新增待办｜'+formatSchedule(routine.weekDay,routine.minute)+' · '+routine.title;
  }
  if(routineOnly)return null;
  const result=[];
  const project=trimmed.match(/^(?:[請请]\s*)?(?:新增|新建|建立|创建|添加)(?:一[個个])?\s*(?:[項项]目|[專专]案)\s*([「『“][^」』”]+[」』”]|[^，,。！\r\n]+)(.*)$/us);
  const chat=trimmed.match(/^(?:[請请]\s*)?(?:新增|新建|建立|创建)\s*(?:群聊|群[組组][對对][話话])\s*([「『“][^」』”]+[」』”]|[^，,。！\r\n]+)[。！]?$/u);
  const group=(project?project[2]:trimmed).match(/(?:把|將|将)\s*(.*?)\s*(?:放[進进]去?|加入|移到|移入|分到)\s*([「『“][^」』”]+[」』”]|[^，,。！]+)[。！]?$/u);
  if(!project&&!chat&&!group)return null;
  const names=group?group[1].split(/\s*(?:、|，|,|和|與|与)\s*/u).map(unquote):[];
  const section=group?validName(group[2],'分组'):null;
  const roster=group?store.agents(target):[];
  const missing=names.filter(n=>!roster.some(a=>a.name===n&&a.id!=='steward'));
  if(missing.length)throw Error('当前项目找不到成员：'+missing.join('、'));
  if(project){
    const name=validName(project[1],'项目');
    if(store.catalog().projects.some(p=>p.name===name))throw Error('已有同名项目。');
    store.createProject(name);result.push('已建立项目「'+name+'」。');
  }
  if(chat){
    const name=validName(chat[1],'群聊');
    store.project(target);store.createThread(target,name);result.push('已在当前项目建立群聊「'+name+'」。');
  }
  if(group){
    for(const name of names)store.moveAgent(target,name,section);
    result.push('已在当前项目将 '+names.join('、')+' 放进「'+section+'」。');
  }
  return result.join('\n');
}
export function dueRoutine(routine,date){
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:routine.zone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
    .formatToParts(date);
  const v=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  if(+v.hour*60 + +v.minute!==routine.minute)return null;
  const day=new Date(Date.UTC(+v.year,+v.month-1,+v.day)).getUTCDay();
  if(routine.week_day!==null&&day!==routine.week_day)return null;
  return [v.year,v.month,v.day,routine.minute].join('-');
}
