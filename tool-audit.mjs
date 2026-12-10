import {redactValue} from './tool-security.mjs';

export function redactSecrets(value,depth=0){
  return redactValue(value,[],depth);
}

export function createToolAudit(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_audit_logs(
      id INTEGER PRIMARY KEY,
      time TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      project_id INTEGER,
      thread_id INTEGER,
      message_id INTEGER,
      backend TEXT,
      model TEXT,
      tool_name TEXT NOT NULL,
      permission_level INTEGER NOT NULL,
      args_json TEXT NOT NULL,
      status TEXT NOT NULL,
      result_summary TEXT NOT NULL,
      draft_id INTEGER,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS tool_audit_time ON tool_audit_logs(timestamp DESC,id DESC);
    CREATE INDEX IF NOT EXISTS tool_audit_actor ON tool_audit_logs(actor_id,id DESC);
    CREATE INDEX IF NOT EXISTS tool_audit_message_time ON tool_audit_logs(message_id,timestamp);

    CREATE TABLE IF NOT EXISTS tool_drafts(
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      project_id INTEGER NOT NULL,
      thread_id INTEGER,
      approval_message_id INTEGER,
      tool_name TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      applied_result TEXT
    );
    CREATE INDEX IF NOT EXISTS tool_drafts_status ON tool_drafts(status,id DESC);

    CREATE TABLE IF NOT EXISTS user_notifications(
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      project_id INTEGER,
      thread_id INTEGER,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'delivered'
    );

    CREATE TABLE IF NOT EXISTS tool_selftest_runs(
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      project_id INTEGER NOT NULL,
      backend TEXT NOT NULL,
      model TEXT NOT NULL,
      trigger TEXT NOT NULL,
      total INTEGER NOT NULL,
      passed INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      results_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tool_selftest_agent ON tool_selftest_runs(agent_id,id DESC);
  `);

  const insertLog=db.prepare(`
    INSERT INTO tool_audit_logs(
      time,timestamp,actor_id,actor_name,project_id,thread_id,message_id,backend,model,
      tool_name,permission_level,args_json,status,result_summary,draft_id,duration_ms
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id
  `);

  return {
    log({actorId,actorName,projectId=null,threadId=null,messageId=null,backend=null,model=null,toolName,permissionLevel=1,args={},status='ok',resultSummary='',draftId=null,durationMs=0}){
      const now=Date.now();
      const safeArgs=JSON.stringify(redactSecrets(args));
      const safeSummary=String(redactSecrets(String(resultSummary||''))).slice(0,1500);
      return insertLog.get(
        new Date(now).toISOString(),now,String(actorId||'unknown'),String(actorName||actorId||'unknown'),
        projectId,threadId,messageId,backend,model,
        String(toolName),Number(permissionLevel)||1,safeArgs,String(status),safeSummary,
        draftId,Math.max(0,Math.round(Number(durationMs)||0))
      ).id;
    },
    queryLogs({actorId,toolName,status,limit=30}={}){
      const clauses=[],params=[];
      if(actorId){clauses.push('actor_id=?');params.push(actorId);}
      if(toolName){clauses.push('tool_name=?');params.push(toolName);}
      if(status){clauses.push('status=?');params.push(status);}
      const cap=Math.max(1,Math.min(100,Number(limit)||30));
      const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
      return db.prepare(`SELECT id,time,timestamp,actor_id,actor_name,project_id,thread_id,message_id,backend,model,tool_name,permission_level,args_json,status,result_summary,draft_id,duration_ms FROM tool_audit_logs ${where} ORDER BY id DESC LIMIT ?`)
        .all(...params,cap)
        .map(row=>({...row,args:JSON.parse(row.args_json)}));
    },
    createDraft({actorId,projectId,threadId=null,approvalMessageId=null,toolName,summary,payload}){
      const now=new Date().toISOString();
      return db.prepare(`
        INSERT INTO tool_drafts(created_at,updated_at,actor_id,project_id,thread_id,approval_message_id,tool_name,summary,payload_json,status)
        VALUES(?,?,?,?,?,?,?,?,?,'pending') RETURNING *
      `).get(now,now,actorId,projectId,threadId,approvalMessageId,toolName,summary,JSON.stringify(redactSecrets(payload)));
    },
    linkDraftApproval(draftId,approvalMessageId){
      db.prepare('UPDATE tool_drafts SET approval_message_id=?,updated_at=? WHERE id=?').run(approvalMessageId,new Date().toISOString(),draftId);
    },
    getDraft(id){
      const row=db.prepare('SELECT * FROM tool_drafts WHERE id=?').get(id);
      return row?{...row,payload:JSON.parse(row.payload_json)}:null;
    },
    settleDraft(id,status,appliedResult=null){
      return db.prepare('UPDATE tool_drafts SET status=?,applied_result=?,updated_at=? WHERE id=? RETURNING *')
        .get(status,appliedResult==null?null:JSON.stringify(redactSecrets(appliedResult)),new Date().toISOString(),id);
    },
    listDrafts({status,actorId=null,limit=30}={}){
      const cap=Math.max(1,Math.min(100,Number(limit)||30));
      const rows=db.prepare(`SELECT * FROM tool_drafts WHERE (? IS NULL OR status=?) AND (? IS NULL OR actor_id=?)
        ORDER BY id DESC LIMIT ?`).all(status??null,status??null,actorId,actorId,cap);
      return rows.map(row=>({...row,payload:JSON.parse(row.payload_json)}));
    },
    recordNotification({actorId,projectId=null,threadId=null,title,message,priority='normal'}){
      return db.prepare(`
        INSERT INTO user_notifications(created_at,actor_id,project_id,thread_id,title,message,priority,status)
        VALUES(?,?,?,?,?,?,?,'delivered') RETURNING *
      `).get(new Date().toISOString(),actorId,projectId,threadId,title,message,priority);
    },
    listNotifications(limit=30){
      return db.prepare('SELECT * FROM user_notifications ORDER BY id DESC LIMIT ?').all(Math.max(1,Math.min(100,Number(limit)||30)));
    },
    saveSelfTest({agentId,projectId,backend,model,trigger,results}){
      const passed=results.filter(item=>item.passed).length;
      const failed=results.length-passed;
      const row=db.prepare(`
        INSERT INTO tool_selftest_runs(created_at,agent_id,project_id,backend,model,trigger,total,passed,failed,results_json)
        VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING *
      `).get(new Date().toISOString(),agentId,projectId,backend,model,trigger,results.length,passed,failed,JSON.stringify(results));
      return {...row,results};
    },
    latestSelfTest(agentId){
      const row=db.prepare('SELECT * FROM tool_selftest_runs WHERE agent_id=? ORDER BY id DESC LIMIT 1').get(agentId);
      return row?{...row,results:JSON.parse(row.results_json)}:null;
    },
    listSelfTests(agentId,limit=10){
      return db.prepare('SELECT * FROM tool_selftest_runs WHERE agent_id=? ORDER BY id DESC LIMIT ?')
        .all(agentId,Math.max(1,Math.min(50,Number(limit)||10)))
        .map(row=>({...row,results:JSON.parse(row.results_json)}));
    }
  };
}
