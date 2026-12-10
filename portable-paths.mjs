import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const root=path.dirname(fileURLToPath(import.meta.url));
const database=path.join(root,'data','workbench.sqlite');
const db=new DatabaseSync(database);
try {
  const key='portable_workbench_root';
  db.exec('BEGIN IMMEDIATE');
  const initialized=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_settings'").get();
  const saved=initialized?db.prepare('SELECT value FROM workbench_settings WHERE key=?').get(key)?.value:null;
  if(saved&&!path.isAbsolute(saved))throw Error('迁移包的原始目录记录无效。');
  if(saved&&path.relative(saved,root)!==''){
    function relocate(value){
      if(typeof value!=='string'||!path.isAbsolute(value))return value;
      const relative=path.relative(saved,value);
      if(path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep))return value;
      return path.join(root,relative);
    }
    for(const [table,column,where] of [
      ['projects','folder','id'],['agents','folder','id'],['former_agents','folder','id'],
      ['project_repositories','folder','project'],['workbench_snapshots','file_path','id']
    ]){
      const rows=db.prepare('SELECT '+where+' AS id,'+column+' AS oldPath FROM '+table).all();
      const update=db.prepare('UPDATE '+table+' SET '+column+'=? WHERE '+where+'=?');
      for(const row of rows){
        const target=relocate(row.oldPath);
        if(target!==row.oldPath)update.run(target,row.id);
      }
    }
    const jobUpdate=db.prepare('UPDATE team_jobs SET data=? WHERE id=?');
    for(const row of db.prepare('SELECT id,data FROM team_jobs').all()){
      const job=JSON.parse(row.data);
      if(!job.useGit)continue;
      if(job.repository)job.repository=relocate(job.repository);
      for(const step of job.steps||[]){
        if(step.folder)step.folder=relocate(step.folder);
        if(step.handoff?.folder)step.handoff.folder=relocate(step.handoff.folder);
      }
      jobUpdate.run(JSON.stringify(job),row.id);
    }
    db.prepare('UPDATE workbench_settings SET value=? WHERE key=?').run(root,key);
  }
  db.exec('COMMIT');
} catch(error) {
  if(db.isTransaction)db.exec('ROLLBACK');
  console.error('迁移路径初始化失败。'+error.message);
  process.exitCode=1;
} finally {
  db.close();
}

