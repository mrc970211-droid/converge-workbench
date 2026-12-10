import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,mkdirSync,realpathSync} from 'node:fs';
import {projectResources} from './project-resources.mjs';

const git=promisify(execFile);
const now=()=>new Date().toISOString();

export function projectWork(db,dataFolder){
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_jobs(
      id INTEGER PRIMARY KEY,thread INTEGER NOT NULL REFERENCES threads(id),
      project INTEGER NOT NULL REFERENCES projects(id),state TEXT NOT NULL,data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS team_jobs_by_thread ON team_jobs(thread,id);
    CREATE TABLE IF NOT EXISTS project_notes(
      project INTEGER NOT NULL REFERENCES projects(id),id TEXT NOT NULL,version INTEGER NOT NULL,
      title TEXT NOT NULL,body TEXT NOT NULL,source_thread INTEGER,source_message INTEGER,
      authored_at TEXT NOT NULL,retired INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(project,id,version)
    );
    CREATE TABLE IF NOT EXISTS project_artifacts(
      id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),job INTEGER,
      step INTEGER,author TEXT NOT NULL,name TEXT NOT NULL,version INTEGER NOT NULL,
      created_at TEXT NOT NULL,bytes BLOB NOT NULL,UNIQUE(project,name,version)
    );
    CREATE TABLE IF NOT EXISTS routine_occurrences(
      routine INTEGER NOT NULL REFERENCES routines(id) ON DELETE CASCADE,slot TEXT NOT NULL,
      state TEXT NOT NULL,detail TEXT NOT NULL DEFAULT '',PRIMARY KEY(routine,slot)
    );
    CREATE TABLE IF NOT EXISTS project_repositories(project INTEGER PRIMARY KEY REFERENCES projects(id),folder TEXT NOT NULL);
    UPDATE team_jobs SET state='interrupted' WHERE state IN ('planning','running');
    UPDATE routine_occurrences SET state='interrupted',detail='工作台关闭，可从对话重新发起。' WHERE state='running';
  `);
  if(!db.prepare('PRAGMA table_info(project_artifacts)').all().some(column=>column.name==='source_message')){
    db.exec('ALTER TABLE project_artifacts ADD COLUMN source_message INTEGER');
  }
  if(!db.prepare('PRAGMA table_info(routine_occurrences)').all().some(column=>column.name==='created')){
    db.exec('ALTER TABLE routine_occurrences ADD COLUMN created INTEGER NOT NULL DEFAULT 0');
  }
  if(!db.prepare('PRAGMA table_info(routine_occurrences)').all().some(column=>column.name==='permission_origin')){
    db.exec('ALTER TABLE routine_occurrences ADD COLUMN permission_origin TEXT');
  }
  const jobRow=row=>row&&{...JSON.parse(row.data),id:row.id,project:row.project,thread:row.thread,state:row.state};
  const findJob=db.prepare('SELECT * FROM team_jobs WHERE id=?');
  const notes=db.prepare(`SELECT n.* FROM project_notes n JOIN
    (SELECT id,max(version) AS version FROM project_notes WHERE project=? GROUP BY id) latest USING(id,version)
    WHERE n.project=? ORDER BY n.authored_at DESC`);
  const artifacts=db.prepare(`SELECT id,project,job,step,author,name,version,created_at,source_message,length(bytes) AS size
    FROM project_artifacts WHERE project=? ORDER BY id DESC`);
  const work={
    createJob(thread,turn,goal,useGit){
      const data={turn,goal,useGit,steps:[],createdAt:now()};
      return jobRow(db.prepare(`INSERT INTO team_jobs(thread,project,state,data) VALUES(?,?,'planning',?) RETURNING *`)
        .get(thread.id,thread.project,JSON.stringify(data)));
    },
    job(id){return jobRow(findJob.get(id));},
    jobs(thread){return db.prepare('SELECT * FROM team_jobs WHERE thread=? ORDER BY id DESC LIMIT 50').all(thread).map(jobRow);},
    saveJob(job){
      const {id,state,thread,project,...data}=job;
      db.prepare('UPDATE team_jobs SET state=?,data=? WHERE id=?').run(state,JSON.stringify(data),id);
    },
    notes(project){return notes.all(project,project).filter(row=>!row.retired);},
    noteHistory(project,id){return db.prepare('SELECT * FROM project_notes WHERE project=? AND id=? ORDER BY version DESC').all(project,id);},
    saveNote(project,{id,title,body,sourceThread,sourceMessage,expectedVersion,retired=false}){
      const current=id?this.noteHistory(project,id)[0]:null;
      if(id&&!current)throw Error('找不到项目知识。');
      if(expectedVersion!==undefined&&current?.version!==expectedVersion)throw Error('项目决定已经更新，请使用最新版本。');
      if(retired&&!current)throw Error('找不到要撤销的项目知识。');
      title=retired?current.title:String(title??'').trim();
      body=retired?current.body:String(body??'').trim();
      if(!title||title.length>120||!body||body.length>8000)throw Error('请填写标题和内容，内容上限 8,000 字。');
      return db.prepare('INSERT INTO project_notes VALUES(?,?,?,?,?,?,?,?,?) RETURNING *').get(
        project,id||randomUUID(),(current?.version||0)+1,title,body,
        sourceThread===undefined?current?.source_thread??null:sourceThread,
        sourceMessage===undefined?current?.source_message??null:sourceMessage,now(),Number(retired));
    },
    artifacts:project=>artifacts.all(project),
    artifact(project,id){
      const item=db.prepare('SELECT * FROM project_artifacts WHERE project=? AND id=?').get(project,id);
      if(!item)throw Error('找不到项目成果。');
      return {...item,bytes:Buffer.from(item.bytes)};
    },
    publish(project,{job=null,step=null,author,name,bytes,sourceMessage=null}){
      name=String(name??'').trim();
      if(!name||name.length>150||/[\\/:*?"<>|\x00-\x1f]/.test(name)||/^[.]|[ .]$/.test(name))throw Error('请填写有效的成果文件名。');
      if(!bytes?.length||bytes.length>16*1024*1024)throw Error('成果文件大小须在 16 MB 内。');
      const version=db.prepare('SELECT coalesce(max(version),0)+1 AS next FROM project_artifacts WHERE project=? AND name=?').get(project,name).next;
      return db.prepare(`INSERT INTO project_artifacts(project,job,step,author,name,version,created_at,bytes,source_message)
        VALUES(?,?,?,?,?,?,?,?,?) RETURNING id,project,job,step,author,name,version,created_at,source_message,length(bytes) AS size`)
        .get(project,job,step,author,name,version,now(),bytes,sourceMessage);
    },
    queueRoutine(routine,slot,permissionOrigin=null){
      db.exec('BEGIN');
      try{
        const claimed=db.prepare('UPDATE routines SET last_key=? WHERE id=? AND enabled=1 AND (last_key IS NULL OR last_key<>?)').run(slot,routine,slot);
        if(claimed.changes)db.prepare("INSERT OR IGNORE INTO routine_occurrences(routine,slot,state,created,permission_origin) VALUES(?,?,'queued',?,?)").run(routine,slot,Date.now(),permissionOrigin?JSON.stringify(permissionOrigin):null);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    queuedRoutines(){
      return db.prepare(`SELECT r.*,o.slot,o.permission_origin AS run_permission_origin FROM routine_occurrences o JOIN routines r ON r.id=o.routine
        WHERE o.state='queued' AND r.enabled=1 ORDER BY o.slot,o.routine`).all();
    },
    setRoutineRun(id,slot,state,detail=''){
      db.prepare('UPDATE routine_occurrences SET state=?,detail=? WHERE routine=? AND slot=?').run(state,detail,id,slot);
    },
    routineRuns(id){return db.prepare('SELECT slot,state,detail FROM routine_occurrences WHERE routine=? ORDER BY slot DESC LIMIT 10').all(id);},
    repository(project){return db.prepare('SELECT folder FROM project_repositories WHERE project=?').get(project)?.folder||'';},
    async repositoryHead(folder,signal){
      const {stdout}=await git('git',['-C',folder,'rev-parse','--verify','HEAD'],{windowsHide:true,timeout:10000,signal});
      return stdout.trim();
    },
    async setRepository(project,folder){
      if(!folder){db.prepare('DELETE FROM project_repositories WHERE project=?').run(project);return '';}
      if(typeof folder!=='string'||!path.isAbsolute(folder))throw Error('请填写 Git 仓库的绝对路径。');
      const root=realpathSync(folder);
      const {stdout}=await git('git',['-C',root,'rev-parse','--show-toplevel'],{windowsHide:true,timeout:10000});
      const repository=realpathSync(stdout.trim());
      db.prepare('INSERT INTO project_repositories VALUES(?,?) ON CONFLICT(project) DO UPDATE SET folder=excluded.folder').run(project,repository);
      return repository;
    },
    async worktree(job,step,base=job.gitBase,signal){
      const folder=job.repository;
      if(!folder)throw Error('请先在项目资料中设置 Git 仓库。');
      const attempt=step.attempt??1;
      const leaf='project-'+job.project+'-task-'+job.id+'-step-'+step.id+'-v'+attempt;
      const target=path.join(dataFolder,'team-worktrees',leaf);
      if(existsSync(target)){
        const {stdout}=await git('git',['-C',target,'branch','--show-current'],{windowsHide:true,timeout:10000,signal});
        if(stdout.trim()!=='workbench/'+leaf)throw Error('此任务工作区已被改动。');
        return target;
      }
      mkdirSync(path.dirname(target),{recursive:true});
      await git('git',['-C',folder,'-c','core.hooksPath='+ (process.platform==='win32'?'NUL':'/dev/null'),
        'worktree','add','-b','workbench/'+leaf,target,base],{windowsHide:true,timeout:45000,signal});
      return target;
    },
    async gitResult(folder,job,step,base,signal){
      const options={windowsHide:true,timeout:45000,maxBuffer:16*1024*1024,signal};
      const hooks=process.platform==='win32'?'NUL':'/dev/null';
      const execute=args=>git('git',['-C',folder,'-c','core.hooksPath='+hooks,'--no-pager',...args],options);
      const status=(await execute(['status','--short'])).stdout.trim();
      if(status){
        await execute(['add','--all','--','.']);
        await execute(['-c','user.name=Agent Workbench','-c','user.email=workbench@localhost','commit','--no-gpg-sign',
          '-m','Workbench task '+job+' step '+step]);
      }
      const commit=(await execute(['rev-parse','HEAD'])).stdout.trim();
      const {stdout}=await execute(['diff','--binary','--no-ext-diff','--no-textconv',base,commit]);
      return {commit,status,patch:stdout};
    }
  };
  work.resources=projectResources(db,work);
  return work;
}
