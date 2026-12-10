const icons={
  pin:'M8 3h8l-1 2v5l3 3H6l3-3V5L8 3Zm4 10v8',
  unpin:'M4 4l16 16M8 3h8l-1 2v5l3 3h-4M6 13l3-3V9m3 4v8',
  folder:'M3 6h7l2 2h9v11H3z',
  addFolder:'M3 6h7l2 2h9v3m-8 8H3V6m14 8v7m-3.5-3.5h7',
  unread:'M5 16h13l-2-3V9a4.5 4.5 0 0 0-9 0v4l-2 3Zm4 3a2.5 2.5 0 0 0 5 0m4-15h2',
  window:'M4 8h13v11H4zM8 5h12v11',
  edit:'m14 5 5 5m-9 5 1-4 6-6a2 2 0 0 1 3 3l-6 6-4 1Zm-2-7H4v12h12v-4',
  avatar:'M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0m5 2q3 3 6 0m-6-5h.1m5.9 0h.1',
  image:'M3 5h18v14H3zM4 16l5-5 3 3 3-3 5 5M15 8h.1',
  text:'M5 5h14M5 10h14M5 15h10M5 20h8',
  model:'m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5',
  copy:'M8 7h12v13H8zM4 16V4h12',
  quote:'M9 5 4 10l5 5M4 10h9a6 6 0 0 1 6 6v2',
  hide:'M3 12s4-6 9-6 9 6 9 6-4 6-9 6-9-6-9-6Zm9-3a3 3 0 1 1 0 6m-8-11 16 16',
  delete:'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 3v7m4-7v7',
  check:'m5 12 4 4L19 6',
  more:'M6 12h.1m5.9 0h.1m5.9 0h.1',
  down:'M7 3v11H4V3h3Zm0 1 3-1h7a2 2 0 0 1 2 1.6l1.3 6.2A1.8 1.8 0 0 1 18.5 13H14l.6 4.2c.2 1.5-.9 2.8-2.4 2.8L8 14H7',
  speaker:'M3 9v6h4l5 4V5L7 9H3Zm13-.5a5 5 0 0 1 0 7m2.5-9.5a8.5 8.5 0 0 1 0 12'
};

export function icon(name){
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  path.setAttribute('d',icons[name]);
  svg.append(path);return svg;
}

export function showContextMenu(menu,items,event,target,onError){
  if(menu.matches(':popover-open'))menu.hidePopover();
  menu.replaceChildren();
  let branch=null;
  function closeBranch(){
    if(!branch)return;
    branch.panel.hidden=true;branch.button.setAttribute('aria-expanded','false');branch=null;
  }
  function openBranch(button,panel){
    if(branch?.button===button)return;
    closeBranch();
    branch={button,panel};panel.hidden=false;button.setAttribute('aria-expanded','true');
    const row=button.getBoundingClientRect(),width=panel.offsetWidth,height=panel.offsetHeight;
    const x=row.right+width<=innerWidth-6?row.right-2:row.left-width+2;
    panel.style.left=Math.min(innerWidth-width-6,Math.max(6,x))-row.left+'px';
    panel.style.top=Math.min(innerHeight-height-6,Math.max(6,row.top))-row.top+'px';
  }
  function populate(list,entries){
    for(const item of entries){
      if(!item){const line=document.createElement('hr');line.setAttribute('role','separator');list.append(line);continue;}
      const row=document.createElement('div'),button=document.createElement('button');
      row.className='context-row';row.setAttribute('role','none');
      button.type='button';button.setAttribute('role','menuitem');
      if(item.danger)button.classList.add('context-danger');
      const text=document.createElement('span');text.textContent=item.label;
      button.append(icon(item.icon),text);row.append(button);list.append(row);
      if(item.sub){
        const panel=document.createElement('div');
        panel.className='context-surface context-submenu';panel.hidden=true;panel.setAttribute('role','menu');panel.setAttribute('aria-label',item.label);
        const arrow=document.createElement('span');arrow.className='context-arrow';arrow.textContent='?';arrow.setAttribute('aria-hidden','true');
        button.append(arrow);button.setAttribute('aria-haspopup','menu');button.setAttribute('aria-expanded','false');
        populate(panel,item.sub);row.append(panel);
        row.onpointerenter=()=>openBranch(button,panel);
        button.onclick=()=>{openBranch(button,panel);panel.querySelector('button')?.focus();};
      }else{
        if(list===menu)row.onpointerenter=closeBranch;
        button.onclick=async()=>{menu.hidePopover();try{await item.run();}catch(error){onError(error);}};
      }
    }
  }
  populate(menu,items);
  menu.showPopover();
  const rect=target.getBoundingClientRect();
  const [x,y]=event.type==='contextmenu'&&(event.clientX||event.clientY)?[event.clientX,event.clientY]:[rect.left,rect.bottom];
  menu.style.left=Math.max(6,Math.min(x,innerWidth-menu.offsetWidth-6))+'px';
  menu.style.top=Math.max(6,Math.min(y,innerHeight-menu.offsetHeight-6))+'px';
  menu.querySelector('button')?.focus({preventScroll:true});
  menu.onkeydown=event=>{
    const button=event.target.closest('button');
    if(!button)return;
    const list=button.closest('[role=menu]');
    if(event.key==='ArrowRight'&&button.hasAttribute('aria-haspopup')){event.preventDefault();button.click();}
    if((event.key==='ArrowLeft'||event.key==='Escape')&&list!==menu&&branch){
      event.preventDefault();const parent=branch.button;closeBranch();parent.focus();return;
    }
    if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
    event.preventDefault();
    const buttons=[...list.querySelectorAll(':scope > .context-row > button')],index=buttons.indexOf(button);
    const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;
    if(list===menu)closeBranch();
    buttons[next]?.focus();
  };
}
