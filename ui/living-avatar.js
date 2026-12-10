import {avatarAppearance,avatarByCode} from './avatar-registry.mjs';

const states=new Map([
  ['idle','idle'],['standby','idle'],['waiting','listening'],['working','thinking'],
  ['streaming','working'],['done','done'],['error','error'],['halt','error'],['sleeping','sleeping']
]);
const motionClasses={idle:'st-idle',listening:'st-listen',thinking:'st-think',working:'st-work',
  done:'st-done',error:'st-error',sleeping:'st-sleep'};
const views=new WeakMap();
const svgNamespace='http://www.w3.org/2000/svg';

function layer(className,text=''){
  return Object.assign(document.createElement('span'),{className,textContent:text});
}
function graphic(name,attributes){
  const element=document.createElementNS(svgNamespace,name);
  for(const [attribute,value] of Object.entries(attributes))element.setAttribute(attribute,value);
  return element;
}
function drawing(className,...shapes){
  const svg=graphic('svg',{class:className,viewBox:'0 0 260 260',fill:'none'});
  svg.append(...shapes);
  return svg;
}
function orbit({type,c1,c2},error){
  const primary=error?'#ef4444':c1,secondary=error?'#fca5a5':c2;
  if(type==='gear'){
    const outer=graphic('circle',{cx:130,cy:130,r:118,stroke:primary,'stroke-width':2.5,'stroke-dasharray':'14 10',opacity:.78});
    const inner=graphic('circle',{cx:130,cy:130,r:106,stroke:secondary,'stroke-width':1.5,'stroke-dasharray':'4 12',opacity:.6});
    return drawing('av-orbit',outer,inner);
  }
  if(type==='hex'){
    const hex=graphic('polygon',{points:'130,10 236,70 236,190 130,250 24,190 24,70',stroke:primary,'stroke-width':3,opacity:.82});
    return drawing('av-orbit pulse',hex);
  }
  const ring=graphic('circle',{cx:130,cy:130,r:114,stroke:primary,'stroke-width':2.5,'stroke-dasharray':'44 18 10 18',opacity:.8});
  return drawing('av-orbit',ring);
}
function effects(state,character){
  const overlay=layer('fx-layer');
  switch(state){
    case 'listening':
    case 'thinking':
      overlay.append(layer('fx-ripple'),layer('fx-ripple r2'));
      break;
    case 'working':
      overlay.append(drawing('fx-work-arc',graphic('path',{
        d:'M130 14 A116 116 0 0 1 246 130',stroke:character.c2,'stroke-width':4,'stroke-linecap':'round',opacity:.92
      })));
      break;
    case 'done':
      overlay.append(layer('fx-star st1','✦'),layer('fx-star st2','★'),layer('fx-star st3','✦'));
      break;
    case 'error':
      overlay.append(layer('fx-alarm-wave'),layer('fx-alarm-wave w2'),layer('fx-alarm-badge','!'));
      break;
    case 'sleeping':
      overlay.append(layer('fx-zzz z1','z'),layer('fx-zzz z2','Z'),layer('fx-zzz z3','Z'));
      break;
    default:
      return null;
  }
  return overlay;
}

export function makeLivingAvatar(agent,{state='idle',animated=false,deferImage=false}={}){
  const {code,level}=avatarAppearance(agent);
  const character=avatarByCode.get(code);
  const element=layer('living-avatar aw-avatar av-wrap');
  element.setAttribute('aria-hidden','true');
  element.dataset.group=character.group;
  if(agent.id==='steward')element.dataset.steward='';
  element.style.setProperty('--c1',character.c1);
  element.style.setProperty('--c2',character.c2);
  const halo=animated&&level>=5;
  if(!halo)element.classList.add('no-halo');
  if(!animated){
    element.dataset.static='';
    element.classList.add('mode-static','st-none');
  }
  const view={animated,character};
  if(halo){
    view.orbit=orbit(character,false);
    element.append(layer('av-aura'),view.orbit,...[1,2,3,4].map(index=>layer('av-spark s'+index)));
  }
  const sprite=document.createElement('img');
  sprite.className='aw-sprite av-img';sprite.alt='';sprite.draggable=false;
  sprite.decoding='async';
  const source='/avatar-export-l1-l6/'+code+'_l'+level+'.png';
  if(deferImage)sprite.dataset.src=source;
  else sprite.src=source;
  element.append(sprite);
  views.set(element,view);
  setAvatarState(element,state);
  return element;
}

export function setAvatarState(element,state){
  const next='steward' in element.dataset&&state==='sleeping'?'idle':states.get(state)||'idle';
  const previous=element.dataset.state;
  if(previous===next)return;
  element.dataset.state=next;
  const view=views.get(element);
  if(!view?.animated)return;
  if(previous)element.classList.remove(motionClasses[previous]);
  element.classList.add(motionClasses[next]);
  if(view.orbit&&(next==='error'||previous==='error')){
    const current=orbit(view.character,next==='error');
    view.orbit.replaceWith(current);
    view.orbit=current;
  }
  view.overlay?.remove();
  view.overlay=effects(next,view.character);
  if(view.overlay)element.append(view.overlay);
  if(previous)for(const animation of element.getAnimations({subtree:true})){
    if(animation.animationName)animation.currentTime=0;
  }
}

export function animateWake(element){
  element.animate([{transform:'scale(.92,1.07)'},{transform:getComputedStyle(element).transform}],
    {duration:200,easing:'cubic-bezier(.22,1,.36,1)'});
}
