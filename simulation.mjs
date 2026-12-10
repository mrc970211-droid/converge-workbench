import {setTimeout as delay} from 'node:timers/promises';

// Only configuration and text supplied by the store enter this simulator.
export async function* simulate(agent, task, previous, signal, skills=[]){
  const lines=[
    '【模拟回复】'+agent.name+' · '+agent.backend+' / '+agent.model+' / '+agent.effort,
    '角色设置：'+agent.role,
    ...skills.map(skill=>'已载入技能：'+skill.title+'\n'+skill.body.slice(0,240)),
    '本次任务：'+task,
    previous?'本对话上次收到：'+previous:'这是我在此对话的第一个模拟任务。'
  ];
  const chars=Array.from(lines.map(line=>line.length>600?line.slice(0,600)+'…':line).join('\n'));
  for(let i=0;i<chars.length;i+=16){
    await delay(90,undefined,{signal});
    yield chars.slice(i,i+16).join('');
  }
}
