import {readFileSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {initializeMuseConfig,loadMuseConfig,setMuseRelayUrl,startMuseRelay} from './muse-bridge.mjs';

const configFile=fileURLToPath(new URL('./data/muse-bridge.json',import.meta.url));
const database=fileURLToPath(new URL('./data/workbench.sqlite',import.meta.url));
const [command,value,extra,port]=process.argv.slice(2);

function groups(){
  const db=new DatabaseSync(database,{readOnly:true});
  try {
    return db.prepare(`SELECT t.id,t.name,p.name AS project FROM threads t JOIN projects p ON p.id=t.project
      WHERE t.archived=0 AND p.archived=0 AND t.direct_agent IS NULL AND t.bot_peer_a IS NULL ORDER BY p.id,t.id`).all();
  } finally { db.close(); }
}

try {
  if (command==='groups') console.table(groups());
  else if (command==='init') {
    const thread=Number(value);
    if (!groups().some(item=>item.id===thread)) throw Error('请选择 groups 显示的任务群聊编号。');
    initializeMuseConfig(configFile,thread,port===undefined?34733:Number(port),extra);
    console.log('已建立本机配置。下次启动工作台时开启 Muse 接口。');
  } else if (command==='set-relay') {
    if (!value) throw Error('请提供 HTTPS 中转地址。');
    setMuseRelayUrl(configFile,value);
    console.log('中转地址已保存。下次启动工作台时启用中转。');
  } else if (command==='relay-config') {
    const config=loadMuseConfig(configFile);
    if (!config || !value) throw Error('请先初始化本机配置并指定中转配置文件路径。');
    const {clientToken,workerToken}=config;
    writeFileSync(value,JSON.stringify({clientToken,workerToken},null,2)+'\n',{flag:'wx',mode:0o600});
    console.log('中转配置已保存。');
  } else if (command==='relay') {
    if (!value) throw Error('请指定中转配置文件路径。');
    const {clientToken,workerToken}=JSON.parse(readFileSync(value,'utf8'));
    const server=startMuseRelay({port:extra===undefined?3780:Number(extra),clientToken,workerToken});
    server.on('error',error=>{console.error('Muse 中转启动失败 · '+error.code);process.exitCode=1;});
    server.on('listening',()=>console.log('Muse 中转正在本机监听 '+server.address().port+'，供 HTTPS 反向代理访问。'));
  } else {
    console.log([
      'node muse-setup.mjs groups',
      'node muse-setup.mjs init <群聊编号> [HTTPS 中转地址] [本机端口]',
      'node muse-setup.mjs set-relay <HTTPS 中转地址>',
      'node muse-setup.mjs relay-config <中转配置文件路径>',
      'node muse-setup.mjs relay <中转配置文件路径> [中转端口]'
    ].join('\n'));
  }
} catch(error) {
  console.error(error.code==='EEXIST'?'配置文件已存在。请使用新的输出路径或编辑现有配置。':error.message);
  process.exitCode=1;
}

