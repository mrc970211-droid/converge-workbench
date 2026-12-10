import {avatarCharacters} from './avatar-catalog.mjs';

export {avatarCharacters};
export const avatarLevels=[1,2,3,4,5,6];
export const highestAvatarLevel=avatarLevels.at(-1);
export const avatarByCode=new Map(avatarCharacters.map(character=>[character.code,character]));
const legacyCodes=new Map(avatarCharacters.map(character=>[character.legacyShape,character.code]));
const defaultShapes=new Map([['steward','00-C-butler'],['director','monocle_square'],['writer','puff_ears']]);

export function avatarAppearance(agent={}){
  let saved=agent.appearance;
  if(typeof saved==='string'){
    try{saved=JSON.parse(saved);}catch{saved=null;}
  }
  const code=avatarByCode.has(saved?.code)?saved.code:
    legacyCodes.get(saved?.shape)||legacyCodes.get(defaultShapes.get(agent.id))||'02';
  const oldLevel=saved?.level;
  const level=oldLevel==='MAX'||oldLevel===7||oldLevel===8?highestAvatarLevel:
    avatarLevels.includes(oldLevel)?oldLevel:agent.id==='steward'?highestAvatarLevel:1;
  return {code,level};
}
