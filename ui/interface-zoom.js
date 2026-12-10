const root=document.documentElement;
const bridge=window.workbenchDesktop===true?window.chrome?.webview:null;
const select=document.getElementById('zoom-percent');
const decrease=document.getElementById('zoom-out');
const increase=document.getElementById('zoom-in');
const levels=Array.from({length:16},(_,index)=>50+index*10);
const key='workbench-interface-zoom';
let percent=100;
for(const value of levels)select.add(new Option(value+'%',String(value)));

function display(value){
  percent=Number(value);
  if(!levels.includes(percent))percent=100;
  select.value=String(percent);
  decrease.disabled=percent===levels[0];
  increase.disabled=percent===levels.at(-1);
  if(!bridge){
    root.style.zoom=String(percent/100);
    root.style.setProperty('--interface-zoom',String(percent/100));
    dispatchEvent(new Event('resize'));
  }
}
function change(value){
  const next=Math.min(200,Math.max(50,Number(value)));
  if(bridge)bridge.postMessage('window:zoom:'+next);
  else{
    display(next);
    try{localStorage.setItem(key,String(percent));}catch{}
  }
}
select.addEventListener('change',()=>change(select.value));
decrease.addEventListener('click',()=>change(percent-10));
increase.addEventListener('click',()=>change(percent+10));
document.getElementById('zoom-reset').addEventListener('click',()=>change(100));
document.addEventListener('keydown',event=>{
  if(!event.ctrlKey||event.altKey||event.metaKey)return;
  let next;
  if(['+','='].includes(event.key))next=percent+10;
  else if(['-','_'].includes(event.key))next=percent-10;
  else if(event.key==='0')next=100;
  else return;
  event.preventDefault();
  change(next);
});
if(bridge){
  bridge.addEventListener('message',({data})=>{
    if(typeof data==='string'&&/^window:zoom:\d+$/.test(data))display(data.slice(12));
  });
  bridge.postMessage('window:zoom:get');
}else{
  try{display(localStorage.getItem(key));}catch{display(100);}
  addEventListener('storage',event=>{if(event.key===key)display(event.newValue);});
}
