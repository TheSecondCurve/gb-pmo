#!/usr/bin/env node
// SKILL.md schema 区块生成器 + drift check（engineering-standards §4：不靠人记得跑）。
// 表结构从 migrations 解析（列注释保留），枚举从 engine/enums.js 导入。
// 用法：node scripts/gen-skill-schema.mjs [--check]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENUMS } from '../server/engine/enums.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const SKILL_FILE = path.join(ROOT, 'skills/gb-pmo/SKILL.md')

function parseTables() {
  const dir = path.join(ROOT, 'server/db/migrations')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  const tables = new Map()
  for (const f of files) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8')
    for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\)/g)) {
      const [, name, body] = m
      const cols = []
      for (let line of body.split('\n')) {
        line = line.trim()
        // K90 修复：旧正则 /^CREATE/i 会把 created_at（前 6 字母恰为 create）误当 DDL 语句过滤，只匹配真实表级约束
        if (!line || /^(?:PRIMARY\s+KEY|UNIQUE\s*\(|FOREIGN\s+KEY|CHECK\s*\(|CONSTRAINT\b)/i.test(line)) continue
        const colMatch = line.match(/^(\w+)\s+([A-Za-z]+)(.*)$/)
        if (!colMatch) continue
        const comment = (colMatch[3].match(/--\s*(.+)$/)?.[1] || '').trim()
        cols.push({ name: colMatch[1], type: colMatch[2].toUpperCase(), comment })
      }
      if (!tables.has(name)) tables.set(name, [])
      for (const c of cols) if (!tables.get(name).some((x) => x.name === c.name)) tables.get(name).push(c)
    }
    for (const m of sql.matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+) ([A-Za-z]+)(.*);/g)) {
      const [, tName, cName, type, rest] = m
      const comment = (rest.match(/--\s*(.+)$/)?.[1] || '').trim()
      if (!tables.has(tName)) tables.set(tName, [])
      if (!tables.get(tName).some((x) => x.name === cName)) tables.get(tName).push({ name: cName, type: type.toUpperCase(), comment })
    }
    // 后续迁移中的删表/删列要反映到最终结构（迁移按文件名序叠加解析）
    for (const m of sql.matchAll(/DROP TABLE (?:IF EXISTS )?(\w+)/g)) {
      tables.delete(m[1])
    }
    for (const m of sql.matchAll(/ALTER TABLE (\w+) DROP COLUMN (\w+)/g)) {
      const list = tables.get(m[1])
      if (list) tables.set(m[1], list.filter((c) => c.name !== m[2]))
    }
    for (const m of sql.matchAll(/ALTER TABLE (\w+) RENAME COLUMN (\w+) TO (\w+)/g)) {
      const col = tables.get(m[1])?.find((c) => c.name === m[2])
      if (col) col.name = m[3]
    }
    // K90：支持整表改名（如 0043 重建表 sales_messages_v2 → RENAME TO sales_messages），否则新表残留 _v2 名顶替真实表名
    for (const m of sql.matchAll(/ALTER TABLE (?:IF EXISTS )?(\w+)\s+RENAME\s+TO\s+(\w+)/gi)) {
      const [, oldName, newName] = m
      if (!tables.has(oldName)) continue
      const cols = tables.get(oldName)
      tables.delete(oldName)
      tables.set(newName, cols)
    }
  }
  return tables
}

function render() {
  const tables = parseTables()
  const lines = ['<!--SCHEMA:BEGIN（本区块由 scripts/gen-skill-schema.mjs 生成，勿手改；drift check 比对）-->']
  lines.push('', '## 数据表（snake_case，与 Agent SQL 端点直连的结构一致）', '')
  for (const [name, cols] of tables) {
    lines.push(`### ${name}`, '', '| 列 | 类型 | 说明 |', '|---|---|---|')
    for (const c of cols) lines.push(`| ${c.name} | ${c.type} | ${c.comment || ''} |`)
    lines.push('')
  }
  lines.push('## 枚举（值 ↔ 中文 label，双向对齐）', '')
  for (const [group, map] of Object.entries(ENUMS)) {
    lines.push(`- **${group}**: ${Object.entries(map).map(([v, l]) => `${v}=${l}`).join('、')}`)
  }
  lines.push('', '<!--SCHEMA:END-->')
  return lines.join('\n')
}

const HEADER = `---
name: gb-pmo
version: 0.1.2
description: 企业项目大脑——项目/任务/事件/成员的查询、维护与大脑功能触发
---

# gb-pmo 企业项目大脑 · Agent Skill

你是团队成员的 Agent，通过本 skill 读写项目大脑。所有数据全员透明（D1）。

## 快速开始

\`\`\`bash
# 1. 安装 skill（更新 = 重跑同一条命令）
curl -fsSL http://<服务器地址>/agent/skill/gb-pmo/install.sh | sh
# 2. 终端授权（密码只走终端，不经 Agent 对话；凭证存 ~/.gb-pmo/credentials.json）
curl -fsSL http://<服务器地址>/agent/login.sh | sh
# 3. 使用（安装目录下的 client.sh）
client.sh sql "SELECT id, name, status, priority FROM projects WHERE status = 'active'"
client.sh metrics
client.sh metric overdue_tasks '{"groupBy":"project"}'
client.sh action generate_person_digest '{}'
\`\`\`

## 端点与分工（D4：SQL + REST action 双通道）

| 用途 | 端点 | 说明 |
|---|---|---|
| 查询/写入 | \`POST /api/v1/agent/sql\` \`{"sql": "..."}\` | 单语句；读=SELECT/WITH/VALUES；写需 write scope（INSERT/UPDATE/DELETE） |
| 指标 | \`GET /api/v1/agent/metrics\` | 指标目录（定义卡） |
| 指标取数 | \`POST /api/v1/agent/metrics/query\` \`{"metric":"<id>","params":{}}\` | **指标类问题优先走这里**；自算 SQL 与端点不一致时以端点为准 |
| 触发 | \`POST /api/v1/agent/actions\` | 白名单（触发类）：trigger_extraction / generate_project_digest / generate_person_digest / push_report |
| 配置（S17-10） | \`POST /api/v1/agent/actions\` | 白名单（配置类，**仅系统管理员 PAT**，成员 403）：upsert_channel / delete_channel / put_setting / reset_channel_cursor / delete_project / replay_sales_pending / run_sales_bitable_sync（后两项见 S85） |
| 任务清单起草（S17-9，v0.18） | \`POST /api/v1/agent/actions\` | \`draft_task_list\`（write scope 即可，成员可用）：LLM 产任务清单草稿，**不落库**，供立项/类型编辑参考 |
| 任务删除（S36，v0.40） | \`POST /api/v1/agent/actions\` | \`delete_task\`（write scope 即可，成员可用）：任务软删留痕；**删任务一律走此 action，不要手写 UPDATE/DELETE tasks** |
| AI 初始分配（S39，v0.42；S44，v0.45 异步化；S64，v0.69 extra） | \`POST /api/v1/agent/actions\` | \`draft_init_assignments\`（可带 \`extra\`=本次追加要求）启动草案作业返回 draftId（不落库）→ \`GET /api/v1/agent/draft-init-assignments/:draftId?projectId=\` 轮询（read scope 即可）→ \`apply_init_assignments\` 同事务批量落库（write scope；**信任边界限定例外**：初始化分配可直写，仅限该 action） |

### 配置类 action 参数（S17-10）

- \`upsert_channel\` \`{platform: 'feishu'|'wecom', groupKey, name?, channelType: 'dedicated'|'general', projectId?}\`（专题渠道必填 projectId；新建绑定 cursor=绑定时刻，首拉不回灌历史，改绑不重置游标——S3-6/v0.24）
- \`delete_channel\` \`{id}\`
- \`put_setting\` \`{key, value}\`（key ∈ thresholds / push / scheduler / llm / chat / im.feishu / im.wecom / backup；scheduler 含 cron 与每任务 enabled 开关（信息更新对齐/预警/日报/项目日历同步/数据库备份），非法值 400 并指明字段；llm 按类别分开存储：value 传 \`{provider, apiKey?, baseUrl?, model?}\`，只作用于该类别子配置、其他类别不覆盖，provider=当前生效类别，S17-11 v0.15；backup=S3 兼容备份存储 \`{endpoint, region?, bucket, accessKeyId, secretAccessKey, prefix?, pathStyle?, keepCount?}\`（阿里云 OSS / Cloudflare R2 / MinIO，定时快照异地备份，S34））
- \`draft_task_list\` \`{name, description?}\` → \`{tasks: [...]}\`（LLM 按名称+说明产任务清单草稿，**不落库**；v0.18 起成员 write scope 可用。原 create_template / draft_template_tasks 已随任务模板对象裁撤移除——项目类型内嵌任务清单（project_type_tasks），类型创建走提议确认、配置台维护）
- \`reset_channel_cursor\` \`{channelId, days?}\`（默认 7，1~90；重置后下次抽取回看 N 天，重放会追加新事件流）
- \`replay_sales_pending\` \`{dryRun?, messageIds?, limit?, sendToGroup?, sync?, today?}\`（S85，v0.99.11，K90；**仅系统管理员 write PAT**）：重放历史 \`pending_fields\` 中的**确定性模板运营日报**（\`parseOpsReports\` 命中且非示范模板；**禁用 LLM**，非确定性闲聊即使点名 \`messageIds\` 也只记入 \`skipped\` 不落日报）；原地更新原 \`sales_messages\` 行（不新增行、不动游标），同 (account,day) 走修订覆盖；\`dryRun: true\` 用事务回滚预演（零落库、不发消息、不同步位表，但返回预演计数与 \`notices\`）；默认 \`sendToGroup=false\` 不向群里补发历史提醒、\`sync=true\` 重放后补推多维表运营/成交表
- \`run_sales_bitable_sync\` \`{}\`（S85/S86/S87，v0.99.11–v0.99.13；**仅系统管理员 write PAT**）：手动执行一次位表全量回灌（与每日 08:45 \`salesBitableSync\` 同引擎同幂等口径，结果含 attempted/inserted/updated/dupSkipped/blankSkipped/pipelineSkipped）。除「源消息ID 为空」的非管线行常规同步外，自动处理两类退款（**只改本地金额与备注/冲销，绝不物理删本地行**）：①「金额=数字 0 且备注含『已退款』」的退款行冲销本地已存在行；②**源表已删除的行**（完整全量拉取下，本地已同步 \`synced_record_id\` 不在源表 ID 集合中且尚未退款的行）自动按退款冲销置 0 并打专属标记。两类都含「已退款」标记，早报金额与单数自动排除；带删行专属标记的行若源 \`record_id\` 之后重新出现在多维表且金额 >0，会自动还原金额与备注。新行金额 ≤0 仍不插入
- \`delete_task\` \`{id}\`（S36，v0.40：任务软删——行保留、\`deleted_at\` 落值、落 \`task.delete\` 审计；任务参考资料一并软删，更新记录与讨论面历史事件保留；已删任务从列表/盘点/未指派/逾期/指标等一切读侧退出，结项校验不计；任务不存在/已删 404，项目结项/取消 409）
- \`delete_project\` \`{id}\`（S37，v0.41：**项目硬删除**——物理抹除项目及任务/事件/里程碑/参考资料/渠道绑定/日历映射全部数据，**不可恢复**；仅系统管理员 PAT；任意状态可直接删；唯一痕迹=\`project.hardDelete\` 审计快照。与「取消」的业务终态留痕语义不同，抹数据才用；不要经 SQL 端点手写 DELETE projects——FK 约束会拒绝且绕开审计）
- \`draft_init_assignments\` \`{projectId, extra?}\` → \`{draftId, status:'running'}\`（S39/v0.42，S44/v0.45 异步化，S64/v0.69 extra：LLM 按「类型初始化提示词 \`project_types.init_prompt\` → 项目补充要求 \`projects.init_extra\` → 本次追加 \`extra\`」三层要求 + 未完成任务清单 + 在职成员名册产草案（未配置层跳过），**不落库**；extra ≤2000 字；GLM 大输出要约 1~2 分钟，**必须轮询**）
- 草案轮询：\`GET /api/v1/agent/draft-init-assignments/<draftId>?projectId=<id>\`（read scope 即可）→ \`{status:'running', elapsedMs}\` / \`{status:'done', assignments, warnings}\`（assignments 覆盖全部未删未完成任务，遗漏任务=保持现状；非法任务/成员/日期行在 warnings）/ \`{status:'error', message}\`（错误以 200 载荷返回；作业 10 分钟有效期，过期 404 需重新发起。建议每 2~5s 轮询一次）
- \`apply_init_assignments\` \`{projectId, assignments: [{taskId, responsibleMemberId|null, planStartDate|null, planEndDate|null}]}\`（S39：每行=完整目标状态，单事务全量覆盖三字段；任务须属本项目未删除、成员须在职、日期真实日历日且止≥起——任一非法行整体 400 不落库；项目终态 409；落讨论面记录 + \`task.initAssign\` 审计。**初次分配推荐姿势**：先 draft 轮询拿草案给人过目（或按类型 init_prompt 自行推理），确认后调 apply）

## 工作守则（必须遵守）

1. **指标以 metrics 端点为准**（口径同源 dashboard）；明细与自由查询才用 SQL 端点。
2. **写 SQL 守则**：手动补 \`updated_at\`（epoch 毫秒）与审计需要的字段；软删不硬删（人员改 status='offboarded'，任务走 delete_task action 落 deleted_at，不要 DELETE）；403 不换字段重试；只改自己为责任人/牵头人的对象，跨人变更走建议。
3. **时间与时区（S19）**：日历日一律北京时区。SQL 中「今天」用「BJ_TODAY()」（可传 epoch 毫秒参数取该时刻的北京日）；不要写 date('now')/datetime('now')——那是 UTC 语义，凌晨会差一天，端点会 400 拒绝；时间戳一律 epoch 毫秒。
4. **LLM 信任边界**：口述更新一律 \`INSERT INTO project_events (nature='suggestion', status='pending', ...)\` 生成建议，等人在页面/接口确认；绝不直接 \`UPDATE tasks\` 改状态/日期/责任人。**例外一（S39/K21）**：初始化分配经 \`apply_init_assignments\` 直写（人显式发起、逐行校验、审计留痕）；**例外二（S64/K49）**：机器人面初始分配=触发 + 草案确认卡人审后生效（无直写）；其余任务变更仍走建议确认。另注意：v0.42 起任务责任人默认未指派（不再默认回填牵头人），新建/立项任务缺省 \`responsible_member_id\` 留 NULL。
5. 常用查询模式：
   - 「我本周的任务」：\`SELECT t.id, t.title, t.plan_end_date, p.name FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.responsible_member_id=<我> AND t.status IN ('todo','doing') AND t.deleted_at IS NULL\`
   - 「B 项目卡在哪」：看 project_events 最新 blocker/risk + 逾期未完任务（plan_end_date < BJ_TODAY() 且 status != 'done' 且 deleted_at IS NULL）。
   - **tasks 已删行（deleted_at 非空，S36）一切查询都要排除**（\`AND deleted_at IS NULL\`）——它们已退出任务面/指标/结项校验。
   - 任务状态固定三档：todo/doing/done（v0.6，无 blocked/cancelled）；任务相互独立，无前置依赖。
   - 「任务参考资料」（S23，SOP/知识库链接）：\`SELECT title, url FROM task_refs WHERE task_id=<id> AND deleted_at IS NULL\`；写入补 created_by/created_at，删除=软删（UPDATE task_refs SET deleted_at=<epoch毫秒>）；日报/预警/个人梳理推送会自动附带给责任人。
6. 建议事件的 target 字段组合：task → status/plan_start_date/plan_end_date/responsible_member_id；milestone → target_object='milestone' 且 plan_date/status（状态值 planned/met/missed/cancelled；met 自动落北京当天，其他状态清实际日期）。target_task_id 按 target_object 存任务或里程碑 id（历史字段名保留）。

`

const FOOTER = `
## 里程碑建议示例（S4-3）

\`\`\`sql
INSERT INTO project_events (project_id, business_time, created_at, nature, event_type, summary,
  source_platform, speaker_member_id, speaker_label, status, target_object, target_task_id,
  target_field, target_value, generated_by, pushed_to)
VALUES (<pid>, strftime('%s','now')*1000, strftime('%s','now')*1000, 'suggestion', 'schedule_change',
  '验收推迟到 2026-10-20', 'agent', <我>, '<我>', 'pending', 'milestone', <里程碑id>,
  'plan_date', '2026-10-20', 'agent', '[]');
\`\`\`

用户在 Web 或 \`POST /api/v1/events/<id>/confirm\` 确认后生效。
`

const next = HEADER + '\n' + render() + '\n' + FOOTER

if (process.argv.includes('--check')) {
  const cur = fs.existsSync(SKILL_FILE) ? fs.readFileSync(SKILL_FILE, 'utf8') : ''
  if (cur !== next) {
    console.error('gen-skill-schema: FAIL — SKILL.md 与 migrations/enums 存在漂移，运行 npm run gen:skill 重新生成')
    process.exit(1)
  }
  console.log('gen-skill-schema: OK — SKILL.md 与 migrations/enums 对齐')
} else {
  fs.mkdirSync(path.dirname(SKILL_FILE), { recursive: true })
  fs.writeFileSync(SKILL_FILE, next)
  console.log(`gen-skill-schema: written ${path.relative(ROOT, SKILL_FILE)}`)
}
