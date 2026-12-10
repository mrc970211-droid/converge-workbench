const bridge=window.chrome?.webview;
if(window.workbenchDesktop===true&&bridge){
  const root=document.documentElement;
  const controls=document.getElementById('window-controls');
  const maximize=document.getElementById('window-maximize');
  for(const [id,command] of [['window-minimize','minimize'],['window-maximize','toggle-maximize'],['window-close','close']]){
    document.getElementById(id).addEventListener('click',()=>bridge.postMessage('window:'+command));
  }
  bridge.addEventListener('message',({data})=>{
    if(data!=='window:maximized'&&data!=='window:restored')return;
    const expanded=data==='window:maximized';
    root.toggleAttribute('data-window-maximized',expanded);
    maximize.title=expanded?'还原':'最大化';
    maximize.setAttribute('aria-label',maximize.title);
  });
  const movable='.chat>header,.nav-actions';
  const interactive='button,a,input,select,textarea,[role=button],[contenteditable]';
  document.addEventListener('pointerdown',event=>{
    if(event.button===0&&event.isPrimary&&event.detail<2&&event.target.closest(movable)&&!event.target.closest(interactive)){
      bridge.postMessage('window:drag');
    }
  });
  document.addEventListener('dblclick',event=>{
    if(event.target.closest(movable)&&!event.target.closest(interactive))bridge.postMessage('window:toggle-maximize');
  });
  root.setAttribute('data-desktop-window','');
  const syncBackground=()=>bridge.postMessage('window:background:'+getComputedStyle(root).getPropertyValue('--panel').trim());
  new MutationObserver(syncBackground).observe(root,{attributes:true,attributeFilter:['data-theme']});
  syncBackground();
  controls.hidden=false;
  bridge.postMessage('window:ready');
}else if(navigator.windowControlsOverlay){
  installEdgeWindow(navigator.windowControlsOverlay);
}

function installEdgeWindow(overlay){
  const root=document.documentElement;
  const grips=document.createElement('div');
  grips.id='edge-window-grips';
  grips.setAttribute('aria-hidden','true');
  for(const edges of ['n','ne','e','se','s','sw','w','nw']){
    const grip=document.createElement('span');
    grip.dataset.edges=edges;
    grips.append(grip);
  }
  document.body.append(grips);

  let gesture=null,frame=0;
  const update=()=>{
    const full=outerWidth>=screen.availWidth-12&&outerHeight>=screen.availHeight-12;
    root.toggleAttribute('data-edge-window-overlay',overlay.visible);
    root.toggleAttribute('data-edge-window-expanded',full);
  };
  overlay.addEventListener('geometrychange',update);
  addEventListener('resize',update);
  update();

  function apply(){
    frame=0;
    const {edges,left,top,width,height,dx,dy}=gesture;
    if(!edges){
      window.moveTo(left+dx,top+dy);
      return;
    }
    const fromLeft=edges.includes('w'),fromTop=edges.includes('n');
    const nextWidth=edges.includes('e')?width+dx:fromLeft?width-dx:width;
    const nextHeight=edges.includes('s')?height+dy:fromTop?height-dy:height;
    const sizedWidth=Math.max(450,nextWidth),sizedHeight=Math.max(340,nextHeight);
    window.resizeTo(sizedWidth,sizedHeight);
    if(fromLeft||fromTop)window.moveTo(fromLeft?left+width-sizedWidth:left,fromTop?top+height-sizedHeight:top);
  }

  function start(event,edges=''){
    if(!overlay.visible||root.hasAttribute('data-edge-window-expanded')||event.button!==0||!event.isPrimary||gesture)return;
    if(!edges&&event.target.closest('button,a,input,select,textarea,[role=button]'))return;
    gesture={edges,id:event.pointerId,x:event.screenX,y:event.screenY,left:screenX,top:screenY,
      width:outerWidth,height:outerHeight,dx:0,dy:0};
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }
  function move(event){
    if(!gesture||gesture.id!==event.pointerId)return;
    gesture.dx=event.screenX-gesture.x;
    gesture.dy=event.screenY-gesture.y;
    if(!frame)frame=requestAnimationFrame(apply);
  }
  function end(event){
    if(!gesture||gesture.id!==event.pointerId)return;
    if(frame){
      cancelAnimationFrame(frame);
      if(event.type==='pointerup')apply();
      frame=0;
    }
    gesture=null;
  }
  const targets=[document.getElementById('edge-window-drag'),document.querySelector('.chat>header'),document.querySelector('.nav-actions'),...grips.children];
  for(const target of targets){
    target.addEventListener('pointerdown',event=>start(event,target.dataset.edges));
    target.addEventListener('pointermove',move);
    target.addEventListener('pointerup',end);
    target.addEventListener('pointercancel',end);
    target.addEventListener('lostpointercapture',end);
  }
}
