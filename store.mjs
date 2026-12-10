import { DatabaseSync } from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import { mkdirSync, realpathSync, existsSync } from 'node:fs';
import path from 'node:path';
import {modelCatalog,isExtraPaidBackend} from './models.mjs';
import {normalizeProvider} from './providers.mjs';
import {connectionKind,normalizeConnection} from './connections.mjs';
import {skillLibrary} from './skill-library.mjs';
import {projectWork} from './project-work.mjs';
import {taskFeatures} from './task-features.mjs';
import {runDiagnostics} from './run-diagnostics.mjs';
import {caseStore} from './regression-cases.mjs';
import {chatFiles} from './chat-files.mjs';
import {projectMemory} from './project-memory.mjs';
import {createToolAudit} from './tool-audit.mjs';
import {createTaskBoard} from './task-board.mjs';
import {containsScreenshotOrImageData,redactText} from './tool-security.mjs';

import {avatarAppearance,avatarByCode,avatarLevels,highestAvatarLevel} from './ui/avatar-registry.mjs';
export const oldDefaultBotNames=new Map([['steward','大總管'],['writer','編劇'],['director','導演']]);
const defaultBots=[
  ['director','导演','审稿时必须指出至少两个具体问题，说明影响与建议。只给意见，不直接改稿。','导','#a8583d'],
  ['writer','编剧','负责人物对白与场景，根据提供的素材撰写或修改剧本。','编','#3b6b63']
];
const rolePrompt=(name,role)=>'你是'+name+'。'+role+'请用简体中文回复。';
function savedConnection(id,config){
  const value=JSON.parse(config);
  return {id,...value,kind:connectionKind(value.kind)};
}

export function openStore(root) {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(path.join(root, 'workbench.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  db.exec("CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY,name TEXT,folder TEXT); CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,project INTEGER REFERENCES projects(id),name TEXT,backend TEXT,role TEXT,folder TEXT,permission TEXT,avatar TEXT,color TEXT,UNIQUE(project,name)); CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY,project INTEGER REFERENCES projects(id),sender TEXT,content TEXT,time TEXT,status TEXT,error TEXT DEFAULT '');");
  const folder = path.join(root, 'workspace');
  db.exec('BEGIN');
  try {
    const created=db.prepare("INSERT OR IGNORE INTO projects(id,name,folder) VALUES(1,?,?)").run('剧本工作室',folder);
    const seedProject = db.prepare("SELECT * FROM projects WHERE id=1").get();
    for(const [id,name,role,avatar,color] of (created.changes ? defaultBots : [])) {
      db.prepare("INSERT OR IGNORE INTO agents(id,project,name,backend,role,folder,permission,avatar,color) VALUES(?,1,?,'claude',?,?,'ask',?,?)").run(id,name,rolePrompt(name,role),path.join(seedProject.folder,id),avatar,color);
    }
    db.exec('COMMIT');
  } catch(error){db.exec('ROLLBACK');db.close();throw error;}

  db.exec("CREATE TABLE IF NOT EXISTS former_agents(id TEXT PRIMARY KEY,name TEXT,color TEXT,folder TEXT)");
  db.exec("BEGIN");
  try{
    db.exec("CREATE TABLE IF NOT EXISTS threads(id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),name TEXT NOT NULL); CREATE INDEX IF NOT EXISTS by_project ON threads(project)");
    function column(table,name,definition){
      if(!db.prepare('PRAGMA table_info('+table+')').all().some(c=>c.name===name))db.exec('ALTER TABLE '+table+' ADD COLUMN '+name+' '+definition);
    }
    column('threads','direct_agent','TEXT');
    column('threads','bot_peer_a','TEXT');
    column('threads','bot_peer_b','TEXT');
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_private_thread ON threads(project,direct_agent) WHERE direct_agent IS NOT NULL");
    column('messages','approval_target','TEXT');
    column('messages','related_thread','INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS bot_dialogue_links ON messages(related_thread) WHERE related_thread IS NOT NULL');
    column('messages','approval_google_choices','TEXT');
    column('messages','approval_state','TEXT');
    column('messages','approval_tool','TEXT');
    column('messages','approval_result','TEXT');
    column('messages','approval_artifact','TEXT');
    column('messages','approval_auto','INTEGER NOT NULL DEFAULT 0');
    column('agents','avatar_style',"TEXT NOT NULL DEFAULT 'auto'");
    db.exec(`CREATE TABLE IF NOT EXISTS routines(
      id INTEGER PRIMARY KEY,agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      scope INTEGER NOT NULL REFERENCES projects(id),thread INTEGER NOT NULL REFERENCES threads(id),
      title TEXT NOT NULL,week_day INTEGER,minute INTEGER,zone TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,last_key TEXT
    ); CREATE TABLE IF NOT EXISTS skills(
      id INTEGER PRIMARY KEY,agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      title TEXT NOT NULL,body TEXT NOT NULL
    )`);
    column('agents','description',"TEXT NOT NULL DEFAULT ''");
    column('agents','section',"TEXT NOT NULL DEFAULT ''");
    db.exec(`CREATE TABLE IF NOT EXISTS project_sections(project INTEGER NOT NULL REFERENCES projects(id),name TEXT NOT NULL,
      PRIMARY KEY(project,name));
      INSERT OR IGNORE INTO project_sections SELECT project,section FROM agents WHERE section<>'' AND id<>'steward'`);
    column('agents','appearance',"TEXT NOT NULL DEFAULT '{}'");
    column('agents','picture',"TEXT NOT NULL DEFAULT ''");
    column('agents','model',"TEXT NOT NULL DEFAULT '預設模型'");
    column('agents','effort',"TEXT NOT NULL DEFAULT '預設'");
    column('agents','last_work_at','INTEGER');
    column('agents','unread_outcome_message','INTEGER');
    column('agents','tool_enabled','INTEGER NOT NULL DEFAULT 0');
    column('agents','approval_mode',"TEXT NOT NULL DEFAULT 'ask'");
    column('agents','execution_mode',"TEXT NOT NULL DEFAULT 'inherit'");
    column('agents','paused','INTEGER NOT NULL DEFAULT 0');
    column('agents','archived','INTEGER NOT NULL DEFAULT 0');
    column('agents','allowed_tools','TEXT');
    column('agents','fallback_models',"TEXT NOT NULL DEFAULT '[]'");
    column('agents','context_window_override','INTEGER NOT NULL DEFAULT 0');
    column('routines','min_interval_minutes','INTEGER NOT NULL DEFAULT 30');
    column('routines','daily_limit','INTEGER NOT NULL DEFAULT 12');
    column('routines','permission_origin','TEXT');
    column('threads','rules',"TEXT NOT NULL DEFAULT ''");
    column('threads','membership_enforced','INTEGER NOT NULL DEFAULT 0');
    column('projects','archived','INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_context_state(
        thread_id INTEGER PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        summary TEXT NOT NULL DEFAULT '',
        summarized_until_id INTEGER NOT NULL DEFAULT 0,
        context_reset_after_id INTEGER NOT NULL DEFAULT 0,
        window_size INTEGER NOT NULL DEFAULT 30,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS peer_profiles(
        peer_id TEXT PRIMARY KEY,
        preferences TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL,
        source_thread INTEGER REFERENCES threads(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workbench_settings(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS steward_lv3_grants(
        bot_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        granted_by TEXT NOT NULL DEFAULT 'steward',
        reason TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY(bot_id,tool_name)
      );
      CREATE TABLE IF NOT EXISTS steward_lv3_requests(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL,
        bot_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        target TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        reviewed_by TEXT,
        review_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS group_members(
        thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        muted INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL,
        PRIMARY KEY(thread_id,agent_id)
      );
      CREATE TABLE IF NOT EXISTS project_assignments(
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        assigned_by TEXT NOT NULL DEFAULT 'steward',
        assigned_at TEXT NOT NULL,
        PRIMARY KEY(project_id,agent_id)
      );
      CREATE TABLE IF NOT EXISTS project_memories(
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id,key)
      );
      CREATE TABLE IF NOT EXISTS memory_proposals(
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        proposer_id TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        reviewed_by TEXT,
        reviewed_at TEXT,
        draft_id INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assigned_tasks(
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        assignee_id TEXT NOT NULL,
        assigned_by TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'assigned',
        thread_id INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_triggers(
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        event_type TEXT NOT NULL,
        pattern TEXT NOT NULL DEFAULT '',
        target_agent TEXT NOT NULL,
        task_template TEXT NOT NULL,
        min_interval_minutes INTEGER NOT NULL DEFAULT 15,
        daily_limit INTEGER NOT NULL DEFAULT 10,
        max_chain_depth INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_triggered_at INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_trigger_runs(
        id INTEGER PRIMARY KEY,
        trigger_id INTEGER NOT NULL REFERENCES event_triggers(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workbench_snapshots(
        id INTEGER PRIMARY KEY,
        created_at TEXT NOT NULL,
        trigger_reason TEXT NOT NULL,
        file_path TEXT NOT NULL,
        digest TEXT NOT NULL,
        counts_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage_alerts(
        id INTEGER PRIMARY KEY,
        scope TEXT NOT NULL UNIQUE,
        backend TEXT,
        daily_token_limit INTEGER,
        total_token_limit INTEGER,
        daily_cost_usd REAL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
    `);
    column('thread_context_state','auto_compact','INTEGER NOT NULL DEFAULT 0');
    column('thread_context_state','summary_origin',"TEXT NOT NULL DEFAULT ''");
    db.exec(`CREATE TABLE IF NOT EXISTS custom_providers(id TEXT PRIMARY KEY, config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_api_key_origins(key_env TEXT PRIMARY KEY COLLATE NOCASE, origin TEXT NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS bot_memories(id INTEGER PRIMARY KEY,agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,title TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS connections(id INTEGER PRIMARY KEY,config TEXT NOT NULL)`);
    db.exec('CREATE TABLE IF NOT EXISTS app_credentials(provider TEXT PRIMARY KEY, ciphertext TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS saved_logins(id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, ciphertext TEXT NOT NULL)');
    column('messages','run_effort','TEXT');
    column('threads','archived','INTEGER NOT NULL DEFAULT 0');
    column('agents','unassigned','INTEGER NOT NULL DEFAULT 0');
    column('messages','goal_run','INTEGER');
    column('former_agents','project','INTEGER NOT NULL DEFAULT 1');
    column('messages','thread','INTEGER REFERENCES threads(id)');
    column('messages','run_model','TEXT');
    column('messages','run_backend','TEXT');
    column('messages','run_mode',"TEXT NOT NULL DEFAULT 'simulation'");
    column('messages','turn_id','INTEGER');
    column('messages','reply_to_id','INTEGER REFERENCES messages(id)');
    let stewardName='大总管',suffix=2;
    const occupied=db.prepare("SELECT 1 FROM agents WHERE project=1 AND name=? AND id<>'steward'");
    while(occupied.get(stewardName))stewardName='大总管_'+suffix++;
    db.prepare("INSERT OR IGNORE INTO agents(id,project,name,backend,role,folder,permission,avatar,color,description,appearance) VALUES('steward',1,?,'codex',?,?,'ask',?,?,?,?)").run(
      stewardName,'协助整理工作台的项目、群聊与成员分组。',path.join(folder,'steward'),'总','#414956','管理工作台项目、对话与 Bot 分组。',
      JSON.stringify({code:'00c',level:highestAvatarLevel})
    );
    db.prepare("UPDATE agents SET tool_enabled=1 WHERE id='steward'").run();
    db.prepare(`UPDATE agents SET appearance=json_set(appearance,'$.level',?)
      WHERE CASE WHEN json_valid(appearance) THEN json_extract(appearance,'$.level') IN (7,8,'MAX') ELSE 0 END`)
      .run(highestAvatarLevel);
    const defaultNames=[['steward','大总管','总'],...defaultBots.map(([id,name,,avatar])=>[id,name,avatar])];
    for(const [id,name,avatar] of defaultNames){
      const legacy=oldDefaultBotNames.get(id);
      const bot=db.prepare('UPDATE OR IGNORE agents SET name=?,avatar=CASE WHEN avatar=? THEN ? ELSE avatar END WHERE id=? AND name=? RETURNING project')
        .get(name,id==='steward'?'總':legacy[0],avatar,id,legacy);
      if(bot)db.prepare('UPDATE threads SET name=? WHERE project=? AND direct_agent=? AND name=?').run(name,bot.project,id,legacy);
    }
    const originalRoles={director:'審稿時必須指出至少兩個具體問題，說明影響與建議。只給意見，不直接改稿。',writer:'負責人物對白與場景，根據提供的素材撰寫或修改劇本。'};
    for(const [id,name,role] of defaultBots)db.prepare('UPDATE agents SET role=? WHERE id=? AND name=? AND role=?')
      .run(rolePrompt(name,role),id,name,'你是'+oldDefaultBotNames.get(id)+'。'+originalRoles[id]+'請用繁體中文回覆。');
    db.prepare('UPDATE projects SET name=? WHERE id=1 AND name=?').run('剧本工作室','劇本工作室');
    db.prepare('UPDATE threads SET name=? WHERE direct_agent IS NULL AND name=?').run('一般对话','一般對話');
    db.prepare('UPDATE agents SET role=CASE WHEN role=? THEN ? ELSE role END,description=CASE WHEN description=? THEN ? ELSE description END WHERE id=?')
      .run('協助整理工作台的項目、群聊與成員分組。','协助整理工作台的项目、群聊与成员分组。','管理工作台項目、對話與 Bot 分組。','管理工作台项目、对话与 Bot 分组。','steward');
    db.exec("INSERT INTO threads(project,name) SELECT id,'一般对话' FROM projects p WHERE NOT EXISTS(SELECT 1 FROM threads t WHERE t.project=p.id); UPDATE messages SET thread=(SELECT min(id) FROM threads WHERE threads.project=messages.project) WHERE thread IS NULL; CREATE INDEX IF NOT EXISTS thread_history ON messages(thread,id); COMMIT");
  }catch(e){db.exec('ROLLBACK');db.close();throw e;}
  const library=skillLibrary(db);
  const work=projectWork(db,root);
  const tasks=taskFeatures(db);
  const memory=projectMemory(db),files=chatFiles(db,root);
  const audit=createToolAudit(db),diagnostics=runDiagnostics(db);
  const listAgents=project=>db.prepare("SELECT * FROM agents WHERE project=? ORDER BY rowid").all(project);
  const agents=db.prepare("SELECT * FROM agents").all();
  for(const agent of agents) mkdirSync(agent.folder,{recursive:true});
  function interruptWork(recovered=true){
    const now=Date.now();
    db.exec('BEGIN');
    try{
      tasks.recoverTiming({recovered,now});
      db.prepare("UPDATE agents SET last_work_at=? WHERE id IN (SELECT sender FROM messages WHERE status='running')").run(now);
      db.prepare("UPDATE messages SET status='interrupted',error='工作台已关闭，回复中断。' WHERE status='running'").run();
      db.prepare("UPDATE messages SET approval_state='cancelled',approval_result='工作台关闭，未执行操作。' WHERE approval_state='pending' AND approval_tool IS NOT NULL").run();
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  interruptWork();
  db.exec(`CREATE TABLE IF NOT EXISTS queued_chat_replies(
    message INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    task TEXT NOT NULL, scope INTEGER NOT NULL, context TEXT NOT NULL)`);
  const queuedForBot=db.prepare(`SELECT 1 FROM queued_chat_replies q JOIN messages m ON m.id=q.message
    WHERE m.thread=? AND m.sender=? LIMIT 1`);
  const pendingReplies=db.prepare(`SELECT m.id,m.thread,m.sender,m.turn_id,m.run_backend,m.run_model,m.run_effort,q.task,q.scope,q.context FROM queued_chat_replies q
    JOIN messages m ON m.id=q.message ORDER BY q.message`);
  const transitionReply=db.prepare("UPDATE messages SET status=?,error=? WHERE id=? AND status='queued' RETURNING *");
  const insert=db.prepare("INSERT INTO messages(project,thread,sender,content,time,status,run_backend,run_model,run_effort,turn_id,run_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *");
  const append=db.prepare("UPDATE messages SET content=content||? WHERE id=? AND status='running'");
  const finish=db.prepare("UPDATE messages SET status=?,error=? WHERE id=? AND status='running' RETURNING sender");
  const recordWorkEnd=db.prepare('UPDATE agents SET last_work_at=?,unread_outcome_message=coalesce(?,unread_outcome_message) WHERE id=?');
  const keyOrigin=db.prepare('SELECT origin FROM provider_api_key_origins WHERE key_env=?');
  const provider=id=>{
    const row=db.prepare('SELECT config FROM custom_providers WHERE id=?').get(id);
    if(!row)return null;
    const config=JSON.parse(row.config);
    return {id,...config,authorizedKeyOrigin:config.keyEnv?keyOrigin.get(config.keyEnv)?.origin:null};
  };
  const connection=id=>{
    const row=db.prepare('SELECT config FROM connections WHERE id=?').get(id);
    return row?savedConnection(id,row.config):null;
  };
  const store={
    root,db,library,work,tasks,memory,files,audit,diagnostics,cases:caseStore(db),
    interruptWork,
    markWorkEnded:(id,time)=>recordWorkEnd.run(time,null,id),
    recentWork:since=>db.prepare("SELECT id,last_work_at FROM agents WHERE last_work_at>? AND id<>'steward'").all(since),
    pendingAvatarOutcomes:()=>db.prepare('SELECT a.id,m.id AS message,m.status FROM agents a JOIN messages m ON m.id=a.unread_outcome_message').all(),
    acknowledgeAvatarOutcome:(agent,message)=>db.prepare('UPDATE agents SET unread_outcome_message=NULL WHERE id=? AND unread_outcome_message=?').run(agent,message).changes,
    pendingApprovals:()=>db.prepare(`
      SELECT m.id,m.thread,m.sender AS agent_id,m.approval_target AS target,t.project,t.direct_agent,
             p.name AS project_name,t.name AS thread_name,coalesce(a.name,f.name,m.sender) AS agent_name
      FROM messages m JOIN threads t ON t.id=m.thread JOIN projects p ON p.id=t.project
      LEFT JOIN agents a ON a.id=m.sender LEFT JOIN former_agents f ON f.id=m.sender
      WHERE m.approval_state='pending' AND m.approval_auto=0 ORDER BY m.id DESC
    `).all(),
    catalog:()=>({directory:db.prepare(`SELECT a.id,a.project,a.name,a.color,a.avatar,a.picture,a.avatar_style,a.appearance,a.section,a.unassigned,a.description,a.paused,a.archived,
      (SELECT m.content FROM threads t JOIN messages m ON m.thread=t.id
       WHERE t.direct_agent=a.id AND m.content<>'' ORDER BY m.id DESC LIMIT 1) AS preview FROM agents a WHERE a.archived=0 ORDER BY a.project,a.rowid`).all(),projects:db.prepare('SELECT * FROM projects WHERE archived=0 ORDER BY id').all(),
      threads:db.prepare('SELECT t.* FROM threads t JOIN projects p ON p.id=t.project WHERE t.direct_agent IS NULL AND t.archived=0 AND p.archived=0 ORDER BY t.id').all(),sections:db.prepare('SELECT s.* FROM project_sections s JOIN projects p ON p.id=s.project WHERE p.archived=0 ORDER BY s.project,s.rowid').all(),
      groupMembers:db.prepare('SELECT thread_id,agent_id FROM group_members').all()}),
    allActiveAgents:()=>db.prepare('SELECT * FROM agents WHERE archived=0 ORDER BY project,rowid').all(),
    groupAgents(thread){
      if(!thread||thread.direct_agent)return this.agents(thread?.project||1);
      const all=this.allActiveAgents();
      if(!thread.membership_enforced)return all;
      const memberIds=new Set(this.groupMembers(thread.id).map(m=>m.agent_id));
      return all.filter(a=>a.id==='steward'||memberIds.has(a.id));
    },
    setGroupMembership(threadId,agentId,joined){
      const t=this.thread(threadId);
      if(t.direct_agent)throw Error('只能调整群聊成员。');
      const bot=this.agentById(agentId);
      if(!bot||bot.archived)throw Error('找不到该 Bot。');
      if(bot.id==='steward'&&!joined)throw Error('大总管不能移出群聊。');
      const now=new Date().toISOString();
      db.exec('BEGIN');
      try{
        if(!t.membership_enforced){
          db.prepare('UPDATE threads SET membership_enforced=1 WHERE id=?').run(threadId);
          const seed=db.prepare('INSERT OR IGNORE INTO group_members(thread_id,agent_id,muted,added_at) VALUES(?,?,0,?)');
          for(const existing of this.allActiveAgents())seed.run(threadId,existing.id,now);
        }
        if(joined)db.prepare('INSERT OR IGNORE INTO group_members(thread_id,agent_id,muted,added_at) VALUES(?,?,0,?)').run(threadId,agentId,now);
        else db.prepare('DELETE FROM group_members WHERE thread_id=? AND agent_id=?').run(threadId,agentId);
        db.exec('COMMIT');
        return this.groupMembers(threadId);
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    allProjects({includeArchived=false}={}){
      return includeArchived
        ?db.prepare('SELECT * FROM projects ORDER BY id').all()
        :db.prepare('SELECT * FROM projects WHERE archived=0 ORDER BY id').all();
    },
    archiveProject(id,archived=true){
      if(id===1&&archived)throw Error('默认项目不能封存。');
      const project=this.project(id);
      db.prepare('UPDATE projects SET archived=? WHERE id=?').run(Number(Boolean(archived)),project.id);
      if(archived)db.prepare('UPDATE routines SET enabled=0 WHERE scope=?').run(project.id);
      return this.project(project.id);
    },
    removeProject(id){
      const project=this.project(id);
      db.exec('BEGIN');
      try{
        const movable=db.prepare("SELECT id,name FROM agents WHERE project=? AND archived=0 AND id<>'steward' ORDER BY rowid").all(project.id);
        db.prepare("UPDATE agents SET unassigned=1,section='' WHERE project=? AND archived=0 AND id<>'steward'").run(project.id);
        db.prepare('UPDATE projects SET archived=1 WHERE id=?').run(project.id);
        db.prepare('UPDATE threads SET archived=1 WHERE project=? AND direct_agent IS NULL').run(project.id);
        db.prepare('UPDATE routines SET enabled=0 WHERE scope=?').run(project.id);
        db.prepare('UPDATE event_triggers SET enabled=0 WHERE project_id=?').run(project.id);
        db.exec('COMMIT');
        const nextGroup=db.prepare('SELECT t.id FROM threads t JOIN projects p ON p.id=t.project WHERE t.direct_agent IS NULL AND t.archived=0 AND p.archived=0 ORDER BY p.id,t.id LIMIT 1').get();
        const fallbackThread=nextGroup?.id||this.directThreadByAgent('steward').id;
        return {id:project.id,movedBots:movable,fallbackThread};
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    removeThread(id){
      const target=this.thread(id);
      if(target.direct_agent)throw Error('不能删除私聊对话。');
      const activeGroups=db.prepare('SELECT id FROM threads WHERE project=? AND direct_agent IS NULL AND archived=0 ORDER BY id').all(target.project);
      if(activeGroups.length<=1)throw Error('每个项目至少保留一个群聊。');
      db.exec('BEGIN');
      try{
        db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(target.id);
        db.prepare('UPDATE routines SET enabled=0 WHERE thread=?').run(target.id);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      const fallback=activeGroups.find(item=>item.id!==target.id)?.id||1;
      return {id:target.id,project:target.project,fallbackThread:fallback};
    },
    createGroup(projectId,name,{rules='',memberIds=[],enforceMembership=true}={}){
      this.project(projectId);
      const now=new Date().toISOString();
      db.exec('BEGIN');
      try{
        const group=db.prepare('INSERT INTO threads(project,name,rules,membership_enforced) VALUES(?,?,?,?) RETURNING *')
          .get(projectId,name,rules,Number(Boolean(enforceMembership)));
        const add=db.prepare('INSERT OR IGNORE INTO group_members(thread_id,agent_id,muted,added_at) VALUES(?,?,0,?)');
        for(const id of memberIds)add.run(group.id,id,now);
        db.exec('COMMIT');
        return group;
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    groupMembers(threadId){
      return db.prepare('SELECT thread_id,agent_id,muted,added_at FROM group_members WHERE thread_id=? ORDER BY added_at,agent_id').all(threadId);
    },
    isGroupMember(threadId,agentId){
      return !!db.prepare('SELECT 1 FROM group_members WHERE thread_id=? AND agent_id=?').get(threadId,agentId);
    },
    canAgentAccessThread(thread,agentId){
      if(thread.archived)return false;
      if(thread.bot_peer_a)return this.isBotDialogueMember(thread,agentId);
      if(agentId==='steward')return true;
      if(thread.direct_agent)return thread.direct_agent===agentId;
      return thread.membership_enforced?this.isGroupMember(thread.id,agentId):this.isProjectAssigned(thread.project,agentId);
    },
    isGroupMuted(threadId,agentId){
      return !!db.prepare('SELECT 1 FROM group_members WHERE thread_id=? AND agent_id=? AND muted=1').get(threadId,agentId);
    },
    addGroupMember(threadId,agentId){
      const t=this.thread(threadId);
      if(t.direct_agent)throw Error('只能将成员加入群聊。');
      const now=new Date().toISOString();
      db.prepare('UPDATE threads SET membership_enforced=1 WHERE id=?').run(threadId);
      db.prepare('INSERT OR IGNORE INTO group_members(thread_id,agent_id,muted,added_at) VALUES(?,?,0,?)').run(threadId,agentId,now);
      return this.groupMembers(threadId);
    },
    removeGroupMember(threadId,agentId){
      const t=this.thread(threadId);
      if(t.direct_agent)throw Error('只能从群聊移出成员。');
      const removed=t.membership_enforced?this.isGroupMember(threadId,agentId):!this.agentById(agentId)?.archived;
      return {removed,members:this.setGroupMembership(threadId,agentId,false)};
    },
    setGroupMuted(threadId,agentId,muted){
      const t=this.thread(threadId);
      if(t.direct_agent)throw Error('只能对群聊成员静音。');
      if(t.membership_enforced&&!this.isGroupMember(threadId,agentId))throw Error('该 Bot 未加入群聊，无法更改静音状态。');
      const now=new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO group_members(thread_id,agent_id,muted,added_at) VALUES(?,?,?,?)').run(threadId,agentId,Number(Boolean(muted)),now);
      db.prepare('UPDATE group_members SET muted=? WHERE thread_id=? AND agent_id=?').run(Number(Boolean(muted)),threadId,agentId);
      return db.prepare('SELECT thread_id,agent_id,muted,added_at FROM group_members WHERE thread_id=? AND agent_id=?').get(threadId,agentId);
    },
    updateGroupRules(threadId,rules){
      const t=this.thread(threadId);
      if(t.direct_agent)throw Error('只能修改群聊规则。');
      return db.prepare('UPDATE threads SET rules=? WHERE id=? RETURNING *').get(rules,threadId);
    },
    botGroupIds(agentId){
      return db.prepare('SELECT thread_id FROM group_members WHERE agent_id=?').all(agentId).map(r=>r.thread_id);
    },
    assignProject(projectId,agentId,{role='',assignedBy='steward'}={}){
      this.project(projectId);
      const now=new Date().toISOString();
      db.prepare('INSERT INTO project_assignments(project_id,agent_id,role,assigned_by,assigned_at) VALUES(?,?,?,?,?) ON CONFLICT(project_id,agent_id) DO UPDATE SET role=excluded.role,assigned_by=excluded.assigned_by,assigned_at=excluded.assigned_at')
        .run(projectId,agentId,role,assignedBy,now);
      return db.prepare('SELECT * FROM project_assignments WHERE project_id=? AND agent_id=?').get(projectId,agentId);
    },
    isProjectAssigned(projectId,agentId){
      if(db.prepare('SELECT 1 FROM project_assignments WHERE project_id=? AND agent_id=?').get(projectId,agentId))return true;
      const bot=db.prepare('SELECT project,unassigned FROM agents WHERE id=?').get(agentId);
      return Boolean(bot&&!bot.unassigned&&bot.project===projectId);
    },
    botAssignedProjectIds(agentId){
      const rows=db.prepare('SELECT project_id FROM project_assignments WHERE agent_id=?').all(agentId).map(r=>r.project_id);
      const bot=db.prepare('SELECT project,unassigned FROM agents WHERE id=?').get(agentId);
      if(bot&&!bot.unassigned&&bot.project&&!rows.includes(bot.project))rows.push(bot.project);
      return rows;
    },
    readProjectMemory(projectId,key=null){
      this.project(projectId);
      if(key){
        return db.prepare('SELECT * FROM project_memories WHERE project_id=? AND lower(key)=lower(?)').get(projectId,key)||null;
      }
      return db.prepare('SELECT * FROM project_memories WHERE project_id=? ORDER BY CASE WHEN lower(key)=\'plan.md\' THEN 0 ELSE 1 END,updated_at DESC,id DESC').all(projectId);
    },
    writeProjectMemory(projectId,{key,title,content,updatedBy}){
      this.project(projectId);
      if(containsScreenshotOrImageData(content)||containsScreenshotOrImageData(title)){
        throw Error('安全策略禁止将截图或图片数据写入记忆文件。');
      }
      const now=new Date().toISOString();
      const normalizedKey=key.toLowerCase()==='plan.md'?'PLAN.md':key;
      const safeTitle=redactText(title||normalizedKey);
      const safeContent=redactText(content);
      const existing=db.prepare('SELECT * FROM project_memories WHERE project_id=? AND lower(key)=lower(?)').get(projectId,normalizedKey);
      if(existing){
        return db.prepare('UPDATE project_memories SET key=?,title=?,content=?,version=version+1,updated_by=?,updated_at=? WHERE id=? RETURNING *')
          .get(normalizedKey,safeTitle||existing.title,safeContent,updatedBy,now,existing.id);
      }
      return db.prepare('INSERT INTO project_memories(project_id,key,title,content,version,updated_by,updated_at) VALUES(?,?,?,?,1,?,?) RETURNING *')
        .get(projectId,normalizedKey,safeTitle,safeContent,updatedBy,now);
    },
    searchProjectMemories({projectIds=null,query='',limit=30}={}){
      const cap=Math.max(1,Math.min(100,Number(limit)||30));
      const term=String(query||'').trim().toLowerCase();
      let rows;
      if(Array.isArray(projectIds)){
        if(!projectIds.length)return [];
        const placeholders=projectIds.map(()=>'?').join(',');
        rows=db.prepare(`SELECT * FROM project_memories WHERE project_id IN (${placeholders}) ORDER BY updated_at DESC,id DESC`).all(...projectIds);
      }else{
        rows=db.prepare('SELECT * FROM project_memories ORDER BY updated_at DESC,id DESC').all();
      }
      return rows.filter(r=>!term||r.key.toLowerCase().includes(term)||r.title.toLowerCase().includes(term)||r.content.toLowerCase().includes(term)).slice(0,cap);
    },
    createMemoryProposal({projectId,proposerId,key,title,content,reason=''}){
      this.project(projectId);
      const normalizedKey=key.toLowerCase()==='plan.md'?'PLAN.md':key;
      return db.prepare(`INSERT INTO memory_proposals(project_id,proposer_id,key,title,content,reason,status,created_at) VALUES(?,?,?,?,?,?,'pending',?) RETURNING *`)
        .get(projectId,proposerId,normalizedKey,title||normalizedKey,content,reason,new Date().toISOString());
    },
    getMemoryProposal(id){
      return db.prepare('SELECT * FROM memory_proposals WHERE id=?').get(id)||null;
    },
    listMemoryProposals({projectId=null,status=null,limit=50}={}){
      const clauses=[],params=[];
      if(projectId!=null){clauses.push('project_id=?');params.push(projectId);}
      if(status){clauses.push('status=?');params.push(status);}
      const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
      return db.prepare(`SELECT * FROM memory_proposals ${where} ORDER BY id DESC LIMIT ?`).all(...params,Math.max(1,Math.min(100,Number(limit)||50)));
    },
    settleMemoryProposal(id,{status,reviewedBy,draftId=null}){
      return db.prepare('UPDATE memory_proposals SET status=?,reviewed_by=?,reviewed_at=?,draft_id=coalesce(?,draft_id) WHERE id=? RETURNING *')
        .get(status,reviewedBy,new Date().toISOString(),draftId,id);
    },
    createAssignedTask(input){
      return this.taskBoard.create(input,{assignProject:true});
    },
    getAssignedTask(id){
      return db.prepare('SELECT * FROM assigned_tasks WHERE id=?').get(id)||null;
    },
    listAssignedTasks({projectId=null,assigneeId=null,status=null,limit=50}={}){
      const clauses=[],params=[];
      if(projectId!=null){clauses.push('project_id=?');params.push(projectId);}
      if(assigneeId){clauses.push('assignee_id=?');params.push(assigneeId);}
      if(status){clauses.push('status=?');params.push(status);}
      const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
      return db.prepare(`SELECT * FROM assigned_tasks ${where} ORDER BY id DESC LIMIT ?`).all(...params,Math.max(1,Math.min(100,Number(limit)||50)));
    },
    updateAssignedTaskStatus(id,status,options){
      return this.taskBoard.update(id,status,options);
    },
    thread(id=1){const t=db.prepare('SELECT * FROM threads WHERE id=?').get(id);if(!t)throw Error('找不到对话。');return t;},
    project(id){const p=db.prepare('SELECT * FROM projects WHERE id=?').get(id);if(!p)throw Error('找不到项目。');return p;},
    createProject(name){
      const folder=path.join(root,'projects',randomUUID());
      db.exec('SAVEPOINT create_workbench_project');
      try{
        // Reserve IDs still referenced by memory, including records left by older self-tests.
        const project=db.prepare(`INSERT INTO projects(id,name,folder)
          SELECT MAX(COALESCE((SELECT MAX(id) FROM projects),0),
                     COALESCE((SELECT MAX(project) FROM memory_documents),0),
                     COALESCE((SELECT MAX(project) FROM quarantined_memory_documents),0))+1,?,?
          RETURNING id`).get(name,folder);
        const thread=this.createThread(project.id,'一般对话');memory.ensure(project.id);db.exec('RELEASE create_workbench_project');return thread;
      }catch(e){db.exec('ROLLBACK TO create_workbench_project; RELEASE create_workbench_project');throw e;}
    },
    createThread(project,name){return db.prepare('INSERT INTO threads(project,name) VALUES(?,?) RETURNING *').get(project,name);},
    renameProject(id,name){
      if(!db.prepare('UPDATE projects SET name=? WHERE id=?').run(name,id).changes)throw Error('找不到项目。');
      for(const kind of ['project','plan'])memory.rename(id,kind,'',name);
    },
    renameThread(id,name){
      if(!db.prepare('UPDATE threads SET name=? WHERE id=? AND direct_agent IS NULL').run(name,id).changes)throw Error('找不到群聊。');
    },
    hasSection(project,name){
      return !!db.prepare('SELECT 1 FROM project_sections WHERE project=? AND name=?').get(project,name);
    },
    createSection(project,name){
      this.project(project);
      if(typeof name!=='string'||!name.trim()||name.trim().length>80||/[\x00-\x1f]/u.test(name))throw Error('请输入 1 到 80 个字的分组名称。');
      if(!db.prepare('INSERT OR IGNORE INTO project_sections VALUES(?,?)').run(project,name.trim()).changes)throw Error('已有同名分组。');
      memory.ensure(project);
      return {project,name:name.trim()};
    },
    renameSection(project,section,name){
      if(!this.hasSection(project,section))throw Error('找不到分组。');
      if(section===name)return;
      if(this.hasSection(project,name))throw Error('已有同名分组。');
      db.exec('SAVEPOINT rename_workbench_section');
      try{
        db.prepare('UPDATE project_sections SET name=? WHERE project=? AND name=?').run(name,project,section);
        db.prepare("UPDATE agents SET section=? WHERE project=? AND section=? AND id<>'steward'").run(name,project,section);
        memory.rename(project,'sub',section,name,name);
        db.exec('RELEASE rename_workbench_section');
      }catch(error){db.exec('ROLLBACK TO rename_workbench_section; RELEASE rename_workbench_section');throw error;}
    },
    removeSection(project,section){
      if(typeof section!=='string'||!section.trim())throw Error('默认「未分组」不能删除。');
      const name=section.trim();
      if(!this.hasSection(project,name))throw Error('找不到分组。');
      db.exec('SAVEPOINT remove_workbench_section');
      try{
        db.prepare('DELETE FROM project_sections WHERE project=? AND name=?').run(project,name);
        db.prepare("UPDATE agents SET unassigned=1,section='' WHERE project=? AND section=? AND id<>'steward'").run(project,name);
        db.exec('RELEASE remove_workbench_section');
      }catch(error){db.exec('ROLLBACK TO remove_workbench_section; RELEASE remove_workbench_section');throw error;}
    },
    assignAgentPlacement(agentId,{projectId,section='',unassigned=false,create=false}={}){
      const bot=db.prepare("SELECT * FROM agents WHERE id=? AND archived=0 AND id<>'steward'").get(agentId);
      if(!bot)throw Error('找不到可移动的 Bot。');
      if(unassigned){
        db.prepare("UPDATE agents SET unassigned=1,section='' WHERE id=?").run(bot.id);
        return this.agentById(bot.id);
      }
      const targetProjectId=Number(projectId)||bot.project;
      const targetProject=this.project(targetProjectId);
      if(targetProject.archived)throw Error('目标项目已删除或封存。');
      const cleanSection=String(section||'').trim();
      if(cleanSection.length>80||/[\x00-\x1f]/u.test(cleanSection))throw Error('分组名称限 80 个字。');
      if(cleanSection&&!create&&!this.hasSection(targetProjectId,cleanSection))throw Error('找不到目标分组。');
      db.exec('BEGIN');
      try{
        if(cleanSection)db.prepare('INSERT OR IGNORE INTO project_sections VALUES(?,?)').run(targetProjectId,cleanSection);
        let nextName=bot.name;
        if(targetProjectId!==bot.project){
          const taken=db.prepare('SELECT 1 FROM agents WHERE project=? AND name=? AND id<>?');
          let suffix=2;
          while(taken.get(targetProjectId,nextName,bot.id))nextName=(bot.name+'_'+(suffix++)).slice(0,32);
        }
        db.prepare('UPDATE agents SET project=?,section=?,unassigned=0,name=? WHERE id=?').run(targetProjectId,cleanSection,nextName,bot.id);
        db.prepare('UPDATE threads SET project=?,name=?,archived=0 WHERE direct_agent=?').run(targetProjectId,nextName,bot.id);
        db.exec('COMMIT');
        memory.ensure(targetProjectId);
        return this.agentById(bot.id);
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    botDialogue(project,first,second){
      if(first.id===second.id)throw Error('不能给自己发送 Bot 私聊。');
      const [a,b]=[first,second].sort((left,right)=>left.id.localeCompare(right.id));
      const key='bot-dialogue:'+a.id+':'+b.id;
      db.prepare('INSERT OR IGNORE INTO threads(project,name,direct_agent,bot_peer_a,bot_peer_b) VALUES(?,?,?,?,?)')
        .run(project,a.name+' ↔ '+b.name,key,a.id,b.id);
      return db.prepare('SELECT * FROM threads WHERE project=? AND direct_agent=?').get(project,key);
    },
    botDialogues({id=null,source=null,peer=null}={}){
      return db.prepare(`SELECT t.id,t.bot_peer_a,t.bot_peer_b,
        a.appearance AS first_appearance,b.appearance AS second_appearance,
        coalesce(a.name,fa.name,t.bot_peer_a) AS first_name,coalesce(b.name,fb.name,t.bot_peer_b) AS second_name
        FROM threads t
        LEFT JOIN agents a ON a.id=t.bot_peer_a LEFT JOIN agents b ON b.id=t.bot_peer_b
        LEFT JOIN former_agents fa ON fa.id=t.bot_peer_a LEFT JOIN former_agents fb ON fb.id=t.bot_peer_b
        WHERE t.bot_peer_a IS NOT NULL AND (? IS NULL OR t.id=?)
        AND (? IS NULL OR EXISTS(SELECT 1 FROM messages m WHERE m.related_thread=t.id
          AND (m.thread=? OR t.bot_peer_a=? OR t.bot_peer_b=?)))
        ORDER BY t.id DESC`).all(id,id,source,source,peer,peer)
        .map(row=>({id:row.id,participants:[
          {id:row.bot_peer_a,name:row.first_name,appearance:row.first_appearance},
          {id:row.bot_peer_b,name:row.second_name,appearance:row.second_appearance}
        ]}));
    },
    botDialoguePrivateThreads(dialogue){
      return db.prepare('SELECT id FROM threads WHERE direct_agent IN (?,?)').all(dialogue.bot_peer_a,dialogue.bot_peer_b)
        .map(thread=>thread.id);
    },
    isBotDialogueMember(thread,botId){
      return Boolean(thread?.bot_peer_a&&(thread.bot_peer_a===botId||thread.bot_peer_b===botId));
    },
    botDialogueHistory(threadId,botId,{before=null,limit=20}={}){
      const thread=this.thread(threadId);
      if(!this.isBotDialogueMember(thread,botId))throw Error('只能读取自己参与的 Bot 私聊。');
      return db.prepare(`SELECT id,sender,time,status,substr(content,1,8000) AS content,error,related_thread FROM messages
        WHERE thread=? AND id<? AND approval_tool IS NULL AND status<>'running' ORDER BY id DESC LIMIT ?`)
        .all(threadId,before??Number.MAX_SAFE_INTEGER,limit).reverse();
    },
    linkBotDialogue(source,target,text,turn){
      const message=this.teamMessage(source,'system',text,turn);
      const link=db.prepare("UPDATE messages SET run_mode='bot-dialogue-link',related_thread=? WHERE id=? RETURNING *").get(target.id,message.id);
      return {...link,related_sender:this.message(source.id,turn)?.sender??null};
    },
    directThread(project,id){
      const agent=db.prepare('SELECT name FROM agents WHERE project=? AND id=?').get(project,id);
      if(!agent)throw Error('此项目没有这位成员。');
      db.prepare('INSERT INTO threads(project,name,direct_agent) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(project,agent.name,id);
      return db.prepare('SELECT * FROM threads WHERE project=? AND direct_agent=?').get(project,id);
    },
    directThreadByAgent(id){
      const agent=db.prepare('SELECT id,project,name FROM agents WHERE id=?').get(id);
      if(!agent)throw Error('找不到这位成员。');
      const existing=db.prepare('SELECT * FROM threads WHERE direct_agent=? ORDER BY id DESC LIMIT 1').get(id);
      if(existing){
        if(existing.archived)db.prepare('UPDATE threads SET archived=0 WHERE id=?').run(existing.id);
        return db.prepare('SELECT * FROM threads WHERE id=?').get(existing.id);
      }
      db.prepare('INSERT INTO threads(project,name,direct_agent) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(agent.project,agent.name,id);
      return db.prepare('SELECT * FROM threads WHERE project=? AND direct_agent=?').get(agent.project,id);
    },
    agents:listAgents,
    provider,
    providers:()=>db.prepare('SELECT id,config FROM custom_providers ORDER BY rowid').all().map(row=>({id:row.id,...JSON.parse(row.config)})),
    connection,
    appCredential:provider=>db.prepare('SELECT ciphertext FROM app_credentials WHERE provider=?').get(provider)?.ciphertext,
    logins:()=>db.prepare('SELECT id,name,url FROM saved_logins ORDER BY name,id').all(),
    login:id=>db.prepare('SELECT id,name,url,ciphertext FROM saved_logins WHERE id=?').get(id),
    saveLogin(id,{name,url,ciphertext},previous){
      if(!id){
        const key=randomUUID();
        db.prepare('INSERT INTO saved_logins(id,name,url,ciphertext) VALUES(?,?,?,?)').run(key,name,url,ciphertext);
        return key;
      }
      if(!db.prepare('UPDATE saved_logins SET name=?,url=?,ciphertext=? WHERE id=? AND ciphertext=?').run(name,url,ciphertext,id,previous).changes)
        throw Error('登录数据已变更，请重新打开。');
      return id;
    },
    removeLogin(id){
      if(!db.prepare('DELETE FROM saved_logins WHERE id=?').run(id).changes)throw Error('找不到已保存的登录数据。');
    },
    saveAppCredential(provider,ciphertext){
      db.prepare('INSERT INTO app_credentials(provider,ciphertext) VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET ciphertext=excluded.ciphertext').run(provider,ciphertext);
    },
    connections:()=>db.prepare('SELECT id,config FROM connections ORDER BY id').all().map(({id,config})=>savedConnection(id,config)),
    saveAuthorizedConnection(values){
      const existing=db.prepare("SELECT id FROM connections WHERE json_extract(config,'$.oauth')=1 AND json_extract(config,'$.name')=?").get(values.name);
      const data=JSON.stringify({...values,oauth:true,revision:randomUUID()});
      if(existing)return db.prepare('UPDATE connections SET config=? WHERE id=?').run(data,existing.id);
      return db.prepare('INSERT INTO connections(config) VALUES(?)').run(data);
    },
    updateConnectionCredential(id,previous,cipher){
      return db.prepare("UPDATE connections SET config=json_set(config,'$.credential',?) WHERE id=? AND json_extract(config,'$.credential')=?").run(cipher,id,previous).changes>0;
    },
    saveConnection(values,id,tools){
      const config=normalizeConnection(values);
      if(tools?.length){config.tools=tools;config.tool=tools[0].name;}
      if(!config.tool)throw Error('没有可用的 MCP 工具。');
      if(id){
        if(connection(id)?.oauth)throw Error('透过浏览器授权的应用需重新连接。');
        if(!db.prepare('UPDATE connections SET config=? WHERE id=?').run(JSON.stringify(config),id).changes)throw Error('找不到外部应用。');
        return id;
      }
      return db.prepare('INSERT INTO connections(config) VALUES(?) RETURNING id').get(JSON.stringify(config)).id;
    },
    removeConnection(id){
      if(!db.prepare('DELETE FROM connections WHERE id=?').run(id).changes)throw Error('找不到外部应用。');
    },
    saveProvider(id,values,{source='user'}={}){
      const previous=id?provider(id):null;
      if(id&&!previous)throw Error('找不到自定义接入。');
      const key=id||'provider-'+randomUUID(),config=normalizeProvider(values);
      const origin=config.type==='api'?new URL(config.endpoint).origin:null;
      if(source==='bot'&&(previous?.keyEnv||config.keyEnv)&&
        (!previous?.authorizedKeyOrigin||previous.keyEnv!==config.keyEnv||previous.authorizedKeyOrigin!==origin)){
        throw Error('权限拒绝：请在工作台设置中配置 API 密钥与服务地址。');
      }
      db.exec('SAVEPOINT save_api_provider');
      try{
        if(config.keyEnv){
          const registered=keyOrigin.get(config.keyEnv)?.origin;
          if(registered&&registered!==origin)throw Error('此密钥已绑定到其他服务地址，请为这个服务配置独立密钥。');
          if(source==='user')db.prepare('INSERT OR IGNORE INTO provider_api_key_origins VALUES(?,?)').run(config.keyEnv,origin);
        }
        db.prepare('INSERT INTO custom_providers(id,config) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config').run(key,JSON.stringify(config));
        db.exec('RELEASE save_api_provider');
        return {id:key,...config};
      }catch(error){db.exec('ROLLBACK TO save_api_provider; RELEASE save_api_provider');throw error;}
    },
    removeProvider(id){
      if(db.prepare('SELECT 1 FROM agents WHERE backend=?').get(id))throw Error('仍有 Bot 使用此接入，请先为它更换模型。');
      if(!db.prepare('DELETE FROM custom_providers WHERE id=?').run(id).changes)throw Error('找不到自定义接入。');
    },
    agentToolPolicy(project,id){
      return db.prepare('SELECT tool_enabled,approval_mode,permission,paused,archived,allowed_tools FROM agents WHERE id=? AND project=?').get(id,project);
    },
    allAgents(project=null,{includeArchived=false}={}){
      const clauses=[],params=[];
      if(project!==null&&project!==undefined){clauses.push('project=?');params.push(project);}
      if(!includeArchived)clauses.push('archived=0');
      const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
      return db.prepare(`SELECT * FROM agents ${where} ORDER BY project,rowid`).all(...params);
    },
    agentById(id,project=null){
      return project!=null
        ?db.prepare('SELECT * FROM agents WHERE id=? AND project=?').get(id,project)
        :db.prepare('SELECT * FROM agents WHERE id=?').get(id);
    },
    setAgentPaused(project,id,paused){
      if(!db.prepare('UPDATE agents SET paused=? WHERE id=? AND project=?').run(Number(Boolean(paused)),id,project).changes)throw Error('找不到这位成员。');
      return db.prepare('SELECT * FROM agents WHERE id=? AND project=?').get(id,project);
    },
    setAgentArchived(project,id,archived){
      if(id==='steward'&&archived)throw Error('大总管不能归档。');
      if(!db.prepare('UPDATE agents SET archived=?,paused=CASE WHEN ?=1 THEN 1 ELSE paused END WHERE id=? AND project=?').run(Number(Boolean(archived)),Number(Boolean(archived)),id,project).changes)throw Error('找不到这位成员。');
      return db.prepare('SELECT * FROM agents WHERE id=? AND project=?').get(id,project);
    },
    setAgentAllowedTools(project,id,tools){
      if(id==='steward')throw Error('不能通过工具修改大总管自身的工具清单。');
      const value=tools==null?null:JSON.stringify(tools);
      if(!db.prepare('UPDATE agents SET allowed_tools=? WHERE id=? AND project=?').run(value,id,project).changes)throw Error('找不到这位成员。');
    },
    allRoutines({agent=null,project=null}={}){
      const clauses=[],params=[];
      if(agent){clauses.push('agent=?');params.push(agent);}
      if(project!=null){clauses.push('scope=?');params.push(project);}
      const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
      return db.prepare(`SELECT id,agent,scope,thread,title,week_day,minute,zone,enabled,last_key,min_interval_minutes,daily_limit FROM routines ${where} ORDER BY id DESC`).all(...params);
    },
    routineById(id){
      return db.prepare('SELECT id,agent,scope,thread,title,week_day,minute,zone,enabled,last_key,min_interval_minutes,daily_limit,permission_origin FROM routines WHERE id=?').get(id);
    },
    createRoutineWithLimits(agent,scope,thread,routine){
      const minInterval=Number.isInteger(routine.minIntervalMinutes)?Math.max(5,Math.min(10080,routine.minIntervalMinutes)):30;
      const dailyLimit=Number.isInteger(routine.dailyLimit)?Math.max(1,Math.min(48,routine.dailyLimit)):12;
      return db.prepare('INSERT INTO routines(agent,scope,thread,title,week_day,minute,zone,min_interval_minutes,daily_limit,permission_origin) VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING *')
        .get(agent,scope,thread,routine.title,routine.weekDay??null,routine.minute??null,routine.zone||'UTC',minInterval,dailyLimit,routine.permissionOrigin?JSON.stringify(routine.permissionOrigin):null);
    },
    updateRoutine(id,fields){
      const existing=this.routineById(id);
      if(!existing)throw Error('找不到排程。');
      const next={
        agent:fields.agentId!==undefined?String(fields.agentId).trim():existing.agent,
        title:fields.title!==undefined?String(fields.title).trim():existing.title,
        week_day:fields.weekDay!==undefined?fields.weekDay:existing.week_day,
        minute:fields.minute!==undefined?fields.minute:existing.minute,
        zone:fields.zone!==undefined?fields.zone:existing.zone,
        enabled:fields.enabled!==undefined?Number(Boolean(fields.enabled)):existing.enabled,
        min_interval_minutes:fields.minIntervalMinutes!==undefined?Math.max(5,Math.min(10080,Number(fields.minIntervalMinutes))):existing.min_interval_minutes,
        daily_limit:fields.dailyLimit!==undefined?Math.max(1,Math.min(48,Number(fields.dailyLimit))):existing.daily_limit
      };
      if(!next.title||next.title.length>180)throw Error('排程内容限 1 至 180 字。');
      return db.prepare('UPDATE routines SET agent=?,title=?,week_day=?,minute=?,zone=?,enabled=?,min_interval_minutes=?,daily_limit=?,permission_origin=? WHERE id=? RETURNING *')
        .get(next.agent,next.title,next.week_day,next.minute,next.zone,next.enabled,next.min_interval_minutes,next.daily_limit,fields.permissionOrigin?JSON.stringify(fields.permissionOrigin):existing.permission_origin,id);
    },
    pauseAllRoutines(){
      return db.prepare('UPDATE routines SET enabled=0 WHERE enabled=1').run().changes;
    },
    routineDailyRunCount(routineId){
      const since=Date.now()-24*60*60*1000;
      return db.prepare('SELECT count(*) AS n FROM routine_occurrences WHERE routine=? AND created>?').get(routineId,since)?.n||0;
    },
    routineLastRunAt(routineId){
      return db.prepare('SELECT max(created) AS last FROM routine_occurrences WHERE routine=?').get(routineId)?.last||null;
    },
    stewardPermission:()=>db.prepare("SELECT permission FROM agents WHERE id='steward'").get()?.permission||'ask',
    stewardApproval:()=>db.prepare("SELECT approval_mode FROM agents WHERE id='steward'").get()?.approval_mode||'ask',
    setStewardApproval(value){
      if(!['ask','auto'].includes(value))throw Error('请选择有效的操作确认模式。');
      db.prepare("UPDATE agents SET approval_mode=? WHERE id='steward'").run(value);
    },
    setStewardPermission(value){
      if(!['ask','full'].includes(value))throw Error('请选择有效的工具权限。');
      db.prepare("UPDATE agents SET permission=? WHERE id='steward'").run(value);
    },
    former:project=>db.prepare('SELECT id,name,color FROM former_agents WHERE project=?').all(project),
    saveAgent(projectId,id,values){
      const project=this.project(projectId);
      const all=listAgents(projectId), old=all.find(a=>a.id===id);
      if(id && !old)throw Error('找不到这位成员。');
      const picture=values.picture??old?.picture??'';
      if(typeof picture!=='string'||picture.length>48000||picture && !/^data:image\/webp;base64,UklGR[A-Za-z0-9+/]+=*$/u.test(picture))throw Error('请使用工作台上传头像图片。');
      const avatarStyle=values.avatar_style??old?.avatar_style??'auto';
      if(!['auto','orb','text','image'].includes(avatarStyle)||avatarStyle==='image'&&!picture)throw Error('请先上传图片。');
      let appearance=old?.appearance??JSON.stringify(avatarAppearance({id}));
      if(values.appearance!==undefined){
        const look=values.appearance;
        if(!look||!avatarByCode.has(look.code)||!avatarLevels.includes(look.level))throw Error('请选择有效的头像与 LV1–LV6 等级。');
        appearance=JSON.stringify({code:look.code,level:look.level});
      }
      if(old)values={...old,...values};
      const name=String(values.name??'').trim(),role=String(values.role??'').trim();
      const description=String(values.description??'').trim();
      if(description.length>320)throw Error('Bot 描述最多 320 字。');
      const model=String(values.model??old?.model??'預設模型').trim();
      if(!model || model.length>100)throw Error('请填写 1 至 100 字的模型 ID。');
      const backend=values.backend,color=values.color??'#83a5a1',avatar=String(values.avatar??[...name][0]??'?').trim();
      if(!/^[\p{L}\p{N}_-]{1,32}$/u.test(name))throw Error('名称限 1 至 32 个文字、数字、底线或连字号。');
      if(all.some(a=>a.id!==id && a.name===name))throw Error('群组内已有同名成员。');
      const effort=values.effort??(old?.backend===backend?old.effort:'預設');
      const catalog=Object.hasOwn(modelCatalog,backend)?modelCatalog[backend]:provider(backend)?{efforts:['預設']}:null;
      if(!catalog?.efforts.includes(effort))throw Error('请选择有效的后端及推理强度。');
      const approval=values.approval_mode??'ask';
      if(!['ask','auto'].includes(approval))throw Error('请选择有效的操作确认模式。');
      if(!role || role.length>6000 || !/^#[\da-f]{6}$/i.test(color) || !avatar || [...avatar].length>4)throw Error('请检查后端、角色说明、头像与代表色。');
      const key=id||randomUUID(),leaf=String(values.directory|| (old?path.basename(old.folder):key)).trim();
      if(!/^[\p{L}\p{N}_-]{1,64}$/u.test(leaf) || /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(leaf))throw Error('工作文件夹请填单一子目录名称。');
      const folder=path.join(project.folder,leaf);
      const others=[...all.filter(a=>a.id!==id),...db.prepare('SELECT folder FROM former_agents').all()];
      if(others.some(a=>a.folder.toLowerCase()===folder.toLowerCase()))throw Error('工作文件夹已由其他成员使用。');
      if(existsSync(folder) && path.relative(realpathSync(project.folder),realpathSync(folder)).toLowerCase()!==leaf.toLowerCase())throw Error('工作文件夹不能连往其他位置。');
      mkdirSync(folder,{recursive:true});
      const allowedTools=values.allowed_tools===undefined?(old?.allowed_tools??null):(values.allowed_tools===null?null:Array.isArray(values.allowed_tools)?JSON.stringify(values.allowed_tools):old?.allowed_tools??null);
      const unassigned=values.unassigned===undefined?(old?.unassigned??0):Number(Boolean(values.unassigned));
      const section=unassigned?'':(values.section===undefined?(old?.section??''):String(values.section||'').trim());
      if(!unassigned&&section)db.prepare('INSERT OR IGNORE INTO project_sections VALUES(?,?)').run(projectId,section);
      const toolEnabled=values.tool_enabled===undefined?(old?.tool_enabled??1):Number(Boolean(values.tool_enabled));
      db.prepare("INSERT INTO agents(id,project,name,backend,role,folder,permission,avatar,color,model,effort,picture,avatar_style,appearance,description,tool_enabled,approval_mode,allowed_tools,section,unassigned) VALUES(?,?,?,?,?,?,'ask',?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,backend=excluded.backend,role=excluded.role,folder=excluded.folder,avatar=excluded.avatar,color=excluded.color,model=excluded.model,effort=excluded.effort,picture=excluded.picture,avatar_style=excluded.avatar_style,appearance=excluded.appearance,description=excluded.description,tool_enabled=excluded.tool_enabled,approval_mode=excluded.approval_mode,allowed_tools=excluded.allowed_tools,section=excluded.section,unassigned=excluded.unassigned").run(key,projectId,name,backend,role,folder,avatar,color,model,effort,picture,avatarStyle,appearance,description,toolEnabled,approval,allowedTools,section,unassigned);
      memory.rename(projectId,'agent',key,name);
      memory.ensure(projectId);
      return key;
    },
    latestAgentMessage(agent){
      return db.prepare("SELECT m.content FROM threads t JOIN messages m ON m.thread=t.id WHERE t.direct_agent=? AND m.content<>'' ORDER BY m.id DESC LIMIT 1").get(agent)?.content||'';
    },
    routines(agent){
      return db.prepare('SELECT id,title,week_day,minute,zone,enabled,scope FROM routines WHERE agent=? ORDER BY id DESC').all(agent);
    },
    createRoutine(agent,scope,thread,routine){
      return db.prepare('INSERT INTO routines(agent,scope,thread,title,week_day,minute,zone) VALUES(?,?,?,?,?,?,?) RETURNING id')
        .get(agent,scope,thread,routine.title,routine.weekDay,routine.minute,routine.zone).id;
    },
    createWorkflowRoutine(agent,scope,thread,routine,template){
      db.exec('BEGIN');
      try{
        const id=this.createRoutine(agent,scope,thread,routine);
        tasks.setRoutineWorkflow(id,template);
        db.exec('COMMIT');
        return id;
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    toggleRoutine(agent,id,enabled){
      if(!db.prepare('UPDATE routines SET enabled=? WHERE id=? AND agent=?').run(Number(enabled),id,agent).changes)throw Error('找不到待办。');
    },
    scheduled:()=>db.prepare('SELECT * FROM routines WHERE enabled=1 AND minute IS NOT NULL').all(),
    claimRoutine(id,key){
      return !!db.prepare('UPDATE routines SET last_key=? WHERE id=? AND enabled=1 AND (last_key IS NULL OR last_key<>?)').run(key,id,key).changes;
    },
    skills(agent){return db.prepare('SELECT * FROM skills WHERE agent=? ORDER BY id DESC').all(agent);},
    memories(agent){return db.prepare('SELECT * FROM bot_memories WHERE agent=? ORDER BY id DESC').all(agent);},
    createTrigger({projectId,name,eventType,pattern='',targetAgent,taskTemplate,minIntervalMinutes=15,dailyLimit=10}){
      this.project(projectId);
      const minGap=Math.max(1,Math.min(10080,Number(minIntervalMinutes)||15));
      const limit=Math.max(1,Math.min(100,Number(dailyLimit)||10));
      return db.prepare(`INSERT INTO event_triggers(project_id,name,event_type,pattern,target_agent,task_template,min_interval_minutes,daily_limit,max_chain_depth,enabled,created_at) VALUES(?,?,?,?,?,?,?,?,1,1,?) RETURNING *`)
        .get(projectId,name,eventType,pattern,targetAgent,taskTemplate,minGap,limit,new Date().toISOString());
    },
    getTrigger(id){
      return db.prepare('SELECT * FROM event_triggers WHERE id=?').get(id)||null;
    },
    listTriggers({projectId=null,enabledOnly=false}={}){
      const clauses=[],params=[];
      if(projectId!=null){clauses.push('project_id=?');params.push(projectId);}
      if(enabledOnly)clauses.push('enabled=1');
      const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
      return db.prepare(`SELECT * FROM event_triggers ${where} ORDER BY id DESC`).all(...params);
    },
    pauseAllTriggers(){
      let paused=db.prepare('UPDATE event_triggers SET enabled=0 WHERE enabled=1').run().changes;
      try{
        if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_events'").get()){
          paused+=db.prepare('UPDATE workflow_events SET enabled=0 WHERE enabled=1').run().changes;
        }
      }catch{}
      return paused;
    },
    triggerDailyCount(triggerId){
      const since=Date.now()-24*60*60*1000;
      return db.prepare("SELECT count(*) AS n FROM event_trigger_runs WHERE trigger_id=? AND status='triggered' AND created_at>?").get(triggerId,since)?.n||0;
    },
    recordTriggerRun(triggerId,eventKey,status,detail=''){
      const now=Date.now();
      if(status==='triggered')db.prepare('UPDATE event_triggers SET last_triggered_at=? WHERE id=?').run(now,triggerId);
      return db.prepare('INSERT INTO event_trigger_runs(trigger_id,event_key,status,detail,created_at) VALUES(?,?,?,?,?) RETURNING *')
        .get(triggerId,eventKey,status,detail,now);
    },
    recordSnapshot({reason,filePath,digest,counts}){
      return db.prepare('INSERT INTO workbench_snapshots(created_at,trigger_reason,file_path,digest,counts_json) VALUES(?,?,?,?,?) RETURNING *')
        .get(new Date().toISOString(),reason,filePath,digest,JSON.stringify(counts||{}));
    },
    listSnapshots(limit=30){
      return db.prepare('SELECT * FROM workbench_snapshots ORDER BY id DESC LIMIT ?').all(Math.max(1,Math.min(100,Number(limit)||30)))
        .map(r=>({...r,counts:JSON.parse(r.counts_json)}));
    },
    getSnapshot(id){
      const row=db.prepare('SELECT * FROM workbench_snapshots WHERE id=?').get(id);
      return row?{...row,counts:JSON.parse(row.counts_json)}:null;
    },
    findSnapshotByDate(dateText){
      const prefix=String(dateText||'').trim();
      const row=db.prepare('SELECT * FROM workbench_snapshots WHERE created_at LIKE ? ORDER BY id DESC LIMIT 1').get(prefix+'%')
        ||db.prepare('SELECT * FROM workbench_snapshots WHERE substr(created_at,1,10)<=? ORDER BY id DESC LIMIT 1').get(prefix.slice(0,10));
      return row?{...row,counts:JSON.parse(row.counts_json)}:null;
    },
    upsertUsageAlert({scope='all',backend=null,dailyTokenLimit=null,totalTokenLimit=null,dailyCostUsd=null,enabled=true}){
      const now=new Date().toISOString();
      return db.prepare(`INSERT INTO usage_alerts(scope,backend,daily_token_limit,total_token_limit,daily_cost_usd,enabled,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(scope) DO UPDATE SET backend=excluded.backend,daily_token_limit=excluded.daily_token_limit,total_token_limit=excluded.total_token_limit,daily_cost_usd=excluded.daily_cost_usd,enabled=excluded.enabled,updated_at=excluded.updated_at RETURNING *`)
        .get(scope,backend,dailyTokenLimit,totalTokenLimit,dailyCostUsd,Number(Boolean(enabled)),now);
    },
    listUsageAlerts(){
      return db.prepare('SELECT * FROM usage_alerts ORDER BY id DESC').all();
    },
    deleteUsageAlert(id){
      return db.prepare('DELETE FROM usage_alerts WHERE id=?').run(id).changes>0;
    },
    deleteRoutine(id){
      return db.prepare('DELETE FROM routines WHERE id=?').run(id).changes>0;
    },
    getRoutine(id){
      return db.prepare('SELECT * FROM routines WHERE id=?').get(id)||null;
    },
    updateTrigger(id,patch={}){
      const existing=this.getTrigger(id);
      if(!existing)throw Error('找不到事件触发器。');
      const name=patch.name!==undefined?String(patch.name).trim():existing.name;
      const eventType=patch.event_type!==undefined?String(patch.event_type).trim():existing.event_type;
      const pattern=patch.pattern!==undefined?String(patch.pattern):existing.pattern;
      const targetAgent=patch.target_agent!==undefined?String(patch.target_agent).trim():existing.target_agent;
      const taskTemplate=patch.task_template!==undefined?String(patch.task_template).trim():existing.task_template;
      const minGap=patch.min_interval_minutes!==undefined?Math.max(1,Math.min(10080,Number(patch.min_interval_minutes)||15)):existing.min_interval_minutes;
      const limit=patch.daily_limit!==undefined?Math.max(1,Math.min(100,Number(patch.daily_limit)||10)):existing.daily_limit;
      const enabled=patch.enabled!==undefined?Number(Boolean(patch.enabled)):existing.enabled;
      return db.prepare('UPDATE event_triggers SET name=?,event_type=?,pattern=?,target_agent=?,task_template=?,min_interval_minutes=?,daily_limit=?,enabled=? WHERE id=? RETURNING *')
        .get(name,eventType,pattern,targetAgent,taskTemplate,minGap,limit,enabled,id);
    },
    deleteTrigger(id){
      return db.prepare('DELETE FROM event_triggers WHERE id=?').run(id).changes>0;
    },
    setting(key,fallback=''){
      const row=db.prepare('SELECT value FROM workbench_settings WHERE key=?').get(String(key));
      return row?row.value:fallback;
    },
    setSetting(key,value){
      db.prepare('INSERT INTO workbench_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(String(key),String(value));
    },
    workbenchExecutionMode(){
      return this.setting('tool_execution_mode','tiered');
    },
    setExecutionMode(mode,botId=null){
      if(!['ask','tiered','full'].includes(mode)&&!(botId&&mode==='inherit'))throw Error('请选择有效的操作确认模式。');
      const previous=botId?this.executionMode({id:botId}):this.workbenchExecutionMode();
      if(botId){
        if(!db.prepare('UPDATE agents SET execution_mode=? WHERE id=? AND archived=0').run(mode,botId).changes)throw Error('找不到这位 Bot。');
      }else this.setSetting('tool_execution_mode',mode);
      const order=['ask','tiered','full'],effective=mode==='inherit'?this.workbenchExecutionMode():mode;
      if(order.indexOf(effective)<order.indexOf(previous))this.taskBoard?.revokeAuthorizations(botId);
    },
    executionMode(agent,origin){
      const fallback=this.setting('tool_execution_mode',this.permissionPolicy()==='tiered'?'tiered':null);
      const modeFor=id=>{
        const saved=db.prepare('SELECT execution_mode FROM agents WHERE id=?').get(id)?.execution_mode;
        return saved&&saved!=='inherit'?saved:fallback;
      };
      const local=modeFor(agent.id);
      if(!origin?.id||origin.id===agent.id)return local;
      const original=modeFor(origin.id);
      const order=['ask','tiered','full'];
      if(!original||!local)return original||local;
      return order[Math.min(order.indexOf(local),order.indexOf(original))];
    },
    permissionPolicy(){
      return this.setting('permission_policy','strict');
    },
    setPermissionPolicy(mode){
      const next=['tiered','steward_delegated'].includes(mode)?mode:'strict';
      this.setSetting('permission_policy',next);
      return next;
    },
    activateTieredPermissions(){
      if(this.permissionPolicy()==='tiered')return;
      db.exec('BEGIN');
      try{
        db.prepare('UPDATE agents SET tool_enabled=1,allowed_tools=NULL WHERE archived=0').run();
        db.prepare("UPDATE agents SET permission='full',approval_mode='auto' WHERE id='steward'").run();
        db.prepare("UPDATE steward_lv3_requests SET status='revoked',review_note='已切换为按次审核',updated_at=? WHERE status='pending'").run(new Date().toISOString());
        this.setPermissionPolicy('tiered');
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    hasStewardLv3Grant(botId,toolName){
      if(!botId||!toolName)return false;
      return Boolean(db.prepare("SELECT 1 FROM steward_lv3_grants WHERE bot_id=? AND (tool_name=? OR tool_name='*') LIMIT 1").get(String(botId),String(toolName)));
    },
    grantStewardLv3(botId,toolName,{grantedBy='steward',reason=''}={}){
      const now=new Date().toISOString();
      db.prepare(`INSERT INTO steward_lv3_grants(bot_id,tool_name,granted_by,reason,updated_at)
        VALUES(?,?,?,?,?)
        ON CONFLICT(bot_id,tool_name) DO UPDATE SET granted_by=excluded.granted_by,reason=excluded.reason,updated_at=excluded.updated_at`)
        .run(String(botId),String(toolName),String(grantedBy||'steward'),String(reason||'').slice(0,300),now);
      if(toolName==='*'){
        db.prepare("UPDATE steward_lv3_requests SET status='approved',reviewed_by=?,review_note=?,updated_at=? WHERE bot_id=? AND status='pending'")
          .run(String(grantedBy||'steward'),String(reason||'大总管已开放全部 LV3 权限').slice(0,300),now,String(botId));
      }else{
        db.prepare("UPDATE steward_lv3_requests SET status='approved',reviewed_by=?,review_note=?,updated_at=? WHERE bot_id=? AND tool_name=? AND status='pending'")
          .run(String(grantedBy||'steward'),String(reason||'大总管已审核开放').slice(0,300),now,String(botId),String(toolName));
      }
      return db.prepare('SELECT * FROM steward_lv3_grants WHERE bot_id=? AND tool_name=?').get(String(botId),String(toolName));
    },
    revokeStewardLv3(botId,toolName,{reviewedBy='steward',reason=''}={}){
      const now=new Date().toISOString();
      if(toolName==='*'){
        db.prepare('DELETE FROM steward_lv3_grants WHERE bot_id=?').run(String(botId));
        db.prepare("UPDATE steward_lv3_requests SET status='revoked',reviewed_by=?,review_note=?,updated_at=? WHERE bot_id=? AND status='pending'")
          .run(String(reviewedBy||'steward'),String(reason||'大总管已收回 LV3 权限').slice(0,300),now,String(botId));
      }else{
        db.prepare('DELETE FROM steward_lv3_grants WHERE bot_id=? AND tool_name=?').run(String(botId),String(toolName));
        db.prepare("UPDATE steward_lv3_requests SET status='revoked',reviewed_by=?,review_note=?,updated_at=? WHERE bot_id=? AND tool_name=? AND status='pending'")
          .run(String(reviewedBy||'steward'),String(reason||'大总管未批准此 LV3 权限').slice(0,300),now,String(botId),String(toolName));
      }
      return {revoked:true,bot_id:String(botId),tool_name:String(toolName)};
    },
    listStewardLv3Grants(botId=null){
      if(botId)return db.prepare('SELECT * FROM steward_lv3_grants WHERE bot_id=? ORDER BY updated_at DESC').all(String(botId));
      return db.prepare('SELECT * FROM steward_lv3_grants ORDER BY updated_at DESC').all();
    },
    recordStewardLv3Request({botId,botName,toolName,target,purpose=''}){
      const now=new Date().toISOString();
      const existing=db.prepare("SELECT * FROM steward_lv3_requests WHERE bot_id=? AND tool_name=? AND status='pending' ORDER BY id DESC LIMIT 1")
        .get(String(botId),String(toolName));
      if(existing){
        return db.prepare('UPDATE steward_lv3_requests SET target=?,purpose=?,updated_at=? WHERE id=? RETURNING *')
          .get(String(target||'').slice(0,400),String(purpose||'').slice(0,300),now,existing.id);
      }
      return db.prepare(`INSERT INTO steward_lv3_requests(bot_id,bot_name,tool_name,target,purpose,status,created_at,updated_at)
        VALUES(?,?,?,?,?,'pending',?,?) RETURNING *`)
        .get(String(botId),String(botName||botId),String(toolName),String(target||'').slice(0,400),String(purpose||'').slice(0,300),now,now);
    },
    listStewardLv3Requests({botId=null,status='pending',limit=30}={}){
      const max=Math.max(1,Math.min(100,Number(limit)||30));
      if(botId&&status)return db.prepare('SELECT * FROM steward_lv3_requests WHERE bot_id=? AND status=? ORDER BY id DESC LIMIT ?').all(String(botId),String(status),max);
      if(botId)return db.prepare('SELECT * FROM steward_lv3_requests WHERE bot_id=? ORDER BY id DESC LIMIT ?').all(String(botId),max);
      if(status)return db.prepare('SELECT * FROM steward_lv3_requests WHERE status=? ORDER BY id DESC LIMIT ?').all(String(status),max);
      return db.prepare('SELECT * FROM steward_lv3_requests ORDER BY id DESC LIMIT ?').all(max);
    },
    listSections(projectId){
      this.project(projectId);
      return db.prepare('SELECT name FROM project_sections WHERE project=? ORDER BY rowid').all(projectId).map(r=>r.name);
    },
    getThreadContextState(threadId){
      const row=db.prepare('SELECT * FROM thread_context_state WHERE thread_id=?').get(threadId);
      const defaultWin=Math.max(5,Math.min(200,Number(this.setting('default_context_window','30'))||30));
      if(row)return row;
      return {
        thread_id:Number(threadId),
        summary:'',
        summarized_until_id:0,
        context_reset_after_id:0,
        auto_compact:0,
        summary_origin:'',
        window_size:defaultWin,
        updated_at:''
      };
    },
    updateThreadContextSummary(threadId,summary,summarizedUntilId,previous=null){
      this.thread(threadId);
      const now=new Date().toISOString();
      const existing=this.getThreadContextState(threadId);
      if(previous&&(!existing.auto_compact||existing.updated_at!==previous.updated_at||
        existing.summarized_until_id!==previous.summarized_until_id||existing.context_reset_after_id!==previous.context_reset_after_id))return null;
      return db.prepare(`INSERT INTO thread_context_state(thread_id,summary,summarized_until_id,context_reset_after_id,window_size,updated_at,summary_origin)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET summary=excluded.summary,summarized_until_id=excluded.summarized_until_id,
        updated_at=excluded.updated_at,summary_origin=excluded.summary_origin RETURNING *`)
        .get(threadId,String(summary||''),Number(summarizedUntilId)||0,existing.context_reset_after_id||0,existing.window_size||30,now,
          previous?'rolling':'');
    },
    setThreadAutoCompact(threadId,enabled){
      this.thread(threadId);
      const existing=this.getThreadContextState(threadId);
      if(Boolean(existing.auto_compact)===enabled)return existing;
      return db.prepare(`INSERT INTO thread_context_state(thread_id,window_size,updated_at,auto_compact) VALUES(?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET auto_compact=excluded.auto_compact,updated_at=excluded.updated_at RETURNING *`)
        .get(threadId,existing.window_size,new Date().toISOString(),Number(enabled));
    },
    setThreadContextWindow(threadId,windowSize){
      this.thread(threadId);
      const size=Math.max(5,Math.min(200,Math.floor(Number(windowSize)||30)));
      const now=new Date().toISOString();
      const existing=this.getThreadContextState(threadId);
      return db.prepare(`INSERT INTO thread_context_state(thread_id,summary,summarized_until_id,context_reset_after_id,window_size,updated_at)
        VALUES(?,?,?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET window_size=excluded.window_size,updated_at=excluded.updated_at RETURNING *`)
        .get(threadId,existing.summary||'',existing.summarized_until_id||0,existing.context_reset_after_id||0,size,now);
    },
    clearThreadContext(threadId){
      this.thread(threadId);
      const maxId=db.prepare('SELECT COALESCE(MAX(id),0) AS max_id FROM messages WHERE thread=?').get(threadId)?.max_id||0;
      const now=new Date().toISOString();
      const existing=this.getThreadContextState(threadId);
      return db.prepare(`INSERT INTO thread_context_state(thread_id,summary,summarized_until_id,context_reset_after_id,window_size,updated_at)
        VALUES(?,'',?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET summary='',summary_origin='',summarized_until_id=excluded.summarized_until_id,
        context_reset_after_id=excluded.context_reset_after_id,updated_at=excluded.updated_at RETURNING *`)
        .get(threadId,maxId,maxId,existing.window_size||30,now);
    },
    threadMessagesAfter(threadId,afterId=0){
      return db.prepare('SELECT * FROM messages WHERE thread=? AND id>? ORDER BY id ASC').all(threadId,Number(afterId)||0);
    },
    contextMessages(threadId,{after=0,before=Number.MAX_SAFE_INTEGER,limit=30,terms=[],sender=null,oldestFirst=false}={}){
      const search=terms.slice(0,12);
      const matches=search.length?' AND ('+search.map(()=>'instr(lower(content),?)>0').join(' OR ')+')':'';
      const rows=db.prepare("SELECT * FROM messages WHERE thread=? AND id>? AND id<? AND coalesce(status,'done')='done'"+
        " AND sender<>'system' AND approval_tool IS NULL AND length(trim(content))>0"+
        (sender?' AND sender=?':'')+matches+
        (oldestFirst?" ORDER BY id ASC LIMIT ?":" ORDER BY id DESC LIMIT ?"))
        .all(threadId,after,before,...(sender?[sender]:[]),...search,limit);
      return oldestFirst?rows:rows.reverse();
    },
    peerPreferences(peerId){
      return db.prepare('SELECT * FROM peer_profiles WHERE peer_id=?').get(peerId)||
        {peer_id:peerId,preferences:'',version:0,source_thread:null,updated_at:null};
    },
    savePeerPreferences(peerId,{preferences,version,sourceThread}){
      if(typeof preferences!=='string'||preferences.length>2400||preferences.includes('\0'))throw Error('偏好须为 2400 字以内的文本。');
      if(containsScreenshotOrImageData(preferences))throw Error('请使用文字保存偏好。');
      if(!Number.isSafeInteger(version)||version<0)throw Error('偏好版本无效，请刷新后保存。');
      const text=redactText(preferences.trim()),updated=new Date().toISOString();
      const saved=version===0?
        db.prepare('INSERT INTO peer_profiles VALUES(?,?,1,?,?) ON CONFLICT(peer_id) DO NOTHING RETURNING *')
          .get(peerId,text,sourceThread,updated):
        db.prepare('UPDATE peer_profiles SET preferences=?,version=version+1,source_thread=?,updated_at=? WHERE peer_id=? AND version=? RETURNING *')
          .get(text,sourceThread,updated,peerId,version);
      if(!saved)throw Error('偏好已有新版本，请重新打开后保存。');
      return saved;
    },
    botAssignedProjects(agentId){
      const rows=db.prepare('SELECT project_id FROM project_assignments WHERE agent_id=?').all(agentId).map(r=>r.project_id);
      const bot=db.prepare('SELECT project,unassigned FROM agents WHERE id=?').get(agentId);
      if(bot&&!bot.unassigned&&bot.project&&!rows.includes(bot.project))rows.push(bot.project);
      return rows;
    },
    listJoinedGroupThreads(agentId,allowedProjectIds=[]){
      const pids=[...new Set((allowedProjectIds||[]).map(Number).filter(n=>Number.isSafeInteger(n)&&n>0))];
      if(!pids.length)return [];
      const placeholders=pids.map(()=>'?').join(',');
      const rows=db.prepare(`
        SELECT t.id,t.project,t.name,t.rules,t.membership_enforced,
               COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.thread=t.id),0) AS last_msg_id
        FROM threads t
        JOIN projects p ON p.id=t.project
        WHERE t.direct_agent IS NULL AND t.archived=0 AND p.archived=0 AND t.project IN (${placeholders})
        ORDER BY last_msg_id DESC,t.id DESC
      `).all(...pids);
      const joined=[];
      for(const row of rows){
        if(row.membership_enforced&&agentId!=='steward'&&!this.isGroupMember(row.id,agentId))continue;
        joined.push(row);
        if(joined.length>=6)break;
      }
      return joined;
    },
    findBotDirectThreads(agentId,allowedProjectIds=[]){
      const pids=[...new Set((allowedProjectIds||[]).map(Number).filter(n=>Number.isSafeInteger(n)&&n>0))];
      if(!agentId||!pids.length)return [];
      const placeholders=pids.map(()=>'?').join(',');
      return db.prepare(`
        SELECT t.id,t.project,t.name,
               COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.thread=t.id),0) AS last_msg_id
        FROM threads t
        JOIN projects p ON p.id=t.project
        WHERE t.direct_agent=? AND p.archived=0 AND t.project IN (${placeholders})
        ORDER BY last_msg_id DESC,t.id DESC
        LIMIT 2
      `).all(agentId,...pids);
    },
    getBotFallbackModels(agentId){
      const row=db.prepare('SELECT fallback_models FROM agents WHERE id=?').get(agentId);
      if(!row)throw Error('找不到该 Bot。');
      try{const parsed=JSON.parse(row.fallback_models||'[]');return Array.isArray(parsed)?parsed:[];}catch{return [];}
    },
    setBotFallbackModels(agentId,list){
      const bot=db.prepare('SELECT id FROM agents WHERE id=?').get(agentId);
      if(!bot)throw Error('找不到该 Bot。');
      if(!Array.isArray(list))throw Error('备用模型顺位必须是数组。');
      const cleaned=[];
      for(const item of list.slice(0,12)){
        if(!item||typeof item!=='object')continue;
        const backend=String(item.backend||'').trim();
        const model=String(item.model||'預設模型').trim()||'預設模型';
        const effort=String(item.effort||'預設').trim()||'預設';
        if(!backend)continue;
        const prov=provider(backend.startsWith('provider:')?backend.slice(9):backend);
        if(!Object.hasOwn(modelCatalog,backend)&&!prov)throw Error('找不到备用后端：'+backend);
        if(isExtraPaidBackend(backend,prov)||item.extra_paid===true){
          throw Error(`安全策略禁止将可能额外付费的模型（${backend}/${model}）设为自动备用模型。`);
        }
        if(!cleaned.some(x=>x.backend===backend&&x.model===model)){
          cleaned.push({backend,model,effort,extra_paid:false});
        }
      }
      db.prepare('UPDATE agents SET fallback_models=? WHERE id=?').run(JSON.stringify(cleaned),agentId);
      return cleaned;
    },
    setBotContextWindow(agentId,limit){
      const bot=db.prepare('SELECT id FROM agents WHERE id=?').get(agentId);
      if(!bot)throw Error('找不到该 Bot。');
      const value=Math.max(0,Math.floor(Number(limit)||0));
      db.prepare('UPDATE agents SET context_window_override=? WHERE id=?').run(value,agentId);
      return value;
    },
    systemNotice(thread,content){
      return insert.get(thread.project,thread.id,'system',String(content||''),new Date().toISOString(),'done',null,null,null,null,'system-notice');
    },
    resetMessageForRetry(messageId,backend,model,effort,runMode){
      return db.prepare("UPDATE messages SET content='',status='running',error='',run_backend=?,run_model=?,run_effort=?,run_mode=? WHERE id=? RETURNING *")
        .get(backend,model,effort,runMode,messageId);
    },
    addMemory(agent,title,body){
      if(containsScreenshotOrImageData(body)||containsScreenshotOrImageData(title)){
        throw Error('安全策略禁止将截图或图片数据写入记忆文件。');
      }
      db.prepare('INSERT INTO bot_memories(agent,title,body) VALUES(?,?,?)').run(agent,redactText(title),redactText(body));
    },
    removeMemory(agent,id){db.prepare('DELETE FROM bot_memories WHERE agent=? AND id=?').run(agent,id);},
    addSkill(agent,title,body){db.prepare('INSERT INTO skills(agent,title,body) VALUES(?,?,?)').run(agent,title,body);},
    removeSkill(agent,id){db.prepare('DELETE FROM skills WHERE agent=? AND id=?').run(agent,id);},
    commandReply(thread,agent,content,answer,{started,scope=thread.project,requestId,quote,attachments=[]}={}){
      db.exec('BEGIN');
      try{
        const time=new Date().toISOString();
        const messages=[insert.get(thread.project,thread.id,'user',content,time,'done',null,null,null,null,'simulation'),
          insert.get(thread.project,thread.id,agent.id,answer,time,'done',null,null,null,null,'simulation')];
        if(requestId)files.markMediaRequest(thread.id,requestId,messages[0].id);
        if(quote){
          const {id,sender,name,preview}=quote;
          db.prepare('UPDATE messages SET reply_to_id=? WHERE id=?').run(id,messages[0].id);
          messages[0].quote={id,sender,name,preview};
        }
        if(attachments.length)messages[1].attachments=files.associate(thread.id,messages[1].id,attachments);
        if(Number.isFinite(started)){
          const id=messages[1].id,ended=Date.now();
          tasks.startTiming(id,scope,started);
          tasks.endTiming(id,{firstOutput:ended,ended,toolMs:0,toolCalls:0});
        }
        db.exec('COMMIT');return messages;
      }catch(e){db.exec('ROLLBACK');throw e;}
    },
    routineReply(thread,agent,content){
      return insert.get(thread.project,thread.id,agent,content,new Date().toISOString(),'done',null,null,null,null,'simulation');
    },
    moveAgent(project,name,section){
      db.exec('SAVEPOINT move_workbench_agent');
      try{
        const updated=db.prepare('UPDATE agents SET section=? WHERE project=? AND name=? AND id<>?').run(section,project,name,'steward').changes;
        if(updated&&section)db.prepare('INSERT OR IGNORE INTO project_sections VALUES(?,?)').run(project,section);
        db.exec('RELEASE move_workbench_agent');
        return updated;
      }catch(error){db.exec('ROLLBACK TO move_workbench_agent; RELEASE move_workbench_agent');throw error;}
    },
    removeAgent(project,id){
      if(id==='steward')throw Error('大总管是工作台的管理入口。');
      db.exec('BEGIN');
      try{
        const saved=db.prepare('INSERT INTO former_agents(id,name,color,folder,project) SELECT id,name,color,folder,project FROM agents WHERE id=? AND project=?').run(id,project);
        if(!saved.changes)throw Error('找不到这位成员。');
        db.prepare('DELETE FROM agents WHERE id=?').run(id);db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
    },
    history:thread=>files.hydrate(thread,db.prepare(`SELECT m.*,origin.sender AS related_sender,
      CASE WHEN quoted.id IS NOT NULL THEN json_object('id',quoted.id,'sender',quoted.sender,'name',
        COALESCE(author.name,formerAuthor.name,'Bot'),'preview',substr(quoted.content,1,180)) END AS quote_json,
      CASE WHEN timing.message IS NOT NULL THEN json_object('started',timing.started,'first_output',timing.first_output,
        'ended',timing.ended,'tool_ms',timing.tool_ms,'tool_calls',timing.tool_calls,'recovered',timing.recovered) END AS timing_json
      FROM messages m LEFT JOIN task_timing timing ON timing.message=m.id
      LEFT JOIN messages origin ON m.related_thread IS NOT NULL AND origin.id=m.turn_id AND origin.thread=m.thread
      LEFT JOIN messages quoted ON quoted.id=m.reply_to_id AND quoted.thread=m.thread
      LEFT JOIN agents author ON author.id=quoted.sender LEFT JOIN former_agents formerAuthor ON formerAuthor.id=quoted.sender
      WHERE m.thread=? ORDER BY m.id`).all(thread)
      .map(({timing_json,quote_json,...message})=>({...message,
        ...(timing_json?{timing:JSON.parse(timing_json)}:{}),...(quote_json?{quote:JSON.parse(quote_json)}:{})}))),
    chatTimeline(thread){
      const messages=this.history(thread.id);
      if(!thread.direct_agent||thread.bot_peer_a)return messages;
      const links=db.prepare(`SELECT m.id,m.sender,m.content,m.time,m.status,m.run_mode,m.related_thread,origin.sender AS related_sender
        FROM threads t JOIN messages m ON m.related_thread=t.id
        LEFT JOIN messages origin ON origin.id=m.turn_id AND origin.thread=m.thread
        WHERE (t.bot_peer_a=? OR t.bot_peer_b=?) AND m.thread<>?`)
        .all(thread.direct_agent,thread.direct_agent,thread.id);
      return messages.concat(links.map(link=>({...link,thread:thread.id}))).sort((a,b)=>a.id-b.id);
    },
    message:(thread,id)=>db.prepare('SELECT * FROM messages WHERE thread=? AND id=?').get(thread,id),
    replyQuote(thread,id){
      return db.prepare(`SELECT m.id,m.sender,COALESCE(a.name,f.name,'Bot') AS name,
        substr(m.content,1,180) AS preview,substr(m.content,1,12000) AS context
        FROM messages m LEFT JOIN agents a ON a.id=m.sender LEFT JOIN former_agents f ON f.id=m.sender
        WHERE m.thread=? AND m.id=? AND m.sender NOT IN ('user','system') AND m.status IN ('done','failed','interrupted')
          AND m.approval_target IS NULL AND m.approval_tool IS NULL AND m.content<>''`).get(thread,id);
    },
    completedToolActions:(thread,turn)=>db.prepare(`SELECT approval_tool AS tool,approval_target AS target,approval_result AS result
      FROM messages WHERE thread=? AND turn_id=? AND approval_state='approved' AND approval_tool IS NOT NULL ORDER BY id LIMIT 30`).all(thread,turn),
    lastReply:thread=>db.prepare("SELECT content FROM messages WHERE thread=? AND status='done' AND run_model IS NOT NULL AND content<>'' AND approval_target IS NULL ORDER BY id DESC LIMIT 1").get(thread),
    teamTurn(thread,content){
      return insert.get(thread.project,thread.id,'user',content,new Date().toISOString(),'done',null,null,null,null,'workbench');
    },
    teamMessage(thread,sender,content,turn,agent){
      return insert.get(thread.project,thread.id,sender,content,new Date().toISOString(),agent?'running':'done',
        agent?.backend??null,agent?.model??null,agent?.effort??null,turn,agent?.runMode??'workbench');
    },
    goalMessage(thread,content,turn,goal){
      const message=this.teamMessage(thread,'steward',content,turn);
      return db.prepare('UPDATE messages SET goal_run=? WHERE id=? RETURNING *').get(goal,message.id);
    },
    previous(thread,agent){
      const after=this.getThreadContextState(thread).context_reset_after_id;
      return db.prepare("SELECT u.content FROM messages m JOIN messages u ON u.id=m.turn_id AND u.thread=m.thread WHERE m.thread=? AND m.sender=? AND m.status='done' AND m.run_model IS NOT NULL AND m.id>? AND u.id>? ORDER BY m.id DESC LIMIT 1")
        .get(thread,agent,after,after)?.content;
    },
    liveContext(thread,agent,mode='codex-cli',backend='codex'){
      return db.prepare(`SELECT substr(u.content,1,1800) AS user,substr(m.content,1,1800) AS assistant
        FROM messages m JOIN messages u ON u.id=m.turn_id AND u.thread=m.thread
        WHERE m.thread=? AND m.sender=? AND m.status='done' AND m.run_mode=? AND m.run_backend=?
        ORDER BY m.id DESC LIMIT 4`).all(thread,agent,mode,backend).reverse();
    },
    decide(thread,id,decision){
      if(!['approved','rejected'].includes(decision))throw Error('无效的决定。');
      const result=db.prepare("UPDATE messages SET approval_state=? WHERE id=? AND thread=? AND approval_state='pending' AND approval_tool IS NULL RETURNING *").get(decision,id,thread);
      if(!result)throw Error('这项请求已处理或不在当前对话。');
      return result;
    },
    requestToolApproval(thread,agent,tool,target,auto=false,turn=null,googleChoices=null){
      return db.prepare(`INSERT INTO messages(project,thread,sender,content,time,status,run_mode,approval_tool,approval_target,approval_state,approval_auto,turn_id,approval_google_choices)
        VALUES(?,?,?,'',?,'done','local-tool',?,?,'pending',?,?,?) RETURNING *`)
        .get(thread.project,thread.id,agent.id,new Date().toISOString(),tool,target,Number(auto),turn,googleChoices&&JSON.stringify(googleChoices));
    },
    settleToolApproval(id,state,result,artifact=null){
      return db.prepare("UPDATE messages SET approval_state=?,approval_result=?,approval_artifact=? WHERE id=? AND approval_state='pending' AND approval_tool IS NOT NULL RETURNING *")
        .get(state,result,artifact,id);
    },
    hasToolArtifact(thread,artifact){
      return !!db.prepare("SELECT 1 FROM messages WHERE thread=? AND approval_artifact=? AND approval_state='approved'").get(thread,artifact);
    },
    hasQueuedChatReply:(thread,agent)=>Boolean(queuedForBot.get(thread,agent)),
    queuedChatReplies:()=>pendingReplies.all(),
    transitionQueuedChatReply(id,status,error=''){
      db.exec('SAVEPOINT transition_queued_reply');
      try{
        const reply=transitionReply.get(status,error,id);
        db.prepare('DELETE FROM queued_chat_replies WHERE message=?').run(id);
        db.exec('RELEASE transition_queued_reply');
        return reply;
      }catch(error){db.exec('ROLLBACK TO transition_queued_reply; RELEASE transition_queued_reply');throw error;}
    },
    startTurn(thread,content, targets, approvalTarget=null,attachmentIds=[],mediaRequestId=null,queue=null,quote=null,managedRequest=null) {
      db.exec('SAVEPOINT start_chat_turn');
      try {
        const time=new Date().toISOString();
        const user=insert.get(thread.project,thread.id,'user',content,time,'done',null,null,null,null,'simulation');
        if(quote){
          db.prepare('UPDATE messages SET reply_to_id=? WHERE id=?').run(quote.id,user.id);
          const {id,sender,name,preview}=quote;
          user.quote={id,sender,name,preview};
        }
        files.markMediaRequest(thread.id,mediaRequestId,user.id);
        const attachments=files.associate(thread.id,user.id,attachmentIds);
        if(attachments.length)user.attachments=attachments;
        const messages=[user,...targets.map(a=>insert.get(thread.project,thread.id,a.id,'',time,
          !approvalTarget&&queue?.agents.has(a.id)?'queued':'running',a.backend,a.model,a.effort,user.id,
          approvalTarget?'simulation':a.runMode||'simulation'))];
        if(queue){
          const persist=db.prepare('INSERT INTO queued_chat_replies VALUES(?,?,?,?)');
          const context=JSON.stringify(queue.context);
          for(const message of messages)if(message.status==='queued')persist.run(message.id,queue.task,queue.scope,context);
        }
        if(approvalTarget){
          const request=db.prepare("UPDATE messages SET status='done',approval_target=?,approval_state='pending' WHERE id=? RETURNING *");
          for(let i=1;i<messages.length;i++)messages[i]=request.get(approvalTarget,messages[i].id);
        }
        if(managedRequest&&!approvalTarget&&targets.length){
          const root=this.taskBoard.publishRequest({...managedRequest,thread:thread.id,sourceMessage:user.id,agents:targets,replies:messages.slice(1)});
          messages.managedRoot=root.id;
          files.linkRequestTask(thread.id,mediaRequestId,root.id);
          for(const message of messages.slice(1))if(message.status==='running')this.taskBoard.claimPublishedReply(message);
          messages.push(this.systemNotice(thread,'已建立持续托管主卡 #'+root.id+'，执行、交接、恢复与最终验收将保留在任务总台。'));
        }
        db.exec('RELEASE start_chat_turn');return messages;
      } catch(error){db.exec('ROLLBACK TO start_chat_turn; RELEASE start_chat_turn');throw error;}
    },
    append:(id,text)=>append.run(text,id),
    finish(id,error,endedAt=Date.now(),stopped=false){
      db.exec('SAVEPOINT finish_bot_reply');
      try{
        const ended=finish.get(stopped?'interrupted':error?'failed':'done',error||'',id);
        if(ended)recordWorkEnd.run(endedAt,stopped?null:id,ended.sender);
        db.exec('RELEASE finish_bot_reply');
      }catch(error){db.exec('ROLLBACK TO finish_bot_reply; RELEASE finish_bot_reply');throw error;}
    },
    close:()=>db.close()
  };
  store.taskBoard=createTaskBoard(store);
  return store;
}

