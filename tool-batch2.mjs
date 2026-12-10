import {existsSync,mkdirSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {hasFullAccess} from './execution-policy.mjs';
import path from 'node:path';
import {importSkill} from './skill-library.mjs';
import {BATCH2_TOOL_MAP,LEVEL4_FORBIDDEN_CAPABILITIES,UNIFIED_TOOL_MAP} from './tool-registry.mjs';
import {containsScreenshotOrImageData,redactText} from './tool-security.mjs';
import {discussionRecord,recallTerms,relevantMemory} from './memory-recall.mjs';

function cleanText(value,label,max=80,blank=false){
  if(typeof value!=='string')throw Error(label+'须为文字。');
  const trimmed=value.trim();
  if((!blank&&!trimmed)||trimmed.length>max||/[\u0000-\u001f\u007f]/u.test(trimmed)){
    throw Error(label+'格式无效，限 '+(blank?0:1)+' 至 '+max+' 字。');
  }
  return trimmed;
}

function cleanMultiline(value,label,max=32000,blank=false){
  if(typeof value!=='string')throw Error(label+'须为文字。');
  const trimmed=value.trim();
  if((!blank&&!trimmed)||trimmed.length>max||trimmed.includes('\0')){
    throw Error(label+'长度无效，限 '+(blank?0:1)+' 至 '+max+' 字。');
  }
  return trimmed;
}

function cleanMemoryKey(value){
  const key=cleanText(value,'记忆键名',80);
  if(key.toLowerCase()==='plan.md')return 'PLAN.md';
  if(!/^[a-zA-Z0-9_\u4e00-\u9fff.-]{1,80}$/u.test(key)||key.includes('..'))throw Error('记忆键名仅支持字母、数字、中文、点、下划线与连字号。');
  return key;
}

function parseAllowedTools(raw){
  if(!raw)return null;
  try{
    const parsed=JSON.parse(raw);
    return Array.isArray(parsed)?parsed:null;
  }catch{return null;}
}

function syncPlanMd(project,content){
  mkdirSync(project.folder,{recursive:true});
  const root=realpathSync(project.folder);
  const target=path.join(root,'PLAN.md');
  const temp=path.join(root,'.plan-'+randomUUID()+'.tmp');
  try{
    writeFileSync(temp,content,{encoding:'utf8',flag:'wx'});
    renameSync(temp,target);
  }finally{try{unlinkSync(temp);}catch{}}
  return target;
}

function readPlanMdFromDisk(project){
  try{
    const root=realpathSync(project.folder);
    const target=path.join(root,'PLAN.md');
    if(!existsSync(target))return null;
    if(path.dirname(realpathSync(target))!==root)return null;
    return readFileSync(target,'utf8').slice(0,32000);
  }catch{return null;}
}

export function createBatch2Handlers({store,allToolNames,getEffectiveToolNames,onChanged,taskBoardChanged,publishTaskReceipt}){
  function requireSteward(grant){
    if(!grant?.agent?.tool_enabled)throw Error('当前 Bot 未启用工具权限。');
  }

  function findBot(botId,projectId=null){
    if(typeof botId!=='string'||!/^[a-z0-9_-]{1,64}$/i.test(botId.trim()))throw Error('Bot ID 格式无效。');
    const bot=store.agentById(botId.trim(),projectId);
    if(!bot)throw Error('找不到指定的 Bot：'+botId);
    return bot;
  }

  function assertGroupReadAccess(grant,groupId){
    const thread=store.thread(groupId);
    if(thread.direct_agent)throw Error('目标 #' + groupId + ' 不是群聊。');
    if(!hasFullAccess()&&grant.agent.id!=='steward'&&!store.isGroupMember(thread.id,grant.agent.id)){
      throw Error('权限拒绝：该 Bot 未加入群聊 #'+thread.id+'，无法读取聊天记录。');
    }
    return thread;
  }

  function assertProjectMemoryAccess(grant,projectId){
    const project=store.project(projectId);
    if(!hasFullAccess()&&grant.agent.id!=='steward'&&!store.isProjectAssigned(project.id,grant.agent.id)){
      throw Error('权限拒绝：该 Bot 未被指派到项目 #'+project.id+'，无法访问该项目记忆。');
    }
    return project;
  }

  async function runLevel1(toolName,args,grant){
    const spec=BATCH2_TOOL_MAP.get(toolName);
    if(spec?.stewardOnly)requireSteward(grant);

    if(toolName==='remove_bot_from_group'){
      const bot=findBot(args.bot_id);
      if(bot.id==='steward')throw Error('不能将大总管移出群聊。');
      const result=store.removeGroupMember(args.group_id,bot.id);
      onChanged?.();
      return {group_id:args.group_id,bot_id:bot.id,removed:result.removed,member_count:result.members.length};
    }

    if(toolName==='mute_bot'){
      const bot=findBot(args.bot_id);
      if(bot.id==='steward')throw Error('不能将大总管静音。');
      const muted=args.muted!==false;
      const row=store.setGroupMuted(args.group_id,bot.id,muted);
      onChanged?.();
      return {group_id:args.group_id,bot_id:bot.id,muted:Boolean(row.muted)};
    }

    if(toolName==='search_chat'){
      const limit=Math.max(1,Math.min(100,args.limit??30));
      const term=String(args.query||'').trim().toLowerCase();
      let threadIds;
      if(args.group_id!=null){
        assertGroupReadAccess(grant,args.group_id);
        threadIds=[args.group_id];
      }else if(grant.agent.id==='steward'){
        threadIds=store.catalog().threads.map(t=>t.id);
      }else if(hasFullAccess()){
        threadIds=store.catalog().threads.filter(t=>!t.direct_agent).map(t=>t.id);
      }else{
        threadIds=store.botGroupIds(grant.agent.id);
      }
      const matches=[];
      for(const tid of threadIds){
        const messages=store.history(tid);
        for(let i=messages.length-1;i>=0;i--){
          const m=messages[i];
          if(!m.content)continue;
          if(!term||m.content.toLowerCase().includes(term)||String(m.sender||'').toLowerCase().includes(term)){
            matches.push({id:m.id,group_id:tid,sender:m.sender,content:m.content.slice(0,1200),time:m.time});
          }
        }
      }
      matches.sort((a,b)=>b.id-a.id);
      return {messages:matches.slice(0,limit),total:matches.length};
    }

    if(toolName==='summarize_chat'){
      const group=assertGroupReadAccess(grant,args.group_id);
      const limit=Math.max(1,Math.min(100,args.limit??40));
      const after=store.getThreadContextState(group.id).context_reset_after_id||0;
      const rows=store.contextMessages(group.id,{after,limit});
      const participants=[...new Set(rows.map(m=>m.sender))];
      const highlights=rows.slice(-10).map(m=>discussionRecord(group,m,id=>store.agentById(id)?.name||id)).filter(Boolean);
      return {
        group_id:group.id,
        group_name:group.name,
        rules:group.rules||'',
        message_count:rows.length,
        participants,
        summary:highlights.length
          ?'以下为独立的历史发言。\n'+highlights.map(item=>'['+item.source+'] '+redactText(item.body).replace(/\s+/gu,' ').slice(0,140)).join('\n')
          :`群聊「${group.name}」目前没有聊天记录。`
      };
    }

    if(toolName==='read_project_memory'){
      const targetProjectId=args.project_id??grant.scope;
      const project=assertProjectMemoryAccess(grant,targetProjectId);
      const documents=store.memory?.savedDocuments
        ?store.memory.savedDocuments(project.id,hasFullAccess()?null:grant.agent.id).map(({id,kind,title,version,body,path,created})=>({id,kind,title,version,body,path,time:created}))
        :undefined;
      if(args.query?.trim()&&!args.key){
        const terms=recallTerms(args.query);
        const matchingDocuments=relevantMemory(documents||[],terms,{limit:5,excerptSize:850});
        const matchingMemories=relevantMemory(store.readProjectMemory(project.id).map(row=>({
          ...row,body:row.content
        })),terms,{limit:5,excerptSize:850}).map(({body,...row})=>({...row,content:body}));
        return {project_id:project.id,memories:matchingMemories,documents:matchingDocuments,
          total:matchingDocuments.length+matchingMemories.length};
      }
      const listed=documents?.map(({body,...doc})=>({...doc,body:body.slice(0,4800)}));
      if(args.key){
        const key=cleanMemoryKey(args.key);
        const row=store.readProjectMemory(project.id,key);
        if(row)return {project_id:project.id,memory:row,...(listed?{documents:listed}:{})};
        if(key==='PLAN.md'){
          const disk=readPlanMdFromDisk(project);
          if(disk!==null)return {project_id:project.id,memory:{project_id:project.id,key:'PLAN.md',title:'PLAN.md',content:disk,version:0,source:'disk'},...(listed?{documents:listed}:{})};
        }
        return {project_id:project.id,memory:null,...(listed?{documents:listed}:{})};
      }
      const memories=store.readProjectMemory(project.id);
      if(!memories.some(m=>m.key==='PLAN.md')){
        const disk=readPlanMdFromDisk(project);
        if(disk!==null)memories.unshift({project_id:project.id,key:'PLAN.md',title:'PLAN.md',content:disk,version:0,source:'disk'});
      }
      return {project_id:project.id,memories,total:memories.length,...(listed?{documents:listed}:{})};
    }

    if(toolName==='search_memory'){
      const limit=Math.max(1,Math.min(100,args.limit??30));
      let projectIds=null;
      if(!hasFullAccess()&&grant.agent.id!=='steward'){
        const assigned=store.botAssignedProjectIds(grant.agent.id);
        if(args.project_id!=null){
          if(!assigned.includes(args.project_id)){
            throw Error('权限拒绝：该 Bot 未被指派到项目 #'+args.project_id+'，无法搜索该项目记忆。');
          }
          projectIds=[args.project_id];
        }else{
          projectIds=assigned;
        }
      }else if(args.project_id!=null){
        store.project(args.project_id);
        projectIds=[args.project_id];
      }
      const memories=store.searchProjectMemories({projectIds,query:args.query||'',limit});
      return {memories,total:memories.length};
    }

    if(toolName==='assign_task'){
      const project=store.project(args.project_id);
      if(project.archived)throw Error('该项目已封存，无法分派新任务。');
      const bot=findBot(args.bot_id);
      if(bot.archived||bot.paused)throw Error(bot.name+' 当前已暂停或归档，无法分派任务。');
      const title=cleanText(args.title,'任务标题',120);
      const description=cleanMultiline(args.description,'任务说明',8000);
      if(args.group_id!=null){
        const group=store.thread(args.group_id);
        if(group.direct_agent)throw Error('指定的 group_id 不是群聊。');
      }
      const input={projectId:project.id,assigneeId:bot.id,
        assignedBy:grant.context?.permissionOrigin?.id??grant.agent.id,title,description,status:args.status,trigger:args.trigger,
        threadId:args.group_id??(grant.thread?.project===project.id?grant.thread.id:null)};
      const created=args.review_flow?store.taskBoard.createReviewFlow(input,{
        reviewerId:args.reviewer_id,delivererId:args.deliverer_id,assignProject:true,
        requestId:grant.context?.message??grant.turn,sourceMessage:grant.context?.selfTest?null:(grant.context?.message??grant.turn)
      }):null;
      const task=created?created.cards[0]:store.createAssignedTask(input);
      if(grant.context?.boardTask)for(const card of created?.cards||[task])store.taskBoard.attachRequest(card.id,grant.context.boardTask);
      if(!grant.context?.selfTest){
        if(created?.notice)publishTaskReceipt?.(created.notice);
        taskBoardChanged?.();
      }
      return {task,project_assigned:true,...(created?{flow:created.cards.map(card=>({...card,dispatch:store.taskBoard.dispatchState(card)}))}:{})};
    }

    if(toolName==='get_task_status'){
      if(args.task_id!=null){
        const task=store.getAssignedTask(args.task_id);
        if(!task)throw Error('找不到任务 #'+args.task_id+'。');
        if(grant.agent.id!=='steward'&&task.assignee_id!==grant.agent.id){
          throw Error('权限拒绝：只能查看分派给自己的任务。');
        }
        return {tasks:[{...task,coordination:store.taskBoard.coordination.overview(task.id),prefix_state:store.diagnostics.prompts.lastForTask(task.id),
          directions:store.taskBoard.coordination.directions(task.id)}],total:1};
      }
      const tasks=store.listAssignedTasks({
        projectId:args.project_id??null,
        assigneeId:grant.agent.id==='steward'?(args.bot_id??null):grant.agent.id,
        limit:50
      });
      return {tasks,total:tasks.length};
    }

    if(toolName==='submit_proposal'){
      const project=assertProjectMemoryAccess(grant,args.project_id);
      if(project.archived)throw Error('该项目已封存，无法提交记忆提议。');
      const key=cleanMemoryKey(args.key);
      const title=redactText(args.title?cleanText(args.title,'提议标题',120):key);
      const content=redactText(cleanMultiline(args.content,'提议内容',32000));
      if(containsScreenshotOrImageData(content))throw Error('安全策略禁止将截图或图片数据写入记忆文件。');
      const reason=redactText(args.reason?cleanMultiline(args.reason,'提议原因',1000,true):'');
      // 提议一律自动存为 pending，绝不直接写入 project_memories
      const proposal=store.createMemoryProposal({
        projectId:project.id,
        proposerId:grant.agent.id,
        key,
        title,
        content,
        reason
      });
      return {proposal_id:proposal.id,status:proposal.status,project_id:project.id,key:proposal.key,message:'记忆提议已提交，须经用户批准后才写入项目记忆。'};
    }

    return undefined;
  }

  async function prepareLevel2(toolName,args,grant){
    const spec=BATCH2_TOOL_MAP.get(toolName);
    if(spec?.stewardOnly)requireSteward(grant);

    if(toolName==='create_group'){
      const projectId=args.project_id??grant.scope;
      const project=store.project(projectId);
      if(project.archived)throw Error('该项目已封存，无法新建群聊。');
      const groupName=cleanText(args.name,'群聊名称',80);
      if(store.catalog().threads.some(t=>t.project===project.id&&t.name===groupName)){
        throw Error('该项目已有同名群聊：'+groupName);
      }
      const rules=args.rules?cleanMultiline(args.rules,'群聊规则',4000,true):'';
      const memberIds=[];
      for(const rawId of args.member_ids||[]){
        const bot=findBot(rawId);
        if(!memberIds.includes(bot.id))memberIds.push(bot.id);
      }
      const summary='在项目「'+project.name+'」新建群聊「'+groupName+'」'+(memberIds.length?'，初始成员：'+memberIds.join('、'):'');
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:project.id,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{project_id:project.id,name:groupName,rules,member_ids:memberIds}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          if(store.catalog().threads.some(t=>t.project===project.id&&t.name===groupName)){
            throw Error('该项目已有同名群聊：'+groupName);
          }
          const group=store.createGroup(project.id,groupName,{rules,memberIds,enforceMembership:true});
          return {created:true,draft_id:draft.id,group_id:group.id,project_id:project.id,name:group.name,rules:group.rules,members:store.groupMembers(group.id)};
        }
      };
    }

    if(toolName==='add_bot_to_group'){
      const group=store.thread(args.group_id);
      if(group.direct_agent)throw Error('目标 #' + args.group_id + ' 不是群聊。');
      const bot=findBot(args.bot_id,args.project_id??null);
      if(bot.archived)throw Error(bot.name+' 已归档，无法加入群聊。');
      const summary='将 Bot「'+bot.name+'」('+bot.id+') 拉入群聊「'+group.name+'」(#'+group.id+')';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:group.project,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{group_id:group.id,bot_id:bot.id}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const members=store.addGroupMember(group.id,bot.id);
          return {added:true,draft_id:draft.id,group_id:group.id,bot_id:bot.id,members};
        }
      };
    }

    if(toolName==='update_group_rules'){
      const group=store.thread(args.group_id);
      if(group.direct_agent)throw Error('只能修改群聊的规则。');
      const rules=cleanMultiline(args.rules,'群聊规则',4000,true);
      const summary='修改群聊「'+group.name+'」(#'+group.id+') 的规则';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:group.project,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{group_id:group.id,before_rules:group.rules||'',rules}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const updated=store.updateGroupRules(group.id,rules);
          return {updated:true,draft_id:draft.id,group_id:updated.id,rules:updated.rules};
        }
      };
    }

    if(toolName==='create_project'){
      const title=cleanText(args.name,'项目名称',80);
      if(store.allProjects({includeArchived:true}).some(p=>p.name===title))throw Error('已有同名项目。');
      const summary='新建项目「'+title+'」（含默认群聊）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:grant.scope,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{name:title}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          if(store.allProjects({includeArchived:true}).some(p=>p.name===title))throw Error('已有同名项目。');
          const thread=store.createProject(title);
          return {created:true,draft_id:draft.id,project_id:thread.project,group_chat_id:thread.id,name:title};
        }
      };
    }

    if(toolName==='archive_project'){
      const project=store.project(args.project_id);
      if(project.id===1)throw Error('默认项目不能封存。');
      const reason=args.reason?cleanMultiline(args.reason,'封存原因',500,true):'';
      const summary='封存项目「'+project.name+'」(#'+project.id+')'+(reason?'（原因：'+reason+'）':'');
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:project.id,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{project_id:project.id,reason}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const archived=store.archiveProject(project.id,true);
          return {archived:Boolean(archived.archived),draft_id:draft.id,project_id:archived.id,name:archived.name};
        }
      };
    }

    if(toolName==='write_project_memory'){
      const project=store.project(args.project_id);
      if(project.archived)throw Error('该项目已封存，无法写入记忆。');
      const key=cleanMemoryKey(args.key);
      const title=redactText(args.title?cleanText(args.title,'记忆标题',120):key);
      const content=redactText(cleanMultiline(args.content,'记忆内容',32000));
      if(containsScreenshotOrImageData(content))throw Error('安全策略禁止将截图或图片数据写入记忆文件。');
      const summary='写入项目「'+project.name+'」记忆 ['+key+']';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:project.id,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{project_id:project.id,key,title,content}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不生效）',
        changes:true,
        run:()=>{
          const saved=store.writeProjectMemory(project.id,{key,title,content,updatedBy:grant.agent.id});
          let syncedFile=null;
          if(saved.key==='PLAN.md')syncedFile=syncPlanMd(project,content);
          return {written:true,draft_id:draft.id,memory:saved,...(syncedFile?{file:syncedFile}:{})};
        }
      };
    }

    if(toolName==='review_proposal'){
      const proposal=store.getMemoryProposal(args.proposal_id);
      if(!proposal)throw Error('找不到记忆提议 #'+args.proposal_id+'。');
      if(proposal.status!=='pending')throw Error('记忆提议 #'+proposal.id+' 已处理（状态：'+proposal.status+'）。');
      const project=store.project(proposal.project_id);
      const decision=args.decision;
      const note=args.note?cleanMultiline(args.note,'审核说明',500,true):'';
      const summary=(decision==='approve'?'批准写入':'拒绝')+'记忆提议 #'+proposal.id+'（项目「'+project.name+'」 · '+proposal.key+'）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:project.id,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{proposal_id:proposal.id,decision,note,key:proposal.key,title:proposal.title,content:proposal.content}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（须经用户批准后才生效）',
        changes:true,
        run:()=>{
          const current=store.getMemoryProposal(proposal.id);
          if(!current||current.status!=='pending')throw Error('记忆提议状态已变更。');
          if(decision==='reject'){
            const settled=store.settleMemoryProposal(proposal.id,{status:'rejected',reviewedBy:grant.agent.id,draftId:draft.id});
            return {proposal_id:proposal.id,status:settled.status,written:false,draft_id:draft.id};
          }
          const saved=store.writeProjectMemory(project.id,{
            key:current.key,title:current.title,content:current.content,updatedBy:current.proposer_id
          });
          let syncedFile=null;
          if(saved.key==='PLAN.md')syncedFile=syncPlanMd(project,current.content);
          store.settleMemoryProposal(proposal.id,{status:'approved',reviewedBy:grant.agent.id,draftId:draft.id});
          return {proposal_id:proposal.id,status:'approved',written:true,draft_id:draft.id,memory:saved,...(syncedFile?{file:syncedFile}:{})};
        }
      };
    }

    if(toolName==='consolidate_memory'){
      const project=store.project(args.project_id);
      if(project.archived)throw Error('该项目已封存，无法整理记忆。');
      const key=cleanMemoryKey(args.key);
      const title=redactText(args.title?cleanText(args.title,'整理标题',120):key);
      const content=redactText(cleanMultiline(args.content,'整理后的记忆内容',32000));
      const reason=redactText(args.reason?cleanMultiline(args.reason,'整理说明',1000,true):'记忆整理合并');
      const proposal=store.createMemoryProposal({
        projectId:project.id,proposerId:grant.agent.id,key,title,content,reason
      });
      const summary='整理项目「'+project.name+'」记忆 ['+key+']（提议 #'+proposal.id+'）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:project.id,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{proposal_id:proposal.id,project_id:project.id,key,title,content,reason}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不写入记忆）',
        changes:true,
        run:()=>{
          const saved=store.writeProjectMemory(project.id,{key,title,content,updatedBy:grant.agent.id});
          let syncedFile=null;
          if(saved.key==='PLAN.md')syncedFile=syncPlanMd(project,content);
          store.settleMemoryProposal(proposal.id,{status:'approved',reviewedBy:grant.agent.id,draftId:draft.id});
          return {consolidated:true,draft_id:draft.id,proposal_id:proposal.id,memory:saved,...(syncedFile?{file:syncedFile}:{})};
        }
      };
    }

    if(toolName==='install_skill'){
      let markdown;
      if(args.markdown){
        markdown=cleanMultiline(args.markdown,'技能 Markdown',48000);
      }else{
        const slug=cleanText(args.name,'技能名称',64);
        const description=cleanText(args.description,'技能说明',512);
        const body=cleanMultiline(args.body,'技能正文',46000);
        markdown='---\nname: '+slug+'\ndescription: '+JSON.stringify(description)+'\n---\n\n'+body;
      }
      // 提前校验格式，防止无效技能包生成草稿
      const parsed=await importSkill(Buffer.from(markdown,'utf8'),'text/markdown');
      const summary='安装共享技能「'+parsed.name+'」（'+parsed.description.slice(0,80)+'）';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:grant.scope,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{name:parsed.name,description:parsed.description,markdown}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不安装）',
        changes:true,
        run:async()=>{
          const pkg=await importSkill(Buffer.from(markdown,'utf8'),'text/markdown');
          const installed=store.library.install(pkg);
          store.library.activate(installed.name,installed.version);
          return {installed:true,draft_id:draft.id,name:installed.name,version:installed.version};
        }
      };
    }

    if(toolName==='disable_skill'){
      const slug=cleanText(args.name,'技能名称',64);
      const current=store.library.entry(slug);
      const reason=args.reason?cleanMultiline(args.reason,'停用原因',500,true):'';
      const summary='停用共享技能「'+current.name+'」'+(reason?'（原因：'+reason+'）':'');
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:grant.scope,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{name:current.name,reason}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（批准前不停用）',
        changes:true,
        run:()=>{
          const res=store.library.disable(current.name);
          return {disabled:res.disabled,draft_id:draft.id,name:res.name};
        }
      };
    }

    if(toolName==='grant_tool'||toolName==='revoke_tool'){
      const targetId=String(args.bot_id||'').trim();
      if(targetId===grant.agent.id||targetId==='steward'){
        throw Error('安全策略（4 级）禁止大总管或任何 Bot 给自己增减工具。');
      }
      const bot=findBot(targetId,args.project_id??null);
      if(bot.id===grant.agent.id||bot.id==='steward'){
        throw Error('安全策略（4 级）禁止大总管或任何 Bot 给自己增减工具。');
      }
      const toolToChange=cleanText(args.tool_name,'工具名称',80);
      if(LEVEL4_FORBIDDEN_CAPABILITIES.includes(toolToChange)){
        throw Error('安全策略（4 级）禁止授予 4 级能力：'+toolToChange);
      }
      if(!allToolNames.has(toolToChange)){
        throw Error('未知的工具名称：'+toolToChange);
      }
      const targetSpec=UNIFIED_TOOL_MAP.get(toolToChange);
      if(toolName==='grant_tool'&&targetSpec?.stewardOnly){
        throw Error('安全策略禁止将大总管专属管理工具授予普通 Bot：'+toolToChange);
      }
      const currentList=parseAllowedTools(bot.allowed_tools)??getEffectiveToolNames(bot);
      const nextSet=new Set(currentList);
      if(toolName==='grant_tool')nextSet.add(toolToChange);
      else nextSet.delete(toolToChange);
      const afterTools=[...nextSet];
      const verb=toolName==='grant_tool'?'授予':'移除';
      const summary='为 Bot「'+bot.name+'」('+bot.id+') '+verb+'工具「'+toolToChange+'」';
      const draft=store.audit.createDraft({
        actorId:grant.agent.id,
        projectId:bot.project,
        threadId:grant.thread.id,
        toolName,
        summary,
        payload:{bot_id:bot.id,project_id:bot.project,tool_name:toolToChange,action:toolName,before_tools:currentList,after_tools:afterTools}
      });
      return {
        draftId:draft.id,
        forceInteractive:true,
        target:'[草稿 #'+draft.id+'] '+summary+'（须经用户批准后才生效）',
        changes:true,
        run:()=>{
          const latest=store.agentById(bot.id,bot.project);
          if(!latest)throw Error('目标 Bot 已不存在。');
          const latestList=parseAllowedTools(latest.allowed_tools)??getEffectiveToolNames(latest);
          const updatedSet=new Set(latestList);
          if(toolName==='grant_tool'){
            updatedSet.add(toolToChange);
            if(!latest.tool_enabled)store.db.prepare('UPDATE agents SET tool_enabled=1 WHERE id=? AND project=?').run(latest.id,latest.project);
          }else{
            updatedSet.delete(toolToChange);
          }
          const finalTools=[...updatedSet];
          store.setAgentAllowedTools(latest.project,latest.id,finalTools);
          return {applied:true,draft_id:draft.id,bot_id:latest.id,tool_name:toolToChange,action:toolName,allowed_tools:finalTools};
        }
      };
    }

    return null;
  }

  return {runLevel1,prepareLevel2};
}
