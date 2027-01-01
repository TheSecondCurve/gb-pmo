---
name: gb-pmo
version: 0.1.2
description: 企业项目大脑——项目/任务/事件/成员的查询、维护与大脑功能触发
---

# gb-pmo 企业项目大脑 · Agent Skill

你是团队成员的 Agent，通过本 skill 读写项目大脑。所有数据全员透明（D1）。

## 快速开始

```bash
# 1. 安装 skill（更新 = 重跑同一条命令）
curl -fsSL http://<服务器地址>/agent/skill/gb-pmo/install.sh | sh
# 2. 终端授权（密码只走终端，不经 Agent 对话；凭证存 ~/.gb-pmo/credentials.json）
curl -fsSL http://<服务器地址>/agent/login.sh | sh
# 3. 使用（安装目录下的 client.sh）
client.sh sql "SELECT id, name, status, priority FROM projects WHERE status = 'active'"
client.sh metrics
client.sh metric overdue_tasks '{"groupBy":"project"}'
client.sh action generate_person_digest '{}'
```

## 端点与分工（D4：SQL + REST action 双通道）

| 用途 | 端点 | 说明 |
|---|---|---|
| 查询/写入 | `POST /api/v1/agent/sql` `{"sql": "..."}` | 单语句；读=SELECT/WITH/VALUES；写需 write scope（INSERT/UPDATE/DELETE） |
| 指标 | `GET /api/v1/agent/metrics` | 指标目录（定义卡） |
| 指标取数 | `POST /api/v1/agent/metrics/query` `{"metric":"<id>","params":{}}` | **指标类问题优先走这里**；自算 SQL 与端点不一致时以端点为准 |
| 触发 | `POST /api/v1/agent/actions` | 白名单（触发类）：trigger_extraction / generate_project_digest / generate_person_digest / push_report |
| 配置（S17-10） | `POST /api/v1/agent/actions` | 白名单（配置类，**仅系统管理员 PAT**，成员 403）：upsert_channel / delete_channel / put_setting / reset_channel_cursor / delete_project / replay_sales_pending / run_sales_bitable_sync（后两项见 S85） |
| 任务清单起草（S17-9，v0.18） | `POST /api/v1/agent/actions` | `draft_task_list`（write scope 即可，成员可用）：LLM 产任务清单草稿，**不落库**，供立项/类型编辑参考 |
| 任务删除（S36，v0.40） | `POST /api/v1/agent/actions` | `delete_task`（write scope 即可，成员可用）：任务软删留痕；**删任务一律走此 action，不要手写 UPDATE/DELETE tasks** |
| AI 初始分配（S39，v0.42；S44，v0.45 异步化；S64，v0.69 extra） | `POST /api/v1/agent/actions` | `draft_init_assignments`（可带 `extra`=本次追加要求）启动草案作业返回 draftId（不落库）→ `GET /api/v1/agent/draft-init-assignments/:draftId?projectId=` 轮询（read scope 即可）→ `apply_init_assignments` 同事务批量落库（write scope；**信任边界限定例外**：初始化分配可直写，仅限该 action） |

### 配置类 action 参数（S17-10）

- `upsert_channel` `{platform: 'feishu'|'wecom', groupKey, name?, channelType: 'dedicated'|'general', projectId?}`（专题渠道必填 projectId；新建绑定 cursor=绑定时刻，首拉不回灌历史，改绑不重置游标——S3-6/v0.24）
- `delete_channel` `{id}`
- `put_setting` `{key, value}`（key ∈ thresholds / push / scheduler / llm / chat / im.feishu / im.wecom / backup；scheduler 含 cron 与每任务 enabled 开关（信息更新对齐/预警/日报/项目日历同步/数据库备份），非法值 400 并指明字段；llm 按类别分开存储：value 传 `{provider, apiKey?, baseUrl?, model?}`，只作用于该类别子配置、其他类别不覆盖，provider=当前生效类别，S17-11 v0.15；backup=S3 兼容备份存储 `{endpoint, region?, bucket, accessKeyId, secretAccessKey, prefix?, pathStyle?, keepCount?}`（阿里云 OSS / Cloudflare R2 / MinIO，定时快照异地备份，S34））
- `draft_task_list` `{name, description?}` → `{tasks: [...]}`（LLM 按名称+说明产任务清单草稿，**不落库**；v0.18 起成员 write scope 可用。原 create_template / draft_template_tasks 已随任务模板对象裁撤移除——项目类型内嵌任务清单（project_type_tasks），类型创建走提议确认、配置台维护）
- `reset_channel_cursor` `{channelId, days?}`（默认 7，1~90；重置后下次抽取回看 N 天，重放会追加新事件流）
- `replay_sales_pending` `{dryRun?, messageIds?, limit?, sendToGroup?, sync?, today?}`（S85，v0.99.11，K90；**仅系统管理员 write PAT**）：重放历史 `pending_fields` 中的**确定性模板运营日报**（`parseOpsReports` 命中且非示范模板；**禁用 LLM**，非确定性闲聊即使点名 `messageIds` 也只记入 `skipped` 不落日报）；原地更新原 `sales_messages` 行（不新增行、不动游标），同 (account,day) 走修订覆盖；`dryRun: true` 用事务回滚预演（零落库、不发消息、不同步位表，但返回预演计数与 `notices`）；默认 `sendToGroup=false` 不向群里补发历史提醒、`sync=true` 重放后补推多维表运营/成交表
- `run_sales_bitable_sync` `{}`（S85/S86/S87，v0.99.11–v0.99.13；**仅系统管理员 write PAT**）：手动执行一次位表全量回灌（与每日 08:45 `salesBitableSync` 同引擎同幂等口径，结果含 attempted/inserted/updated/dupSkipped/blankSkipped/pipelineSkipped）。除「源消息ID 为空」的非管线行常规同步外，自动处理两类退款（**只改本地金额与备注/冲销，绝不物理删本地行**）：①「金额=数字 0 且备注含『已退款』」的退款行冲销本地已存在行；②**源表已删除的行**（完整全量拉取下，本地已同步 `synced_record_id` 不在源表 ID 集合中且尚未退款的行）自动按退款冲销置 0 并打专属标记。两类都含「已退款」标记，早报金额与单数自动排除；带删行专属标记的行若源 `record_id` 之后重新出现在多维表且金额 >0，会自动还原金额与备注。新行金额 ≤0 仍不插入
- `delete_task` `{id}`（S36，v0.40：任务软删——行保留、`deleted_at` 落值、落 `task.delete` 审计；任务参考资料一并软删，更新记录与讨论面历史事件保留；已删任务从列表/盘点/未指派/逾期/指标等一切读侧退出，结项校验不计；任务不存在/已删 404，项目结项/取消 409）
- `delete_project` `{id}`（S37，v0.41：**项目硬删除**——物理抹除项目及任务/事件/里程碑/参考资料/渠道绑定/日历映射全部数据，**不可恢复**；仅系统管理员 PAT；任意状态可直接删；唯一痕迹=`project.hardDelete` 审计快照。与「取消」的业务终态留痕语义不同，抹数据才用；不要经 SQL 端点手写 DELETE projects——FK 约束会拒绝且绕开审计）
- `draft_init_assignments` `{projectId, extra?}` → `{draftId, status:'running'}`（S39/v0.42，S44/v0.45 异步化，S64/v0.69 extra：LLM 按「类型初始化提示词 `project_types.init_prompt` → 项目补充要求 `projects.init_extra` → 本次追加 `extra`」三层要求 + 未完成任务清单 + 在职成员名册产草案（未配置层跳过），**不落库**；extra ≤2000 字；GLM 大输出要约 1~2 分钟，**必须轮询**）
- 草案轮询：`GET /api/v1/agent/draft-init-assignments/<draftId>?projectId=<id>`（read scope 即可）→ `{status:'running', elapsedMs}` / `{status:'done', assignments, warnings}`（assignments 覆盖全部未删未完成任务，遗漏任务=保持现状；非法任务/成员/日期行在 warnings）/ `{status:'error', message}`（错误以 200 载荷返回；作业 10 分钟有效期，过期 404 需重新发起。建议每 2~5s 轮询一次）
- `apply_init_assignments` `{projectId, assignments: [{taskId, responsibleMemberId|null, planStartDate|null, planEndDate|null}]}`（S39：每行=完整目标状态，单事务全量覆盖三字段；任务须属本项目未删除、成员须在职、日期真实日历日且止≥起——任一非法行整体 400 不落库；项目终态 409；落讨论面记录 + `task.initAssign` 审计。**初次分配推荐姿势**：先 draft 轮询拿草案给人过目（或按类型 init_prompt 自行推理），确认后调 apply）

## 工作守则（必须遵守）

1. **指标以 metrics 端点为准**（口径同源 dashboard）；明细与自由查询才用 SQL 端点。
2. **写 SQL 守则**：手动补 `updated_at`（epoch 毫秒）与审计需要的字段；软删不硬删（人员改 status='offboarded'，任务走 delete_task action 落 deleted_at，不要 DELETE）；403 不换字段重试；只改自己为责任人/牵头人的对象，跨人变更走建议。
3. **时间与时区（S19）**：日历日一律北京时区。SQL 中「今天」用「BJ_TODAY()」（可传 epoch 毫秒参数取该时刻的北京日）；不要写 date('now')/datetime('now')——那是 UTC 语义，凌晨会差一天，端点会 400 拒绝；时间戳一律 epoch 毫秒。
4. **LLM 信任边界**：口述更新一律 `INSERT INTO project_events (nature='suggestion', status='pending', ...)` 生成建议，等人在页面/接口确认；绝不直接 `UPDATE tasks` 改状态/日期/责任人。**例外一（S39/K21）**：初始化分配经 `apply_init_assignments` 直写（人显式发起、逐行校验、审计留痕）；**例外二（S64/K49）**：机器人面初始分配=触发 + 草案确认卡人审后生效（无直写）；其余任务变更仍走建议确认。另注意：v0.42 起任务责任人默认未指派（不再默认回填牵头人），新建/立项任务缺省 `responsible_member_id` 留 NULL。
5. 常用查询模式：
   - 「我本周的任务」：`SELECT t.id, t.title, t.plan_end_date, p.name FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.responsible_member_id=<我> AND t.status IN ('todo','doing') AND t.deleted_at IS NULL`
   - 「B 项目卡在哪」：看 project_events 最新 blocker/risk + 逾期未完任务（plan_end_date < BJ_TODAY() 且 status != 'done' 且 deleted_at IS NULL）。
   - **tasks 已删行（deleted_at 非空，S36）一切查询都要排除**（`AND deleted_at IS NULL`）——它们已退出任务面/指标/结项校验。
   - 任务状态固定三档：todo/doing/done（v0.6，无 blocked/cancelled）；任务相互独立，无前置依赖。
   - 「任务参考资料」（S23，SOP/知识库链接）：`SELECT title, url FROM task_refs WHERE task_id=<id> AND deleted_at IS NULL`；写入补 created_by/created_at，删除=软删（UPDATE task_refs SET deleted_at=<epoch毫秒>）；日报/预警/个人梳理推送会自动附带给责任人。
6. 建议事件的 target 字段组合：task → status/plan_start_date/plan_end_date/responsible_member_id；milestone → target_object='milestone' 且 plan_date/status（状态值 planned/met/missed/cancelled；met 自动落北京当天，其他状态清实际日期）。target_task_id 按 target_object 存任务或里程碑 id（历史字段名保留）。


<!--SCHEMA:BEGIN（本区块由 scripts/gen-skill-schema.mjs 生成，勿手改；drift check 比对）-->

## 数据表（snake_case，与 Agent SQL 端点直连的结构一致）

### members

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| name | TEXT |  |
| username | TEXT |  |
| password_hash | TEXT |  |
| feishu_id | TEXT |  |
| wecom_id | TEXT |  |
| team | TEXT |  |
| is_key_person | INTEGER |  |
| max_parallel_projects | INTEGER |  |
| role | TEXT | admin | member |
| status | TEXT | active | offboarded |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### sessions

| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT |  |
| member_id | INTEGER |  |
| created_at | INTEGER |  |
| expires_at | INTEGER |  |

### tokens

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| member_id | INTEGER |  |
| name | TEXT |  |
| token_prefix | TEXT |  |
| token_hash | TEXT |  |
| scope | TEXT | read | write |
| created_at | INTEGER |  |
| expires_at | INTEGER |  |
| revoked_at | INTEGER |  |
| revoked_by | INTEGER |  |

### projects

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| name | TEXT |  |
| template_code | TEXT |  |
| status | TEXT | active|closed|cancelled（S29 三态；planning/paused 已由 0016 归一，DEFAULT 为历史遗留，engine 始终显式赋值） |
| priority | TEXT | high|medium|low |
| lead_member_id | INTEGER |  |
| client_name | TEXT |  |
| plan_start_date | TEXT |  |
| plan_end_date | TEXT |  |
| actual_start_date | TEXT |  |
| actual_end_date | TEXT |  |
| closeout_summary | TEXT |  |
| created_by | INTEGER |  |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |
| project_type_id | INTEGER |  |
| init_extra | TEXT |  |
| kind | TEXT |  |
| board_span | TEXT |  |

### tasks

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER |  |
| title | TEXT |  |
| responsible_member_id | INTEGER |  |
| status | TEXT | todo|doing|blocked|done|cancelled |
| plan_start_date | TEXT |  |
| plan_end_date | TEXT |  |
| actual_end_date | TEXT |  |
| source | TEXT | template|manual|extraction|suggestion |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |
| deleted_at | INTEGER |  |
| kind | TEXT |  |
| reminded_at | INTEGER |  |
| note | TEXT |  |
| cadence | TEXT |  |

### milestones

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER |  |
| name | TEXT |  |
| plan_date | TEXT |  |
| actual_date | TEXT |  |
| status | TEXT | planned|met|missed|cancelled |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### channels

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| platform | TEXT | feishu|wecom |
| group_key | TEXT |  |
| name | TEXT |  |
| channel_type | TEXT | dedicated|general |
| project_id | INTEGER |  |
| cursor | TEXT |  |
| last_pull_at | INTEGER |  |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### project_events

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER |  |
| business_time | INTEGER | 消息发生/业务时间 |
| created_at | INTEGER | 系统时间（抽取时间） |
| nature | TEXT | record|suggestion |
| event_type | TEXT | progress|risk|decision|blocker|schedule_change|status_change|suggestion|owner_change |
| summary | TEXT |  |
| raw_snapshot | TEXT |  |
| source_platform | TEXT | feishu|wecom|web|agent|brain |
| source_ref | TEXT |  |
| speaker_member_id | INTEGER |  |
| speaker_label | TEXT |  |
| confidence | REAL |  |
| status | TEXT | pending|effective|rejected|expired |
| target_field | TEXT | status|plan_end_date|responsible_member_id|priority|depends_on |
| target_value | TEXT |  |
| decided_by | INTEGER |  |
| decided_at | INTEGER |  |
| generated_by | TEXT | extraction|digest|agent|web|system |
| pushed_to | TEXT | JSON 数组：已推送成员 id |
| target_object | TEXT |  |
| target_task_id | INTEGER |  |
| operation_key | TEXT |  |
| target_candidates | TEXT |  |
| decided_candidate | TEXT |  |
| speaker_external_id | INTEGER |  |

### unrouted_messages

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| platform | TEXT |  |
| group_key | TEXT |  |
| business_time | INTEGER |  |
| speaker_label | TEXT |  |
| content | TEXT |  |
| status | TEXT | open|routed|discarded |
| routed_project_id | INTEGER |  |
| created_at | INTEGER |  |

### pushes

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| push_type | TEXT | daily_report|digest|alert|test |
| recipient_member_id | INTEGER |  |
| related_project_id | INTEGER |  |
| title | TEXT |  |
| body | TEXT |  |
| channel_platform | TEXT |  |
| status | TEXT | sent|failed|skipped |
| created_at | INTEGER |  |
| error | TEXT |  |
| message_id | TEXT |  |
| group_key | TEXT |  |

### settings

| 列 | 类型 | 说明 |
|---|---|---|
| key | TEXT |  |
| value | TEXT | JSON |
| updated_at | INTEGER |  |
| updated_by | INTEGER |  |

### audit_logs

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| member_id | INTEGER |  |
| action | TEXT |  |
| object_type | TEXT |  |
| object_id | TEXT |  |
| detail | TEXT | JSON |
| created_at | INTEGER |  |

### migrations_meta

| 列 | 类型 | 说明 |
|---|---|---|
| name | TEXT |  |
| applied_at | INTEGER |  |

### project_types

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| code | TEXT | 预置编码（v0.30/S31）：lianmai_365 | consulting_1v1 | afternoon_tea | internal_training；旧占位 software_delivery/consulting/custom 已停用（0017） |
| name | TEXT |  |
| description | TEXT |  |
| status | TEXT | active | disabled |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |
| init_prompt | TEXT |  |

### task_records

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| task_id | INTEGER |  |
| member_id | INTEGER |  |
| content | TEXT |  |
| created_at | INTEGER |  |

### bot_commands

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| message_id | TEXT |  |
| platform | TEXT |  |
| chat_id | TEXT |  |
| chat_type | TEXT |  |
| sender_open_id | TEXT |  |
| member_id | INTEGER |  |
| kind | TEXT |  |
| raw_text | TEXT |  |
| intent | TEXT |  |
| detail | TEXT |  |
| result | TEXT |  |
| llm_calls | INTEGER |  |
| duration_ms | INTEGER |  |
| created_at | INTEGER |  |

### bot_bind_codes

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| member_id | INTEGER |  |
| code_hash | TEXT |  |
| expires_at | INTEGER |  |
| used_at | INTEGER |  |
| created_at | INTEGER |  |

### calendar_sync

| 列 | 类型 | 说明 |
|---|---|---|
| project_id | INTEGER |  |
| calendar_event_id | TEXT | 飞书 event_id（创建成功后写入） |
| content_hash | TEXT | 期望事件内容摘要（标题/描述/起止日），变则 patch |
| synced_at | INTEGER | 最近一次成功同步时刻（epoch 毫秒） |
| last_error | TEXT | 最近一次 patch 失败原因（create 失败尚无映射行，错误只在同步结果回显） |

### task_refs

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| task_id | INTEGER |  |
| title | TEXT | 名称（如「部署 SOP」「验收知识库」） |
| url | TEXT | 链接（http/https；飞书文档/wiki 均可） |
| note | TEXT | 备注（可选：适用时机/范围） |
| created_by | INTEGER |  |
| created_at | INTEGER |  |
| deleted_at | INTEGER | 软删时刻（NULL=在用） |

### chat_sessions

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| member_id | INTEGER |  |
| title | TEXT |  |
| created_at | INTEGER |  |
| updated_at | INTEGER | 最后活跃时刻（列表排序） |
| deleted_at | INTEGER | 软删时刻（NULL=在用） |

### chat_messages

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| session_id | INTEGER |  |
| role | TEXT | user / assistant |
| content | TEXT |  |
| meta | TEXT | JSON：{result, llmCalls, queries, sql[], eventId?, writeKind?} |
| created_at | INTEGER |  |

### proposals

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| kind | TEXT |  |
| payload | TEXT | JSON（解析后的提议载荷） |
| summary | TEXT | 人话摘要（确认卡/消息展示） |
| status | TEXT | pending / effective / rejected |
| proposed_by | INTEGER |  |
| decided_by | INTEGER |  |
| decided_at | INTEGER |  |
| created_at | INTEGER |  |

### project_type_tasks

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| type_id | INTEGER |  |
| title | TEXT |  |
| sort_order | INTEGER |  |
| note | TEXT |  |

### bot_context_resets

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| platform | TEXT |  |
| chat_id | TEXT |  |
| member_id | INTEGER |  |
| message_id | TEXT | 触发清空的那条消息（审计溯源） |
| cleared_at | INTEGER |  |

### project_type_task_refs

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| type_task_id | INTEGER |  |
| title | TEXT | 名称（如「预热文案模板」「设备预检清单」） |
| url | TEXT | 链接（http/https；飞书文档/wiki 均可） |
| note | TEXT | 备注（可选：适用时机/范围） |
| sort_order | INTEGER |  |

### llm_calls

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| purpose | TEXT | extraction|routing|digest|closeout|draft|init_assign|chat（自由文本约定值） |
| project_id | INTEGER | 关联项目（可空；对话面/个人梳理无单项目语义） |
| provider | TEXT | 生效类别（deepseek|glm-coding；fake 注入时为适配器名） |
| model | TEXT |  |
| prompt_tokens | INTEGER | 上游 usage 返回时记录，无则 NULL |
| completion_tokens | INTEGER |  |
| duration_ms | INTEGER |  |
| ok | INTEGER | 1 成功 / 0 失败（error 记摘要） |
| error | TEXT |  |
| created_at | INTEGER |  |

### im_buffer

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| platform | TEXT |  |
| group_key | TEXT |  |
| message_id | TEXT | 全局去重键（网关重复投递/多源汇入幂等） |
| speaker_id | TEXT |  |
| speaker_label | TEXT |  |
| text | TEXT |  |
| ts | INTEGER | 消息时刻（epoch 毫秒） |
| consumed_at | INTEGER | 抽取排干时刻；NULL=待消费 |
| created_at | INTEGER |  |
| quote_text | TEXT |  |
| quote_speaker_id | TEXT |  |

### project_wiki_bindings

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER | 一项目绑一页 |
| space_id | TEXT | wiki 空间 id |
| node_token | TEXT | wiki 节点 token（绑定目标页面） |
| obj_token | TEXT | get_node 换出的 document_id（docx 写入用） |
| title | TEXT | 页面标题（展示/回执用） |
| created_by | INTEGER |  |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### wiki_archive_runs

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER |  |
| status | TEXT | running|done|failed |
| stage | TEXT | fetch|summarize|images|write|done（进度展示） |
| message_count | INTEGER | 参与汇总的有效文本消息数（已滤机器人/空文本） |
| chunk_count | INTEGER | LLM 分块数 |
| quotes_count | INTEGER | 入选金句数 |
| image_count | INTEGER | 成功归档图片数 |
| truncated | INTEGER | 量护栏触发截断/抽样 |
| first_block_id | TEXT | 本次生成区首块 block_id（幂等替换锚点） |
| page_url | TEXT | 完成后页面可点链接 |
| error | TEXT | failed 时中文原因 |
| created_by | INTEGER |  |
| created_at | INTEGER |  |
| finished_at | INTEGER |  |
| file_count | INTEGER |  |
| skipped_files | TEXT |  |

### scheduler_runs

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| task | TEXT |  |
| origin | TEXT |  |
| started_at | INTEGER |  |
| duration_ms | INTEGER |  |
| ok | INTEGER |  |
| summary | TEXT |  |
| member_id | INTEGER |  |
| created_at | INTEGER |  |

### task_day_records

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| task_id | INTEGER |  |
| day | TEXT | 北京日历日 YYYY-MM-DD（S19） |
| status | TEXT | 未做=无记录行（K64：不预生成实例） |
| note | TEXT | 当日执行备注（≤200 字，记录型字段） |
| operator_member_id | INTEGER |  |
| source | TEXT | web | bot（打卡来源通道） |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |
| operator_external_id | INTEGER |  |

### sales_records

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| message_id | TEXT | 源报单消息（溯源；非唯一——补发合流不建新行） |
| order_no | TEXT | 订单号（业务幂等键；空 = 报单未提供） |
| deal_day | TEXT | 北京日历日 YYYY-MM-DD（S19，汇总日界口径） |
| deal_ts | INTEGER | 成交日北京零点 epoch 毫秒（写表格 datetime 用） |
| amount | REAL | 成交金额（元；销售域金额对象，K79） |
| product | TEXT | 归一后产品名（名册见 engine/salesParser.js） |
| assistant | TEXT | 归一后小助手名（剥括号注释） |
| customer_nick | TEXT |  |
| customer_name | TEXT |  |
| customer_phone | TEXT |  |
| pay_platform | TEXT | 微信|支付宝|微店|线下|其他（空 = 未提供） |
| trade_no | TEXT | 付款账号或平台交易号 |
| self_owned | TEXT | 是|否（空 = 未提供，不猜） |
| distribution | TEXT | 是|否（空 = 未提供，不猜） |
| note | TEXT |  |
| source | TEXT | bot（群报单）| manual（人工录入，预留） |
| synced_record_id | TEXT | 多维表格 record_id（NULL = 未同步/失败待补推，S79-6） |
| synced_at | INTEGER |  |
| created_at | INTEGER |  |
| vouchers | TEXT |  |
| voucher_tokens | TEXT |  |

### sales_assistants

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| assistant_name | TEXT | 名册规范名（漫漫/光光…；初值=群昵称，配置台可改） |
| open_id | TEXT | 飞书用户（外部群成员，全局唯一稳定） |
| display_name | TEXT | 群昵称/显示名（初始化灌入，人工核对辅助） |
| status | TEXT |  |
| bound_at | INTEGER | confirmed 时刻 |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### ops_reports

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| message_id | TEXT | 最新修订的源消息（历史修订在 sales_messages 台账） |
| speaker_id | TEXT | 最新修订发言人 open_id（换人代报检测） |
| account | TEXT | 名册规范名 |
| day | TEXT | 北京日历日（S19） |
| reported_amount | REAL | 日报口径当日销售额——仅对账，绝不进成交统计 |
| products | TEXT |  |
| new_friends | INTEGER | 新增好友 |
| active_reach | INTEGER | 主动触达用户 |
| passive_reach | INTEGER | 被动触达用户 |
| moments_count | INTEGER | 朋友圈数量 |
| passive_interact | INTEGER | 被点赞评论互动 |
| active_interact | INTEGER | 主动点赞评论互动 |
| raw_summary | TEXT | 原文摘要（兜住未预期内容） |
| revision | INTEGER | 修订次数（重发=修正覆盖） |
| synced_record_id | TEXT | 多维表格行（修订后置空待 upsert） |
| synced_at | INTEGER |  |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### ops_leads

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| message_id | TEXT |  |
| account | TEXT | 归属账号（文本自带或发言人名册反查） |
| day | TEXT | 北京日历日 |
| wechat_name | TEXT |  |
| wechat_id | TEXT |  |
| intent_product | TEXT |  |
| source_channel | TEXT |  |
| lead_source | TEXT |  |
| raw_text | TEXT |  |
| synced_record_id | TEXT |  |
| created_at | INTEGER |  |

### sales_messages

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| message_id | TEXT |  |
| chat_id | TEXT |  |
| speaker_id | TEXT |  |
| text | TEXT |  |
| ts | INTEGER |  |
| status | TEXT |  |
| detail | TEXT |  |
| created_at | INTEGER |  |

### external_users

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER |  |
| platform | TEXT | feishu | wecom |
| open_id | TEXT | 平台 open_id（服务端可信身份，不按昵称识别） |
| name | TEXT | 称呼（加入时给的称呼 > 码备注 > 外部用户#id，牵头人可改） |
| status | TEXT | active=有效 revoked=已吊销 |
| bound_at | INTEGER | 最近一次加入时刻 |
| revoked_at | INTEGER | 吊销时刻（NULL=未吊销或已重新加入） |
| revoked_by | INTEGER | 吊销操作人 |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

### project_invites

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| project_id | INTEGER |  |
| token_hash | TEXT | 邀请码 sha256（归一化后），明文只在签发时回显一次 |
| label | TEXT | 备注名（可空，加入时未给称呼则用作称呼） |
| max_uses | INTEGER | 可用次数上限（1~200，大于 1 即群发自助加入） |
| used_count | INTEGER | 已使用次数（每次成功加入 +1） |
| expires_at | INTEGER | 过期时刻（签发后 24 小时） |
| revoked_at | INTEGER | 停用时刻（NULL=有效） |
| revoked_by | INTEGER | 停用操作人 |
| created_by | INTEGER | 签发人（项目牵头人或管理员） |
| created_at | INTEGER |  |

### standing_external_users

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER |  |
| platform | TEXT | feishu | wecom |
| open_id | TEXT | 平台 open_id（服务端可信身份） |
| name | TEXT | 称呼（各项目自动绑定时的缺省称呼；改名同步到各项目有效身份） |
| status | TEXT | active=有效 revoked=已停用 |
| revoked_at | INTEGER | 停用时刻（NULL=有效） |
| revoked_by | INTEGER | 停用操作人（系统管理员） |
| created_by | INTEGER | 加入名单的操作人 |
| created_at | INTEGER |  |
| updated_at | INTEGER |  |

## 枚举（值 ↔ 中文 label，双向对齐）

- **memberRole**: admin=系统管理员、member=成员
- **memberStatus**: active=在职、offboarded=离职
- **projectStatus**: active=进行中、closed=已结项、cancelled=已取消
- **projectTypeStatus**: active=启用、disabled=停用
- **projectKind**: delivery=交付项目、routine=常态项目
- **boardSpan**: week=周、biweek=双周、month=月
- **priority**: high=高、medium=中、low=低
- **taskStatus**: todo=未开始、doing=进行中、done=完成
- **taskKind**: work=工作、reminder=纯提醒、routine=常态打卡
- **dayStatus**: pending=未做、done=完成、skip=跳过
- **cadenceType**: daily=每日、weekly=每周、biweekly=每两周、monthly=每月
- **taskSource**: template=模板、manual=手动、extraction=抽取、suggestion=建议采纳
- **milestoneStatus**: planned=计划中、met=已达成、missed=已延误、cancelled=已取消
- **channelPlatform**: feishu=飞书、wecom=企业微信
- **channelType**: dedicated=专题渠道、general=通用群
- **externalUserStatus**: active=有效、revoked=已吊销
- **eventNature**: record=记录型、suggestion=建议型
- **eventType**: progress=进展、risk=风险、decision=决策、blocker=阻塞、finance=财务记录、schedule_change=排期变更、status_change=状态变更、suggestion=建议、owner_change=责任人变更、priority_change=优先级变更
- **eventStatus**: pending=待确认、effective=已生效、rejected=已驳回、expired=已超时
- **eventGenerator**: extraction=IM 抽取、digest=梳理建议、agent=Agent 口述、web=页面操作、system=系统
- **pushType**: daily_report=日报、digest=梳理、alert=预警、reminder=提醒、morning=晨报、test=测试
- **tokenScope**: read=只读、write=读写
- **botCommandKind**: command=指令、card=卡片回调、bot_reply=机器人回复
- **botCommandResult**: replied=已回复、clarified=已追问、guidance=绑定引导、bound=已绑定、card_sent=已发确认卡、confirmed=已确认生效、rejected=已驳回、refused_permission=权限不足、refused_quota=超出限额、refused_external=外部群拒答、refused_unregistered=未登记群拒答、ignored_unbound=未绑定忽略、ignored_dedup=重复忽略、refused_not_mentioned=未@机器人忽略、ignored_external=外部用户私聊忽略、no_llm=LLM 未配置、error=错误

<!--SCHEMA:END-->

## 里程碑建议示例（S4-3）

```sql
INSERT INTO project_events (project_id, business_time, created_at, nature, event_type, summary,
  source_platform, speaker_member_id, speaker_label, status, target_object, target_task_id,
  target_field, target_value, generated_by, pushed_to)
VALUES (<pid>, strftime('%s','now')*1000, strftime('%s','now')*1000, 'suggestion', 'schedule_change',
  '验收推迟到 2026-10-20', 'agent', <我>, '<我>', 'pending', 'milestone', <里程碑id>,
  'plan_date', '2026-10-20', 'agent', '[]');
```

用户在 Web 或 `POST /api/v1/events/<id>/confirm` 确认后生效。
