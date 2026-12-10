import {execFile} from 'node:child_process';
import path from 'node:path';

export function windowsProtection(purpose){
  const entropy=Buffer.from(purpose).toString('base64');
  function transform(input,method){
    const script='Add-Type -AssemblyName System.Security; $ErrorActionPreference="Stop"; '+
      '$bytes=[Convert]::FromBase64String([Console]::In.ReadLine()); '+
      '$salt=[Convert]::FromBase64String("'+entropy+'"); '+
      '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::'+method+
      '($bytes,$salt,[Security.Cryptography.DataProtectionScope]::CurrentUser)));';
    const command=Buffer.from(script,'utf16le').toString('base64');
    const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    return new Promise((resolve,reject)=>{
      const child=execFile(exe,['-NoProfile','-NonInteractive','-EncodedCommand',command],
        {windowsHide:true,timeout:12000,maxBuffer:256000},(error,output)=>{
          if(error||!/^[A-Za-z0-9+/]+=*$/.test(output.trim()))reject(Error('无法访问 Windows 加密凭证。'));
          else resolve(output.trim());
        });
      child.stdin.on('error',()=>{});
      child.stdin.end(input+'\n');
    });
  }
  return {
    seal:value=>transform(Buffer.from(JSON.stringify(value)).toString('base64'),'Protect'),
    async unseal(cipher){
      const bytes=Buffer.from(await transform(cipher,'Unprotect'),'base64');
      return JSON.parse(bytes.toString('utf8'));
    }
  };
}
