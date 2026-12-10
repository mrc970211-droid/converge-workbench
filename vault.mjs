import {windowsProtection} from './windows-protection.mjs';

const {seal,unseal}=windowsProtection('AgentWorkbench.SavedLogins.v1');
export function loginUrl(value){
  let url;
  try{url=new URL(value);}catch{throw Error('请输入有效的 HTTPS 登录网址。');}
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.href.length>900)
    throw Error('请输入 HTTPS 登录网址，并移除网址中的帐密、查询参数和片段。');
  return url.href;
}
export async function saveLogin(store,id,input){
  if(!input||typeof input!=='object')throw Error('请输入登录数据。');
  const name=typeof input.name==='string'?input.name.trim():'';
  if(!name||name.length>80||/[\u0000-\u001f\u007f]/u.test(name))throw Error('请填写 1 至 80 字的账户名称。');
  const url=loginUrl(input.url);
  if(typeof input.username!=='string'||input.username.length>320||/[\u0000-\u001f\u007f]/u.test(input.username)||
    typeof input.password!=='string'||input.password.length>4000||(!id&&!input.password))throw Error('请检查账号和密码。');
  const previous=id?store.login(id):null;
  if(id&&!previous)throw Error('找不到已保存的登录数据。');
  const password=input.password||(await unseal(previous.ciphertext)).password;
  const ciphertext=await seal({username:input.username,password,url});
  return store.saveLogin(id,{name,url,ciphertext},previous?.ciphertext);
}
export async function revealLogin(store,id){
  const record=store.login(id);
  if(!record)throw Error('找不到已保存的登录数据。');
  const {username,password,url}=await unseal(record.ciphertext);
  if(url!==record.url||store.login(id)?.ciphertext!==record.ciphertext)throw Error('登录数据已变更，请重新打开。');
  return {username,password};
}
