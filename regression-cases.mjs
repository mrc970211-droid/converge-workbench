import {createHash} from 'node:crypto';

function required(value,limit,label){
  if(typeof value!=='string'||!value.trim()||value.length>limit)throw Error('请检查'+label+'。');
  return value.trim();
}
function phrases(value){
  if(!Array.isArray(value)||value.length>12)throw Error('每组检查最多 12 条。');
  return [...new Set(value.map(item=>required(item,160,'检查条件')))];
}
export function checkOutput(output,expected,forbidden=[]){
  return [...expected.map(text=>({text,found:output.includes(text)})),
    ...forbidden.map(text=>({text,forbidden:true,found:!output.includes(text)}))];
}
export function caseStore(db){
  db.exec(`CREATE TABLE IF NOT EXISTS regression_cases(
    id INTEGER PRIMARY KEY,project INTEGER NOT NULL REFERENCES projects(id),thread INTEGER NOT NULL REFERENCES threads(id),
    skill TEXT NOT NULL,bot TEXT NOT NULL,payload TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,
    fingerprint TEXT,trial INTEGER REFERENCES skill_trials(id),problem TEXT);
    CREATE INDEX IF NOT EXISTS regression_project ON regression_cases(project,skill)`);
  const row=({payload,...rest})=>({...JSON.parse(payload),...rest});
  return {
    list(project,skill){
      return db.prepare('SELECT * FROM regression_cases WHERE project=? AND skill=? ORDER BY id DESC').all(project,skill).map(row);
    },
    add(project,thread,skill,bot,input){
      const title=required(input.title,120,'案例名称'),sample=required(input.sample,12000,'测试指令');
      const expected=phrases(input.expected||[]),forbidden=phrases(input.forbidden||[]);
      if(!expected.length&&!forbidden.length)throw Error('请至少填写一条可以验证的检查条件。');
      const fixtures=input.fixtures??{};
      if(!fixtures||typeof fixtures!=='object'||Array.isArray(fixtures)||Object.keys(fixtures).length>20||JSON.stringify(fixtures).length>24000)throw Error('样本数据格式或大小有误。');
      const connection=input.connection??null;
      if(connection!==null&&(!Number.isSafeInteger(connection)||connection<=0))throw Error('连接编号无效。');
      return db.prepare('INSERT INTO regression_cases(project,thread,skill,bot,payload) VALUES(?,?,?,?,?)')
        .run(project,thread,skill,bot,JSON.stringify({title,sample,expected,forbidden,fixtures,connection})).lastInsertRowid;
    },
    pending(){return db.prepare('SELECT * FROM regression_cases WHERE enabled=1 ORDER BY id').all().map(row);},
    control(project,skill,id,action){
      const updates={run:'enabled=1,fingerprint=NULL,problem=NULL',pause:'enabled=0',enable:'enabled=1'};
      if(!Object.hasOwn(updates,action))throw Error('未知案例操作。');
      if(!db.prepare('UPDATE regression_cases SET '+updates[action]+' WHERE id=? AND project=? AND skill=?').run(id,project,skill).changes)throw Error('找不到测试案例。');
    },
    remove(project,skill,id){
      return db.prepare('DELETE FROM regression_cases WHERE id=? AND project=? AND skill=?').run(id,project,skill).changes>0;
    },
    started(id,fingerprint,trial){db.prepare('UPDATE regression_cases SET fingerprint=?,trial=?,problem=NULL WHERE id=?').run(fingerprint,trial,id);},
    error(id,error){db.prepare('UPDATE regression_cases SET problem=? WHERE id=? AND problem IS NOT ?').run(error,id,error);},
    report(trial){const record=db.prepare('SELECT state,data FROM skill_trials WHERE id=?').get(trial);if(!record)return null;
      const {results}=JSON.parse(record.data);
      return {state:record.state,results:results.map(r=>({version:r.version,error:r.error,checks:r.checks}))};
    }
  };
}

export function regressionRunner({store,eligible,run,available}){
  // Cases are opt-in. Recheck the latest imported skill and the selected provider/connector configuration.
  return function tick(){
    if(!available())return;
    for(const item of store.cases.pending()){
      try{
        if(item.trial&&store.cases.report(item.trial)?.state==='running')continue;
        const agent=eligible(item.project).find(bot=>bot.id===item.bot);
        if(!agent)throw Error('执行 Bot 当前不可用。');
        const active=store.library.entry(item.skill);
        const versions=[active];
        const latest=Math.max(...active.versions.map(v=>v.version));
        if(latest!==active.version)versions.push(store.library.entry(item.skill,latest));
        const connection=item.connection?store.connection(item.connection):null;
        if(item.connection&&!connection)throw Error('关联的应用连接已移除。');
        const signature=[versions.map(v=>v.version),agent.backend,agent.model,agent.effort,agent.provider?.endpoint,agent.provider?.model,agent.provider?.keyEnv,
          agent.tool_enabled,connection&&[connection.id,connection.revision,connection.endpoint,connection.tools,connection.tool]];
        const fingerprint=createHash('sha256').update(JSON.stringify(signature)).digest('hex');
        if(fingerprint===item.fingerprint){
          if(item.problem)store.cases.error(item.id,null);
          continue;
        }
        const thread=store.thread(item.thread);
        const trial=store.tasks.createTrial(item.skill,item.project,agent.id,{caseId:item.id,sample:item.sample,
          expected:item.expected,forbidden:item.forbidden,fixtures:item.fixtures,baseline:active.version,candidate:latest,results:[],model:agent.model});
        store.cases.started(item.id,fingerprint,trial.id);
        run(trial,thread,agent,versions,item.fixtures);
        break;
      }catch(error){store.cases.error(item.id,error.message);}
    }
  };
}
