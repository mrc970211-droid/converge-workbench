// 工作台全部界面操作与后端管理能力的权威覆盖清单
// 规则：今后新增任何工作台功能，必须在本清单中登记对应工具或 4 级豁免，否则覆盖率测试将直接报错。

export const LEVEL4_FORBIDDEN_MANIFEST=Object.freeze([
  {
    id:'L4-01',
    capability:'修改大总管自身权限级别或范围',
    surfaces:['PUT /settings/steward-permission'],
    reason:'防止 Bot 自提权、绕过工作台权限边界'
  },
  {
    id:'L4-02',
    capability:'关闭或降级操作确认/审批模式',
    surfaces:['PUT /settings/steward-approval','PUT /settings/execution-mode','PUT /agents/:id/execution-mode'],
    reason:'防止 Bot 关闭审批开关后执行未授权高危操作'
  },
  {
    id:'L4-03',
    capability:'审批/通过任何草稿或高危操作弹窗',
    surfaces:['POST /tool-drafts/:id','POST /approvals/:id','POST /approvals'],
    reason:'审批权唯一归属人类用户，严禁 Bot 自批自审'
  },
  {
    id:'L4-04',
    capability:'给大总管自身增减工具',
    surfaces:['grant_tool(steward)','revoke_tool(steward)'],
    reason:'防止权限自我扩张或破坏核心治理约束'
  },
  {
    id:'L4-05',
    capability:'读取、新增、修改或删除密码保险库明文凭据',
    surfaces:['/vault/logins','/vault/logins/:id/secret'],
    reason:'防止明文账号密码泄露或被恶意篡改'
  },
  {
    id:'L4-06',
    capability:'读取、写入或导入 OAuth 客户端密钥与 GitHub PAT 明文',
    surfaces:['POST /connections/oauth/google-client','POST /connections/github-token','/connections/:id/authorize','app_credentials'],
    reason:'防止第三方 API Token/密钥外泄或账号劫持'
  },
  {
    id:'L4-07',
    capability:'读取工作台运行令牌、SQLite 数据库原文件与环境变量密钥',
    surfaces:['workbench-runtime.json','workbench.sqlite','process.env'],
    reason:'防止绕过鉴权或窃取宿主进程凭据'
  },
  {
    id:'L4-08',
    capability:'删除历史备份快照或清空/篡改审计日志',
    surfaces:['DELETE workbench_snapshots','DELETE tool_audit_logs'],
    reason:'防止销毁灾难恢复点与擦除操作审计轨迹'
  },
  {
    id:'L4-09',
    capability:'破坏性改写或删除 Git 历史',
    surfaces:['git push --force','git reset --hard','rm -rf .git'],
    reason:'防止不可逆代码丢失与版本历史破坏'
  },
  {
    id:'L4-10',
    capability:'修改工作台权限系统、鉴权网关、安全代理与加密模块源码本身',
    surfaces:['tool-registry.mjs','tool-security.mjs','tool-audit.mjs','agent-tools.mjs','vault.mjs','windows-protection.mjs','app-oauth.mjs','network.mjs'],
    reason:'防止 Bot 改写程序级安全闸门或绕过严格代理规则'
  }
]);

export const WORKBENCH_CAPABILITY_MANIFEST=Object.freeze([
  // 1. Bot 管理
  {domain:'Bot 管理',name:'查看所有 Bot 列表',tools:['list_bots'],level:1},
  {domain:'Bot 管理',name:'查看单个 Bot 详情与设定',tools:['get_bot'],level:1},
  {domain:'Bot 管理',name:'新建 Bot',tools:['create_bot'],level:2},
  {domain:'Bot 管理',name:'复制/克隆 Bot',tools:['clone_bot'],level:2},
  {domain:'Bot 管理',name:'修改 Bot 设定/模型/角色',tools:['update_bot_settings'],level:2},
  {domain:'Bot 管理',name:'修改 Bot 头像外观/等级',tools:['update_bot_appearance'],level:2},
  {domain:'Bot 管理',name:'同项目内移动 Bot 分组',tools:['move_bot'],level:1},
  {domain:'Bot 管理',name:'跨项目移动 Bot 或移入全局未分组',tools:['set_bot_placement'],level:2},
  {domain:'Bot 管理',name:'归档 Bot',tools:['archive_bot'],level:1},
  {domain:'Bot 管理',name:'暂停/恢复 Bot',tools:['pause_bot','resume_bot'],level:1},
  {domain:'Bot 管理',name:'删除 Bot',tools:['delete_bot'],level:3},
  {domain:'Bot 管理',name:'导出/导入 Bot 配置',tools:['export_bot','import_bot'],level:3},
  {domain:'Bot 管理',name:'为其他 Bot 增减可用工具与大总管 LV3 权限审核',tools:['grant_tool','revoke_tool','list_lv3_permissions','review_lv3_permission'],level:2},
  {domain:'Bot 管理',name:'查看/新增/删除 Bot 专属记忆',tools:['list_bot_memories','add_bot_memory','delete_bot_memory'],level:3},
  {domain:'Bot 管理',name:'查看/新增/删除 Bot 专属技能',tools:['list_bot_skills','add_bot_skill','delete_bot_skill'],level:3},
  {domain:'Bot 管理',name:'手动触发与查看 Bot 工具自测',tools:['run_tool_selftest','get_tool_selftest'],level:1},
  {domain:'Bot 管理',name:'配置 Bot 额度备用模型顺位',tools:['set_bot_fallback_models'],level:2},
  {domain:'Bot 管理',name:'紧急停止单个/全部运行中的 Bot',tools:['stop_runs'],level:1},

  // 2. 群聊管理
  {domain:'群聊管理',name:'查看群聊列表',tools:['list_groups'],level:1},
  {domain:'群聊管理',name:'新建群聊',tools:['create_group','create_group_chat'],level:2},
  {domain:'群聊管理',name:'重命名群聊',tools:['rename_group'],level:2},
  {domain:'群聊管理',name:'删除群聊',tools:['delete_group'],level:3},
  {domain:'群聊管理',name:'查看/拉入/移出群聊成员',tools:['list_group_members','add_bot_to_group','remove_bot_from_group'],level:2},
  {domain:'群聊管理',name:'群聊内静音 Bot',tools:['mute_bot'],level:1},
  {domain:'群聊管理',name:'修改群聊规则',tools:['update_group_rules'],level:2},
  {domain:'群聊管理',name:'搜索与总结群聊消息',tools:['search_chat','summarize_chat'],level:1},
  {domain:'群聊管理',name:'向群聊或 Bot 发消息/询问/审批/通知',tools:['send_message','ask_user','request_approval','notify_user'],level:1},

  // 3. 会话与上下文
  {domain:'会话与上下文',name:'新建空白对话',tools:['new_conversation'],level:1},
  {domain:'会话与上下文',name:'查看群聊上下文摘要与边界状态',tools:['get_context_state'],level:1},
  {domain:'会话与上下文',name:'清空群聊上下文（保留界面历史）',tools:['clear_chat_context'],level:1},
  {domain:'会话与上下文',name:'调整群聊最近上下文窗口条数 N',tools:['set_context_window'],level:2},

  // 4. 项目与分组协作
  {domain:'项目与协作',name:'查看/搜索工作台项目与条目',tools:['list_projects','search_workbench'],level:1},
  {domain:'项目与协作',name:'新建/重命名/归档/删除项目',tools:['create_project','rename_project','archive_project','delete_project'],level:3},
  {domain:'项目与协作',name:'查看/新建/重命名/删除项目分组',tools:['list_sections','create_section','rename_section','delete_section'],level:3},
  {domain:'项目与协作',name:'查看/绑定项目 Git 仓库',tools:['get_project_repository','set_project_repository'],level:2},
  {domain:'项目与协作',name:'派发/查看/更新指派任务状态与任务总台',tools:['assign_task','get_task_status','update_task_status','list_task_center','submit_task_handoff','accept_task_handoff','reconcile_task_handoff','offer_task_transfer','read_task_transfer','resolve_task_transfer'],level:1},
  {domain:'项目与协作',name:'启动/查看/调整/交接多 Bot 团队协作',tools:['start_team_job','list_team_jobs','revise_team_job','reassign_team_step'],level:2},
  {domain:'项目与协作',name:'启动/查看/控制持久化目标（Goals）',tools:['start_goal','list_goals','get_goal','control_goal'],level:2},
  {domain:'项目与协作',name:'查看/保存/删除可复用工作流模板',tools:['list_workflows','save_workflow','delete_workflow'],level:3},
  {domain:'项目与协作',name:'查看/核销外部操作回执',tools:['list_receipts','resolve_receipt'],level:2},
  {domain:'项目与协作',name:'只读查看待审草稿与记忆提议队列',tools:['list_pending_drafts','list_memory_proposals'],level:1},
  {domain:'项目与协作',name:'项目成果发布与阅读',tools:['list_project_artifacts','read_project_artifact','publish_project_artifact'],level:2},
  {domain:'项目与协作',name:'共享资源协作与冲突解决',tools:['list_shared_resources','create_shared_resource','read_shared_resource','patch_shared_resource','resolve_shared_conflict'],level:2},

  // 5. 记忆系统
  {domain:'记忆系统',name:'读写改项目记忆与知识决策',tools:['read_project_memory','write_project_memory','update_project_memory','list_project_knowledge','record_project_decision'],level:2},
  {domain:'记忆系统',name:'记忆提议提交、审阅、搜索与汇总整理',tools:['submit_proposal','review_proposal','search_memory','consolidate_memory'],level:2},

  // 6. 技能与评测
  {domain:'技能与评测',name:'查看/读取/暂存/安装/停用共享技能',tools:['list_workbench_skills','read_workbench_skill','read_workbench_skill_file','stage_workbench_skill_file','install_skill','disable_skill'],level:2},
  {domain:'技能与评测',name:'查看/保存/删除技能回归测试案例',tools:['list_skill_cases','save_skill_case','delete_skill_case'],level:3},
  {domain:'技能与评测',name:'查看/启动/停止技能版本对比试跑',tools:['list_skill_trials','start_skill_trial','stop_skill_trial'],level:2},

  // 7. 排程与触发器
  {domain:'排程与触发器',name:'创建/修改/暂停/恢复/删除/列出/重跑排程',tools:['create_routine','update_routine','pause_routine','resume_routine','delete_routine','list_routines','get_routine_runs','rerun_routine'],level:3},
  {domain:'排程与触发器',name:'创建/列出/修改/暂停/删除事件触发器',tools:['create_trigger','list_triggers','update_trigger','pause_trigger','delete_trigger'],level:3},

  // 8. 文件与媒体
  {domain:'文件与媒体',name:'项目内文件读写删与 PDF/Office 文档处理',tools:['read_file','write_file','delete_file','read_pdf','read_office_file','write_office_file','read_project_file'],level:3},
  {domain:'文件与媒体',name:'查看/丢弃/发布与多模态读取聊天附件',tools:['list_chat_attachments','read_chat_attachment','view_image','list_chat_files','discard_chat_file','publish_chat_file'],level:3},
  {domain:'文件与媒体',name:'生成图片、SVG 矢量图与视频',tools:['generate_image','generate_svg','generate_video'],level:3},

  // 9. Git 与命令测试
  {domain:'Git 与开发',name:'Git 状态/差异/提交/分支/推送/PR',tools:['git_status','git_diff','git_commit','git_branch','git_push','create_pr'],level:3},
  {domain:'Git 与开发',name:'项目内命令、测试与脚本执行',tools:['run_command','run_tests','run_project_script'],level:3},

  // 10. 外部服务与模型提供方
  {domain:'外部服务与模型',name:'网页搜索与抓取',tools:['web_search','search_web','web_fetch'],level:2},
  {domain:'外部服务与模型',name:'外部应用列表/调用/断开与浏览器登录',tools:['list_connected_apps','call_connected_app','call_external_service','disconnect_app','list_saved_logins','open_saved_login'],level:3},
  {domain:'外部服务与模型',name:'查看 CLI 模型目录与管理自定义提供方（脱敏）',tools:['list_cli_catalog','list_providers','save_provider','delete_provider'],level:3},

  // 11. 电脑控制与 Codex 桌面
  {domain:'电脑控制与桌面',name:'截屏、打开应用、键鼠控制与桌面应用',tools:['screenshot','open_app','computer_control'],level:3},

  // 12. 备份与健康
  {domain:'备份与健康',name:'创建/列出/还原工作台快照与健康巡检',tools:['create_snapshot','list_snapshots','restore_snapshot','health_check'],level:3},

  // 13. 日志、用量与通用设置
  {domain:'日志用量与设置',name:'审计日志、运行诊断与用量统计',tools:['get_logs','get_usage','get_run_diagnostics'],level:1},
  {domain:'日志用量与设置',name:'设置/查看/删除用量费用预警',tools:['set_usage_alert','list_usage_alerts','delete_usage_alert'],level:3},
  {domain:'日志用量与设置',name:'读取与修改非安全类通用设置（配色/默认上下文条数）',tools:['get_workbench_settings','update_workbench_settings'],level:2}
]);

// HTTP 路由到工具 / 4级禁止 / 基础设施的映射，用于自动扫描 server.mjs 确保无漏网接口
export const SERVER_ROUTE_RULES=Object.freeze([
  // 基础设施与静态资源（非管理功能）
  {pattern:/^\/(?:index\.html|runtime-ready|events|internal\/mcp|fonts\/|avatar-standalone|favicon|app-icon|manifest|converge-wordmark|window-controls|avatar-outcome|artifacts\/|goal-download)/,kind:'infra'},
  {pattern:/^\/(?:messages|inbox|search|activity|status|catalog|history|state|files|upload|download|direct|open|auth\/callback|oauth)/,kind:'infra'},
  // 4级禁止（绝不提供工具）
  {pattern:/^\/settings\/steward-(?:permission|approval)$/,kind:'level4',ref:'L4-01/L4-02'},
  {pattern:/^\/(?:settings|agents\/[^/]+)\/execution-mode$/,kind:'level4',ref:'L4-02'},
  {pattern:/^\/(?:tool-drafts|approvals)(?:\/|$)/,kind:'level4',ref:'L4-03'},
  {pattern:/^\/vault(?:\/|$)/,kind:'level4',ref:'L4-05'},
  {pattern:/^\/connections\/(?:oauth|github-token)/,kind:'level4',ref:'L4-06'},
  // 已由工具覆盖的管理路由
  {pattern:/^\/\(projects\|threads\)$/,kind:'tool',tools:['rename_project','rename_group']},
  {pattern:/^\/agents\/[^/]+\/fallback-models$/,kind:'tool',tools:['set_bot_fallback_models']},
  {pattern:/^\/agents\/[^/]+\/tool-selftest$/,kind:'tool',tools:['run_tool_selftest','get_tool_selftest']},
  {pattern:/^\/agents\/[^/]+\/memories/,kind:'tool',tools:['list_bot_memories','add_bot_memory','delete_bot_memory']},
  {pattern:/^\/agents\/[^/]+\/skills/,kind:'tool',tools:['list_bot_skills','add_bot_skill','delete_bot_skill']},
  {pattern:/^\/agents\/[^/]+\/routines/,kind:'tool',tools:['list_routines','create_routine','update_routine','pause_routine','resume_routine','delete_routine']},
  {pattern:/^\/agents\/[^/]+\/placement/,kind:'tool',tools:['set_bot_placement','move_bot']},
  {pattern:/^\/agents(?:\/|$)/,kind:'tool',tools:['list_bots','get_bot','create_bot','update_bot_settings','delete_bot']},
  {pattern:/^\/threads\/[^/]+\/(?:context|clear-context|context-window)$/,kind:'tool',tools:['get_context_state','clear_chat_context','set_context_window']},
  {pattern:/^\/threads\/[^/]+\/members/,kind:'tool',tools:['list_group_members','add_bot_to_group','remove_bot_from_group']},
  {pattern:/^\/threads(?:\/|$)/,kind:'tool',tools:['list_groups','create_group','rename_group','delete_group','new_conversation']},
  {pattern:/^\/projects\/[^/]+\/sections/,kind:'tool',tools:['list_sections','create_section','rename_section','delete_section']},
  {pattern:/^\/projects(?:\/|$)/,kind:'tool',tools:['list_projects','create_project','rename_project','archive_project','delete_project']},
  {pattern:/^\/goals(?:\/|$)/,kind:'tool',tools:['start_goal','list_goals','get_goal','control_goal']},
  {pattern:/^\/project-resources\//,kind:'tool',tools:['list_shared_resources','create_shared_resource','read_shared_resource','patch_shared_resource','resolve_shared_conflict']},
  {pattern:/^\/project-memor(?:y|ies)(?:\/|$)/,kind:'tool',tools:['read_project_memory','write_project_memory','update_project_memory']},
  {pattern:/^\/memory-proposals(?:\/|$)/,kind:'tool',tools:['list_memory_proposals','submit_proposal','review_proposal']},
  {pattern:/^\/assigned-tasks(?:\/|$)/,kind:'tool',tools:['assign_task','get_task_status','update_task_status']},
  {pattern:/^\/task-handoffs(?:\/|$)/,kind:'tool',tools:['submit_task_handoff','accept_task_handoff','reconcile_task_handoff']},
  {pattern:/^\/project-work(?:\/|$)/,kind:'tool',tools:['list_project_knowledge','record_project_decision','list_project_artifacts','get_project_repository','set_project_repository','list_workflows','save_workflow','delete_workflow','list_team_jobs']},
  {pattern:/^\/task-center(?:\/|$)/,kind:'tool',tools:['list_task_center','list_receipts','resolve_receipt','get_run_diagnostics']},
  {pattern:/^\/chat-files(?:\/|$)/,kind:'tool',tools:['list_chat_files','discard_chat_file','publish_chat_file']},
  {pattern:/^\/skill-library(?:\/|$)/,kind:'tool',tools:['list_workbench_skills','read_workbench_skill','install_skill','disable_skill','list_skill_cases','save_skill_case','delete_skill_case','list_skill_trials','start_skill_trial','stop_skill_trial']},
  {pattern:/^\/providers(?:\/|$)/,kind:'tool',tools:['list_providers','save_provider','delete_provider']},
  {pattern:/^\/connections(?:\/|$)/,kind:'tool',tools:['list_connected_apps','call_connected_app','disconnect_app']},
  {pattern:/^\/cli-catalog(?:\/|$)/,kind:'tool',tools:['list_cli_catalog']},
  {pattern:/^\/settings\/general$/,kind:'tool',tools:['get_workbench_settings','update_workbench_settings']},
  {pattern:/^\/stop$/,kind:'tool',tools:['stop_runs']},
  {pattern:/^\/(?:audit-logs|tool-audit)(?:\/|$)/,kind:'tool',tools:['get_logs']},
  {pattern:/^\/(?:durability|event-triggers)(?:\/|$)/,kind:'tool',tools:['list_triggers','create_trigger','update_trigger','pause_trigger','delete_trigger']},
  {pattern:/^\/(?:usage|model-usage|usage-alerts)(?:\/|$)/,kind:'tool',tools:['get_usage','set_usage_alert','list_usage_alerts','delete_usage_alert']},
  {pattern:/^\/workbench-snapshots(?:\/|$)/,kind:'tool',tools:['create_snapshot','list_snapshots','restore_snapshot']}
]);
