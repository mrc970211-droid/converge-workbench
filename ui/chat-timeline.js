const snippet=(text,limit)=>{
  const line=text?.replace(/\s+/gu,' ').trim()||'';
  return line.length>limit?line.slice(0,limit)+'…':line;
};

export function installChatTimeline(feed,rail,preview){
  const entries=[],turns=new Map();
  let active=-1,picked=null,queued=false;
  const topOf=card=>card.getBoundingClientRect().top-feed.getBoundingClientRect().top;
  const hidePreview=()=>{preview.hidden=true;};
  function showPreview(entry){
    preview.querySelector('strong').textContent=entry.title;
    const summary=preview.querySelector('p');
    summary.textContent=snippet(entry.reply?.querySelector('.bubble')?.textContent,150);
    summary.hidden=!summary.textContent;
    preview.hidden=false;
    const area=feed.parentElement.getBoundingClientRect();
    const top=entry.marker.getBoundingClientRect().top-area.top-6;
    preview.style.top=Math.max(6,Math.min(top,area.height-preview.offsetHeight-6))+'px';
  }
  function select(index){
    if(active===index)return;
    const previous=entries[active]?.marker;
    previous?.removeAttribute('aria-current');
    if(previous)previous.tabIndex=-1;
    const marker=entries[index].marker;
    marker.tabIndex=0;marker.setAttribute('aria-current','location');active=index;
    if(!rail.matches(':hover')){
      if(marker.offsetTop<rail.scrollTop)rail.scrollTop=marker.offsetTop;
      else if(marker.offsetTop+marker.offsetHeight>rail.scrollTop+rail.clientHeight){
        rail.scrollTop=marker.offsetTop+marker.offsetHeight-rail.clientHeight;
      }
    }
  }
  function refresh(){
    if(queued)return;
    queued=true;
    requestAnimationFrame(()=>{
      queued=false;
      const max=feed.scrollHeight-feed.clientHeight;
      rail.hidden=!entries.length||max<=1;
      if(rail.hidden){hidePreview();return;}
      if(picked&&Math.abs(feed.scrollTop-picked.scrollTop)<2){select(picked.index);return;}
      picked=null;
      if(feed.scrollTop>=max-2){select(entries.length-1);return;}
      let left=0,right=entries.length-1;
      while(left<right){
        const mid=Math.ceil((left+right)/2);
        if(topOf(entries[mid].card)<=38)left=mid;else right=mid-1;
      }
      select(left);
    });
  }
  function jump(index){
    const entry=entries[index];
    hidePreview();
    feed.scrollTop=Math.max(0,feed.scrollTop+topOf(entry.card)-20);
    picked={index,scrollTop:feed.scrollTop};
    select(index);
  }
  function add(message,card){
    if(message.approval_target)return;
    const key=message.turn_id??message.id;
    const turn=turns.get(key);
    if(turn){turn.reply??=card;return;}
    const marker=document.createElement('button');marker.type='button';marker.tabIndex=-1;
    const title=snippet(message.content,92)||'Bot 消息';
    marker.setAttribute('aria-label','跳到消息：'+title);
    marker.style.setProperty('--mark-length',Math.min(22,8+Math.round(title.length/5))+'px');
    const entry={card,marker,title,index:entries.length};
    entries.push(entry);turns.set(key,entry);rail.append(marker);
    marker.onclick=()=>jump(entry.index);
    marker.onpointerenter=()=>showPreview(entry);
    marker.onpointerleave=hidePreview;
    marker.onfocus=()=>{if(marker.matches(':focus-visible'))showPreview(entry);};
    marker.onblur=hidePreview;
    marker.onkeydown=event=>{
      const next={ArrowUp:entry.index-1,ArrowDown:entry.index+1,Home:0,End:entries.length-1}[event.key];
      if(!Number.isInteger(next))return;
      event.preventDefault();
      const index=Math.max(0,Math.min(entries.length-1,next));
      jump(index);entries[index].marker.focus({preventScroll:true});
    };
    refresh();
  }
  function clear(){
    entries.length=0;turns.clear();active=-1;picked=null;
    rail.replaceChildren();rail.hidden=true;hidePreview();
  }
  feed.addEventListener('scroll',refresh,{passive:true});
  feed.addEventListener('toggle',refresh,true);
  feed.addEventListener('load',refresh,true);
  rail.addEventListener('scroll',hidePreview,{passive:true});
  new ResizeObserver(refresh).observe(feed);
  return {add,clear,refresh};
}
