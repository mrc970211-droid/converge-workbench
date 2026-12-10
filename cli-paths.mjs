import path from 'node:path';
import {homedir} from 'node:os';
import {statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

function executable(value){
  if(typeof value!=='string')return;
  const candidate=value.trim().replace(/^"(.*)"$/,'$1');
  if(!path.isAbsolute(candidate)||! /\.(exe|m?js)$/i.test(candidate))return;
  try{if(statSync(candidate).isFile())return candidate;}catch{}
}

export function locateAntigravity({env=process.env,home=homedir(),root=fileURLToPath(new URL('.',import.meta.url))}={}){
  // Explicit overrides remain authoritative. Do not silently run another CLI
  // when the user has selected a missing executable.
  if(env.WORKBENCH_ANTIGRAVITY_EXE)return executable(env.WORKBENCH_ANTIGRAVITY_EXE);
  const candidates=[
    path.join(root,'runtime','antigravity','agy.exe'),
    ...(env.LOCALAPPDATA?[path.join(env.LOCALAPPDATA,'agy','bin','agy.exe')]:[]),
    path.join(home,'.local','bin','agy.exe'),
    path.join(home,'.gemini','antigravity-cli','bin','agy.exe'),
    path.join(home,'.gemini','antigravity','bin','agy.exe'),
    ...(env.PATH||'').split(path.delimiter).map(directory=>directory.replace(/^"|"$/g,'')).filter(path.isAbsolute).flatMap(directory=>[
      path.join(directory,'agy.exe'),path.join(directory,'antigravity-cli.exe')
    ])
  ];
  return candidates.map(executable).find(Boolean);
}
