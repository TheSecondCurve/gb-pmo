import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp } from './helpers.mjs'
import { BOT_SECRET as SECRET, scriptedLlm, makeRecorder, makeMsgFactory, flattenPost, flattenCard } from './bot-kit.mjs'
import { handleBotEvent } from '../brain/bot/command.js'
import * as ext from '../engine/externalUsers.js'
import { createProject } from '../engine/projects.js'
import { upsertChannel } from '../engine/tasks.js'
import { listEvents } from '../engine/events.js'
import { runExtraction } from '../brain/extract.js'
import { setSetting } from '../engine/settings.js'
import { today } from '../db/time.js'

// PRD S88（v0.99.14，K93）— 外部群作为项目专题群：飞书外部群（chat.external）按登记状态分流——
// 未登记 / 通用外部群仍拒答（fail-closed）；外部专题群放行：成员「项目内收口」（禁全库 SQL / 跨项目读写），
// 外部用户 S82 白名单 + 项目 Brief，群消息照常抽取；未登记外部群对成员开「登记模式」（登记 / 快速立项，无读工具）；
// 私聊对外部用户只留 /join /help，其余静默。所有边界在代码层（pipeline.makeExecTool / tools.runWriteTool）把守。

const recorder = makeRecorder()
const { p2p, group } = makeMsgFactory('om_s88')
const textOf = (m) => m.text ?? (m.post ? flattenPost(m.post) : m.card ? flattenCard(m.card) : '')
const fakeLlm = (handler) => ({ name: 'fake', complete: async (m) => handler(m) })
const channelRow = (db, chatId) => db.prepare('SELECT * FROM channels WHERE platform = ? AND group_key = ?').get('feishu', chatId)

let ctx
beforeAll(async () => { ctx = await setupApp() })
afterAll(() => ctx?.db.close())

describe('S88 外部群作为项目专题群', () => {
  let A // 本群项目（交付）——外部专题群 oc_extp 绑定它
  let B // 他项目（交付）——跨项目对照
  let R // 常态项目——外部用户主场景，外部专题群 oc_extr 绑定它
  let Q // 他项目（常态）——外部用户绑定对照
  let aTask, bTask, rTask

  /** 成员在外部专题群 @机器人 的一次对话（脚本化 LLM）。 */
  const say = async (script, { openId = 'fs_zhang', chatId = 'oc_extp', text = '@bot 看一下', extra = {}, opts = {} } = {}) => {
    const { llm, calls } = scriptedLlm(...script)
    const rec = recorder()
    const evt = group(openId, chatId, text, { mentioned: true, external: true, ...extra })
    const out = await handleBotEvent(ctx.db, evt, { llm, send: rec.send, secret: SECRET, ...opts })
    return { out, text: rec.sent.map(textOf).join('\n'), calls, evt }
  }
  const toolResult = (calls, i = 1) => calls[i].at(-1).content
  const sysPrompt = (calls) => calls[0][0].content

  it('S88-1: 未登记外部群——非成员静默 refused_external（不落缓冲、不回查引用）；成员受 answerUnregisteredGroups 约束、关闭后拒答；通用外部群任何人拒答', async () => {
    const db = ctx.db
    let resolved = 0
    const resolveQuote = async () => { resolved++; return { messageId: 'om_q', speakerId: 'fs_li', text: '被引用的原文' } }
    // 非成员 @机器人 → 静默拒答，不回查被引用原文
    for (const openId of ['ou_stranger', 'ou_stranger2']) {
      const rec = recorder()
      const out = await handleBotEvent(db, group(openId, 'oc_unreg_ext', '@bot 你好', { mentioned: true, external: true, parentId: 'om_q' }), { llm: scriptedLlm().llm, send: rec.send, secret: SECRET, resolveQuote })
      expect(out.result, openId).toBe('refused_external')
      expect(rec.sent, openId).toHaveLength(0)
    }
    expect(resolved).toBe(0) // 未登记外部群不抓取任何内容
    // 非 @ 消息不落缓冲（成员 / 非成员皆是）
    await handleBotEvent(db, group('fs_zhang', 'oc_unreg_ext', '外部群闲聊', { mentioned: false, external: true, parentId: 'om_q' }), { send: async () => ({}), secret: SECRET, resolveQuote })
    expect(resolved).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM im_buffer WHERE group_key = ?').get('oc_unreg_ext').n).toBe(0)
    // 通用外部群（channel_type=general）无单一项目作用域 → 拒答
    upsertChannel(db, { platform: 'feishu', groupKey: 'oc_extgen', channelType: 'general' }, ctx.members.admin.id)
    const rec3 = recorder()
    const out3 = await handleBotEvent(db, group('fs_zhang', 'oc_extgen', '@bot 我的项目', { mentioned: true, external: true }), { llm: scriptedLlm().llm, send: rec3.send, secret: SECRET })
    expect(out3.result).toBe('refused_external')
    expect(rec3.sent).toHaveLength(0)
    // 登记模式受 answerUnregisteredGroups 开关约束：关闭后成员的登记尝试按未登记群拒答，不落渠道行
    setSetting(db, 'im.feishu', { answerUnregisteredGroups: false })
    const rec4 = recorder()
    const out4 = await handleBotEvent(db, group('fs_zhang', 'oc_unreg_ext', '@bot 这是客户A系统的群', { mentioned: true, external: true }), { llm: scriptedLlm().llm, send: rec4.send, secret: SECRET })
    expect(out4.result).toBe('refused_unregistered')
    expect(rec4.sent).toHaveLength(0)
    expect(channelRow(db, 'oc_unreg_ext')).toBeUndefined()
    setSetting(db, 'im.feishu', { answerUnregisteredGroups: true })
  })

  it('S88-2: 登记模式（未登记外部群·成员）——按项目名登记（精确→唯一包含，多义/零命中不列名）；非牵头人被拒；/init 可用；无读工具、prompt 不含 schema；/my 回登记引导', async () => {
    const db = ctx.db
    const m = ctx.members
    A = createProject(db, { name: '客户A系统', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31' }, m.admin.id)
    aTask = A.tasks[0]
    // 牵头人按项目名登记 → 直写渠道 + 回执
    const r1 = await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectName: '客户A系统', chatName: '客户A外部群' } })], { chatId: 'oc_bind_ext', text: '这是客户A系统的群', extra: { chatTitle: '客户A外部群' } })
    expect(r1.out.result).toBe('replied')
    expect(r1.text).toContain('已绑定为项目「客户A系统」')
    const ch = channelRow(db, 'oc_bind_ext')
    expect(ch.channel_type).toBe('dedicated')
    expect(ch.project_id).toBe(A.id)
    expect(Number(ch.cursor)).toBeGreaterThan(0)
    // 唯一包含匹配
    const r1b = await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectName: 'A系统' } })], { chatId: 'oc_bind_ext2', text: '这是A系统的群' })
    expect(r1b.out.result).toBe('replied')
    expect(channelRow(db, 'oc_bind_ext2').project_id).toBe(A.id)
    // 非牵头人 / 非管理员被拒
    const r2 = await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectName: '客户A系统' } })], { openId: 'fs_li', chatId: 'oc_bind_ext3', text: '这是客户A系统的群' })
    expect(r2.out.result).toBe('refused_permission')
    expect(channelRow(db, 'oc_bind_ext3')).toBeUndefined()
    // 多义：拒绝且不列项目名
    createProject(db, { name: '共同甲项目', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31' }, m.admin.id)
    createProject(db, { name: '共同乙项目', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31' }, m.admin.id)
    const r3 = await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectName: '共同' } })], { chatId: 'oc_bind_ext4', text: '这是共同项目的群' })
    expect(r3.out.result).toBe('refused_permission')
    expect(r3.text).toContain('多个项目')
    expect(r3.text).not.toContain('共同甲项目')
    expect(r3.text).not.toContain('共同乙项目')
    expect(channelRow(db, 'oc_bind_ext4')).toBeUndefined()
    // 零命中
    const r4 = await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectName: '不存在的项目' } })], { chatId: 'oc_bind_ext5', text: '这是不存在的项目的群' })
    expect(r4.out.result).toBe('refused_permission')
    expect(r4.text).toContain('没有找到')
    // 模型被诱导跑读工具 / 其余写类型 → 工具层拒绝（登记模式零读工具、写仅两类）；system prompt 不含 schema
    // （scriptedLlm 记录的是同一 messages 数组引用，at(-1) 恒为最后一个工具结果——每个动作单独一轮会话；
    //   写动作在 agent 循环里即终止，拒绝写的 refused 对象直接作回执）
    for (const act of [
      { action: 'query', sql: 'SELECT name FROM projects' },
      { action: 'brief', projectId: A.id },
    ]) {
      const r = await say([JSON.stringify(act), JSON.stringify({ action: 'reply', text: '本群尚未登记' })], { chatId: 'oc_bind_ext6', text: '项目现在怎么样' })
      expect(r.out.result, act.action).toBe('replied')
      expect(toolResult(r.calls), act.action).toContain('未登记')
    }
    const rW = await say([JSON.stringify({ action: 'write', kind: 'record_event', payload: { summary: '诱导登记' } })], { chatId: 'oc_bind_ext6', text: '登记进展：诱导登记' })
    expect(rW.out.result).toBe('refused_permission')
    expect(rW.text).toContain('未登记')
    expect(rW.text).not.toContain('操作完成')
    const r5 = await say([JSON.stringify({ action: 'reply', text: '本群尚未登记' })], { chatId: 'oc_bind_ext6', text: '项目现在怎么样' })
    expect(sysPrompt(r5.calls)).not.toContain('数据库 schema')
    expect(sysPrompt(r5.calls)).toContain('外部群')
    expect(sysPrompt(r5.calls)).not.toContain('"action":"query"')
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_events WHERE summary = ?').get('诱导登记').n).toBe(0)
    // /init 快速立项一条链（群名做项目名、绑本群）
    const recInit = recorder()
    const outInit = await handleBotEvent(db, group('fs_zhang', 'oc_bind_ext7', '/init lianmai_365', { mentioned: true, external: true, chatTitle: '外部群新项目' }), { send: recInit.send, secret: SECRET })
    expect(outInit.result).toBe('replied')
    expect(recInit.sent.map(textOf).join('\n')).toContain('快速立项完成')
    const chInit = channelRow(db, 'oc_bind_ext7')
    expect(chInit.channel_type).toBe('dedicated')
    expect(db.prepare('SELECT name FROM projects WHERE id = ?').get(chInit.project_id).name).toBe('外部群新项目')
    // 成员斜杠：/my /morning 回登记引导（不进成员处理器、不查库）；/help 标明未登记并给出 chat_id
    const recMy = recorder()
    const outMy = await handleBotEvent(db, group('fs_li', 'oc_bind_ext6', '/my', { mentioned: true, external: true }), { send: recMy.send, secret: SECRET })
    expect(outMy.result).toBe('replied')
    expect(recMy.sent.map(textOf).join('\n')).toContain('登记')
    const recM = recorder()
    const outM = await handleBotEvent(db, group('fs_li', 'oc_bind_ext6', '/morning', { mentioned: true, external: true }), { send: recM.send, secret: SECRET })
    expect(outM.result).toBe('replied')
    expect(recM.sent.map(textOf).join('\n')).not.toContain('晨报') // 不产晨报（无读能力）
    const recH = recorder()
    const outH = await handleBotEvent(db, group('fs_li', 'oc_bind_ext6', '/help', { mentioned: true, external: true }), { send: recH.send, secret: SECRET })
    expect(outH.result).toBe('replied')
    const h = recH.sent.map(textOf).join('\n')
    expect(h).toContain('尚未登记')
    expect(h).toContain('oc_bind_ext6')
    expect(h).not.toContain('/my')
  })

  it('S88-3: 外部专题群抽取——非 @ 消息照常落 im_buffer（外部专题群回查被引用原文）；runExtraction 排干后按内部专题群同管线产事件并标消费', async () => {
    const db = ctx.db
    upsertChannel(db, { platform: 'feishu', groupKey: 'oc_extp', channelType: 'dedicated', projectId: A.id }, ctx.members.admin.id)
    const resolveQuote = async (id) => ({ messageId: id, speakerId: 'fs_li', text: '被引用的原文' })
    const send = async () => ({})
    const r1 = await handleBotEvent(db, group('fs_zhang', 'oc_extp', '方案已发给客户', { mentioned: false, external: true, parentId: 'om_s88_q1' }), { send, secret: SECRET, resolveQuote })
    expect(r1.result).toBe('refused_not_mentioned')
    const rows = db.prepare('SELECT * FROM im_buffer WHERE group_key = ? ORDER BY id').all('oc_extp')
    expect(rows.length).toBe(1)
    expect(rows[0].quote_text).toBe('被引用的原文')
    expect(rows[0].quote_speaker_id).toBe('fs_li')
    expect(rows[0].consumed_at).toBeNull()
    const llm = fakeLlm(() => JSON.stringify({ events: [{ nature: 'record', eventType: 'progress', summary: '外部群缓冲进展', confidence: 0.9 }] }))
    const res = await runExtraction(db, {}, { llm })
    expect(res.channels.some((c) => c.platform === 'feishu')).toBe(true)
    const after = db.prepare('SELECT * FROM im_buffer WHERE group_key = ?').all('oc_extp')
    expect(after.every((r) => r.consumed_at !== null)).toBe(true)
    const evt = db.prepare('SELECT * FROM project_events WHERE source_ref = ?').get(rows[0].message_id)
    expect(evt).toBeTruthy()
    expect(evt.project_id).toBe(A.id)
    expect(evt.summary).toBe('外部群缓冲进展')
    // 抽取回执不会发给机器人自己的消息（S20-10 语义不变）：缓冲里的机器人回复不重复产事件——此处仅验证不抛错
  })

  it('S88-4: 成员·收口读——query/metric 不执行并回说明；brief/inventory/morning 强制本群项目、显式他项目拒绝；recent_chat/minutes 限本群；system prompt 不含 schema 与 query/metric/create_project/trigger 行', async () => {
    const db = ctx.db
    const m = ctx.members
    B = createProject(db, { name: '他项目B', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31' }, m.admin.id)
    bTask = B.tasks[0]
    expect(bTask.title).toBe(aTask.title) // 同模板同名任务：定域断言必须按任务 id 而非标题
    // query / metric → 工具层拒绝说明（不执行）
    const r1 = await say([JSON.stringify({ action: 'query', sql: 'SELECT name FROM members' }), JSON.stringify({ action: 'reply', text: '不可用' })])
    expect(toolResult(r1.calls)).toContain('外部群')
    expect(toolResult(r1.calls)).not.toContain('张三') // SQL 未执行（成员名不出现）
    const r2 = await say([JSON.stringify({ action: 'metric', id: 'overdue_tasks' }), JSON.stringify({ action: 'reply', text: '不可用' })])
    expect(toolResult(r2.calls)).toContain('外部群')
    // brief 缺省 → 本群项目；显式他项目 → 拒绝
    const r3 = await say([JSON.stringify({ action: 'brief' }), JSON.stringify({ action: 'reply', text: '概况' })])
    expect(toolResult(r3.calls)).toContain('客户A系统')
    expect(toolResult(r3.calls)).not.toContain('他项目B')
    const r4 = await say([JSON.stringify({ action: 'brief', projectId: B.id }), JSON.stringify({ action: 'reply', text: '概况' })])
    expect(toolResult(r4.calls)).toContain('外部群')
    expect(toolResult(r4.calls)).not.toContain('他项目B')
    // inventory / morning 同样定域本群（同模板任务同名，按 id 判定）
    const r5 = await say([JSON.stringify({ action: 'inventory' }), JSON.stringify({ action: 'reply', text: '清单' })])
    expect(r5.text).toBe('清单')
    expect(toolResult(r5.calls)).toMatch(new RegExp(`#${aTask.id}(?!\\d)`))
    expect(toolResult(r5.calls)).not.toMatch(new RegExp(`#${bTask.id}(?!\\d)`))
    expect(toolResult(r5.calls)).not.toContain('他项目B')
    const r6 = await say([JSON.stringify({ action: 'morning', projectId: B.id }), JSON.stringify({ action: 'reply', text: '晨报' })])
    expect(toolResult(r6.calls)).toContain('外部群')
    expect(toolResult(r6.calls)).not.toContain('他项目B')
    // system prompt：标明外部群、不含 schema 与全库/立项/触发动作行
    const sys = sysPrompt(r1.calls)
    expect(sys).toContain('外部群')
    expect(sys).toContain('客户A系统')
    expect(sys).not.toContain('数据库 schema')
    expect(sys).not.toContain('"action":"query"')
    expect(sys).not.toContain('"action":"metric"')
    expect(sys).not.toContain('create_project')
    expect(sys).not.toContain('"kind":"trigger"')
    expect(sys).toContain('"action":"brief"')
    expect(sys).toContain('"action":"write","kind":"record_event"')
  })

  it('S88-5: 成员·收口写——trigger/quick_create_project/create_project/create_project_type 拒绝；其余类型 projectId 缺省强制本群项目、显式他项目（含 items[]）拒绝；suggest_event 目标属他项目拒绝；本项目内登记/建任务/改状态正常生效', async () => {
    const db = ctx.db
    const m = ctx.members
    // 非项目作用域类型一律拒绝
    for (const act of [
      { action: 'write', kind: 'trigger', payload: { name: 'trigger_extraction' } },
      { action: 'write', kind: 'quick_create_project', payload: { name: 'X' } },
      { action: 'write', kind: 'propose', payload: { kind: 'create_project', name: 'X', typeCode: 'lianmai_365', leadMemberId: m.lead.id } },
      { action: 'write', kind: 'propose', payload: { kind: 'create_project_type', code: 'x9', name: 'X9', tasks: [] } },
    ]) {
      const r = await say([JSON.stringify(act)])
      expect(r.out.result, act.kind).toBe('refused_permission')
      expect(r.text).toContain('外部群')
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_types WHERE code = ?').get('x9').n).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM projects WHERE name = ?').get('X').n).toBe(0)
    // record_event：缺省 → 本群项目；显式他项目 → 拒绝
    const e1 = await say([JSON.stringify({ action: 'write', kind: 'record_event', payload: { summary: '外部群里登记的进展' } })])
    expect(e1.out.result).toBe('replied')
    expect(e1.text).toContain('已登记')
    expect(db.prepare('SELECT project_id FROM project_events WHERE summary = ?').get('外部群里登记的进展').project_id).toBe(A.id)
    const e2 = await say([JSON.stringify({ action: 'write', kind: 'record_event', payload: { projectId: B.id, summary: '塞进他项目' } })])
    expect(e2.out.result).toBe('refused_permission')
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_events WHERE summary = ?').get('塞进他项目').n).toBe(0)
    // add_task：缺省 → 本群；显式他项目 → 拒绝
    const t1 = await say([JSON.stringify({ action: 'write', kind: 'propose', payload: { kind: 'add_task', title: '外部群建的任务' } })])
    expect(t1.out.result).toBe('replied')
    expect(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title = ? AND project_id = ?').get('外部群建的任务', A.id).n).toBe(1)
    const t2 = await say([JSON.stringify({ action: 'write', kind: 'propose', payload: { kind: 'add_task', projectId: B.id, title: '塞进他项目的任务' } })])
    expect(t2.out.result).toBe('refused_permission')
    expect(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title = ?').get('塞进他项目的任务').n).toBe(0)
    // suggest_event：目标属他项目 → 拒绝（强制 projectId 后复用「不属于该项目」校验，按既有校验失败口径回执）；批量 items 混入他项目 → 仅他项目项失败
    const s1 = await say([JSON.stringify({ action: 'write', kind: 'suggest_event', payload: { targetTaskId: bTask.id, targetField: 'status', targetValue: 'done' } })])
    expect(s1.out.result).toBe('replied')
    expect(s1.text).toContain('不属于该项目')
    expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(bTask.id).status).toBe(bTask.status)
    const aNew = db.prepare("SELECT id, status FROM tasks WHERE title = '外部群建的任务'").get()
    const s2 = await say([JSON.stringify({ action: 'write', kind: 'suggest_event', payload: { items: [
      { targetTaskId: aNew.id, targetField: 'status', targetValue: 'done' },
      { targetTaskId: bTask.id, targetField: 'status', targetValue: 'done' },
    ] } })])
    expect(s2.out.result).toBe('replied')
    expect(s2.text).toContain('失败 1 项')
    expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(aNew.id).status).toBe('done')
    expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(bTask.id).status).toBe(bTask.status)
    // checkin_task：显式他项目 → 收口守卫拒绝，不会落到他项目
    const c1 = await say([JSON.stringify({ action: 'write', kind: 'checkin_task', payload: { projectId: B.id, taskTitle: '看资讯' } })])
    expect(c1.out.result).toBe('refused_permission')
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_day_records').get().n).toBe(0)
    // bind_channel 不受限（它定义作用域）：牵头人（A、B 均为张三）可把本群改绑到 B，收口随之切换
    const re2 = await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectId: B.id } })], { text: '这是他项目B的群' })
    expect(re2.out.result).toBe('replied')
    expect(channelRow(db, 'oc_extp').project_id).toBe(B.id)
    const bNow = await say([JSON.stringify({ action: 'brief' }), JSON.stringify({ action: 'reply', text: '概况' })])
    expect(toolResult(bNow.calls)).toContain('他项目B')
    expect(toolResult(bNow.calls)).not.toContain('客户A系统')
    // 复位：改回 A，供后续用例使用
    await say([JSON.stringify({ action: 'write', kind: 'bind_channel', payload: { projectId: A.id } })], { text: '这是客户A系统的群' })
    expect(channelRow(db, 'oc_extp').project_id).toBe(A.id)
  })

  it('S88-6: 成员·斜杠——/my /risk 回「外部群不提供跨项目视图」；/morning /tasks 定域本群；/init 维持「本群已绑定」拒绝；/help 标明外部群规则', async () => {
    const db = ctx.db
    const slash = async (text) => {
      const rec = recorder()
      const out = await handleBotEvent(db, group('fs_zhang', 'oc_extp', text, { mentioned: true, external: true, chatTitle: '客户A外部群' }), { send: rec.send, secret: SECRET })
      return { out, text: rec.sent.map(textOf).join('\n') }
    }
    const my = await slash('/my')
    expect(my.out.result).toBe('refused_permission')
    expect(my.text).toContain('跨项目视图')
    const risk = await slash('/risk')
    expect(risk.out.result).toBe('refused_permission')
    expect(risk.text).toContain('跨项目视图')
    const mo = await slash('/morning')
    expect(mo.out.result).toBe('replied')
    expect(mo.text).toContain('客户A系统')
    expect(mo.text).not.toContain('他项目B')
    const tasks = await slash('/tasks')
    expect(tasks.out.result).toBe('replied')
    expect(tasks.text).toContain('客户A系统')
    expect(tasks.text).toMatch(new RegExp(`#${aTask.id}(?!\\d)`))
    expect(tasks.text).not.toMatch(new RegExp(`#${bTask.id}(?!\\d)`))
    const init = await slash('/init lianmai_365')
    expect(init.out.result).toBe('replied') // 斜杠处理器把 refused 文本按 replied 回执（既有口径）
    expect(init.text).toContain('本群已绑定为项目')
    const help = await slash('/help')
    expect(help.out.result).toBe('replied')
    expect(help.text).toContain('外部群')
    expect(help.text).not.toContain('/my')
    expect(help.text).not.toContain('/init')
    expect(help.text).toContain('/morning')
  })

  it('S88-7: 外部用户·外部专题群——inventory/brief 强制本项目、checkin/record 生效归因外部身份；其余读写拒绝；绑定他项目或未绑定 → ignored_unbound；/join 在外部专题群可用；/help 含 Brief', async () => {
    const db = ctx.db
    const m = ctx.members
    R = createProject(db, { name: '私域营运常态', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['看资讯', '周报整理'] }, m.admin.id)
    rTask = R.tasks[0]
    Q = createProject(db, { name: '他项目常态', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['看资讯'] }, m.admin.id)
    upsertChannel(db, { platform: 'feishu', groupKey: 'oc_extr', channelType: 'dedicated', projectId: R.id }, m.admin.id)
    const wang = ext.consumeInvite(db, ext.issueInvite(db, R.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_wang', name: '王老师' }).externalUser
    // inventory / brief 强制本项目（显式给他项目 id 也回到本项目）
    const inv = await say([JSON.stringify({ action: 'inventory', projectId: Q.id }), JSON.stringify({ action: 'reply', text: '清单' })], { openId: 'ou_wang', chatId: 'oc_extr', text: '有哪些任务' })
    expect(toolResult(inv.calls)).toContain('周报整理')
    expect(toolResult(inv.calls)).toContain('私域营运常态')
    const br = await say([JSON.stringify({ action: 'brief', projectId: Q.id }), JSON.stringify({ action: 'reply', text: '概况' })], { openId: 'ou_wang', chatId: 'oc_extr', text: '项目现在怎么样' })
    expect(toolResult(br.calls)).toContain('私域营运常态')
    expect(toolResult(br.calls)).not.toContain('他项目常态')
    // checkin / record 生效并归因外部身份
    const ck = await say([JSON.stringify({ action: 'write', kind: 'checkin_task', payload: { taskTitle: '看资讯', note: '读了三篇' } })], { openId: 'ou_wang', chatId: 'oc_extr', text: '看资讯打卡' })
    expect(ck.out.result).toBe('replied')
    expect(ck.text).toContain('已打卡')
    const day = db.prepare('SELECT * FROM task_day_records WHERE task_id = ? AND day = ?').get(rTask.id, today())
    expect(day.operator_external_id).toBe(wang.id)
    expect(day.operator_member_id).toBeNull()
    const rec = await say([JSON.stringify({ action: 'write', kind: 'record_event', payload: { summary: '外部群里王老师的进展' } })], { openId: 'ou_wang', chatId: 'oc_extr', text: '登记进展：外部群里王老师的进展' })
    expect(rec.out.result).toBe('replied')
    expect(db.prepare('SELECT speaker_external_id, speaker_label FROM project_events WHERE summary = ?').get('外部群里王老师的进展')).toEqual({ speaker_external_id: wang.id, speaker_label: '王老师' })
    // 其余读写仍拒绝
    const q = await say([JSON.stringify({ action: 'query', sql: 'SELECT name FROM members' }), JSON.stringify({ action: 'reply', text: '不可用' })], { openId: 'ou_wang', chatId: 'oc_extr', text: '成员有哪些' })
    expect(toolResult(q.calls)).toContain('外部用户不可用')
    const w = await say([JSON.stringify({ action: 'write', kind: 'suggest_event', payload: { targetTaskId: rTask.id, targetField: 'status', targetValue: 'done' } })], { openId: 'ou_wang', chatId: 'oc_extr', text: '把看资讯标为完成' })
    expect(w.out.result).toBe('refused_permission')
    // 绑定他项目的外部用户 / 未绑定账号 → 静默 ignored_unbound
    ext.consumeInvite(db, ext.issueInvite(db, Q.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_other', name: '别项目的' })
    for (const openId of ['ou_other', 'ou_stranger']) {
      const r = await say([JSON.stringify({ action: 'reply', text: '不该回复' })], { openId, chatId: 'oc_extr', text: '项目怎么样' })
      expect(r.out.result, openId).toBe('ignored_unbound')
      expect(r.text).toBe('')
      expect(r.calls).toHaveLength(0)
    }
    // /join 在外部专题群可用——跨租户人员获得身份的入口
    const code = ext.issueInvite(db, R.id, {}, m.lead).code
    const rj = await say([], { openId: 'ou_new', chatId: 'oc_extr', text: `/join ${code} 新同学` })
    expect(rj.out.result).toBe('bound')
    expect(rj.text).toContain('已加入项目')
    expect(db.prepare('SELECT name FROM external_users WHERE project_id = ? AND open_id = ?').get(R.id, 'ou_new').name).toBe('新同学')
    // /help 含 Brief
    const rh = await say([], { openId: 'ou_wang', chatId: 'oc_extr', text: '/help' })
    expect(rh.out.result).toBe('replied')
    expect(rh.text).toContain('Brief')
    expect(rh.text).toContain('打卡')
  })

  it('S88-8: 私聊静默——外部用户私聊自然语言与其余斜杠 → 静默 ignored_external（零发送、LLM 零调用）；/join /help 正常；未绑定账号维持绑定引导；成员私聊不受影响', async () => {
    const db = ctx.db
    for (const text of ['看资讯打卡', '/morning', '/my', '/new']) {
      const rec = recorder()
      const { llm, calls } = scriptedLlm(JSON.stringify({ action: 'reply', text: '不该被调用' }))
      const out = await handleBotEvent(db, p2p('ou_wang', text), { llm, send: rec.send, secret: SECRET })
      expect(out.result, text).toBe('ignored_external')
      expect(rec.sent, text).toHaveLength(0)
      expect(calls, text).toHaveLength(0)
    }
    const recH = recorder()
    const outH = await handleBotEvent(db, p2p('ou_wang', '/help'), { send: recH.send, secret: SECRET })
    expect(outH.result).toBe('replied')
    expect(recH.sent.map(textOf).join('\n')).toContain('打卡')
    const code = ext.issueInvite(db, Q.id, {}, ctx.members.lead).code
    const recJ = recorder()
    const outJ = await handleBotEvent(db, p2p('ou_wang', `/join ${code} 王老师`), { send: recJ.send, secret: SECRET })
    expect(outJ.result).toBe('bound')
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_users WHERE open_id = ? AND project_id = ?').get('ou_wang', Q.id).n).toBe(1)
    // 未绑定账号私聊 → 既有绑定引导
    const recU = recorder()
    const outU = await handleBotEvent(db, p2p('ou_nobody', '我的任务'), { llm: scriptedLlm().llm, send: recU.send, secret: SECRET })
    expect(outU.result).toBe('guidance')
    expect(recU.sent[0].text).toContain('/bind')
    // 成员私聊不受影响：全库 query 照常执行、system prompt 含 schema
    const { llm, calls } = scriptedLlm(
      JSON.stringify({ action: 'query', sql: 'SELECT name FROM members' }),
      JSON.stringify({ action: 'reply', text: '张三 李四' }),
    )
    const recM = recorder()
    const outM = await handleBotEvent(db, p2p('fs_zhang', '成员有哪些'), { llm, send: recM.send, secret: SECRET })
    expect(outM.result).toBe('replied')
    expect(calls[0][0].content).toContain('数据库 schema')
    expect(toolResult(calls)).toContain('张三')
  })

  it('S88-9: 内部群零回归——内部专题群成员 query 照常执行、system prompt 含 schema 与全量动作；外部用户在内部专题群仍走 S82 白名单（brief 放行）', async () => {
    const db = ctx.db
    upsertChannel(db, { platform: 'feishu', groupKey: 'oc_int_p', channelType: 'dedicated', projectId: A.id }, ctx.members.admin.id)
    const { llm, calls } = scriptedLlm(
      JSON.stringify({ action: 'query', sql: 'SELECT name FROM members' }),
      JSON.stringify({ action: 'reply', text: '张三 李四' }),
    )
    const rec = recorder()
    const out = await handleBotEvent(db, group('fs_zhang', 'oc_int_p', '@bot 成员有哪些', { mentioned: true }), { llm, send: rec.send, secret: SECRET })
    expect(out.result).toBe('replied')
    const sys = calls[0][0].content
    expect(sys).toContain('数据库 schema')
    expect(sys).toContain('"action":"query"')
    expect(sys).toContain('"action":"metric"')
    expect(sys).toContain('create_project')
    expect(toolResult(calls)).toContain('张三')
    // 外部用户在内部专题群：brief 放行、query 仍拒
    const b = await say([JSON.stringify({ action: 'brief' }), JSON.stringify({ action: 'reply', text: '好' })], { openId: 'ou_wang', chatId: 'oc_extr', text: '@bot 项目怎么样', extra: { external: false } })
    expect(b.out.result).toBe('replied')
    expect(toolResult(b.calls)).toContain('私域营运常态')
    const q = await say([JSON.stringify({ action: 'query', sql: 'SELECT 1' }), JSON.stringify({ action: 'reply', text: '好' })], { openId: 'ou_wang', chatId: 'oc_extr', text: '@bot 成员有哪些', extra: { external: false } })
    expect(q.out.result).toBe('replied')
    expect(toolResult(q.calls)).toContain('外部用户不可用')
    expect(listEvents(db, { projectId: R.id }).length).toBeGreaterThan(0)
  })
})
