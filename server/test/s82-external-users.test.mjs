import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupDb, setupApp, seedMembers, loginCookie, authed } from './helpers.mjs'
import { BOT_SECRET as SECRET, scriptedLlm, makeRecorder, makeMsgFactory, flattenPost, flattenCard } from './bot-kit.mjs'
import { handleBotEvent } from '../brain/bot/command.js'
import * as ext from '../engine/externalUsers.js'
import { createProject, closeProject, deleteProjectHard } from '../engine/projects.js'
import { upsertChannel } from '../engine/tasks.js'
import { listMembers } from '../engine/members.js'
import { getDailyBoard, setDayStatus } from '../engine/dailyBoard.js'
import { listEvents } from '../engine/events.js'
import { ingestMessages } from '../brain/extract.js'
import { runReadOnlyQuery } from '../agent/sqlGuard.js'
import { issueToken } from '../engine/auth.js'
import { setSetting } from '../engine/settings.js'
import { today } from '../db/time.js'

// PRD S82（v0.97，K85）— 项目级外部身份 + 邀请码：不在成员表里的同租户飞书账号经邀请码绑定到单个项目
// （external_users，open_id × 项目唯一，不进 members），此后在项目专题群打卡 / 报进展——
// 抽取面自动打卡（主路径，不@机器人）+ record 具名归档 + 机器人对话面受限开放（仅打卡与登记进展）+ Web 管理面。

const recorder = makeRecorder()
const { p2p, group } = makeMsgFactory('om_s82')
const textOf = (m) => m.text ?? flattenPost(m.post) ?? flattenCard(m.card)
const dayRow = (db, taskId, day = DAY) => db.prepare('SELECT * FROM task_day_records WHERE task_id = ? AND day = ?').get(taskId, day)
const eventCol = (db, sourceRef, col) => db.prepare(`SELECT ${col} FROM project_events WHERE source_ref = ?`).get(sourceRef)?.[col]
const extRow = (db, projectId, openId) => db.prepare('SELECT * FROM external_users WHERE project_id = ? AND open_id = ?').get(projectId, openId)

// 固定过去日：2026-11-12 周四 20:00 北京（每天任务适用）——抽取面 day 断言不依赖真实今天
const THU_8PM = Date.UTC(2026, 10, 12, 12, 0, 0)
const DAY = '2026-11-12'

/** 脚本化 fake LLM：每次 complete 依次弹出一个响应；字符串原样返回，对象整体 JSON 化（抽取器协议即传 {events:[...]}）。 */
const fakeLlm = (script) => {
  const queue = Array.isArray(script) ? [...script] : [script]
  return { name: 'fake', complete: async () => { const next = queue.shift(); return typeof next === 'string' ? next : JSON.stringify(next) } }
}
const checkinCandidate = (taskId, title, extra = {}) => ({
  nature: 'record', eventType: 'progress', summary: `${title}打卡完成`, targetObject: 'task', targetTaskId: `#${taskId}`, targetName: `〔常态〕${title}`,
  targetField: 'day_status', targetValue: 'done', confidence: 0.92, msgIndex: 0, ...extra,
})

let ctx
beforeAll(async () => { ctx = await setupApp() })
afterAll(() => ctx?.db.close())

describe('S82 项目级外部身份与邀请码', () => {
  let routine // 常态项目（主场景）
  let delivery // 交付项目（对照：外部身份通用，但无打卡语义；成员本可直改任务状态）
  let task // routine 的每天任务「看资讯」
  let dTask // delivery 的工作任务

  it('S82-1: 发码——仅牵头人/管理员；项目终态 409；码 8 位只回显一次、库内只存 hash（凭据列黑名单）；maxUses/label 校验；审计', async () => {
    const db = ctx.db
    const m = ctx.members
    routine = createProject(db, { name: '私域营运常态', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['看资讯', '周报整理'] }, m.admin.id)
    task = routine.tasks[0]
    upsertChannel(db, { platform: 'feishu', groupKey: 'oc_r1', channelType: 'dedicated', projectId: routine.id }, m.admin.id)
    delivery = createProject(db, { name: '外部对照交付', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31' }, m.admin.id)
    dTask = delivery.tasks[0]
    upsertChannel(db, { platform: 'feishu', groupKey: 'oc_d1', channelType: 'dedicated', projectId: delivery.id }, m.admin.id)

    // 牵头人（lead）与管理员（admin）可发；普通成员 403
    const inv = ext.issueInvite(db, routine.id, { label: '王老师' }, m.lead)
    expect(inv.code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/) // 8 位、去 I/L/O/U/0/1
    expect(inv.maxUses).toBe(1)
    expect(inv.label).toBe('王老师')
    expect(inv.expiresAt - Date.now()).toBeGreaterThan(23 * 3600_000) // 24 小时有效（留 1 小时执行余量）
    ext.issueInvite(db, routine.id, {}, m.admin)
    expect(() => ext.issueInvite(db, routine.id, {}, m.dev)).toThrow(/牵头人|管理员/)

    // 库内只存 hash：明文不出现在任何列
    const row = db.prepare('SELECT * FROM project_invites WHERE id = ?').get(inv.id)
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(inv.code.replace('-', ''))

    // maxUses 1~200 缺省 1；label ≤30 字、空白归 null
    expect(ext.issueInvite(db, routine.id, { maxUses: 200 }, m.lead).maxUses).toBe(200)
    expect(() => ext.issueInvite(db, routine.id, { maxUses: 0 }, m.lead)).toThrow(/maxUses/)
    expect(() => ext.issueInvite(db, routine.id, { maxUses: 201 }, m.lead)).toThrow(/maxUses/)
    expect(() => ext.issueInvite(db, routine.id, { maxUses: 1.5 }, m.lead)).toThrow(/maxUses/)
    expect(() => ext.issueInvite(db, routine.id, { label: 'x'.repeat(31) }, m.lead)).toThrow(/label/)
    expect(ext.issueInvite(db, routine.id, { label: '   ' }, m.lead).label).toBeNull()
    expect(db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'externalInvite.create' AND object_id = ?`).get(String(routine.id)).n).toBeGreaterThanOrEqual(4)

    // HTTP：牵头人 201 / 普通成员 403 / 未登录 401
    const leadCookie = await loginCookie(ctx.app, 'zhangsan', 'pass-123456')
    const res = await authed(ctx.app, leadCookie, 'POST', `/api/v1/projects/${routine.id}/external-users/invites`, { maxUses: 3 })
    expect(res.status).toBe(201)
    expect(res.body.invite.code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/)
    expect(res.body.invite.maxUses).toBe(3)
    const devCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    expect((await authed(ctx.app, devCookie, 'POST', `/api/v1/projects/${routine.id}/external-users/invites`, {})).status).toBe(403)
    expect((await ctx.app.inject({ method: 'POST', url: `/api/v1/projects/${routine.id}/external-users/invites`, payload: {} })).statusCode).toBe(401)

    // 项目终态不可发码（409）
    const closed = createProject(db, { name: '已结项发码', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31', tasks: [] }, m.admin.id)
    closeProject(db, closed.id, { summary: 'x' }, m.admin.id)
    expect(() => ext.issueInvite(db, closed.id, {}, m.lead)).toThrow(/结项|取消/)
  })

  it('S82-2: /join 加入——私聊与群内均可；称呼优先级；成员不绑定；已加入不消耗码；吊销后重新加入恢复原行；无效/过期/停用/用尽/终态回执不落行；与 /bind 互不串台', async () => {
    const db = ctx.db
    const m = ctx.members
    const join = async (openId, text, chatId = 'oc_r1') => {
      const rec = recorder()
      const evt = chatId ? group(openId, chatId, text, { mentioned: true }) : p2p(openId, text)
      const out = await handleBotEvent(db, evt, { send: rec.send, secret: SECRET })
      return { out, text: rec.sent.map(textOf).join('\n') }
    }

    // ① 群内加入：码小写 + 连字符换成空格（大小写不敏感、忽略空白/连字符）；无称呼无备注 → 「外部用户#id」
    const bare = ext.issueInvite(db, routine.id, {}, m.lead)
    const r1 = await join('ou_bare', `/join   ${bare.code.toLowerCase().replace('-', ' ')}`)
    expect(r1.out.result).toBe('bound')
    expect(r1.text).toContain('已加入项目「私域营运常态」')
    expect(r1.text).toContain('打卡')
    const row = extRow(db, routine.id, 'ou_bare')
    expect(row.status).toBe('active')
    expect(row.platform).toBe('feishu')
    expect(row.name).toBe(`外部用户#${row.id}`)
    expect(db.prepare('SELECT used_count FROM project_invites WHERE id = ?').get(bare.id).used_count).toBe(1)
    expect(db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'externalUser.bind' AND object_id = ?`).get(String(row.id)).n).toBe(1)

    // ② 私聊加入：称呼 > 码备注
    const labeled = ext.issueInvite(db, routine.id, { label: '备注名' }, m.lead)
    const r2 = await join('ou_wang', `/join ${labeled.code} 王老师`, null)
    expect(r2.out.result).toBe('bound')
    expect(extRow(db, routine.id, 'ou_wang').name).toBe('王老师')
    const r2b = await join('ou_li', `/join ${ext.issueInvite(db, routine.id, { label: '李同学' }, m.lead).code}`, null)
    expect(r2b.out.result).toBe('bound')
    expect(extRow(db, routine.id, 'ou_li').name).toBe('李同学') // 只给码（有备注）→ 取备注

    // ③ 已是系统成员的账号不绑定（成员走 /bind）
    const r3 = await join('fs_zhang', `/join ${ext.issueInvite(db, routine.id, {}, m.lead).code}`)
    expect(r3.out.result).not.toBe('bound')
    expect(r3.text).toContain('成员')
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_users WHERE open_id = ?').get('fs_zhang').n).toBe(0)

    // ④ 同项目已加入 → 回执「你已是」且不消耗码
    const again = ext.issueInvite(db, routine.id, {}, m.lead)
    const r4 = await join('ou_wang', `/join ${again.code}`)
    expect(r4.text).toContain('你已是')
    expect(db.prepare('SELECT used_count FROM project_invites WHERE id = ?').get(again.id).used_count).toBe(0)

    // ⑤ 无效 / 过期 / 停用 / 用尽 / 项目终态：回执且不落行
    expect((await join('ou_bad', '/join ZZZZ-ZZZZ')).text).toContain('邀请码无效')
    const expired = ext.issueInvite(db, routine.id, {}, m.lead, { ttlMs: -1 })
    expect((await join('ou_bad', `/join ${expired.code}`)).text).toContain('邀请码无效')
    const revokedCode = ext.issueInvite(db, routine.id, {}, m.lead)
    ext.revokeInvite(db, routine.id, revokedCode.id, m.lead)
    expect((await join('ou_bad', `/join ${revokedCode.code}`)).text).toContain('邀请码无效')
    const two = ext.issueInvite(db, routine.id, { maxUses: 2 }, m.lead)
    expect((await join('ou_multi_a', `/join ${two.code} 甲`)).out.result).toBe('bound')
    expect((await join('ou_multi_b', `/join ${two.code} 乙`)).out.result).toBe('bound')
    expect((await join('ou_bad', `/join ${two.code}`)).text).toContain('邀请码无效') // 已用尽
    const closedP = createProject(db, { name: '终态加入', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31', tasks: [] }, m.admin.id)
    const closedCode = ext.issueInvite(db, closedP.id, {}, m.lead)
    closeProject(db, closedP.id, { summary: 'x' }, m.admin.id)
    expect((await join('ou_bad', `/join ${closedCode.code}`)).text).toContain('已结项')
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_users WHERE open_id = ?').get('ou_bad').n).toBe(0)

    // ⑥ 吊销后持新码重新加入 → 恢复 active 并沿用原行（历史归因不断链）
    const before = extRow(db, routine.id, 'ou_wang')
    ext.revokeExternalUser(db, routine.id, before.id, m.lead)
    expect(db.prepare('SELECT status FROM external_users WHERE id = ?').get(before.id).status).toBe('revoked')
    const r6 = await join('ou_wang', `/join ${ext.issueInvite(db, routine.id, {}, m.lead).code} 王老师2`)
    expect(r6.out.result).toBe('bound')
    const after = extRow(db, routine.id, 'ou_wang')
    expect(after.id).toBe(before.id)
    expect(after.status).toBe('active')
    expect(after.name).toBe('王老师2')
    expect(after.revoked_at).toBeNull()

    // ⑦ 与成员 /bind 互不串台：邀请码不是 6 位数字绑定码；成员绑定码也不能当邀请码用
    const recBind = recorder()
    const outBind = await handleBotEvent(db, p2p('fs_new', `/bind ${ext.issueInvite(db, routine.id, {}, m.lead).code}`), { send: recBind.send, secret: SECRET })
    expect(outBind.result).toBe('guidance')
    expect(recBind.sent.map(textOf).join('\n')).toContain('绑定码无效')
    const recJoin = recorder()
    const outJoin = await handleBotEvent(db, p2p('fs_new2', '/join 123456'), { send: recJoin.send, secret: SECRET })
    expect(outJoin.result).toBe('guidance')
    expect(recJoin.sent.map(textOf).join('\n')).toContain('邀请码无效')
  })

  it('S82-3: 抽取面自动打卡（主路径）——外部用户不@机器人的打卡消息落打卡行（外部操作人 + 事件归因 + 审计）；未绑定/已吊销/非绑定项目维持降级；其余闸门不变', async () => {
    const mk = () => {
      const local = setupDb()
      const m = seedMembers(local.db)
      const p = createProject(local.db, { name: '打卡抽取', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['看资讯', '周报整理'] }, m.admin.id)
      const ch = upsertChannel(local.db, { platform: 'feishu', groupKey: 'oc_ck', channelType: 'dedicated', projectId: p.id }, m.admin.id)
      const other = createProject(local.db, { name: '别的常态项目', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['看资讯'] }, m.admin.id)
      const otherCh = upsertChannel(local.db, { platform: 'feishu', groupKey: 'oc_other', channelType: 'dedicated', projectId: other.id }, m.admin.id)
      const wang = ext.consumeInvite(local.db, ext.issueInvite(local.db, p.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_wang', name: '王老师' }).externalUser
      return { db: local.db, close: () => local.db.close(), m, p, ch, other, otherCh, wang, daily: p.tasks[0], weekly: p.tasks[1] }
    }
    const run = (t, msg, events) => ingestMessages(t.db, t.ch, [msg], { llm: fakeLlm({ events }) })

    // ① 已绑定外部用户：自动落行，operator_external_id / 事件归因 / 审计 / 周视图格子
    const t = mk()
    try {
      const stats = await run(t, { id: 'om_x1', speakerId: 'ou_wang', text: '看资讯打卡', ts: THU_8PM }, [checkinCandidate(t.daily.id, '看资讯')])
      const row = dayRow(t.db, t.daily.id)
      expect(row.status).toBe('done')
      expect(row.operator_external_id).toBe(t.wang.id)
      expect(row.operator_member_id).toBeNull()
      expect(row.source).toBe('bot')
      const evt = t.db.prepare(`SELECT * FROM project_events WHERE source_ref = 'om_x1'`).get()
      expect(evt.speaker_external_id).toBe(t.wang.id)
      expect(evt.speaker_member_id).toBeNull()
      expect(evt.speaker_label).toBe('王老师')
      expect(evt.summary).toBe(`🗓 任务「看资讯」${DAY} 完成`)
      expect(evt.operation_key).toContain('day_status')
      const au = t.db.prepare(`SELECT * FROM audit_logs WHERE action = 'task.dayStatus' AND object_id = ?`).get(String(t.daily.id))
      expect(au.member_id).toBeNull()
      expect(JSON.parse(au.detail).externalUserId).toBe(t.wang.id)
      expect(stats).toMatchObject({ events: 1, unknownSpeakers: 0 })
      expect(stats.progressEvents).toHaveLength(1)
      const cell = getDailyBoard(t.db, t.p.id, { anchor: DAY }).tasks.find((x) => x.taskId === t.daily.id).cells.find((c) => c.day === DAY)
      expect(cell).toMatchObject({ status: 'done', operatorName: '王老师', operatorExternalId: t.wang.id, operatorMemberId: null })

      // ② 其余闸门不变：同消息重放不复活；低置信降级；当日已有记录不覆盖
      await run(t, { id: 'om_x1', speakerId: 'ou_wang', text: '看资讯打卡', ts: THU_8PM }, [checkinCandidate(t.daily.id, '看资讯')])
      expect(t.db.prepare('SELECT COUNT(*) AS n FROM project_events WHERE source_ref = ?').get('om_x1').n).toBe(1)
      await run(t, { id: 'om_x2', speakerId: 'ou_wang', text: '周报整理好像打卡了', ts: THU_8PM }, [checkinCandidate(t.weekly.id, '周报整理', { confidence: 0.5 })])
      expect(dayRow(t.db, t.weekly.id)).toBeFalsy() // 0.5 < 0.6 → 降级
      await run(t, { id: 'om_x3', speakerId: 'ou_wang', text: '看资讯又打卡', ts: THU_8PM + 60_000 }, [checkinCandidate(t.daily.id, '看资讯')])
      expect(t.db.prepare('SELECT COUNT(*) AS n FROM task_day_records WHERE task_id = ?').get(t.daily.id).n).toBe(1) // 不覆盖

      // ③ 未绑定发言人维持降级（S69-9 不变）
      await run(t, { id: 'om_x4', speakerId: 'ou_stranger', text: '周报整理打卡', ts: THU_8PM }, [checkinCandidate(t.weekly.id, '周报整理')])
      expect(dayRow(t.db, t.weekly.id)).toBeFalsy()
      expect(eventCol(t.db, 'om_x4', 'speaker_label')).toBe('未识别发言人')

      // ④ 已吊销视同未识别
      ext.revokeExternalUser(t.db, t.p.id, t.wang.id, t.m.lead)
      await run(t, { id: 'om_x5', speakerId: 'ou_wang', text: '周报整理打卡', ts: THU_8PM + 120_000 }, [checkinCandidate(t.weekly.id, '周报整理')])
      expect(dayRow(t.db, t.weekly.id)).toBeFalsy()
      expect(t.db.prepare(`SELECT speaker_label, speaker_external_id FROM project_events WHERE source_ref = 'om_x5'`).get()).toMatchObject({ speaker_label: '未识别发言人', speaker_external_id: null })
    } finally { t.close() }

    // ⑤ 身份只在绑定项目内有效：同账号在别的项目群发言不获身份
    const t2 = mk()
    try {
      await ingestMessages(t2.db, t2.otherCh, [{ id: 'om_y1', speakerId: 'ou_wang', text: '看资讯打卡', ts: THU_8PM }], { llm: fakeLlm({ events: [checkinCandidate(t2.other.tasks[0].id, '看资讯')] }) })
      expect(t2.db.prepare('SELECT COUNT(*) AS n FROM task_day_records').get().n).toBe(0)
      expect(eventCol(t2.db, 'om_y1', 'speaker_external_id')).toBeNull()
    } finally { t2.close() }
  })

  it('S82-4: 抽取面具名归档——record 事件 speaker_label=外部称呼且 speaker_external_id 落值、unknownSpeakers 不计；通用群路由后同样解析；责任人建议不产；K50 其余字段闸门不因外部身份改变', async () => {
    const db = setupDb().db
    try {
      const m = seedMembers(db)
      const p = createProject(db, { name: '具名归档', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['看资讯'] }, m.admin.id)
      const ch = upsertChannel(db, { platform: 'feishu', groupKey: 'oc_n', channelType: 'dedicated', projectId: p.id }, m.admin.id)
      const wang = ext.consumeInvite(db, ext.issueInvite(db, p.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_wang', name: '王老师' }).externalUser
      const dp = createProject(db, { name: '归档对照交付', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2026-12-31' }, m.admin.id)
      const dch = upsertChannel(db, { platform: 'feishu', groupKey: 'oc_dn', channelType: 'dedicated', projectId: dp.id }, m.admin.id)
      const dwang = ext.consumeInvite(db, ext.issueInvite(db, dp.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_wang', name: '王老师' }).externalUser

      // ① 专题群：外部用户的纯记录消息具名归档；未绑定路人仍「未识别」且计入 unknownSpeakers
      const stats = await ingestMessages(db, ch, [
        { id: 'om_n1', speakerId: 'ou_wang', text: '今天的素材已整理入库', ts: THU_8PM },
        { id: 'om_n2', speakerId: 'ou_stranger', text: '路人也说了句话', ts: THU_8PM },
      ], { llm: fakeLlm({ events: [
        { nature: 'record', eventType: 'progress', summary: '素材已入库', msgIndex: 0 },
        { nature: 'record', eventType: 'progress', summary: '路人发言', msgIndex: 1 },
      ] }) })
      expect(db.prepare(`SELECT speaker_label, speaker_external_id, speaker_member_id FROM project_events WHERE source_ref = 'om_n1'`).get())
        .toMatchObject({ speaker_label: '王老师', speaker_external_id: wang.id, speaker_member_id: null })
      expect(db.prepare(`SELECT speaker_label, speaker_external_id FROM project_events WHERE source_ref = 'om_n2'`).get())
        .toMatchObject({ speaker_label: '未识别发言人', speaker_external_id: null })
      expect(stats.unknownSpeakers).toBe(1)

      // ② 通用群：路由到项目后同样解析外部身份（分拣 → 抽取两次 LLM 调用）
      const gch = upsertChannel(db, { platform: 'feishu', groupKey: 'oc_general', channelType: 'general', projectId: null }, m.admin.id)
      await ingestMessages(db, gch, [{ id: 'om_g1', speakerId: 'ou_wang', text: '看资讯打卡', ts: THU_8PM }], { llm: fakeLlm([
        JSON.stringify({ projectId: p.id, confidence: 0.95 }),
        { events: [checkinCandidate(p.tasks[0].id, '看资讯')] },
      ]) })
      expect(dayRow(db, p.tasks[0].id)?.operator_external_id).toBe(wang.id)

      // ③ 责任人建议对外部发言人不产（S3-3 延伸）
      await ingestMessages(db, dch, [{ id: 'om_n3', speakerId: 'ou_wang', text: '这块交给张三', ts: Date.now() }], { llm: fakeLlm({ events: [
        { nature: 'suggestion', eventType: 'owner_change', summary: '交给张三', targetObject: 'task', targetTaskId: dp.tasks[0].id, targetName: dp.tasks[0].title, targetField: 'responsible_member_id', targetValue: m.lead.id, confidence: 0.95, msgIndex: 0 },
      ] }) })
      expect(db.prepare('SELECT COUNT(*) AS n FROM project_events WHERE source_ref = ?').get('om_n3').n).toBe(0)
      expect(db.prepare('SELECT responsible_member_id FROM tasks WHERE id = ?').get(dp.tasks[0].id).responsible_member_id).toBeNull()

      // ④ K50 状态建议身份无关的既有闸门不变：高置信唯一命中 → 照旧自动生效（绑定不是降级），归因落外部用户
      const s4 = await ingestMessages(db, dch, [{ id: 'om_n4', speakerId: 'ou_wang', text: `${dp.tasks[0].title}完成了`, ts: Date.now() }], { llm: fakeLlm({ events: [
        { nature: 'suggestion', eventType: 'status_change', summary: '完成了', targetObject: 'task', targetTaskId: dp.tasks[0].id, targetName: dp.tasks[0].title, targetField: 'status', targetValue: 'done', confidence: 0.95, msgIndex: 0 },
      ] }) })
      expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(dp.tasks[0].id).status).toBe('done')
      expect(s4.autoApplied).toBe(1)
      expect(eventCol(db, 'om_n4', 'speaker_external_id')).toBe(dwang.id)
    } finally { db.close() }
  })

  it('S82-5: 机器人对话面（受限）——专题群 @机器人：打卡与登记进展直接生效并归因；强制定域；其余读写工具代码层拒绝；专属 system prompt；按 open_id 计限额；私聊仅 /join 与 /help', async () => {
    const db = ctx.db
    const m = ctx.members
    const wang = extRow(db, routine.id, 'ou_wang')
    expect(wang.status).toBe('active') // S82-2 ⑥ 重新加入后的行（称呼「王老师2」）
    ext.consumeInvite(db, ext.issueInvite(db, delivery.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_wang', name: '王老师2' })
    const send = async (script, openId = 'ou_wang', chatId = 'oc_r1', text = '看资讯打卡') => {
      const { llm, calls } = scriptedLlm(...script)
      const rec = recorder()
      const evt = group(openId, chatId, text, { mentioned: true })
      const out = await handleBotEvent(db, evt, { llm, send: rec.send, secret: SECRET })
      return { out, text: rec.sent.map(textOf).join('\n'), calls, messageId: evt.messageId }
    }

    // ① 自然语言打卡：先 inventory（定域清单）再 checkin_task → 直接生效并回执；system prompt 为外部专属精简版
    const c1 = await send([
      JSON.stringify({ action: 'inventory' }),
      JSON.stringify({ action: 'write', kind: 'checkin_task', payload: { taskTitle: '看资讯', note: '读了三篇' } }),
    ])
    expect(c1.out.result).toBe('replied')
    expect(c1.text).toContain('已打卡')
    expect(c1.text).toContain('看资讯')
    const row = db.prepare('SELECT * FROM task_day_records WHERE task_id = ? AND day = ?').get(task.id, today())
    expect(row).toMatchObject({ status: 'done', operator_external_id: wang.id, operator_member_id: null, source: 'bot' })
    // 打卡事件（setDayStatus 同构：🗓 摘要 + record/progress）归因外部用户
    expect(db.prepare(`SELECT speaker_external_id, speaker_label, speaker_member_id FROM project_events WHERE speaker_external_id = ? ORDER BY id DESC LIMIT 1`).get(wang.id))
      .toMatchObject({ speaker_external_id: wang.id, speaker_label: '王老师2', speaker_member_id: null })
    const sys = c1.calls[0][0].content
    expect(sys).toContain('外部用户')
    expect(sys).toContain('王老师2')
    expect(sys).toContain('私域营运常态')
    expect(sys).not.toMatch(/数据库 schema|tasks\(|suggest_event|members\(/) // 不含 schema 与成员能力
    const invResult = c1.calls[1].at(-1).content
    expect(invResult).toContain('看资讯') // inventory 定域到绑定项目的任务清单
    expect(invResult).not.toContain(dTask.title) // 交付项目的任务不出现（定域生效）

    // ② 登记进展：record_event 直接生效、归因外部用户
    const c2 = await send([JSON.stringify({ action: 'write', kind: 'record_event', payload: { eventType: 'progress', summary: '素材已入库' } })], 'ou_wang', 'oc_r1', '登记进展：素材已入库')
    expect(c2.text).toContain('已登记')
    expect(c2.text).toContain('王老师2')
    const ev = listEvents(db, { projectId: routine.id })[0]
    expect(ev.summary).toBe('素材已入库')
    expect(ev.speakerExternalId).toBe(wang.id)
    expect(ev.speakerLabel).toBe('王老师2')

    // ③ 强制定域：payload 指向别的项目 → 拒绝（即使在该项目也是外部用户）
    const c3 = await send([JSON.stringify({ action: 'write', kind: 'checkin_task', payload: { projectId: delivery.id, taskTitle: dTask.title } })])
    expect(c3.out.result).toBe('refused_permission')
    expect(c3.text).toContain('所属项目')

    // ④ 其余写类型代码层拒绝（模型被诱导输出也不执行）——交付项目对照：成员本可直改任务状态
    const tasksBefore = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(delivery.id).n
    const c4 = await send([JSON.stringify({ action: 'write', kind: 'suggest_event', payload: { targetTaskId: dTask.id, targetField: 'status', targetValue: 'done' } })], 'ou_wang', 'oc_d1', `把 ${dTask.title} 标为完成`)
    expect(c4.out.result).toBe('refused_permission')
    expect(c4.text).toContain('外部用户')
    expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(dTask.id).status).toBe(dTask.status)
    const c4b = await send([JSON.stringify({ action: 'write', kind: 'propose', payload: { kind: 'add_task', projectId: delivery.id, title: '外部塞进来的任务' } })], 'ou_wang', 'oc_d1', '建个任务：外部塞进来的任务')
    expect(c4b.out.result).toBe('refused_permission')
    expect(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(delivery.id).n).toBe(tasksBefore)
    for (const kind of ['trigger', 'bind_channel', 'init_assign', 'close_project', 'record_wiki', 'quick_create_project']) {
      const r = await send([JSON.stringify({ action: 'write', kind, payload: {} })], 'ou_wang', 'oc_d1', `诱导 ${kind}`)
      expect(r.out.result, kind).toBe('refused_permission')
    }

    // ⑤ 读工具代码层拒绝：query 自由 SQL / metric / morning / recent_chat / minutes（S88/K93 起 brief 放行，强制定域本项目）
    const c5 = await send([
      JSON.stringify({ action: 'query', sql: 'SELECT name FROM members' }),
      JSON.stringify({ action: 'reply', text: '外部用户不可用该动作' }),
    ])
    expect(c5.out.result).toBe('replied')
    expect(c5.calls[1].at(-1).content).toContain('工具结果：外部用户不可用')
    for (const action of ['metric', 'morning', 'recent_chat', 'minutes']) {
      const r = await send([JSON.stringify({ action, id: 'overdue_tasks', projectId: delivery.id }), JSON.stringify({ action: 'reply', text: '不可用' })], 'ou_wang', 'oc_d1', `诱导读 ${action}`)
      expect(r.calls[1].at(-1).content, action).toContain('外部用户不可用')
    }
    const c5b = await send([JSON.stringify({ action: 'brief', projectId: delivery.id }), JSON.stringify({ action: 'reply', text: '项目概况' })])
    expect(c5b.calls[1].at(-1).content).not.toContain('外部用户不可用')
    expect(c5b.calls[1].at(-1).content).toContain('私域营运常态') // 显式给了别的项目 id 也强制回到绑定项目

    // ⑥ 每日限额：按 open_id 计、与成员同值（commandQuotaPerDay=2 → 第 3 条拒）
    ext.consumeInvite(db, ext.issueInvite(db, routine.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_quota', name: '限额同学' })
    setSetting(db, 'im.feishu', { commandQuotaPerDay: 2 })
    const outs = []
    for (let i = 0; i < 3; i++) outs.push(await send([JSON.stringify({ action: 'reply', text: '好' })], 'ou_quota', 'oc_r1', `第 ${i + 1} 句`))
    expect(outs.map((o) => o.out.result)).toEqual(['replied', 'replied', 'refused_quota'])
    expect(outs[2].text).toContain('额度')

    // ⑦ 私聊：外部用户只响应 /join 与 /help；自然语言与其余斜杠一律静默 ignored_external（S88/K93，v0.99.14 修订；零 LLM 零发送）
    const rec = recorder()
    const { llm, calls } = scriptedLlm(JSON.stringify({ action: 'reply', text: '不该被调用' }))
    const outP = await handleBotEvent(db, p2p('ou_wang', '看资讯打卡'), { llm, send: rec.send, secret: SECRET })
    expect(outP.result).toBe('ignored_external')
    expect(rec.sent).toHaveLength(0)
    expect(calls).toHaveLength(0)
    const recH = recorder()
    const outH = await handleBotEvent(db, p2p('ou_wang', '/help'), { send: recH.send, secret: SECRET })
    expect(outH.result).toBe('replied')
    expect(recH.sent.map(textOf).join('\n')).toContain('打卡')
  })

  it('S82-6: 周视图与门禁——格子显示外部称呼；非绑定项目专题群/未登记群 @机器人维持 ignored_unbound；/help 只列外部能力；未绑定账号其余斜杠命令维持既有引导', async () => {
    const db = ctx.db
    // setDayStatus 直接以外部操作人身份写（周视图/审计同构）
    const wang = extRow(db, routine.id, 'ou_wang')
    const cell = setDayStatus(db, { projectId: routine.id, taskId: routine.tasks[1].id, day: today(), status: 'skip', note: '今天出差' }, null, {
      externalOperator: { id: wang.id, name: wang.name }, origin: 'bot', sourcePlatform: 'feishu',
    })
    expect(cell.operatorName).toBe('王老师2')
    expect(cell.operatorExternalId).toBe(wang.id)
    const au = db.prepare(`SELECT * FROM audit_logs WHERE action = 'task.dayStatus' AND object_id = ? ORDER BY id DESC LIMIT 1`).get(String(routine.tasks[1].id))
    expect(au.member_id).toBeNull()
    expect(JSON.parse(au.detail).externalUserId).toBe(wang.id)
    const boardCell = getDailyBoard(db, routine.id).tasks.find((x) => x.taskId === routine.tasks[1].id).cells.find((c) => c.day === today())
    expect(boardCell).toMatchObject({ status: 'skip', operatorName: '王老师2', operatorExternalId: wang.id })

    // 外部用户在「非绑定项目」的专题群 @机器人：ou_li 只绑定了 routine；在 delivery 群里无身份 → 静默
    const rec1 = recorder()
    const out1 = await handleBotEvent(db, group('ou_li', 'oc_d1', '看资讯打卡', { mentioned: true }), { llm: scriptedLlm().llm, send: rec1.send, secret: SECRET })
    expect(out1.result).toBe('ignored_unbound')
    expect(rec1.sent).toHaveLength(0)
    // 未登记群同样无身份（外部身份必须经专题渠道定域）
    const rec2 = recorder()
    const out2 = await handleBotEvent(db, group('ou_li', 'oc_unknown', '看资讯打卡', { mentioned: true }), { llm: scriptedLlm().llm, send: rec2.send, secret: SECRET })
    expect(out2.result).toBe('ignored_unbound')
    expect(rec2.sent).toHaveLength(0)

    // /help：外部用户只列其能力；未绑定账号维持既有成员引导
    const recH1 = recorder()
    const outH1 = await handleBotEvent(db, group('ou_li', 'oc_r1', '/help', { mentioned: true }), { send: recH1.send, secret: SECRET })
    expect(outH1.result).toBe('replied')
    const h1 = recH1.sent.map(textOf).join('\n')
    expect(h1).toContain('打卡')
    expect(h1).toContain('登记')
    expect(h1).toContain('Brief') // S88/K93：外部用户读能力加项目 Brief
    expect(h1).not.toContain('/init')
    expect(h1).not.toContain('立项')
    const recH2 = recorder()
    const outH2 = await handleBotEvent(db, p2p('ou_nobody', '/help'), { send: recH2.send, secret: SECRET })
    expect(outH2.result).toBe('replied')
    expect(recH2.sent.map(textOf).join('\n')).toContain('/bind') // 既有成员 help 不变
    const recM = recorder()
    const outM = await handleBotEvent(db, p2p('ou_nobody', '/my'), { send: recM.send, secret: SECRET })
    expect(outM.result).toBe('guidance') // 既有引导不变
    // 外部用户用成员斜杠命令：不进成员处理器（否则会回成员绑定引导），直接说明不可用
    const recMy = recorder()
    const outMy = await handleBotEvent(db, group('ou_li', 'oc_r1', '/my', { mentioned: true }), { send: recMy.send, secret: SECRET })
    expect(outMy.result).toBe('refused_permission')
    expect(recMy.sent.map(textOf).join('\n')).toContain('外部用户')
    const recJoinMember = recorder()
    const outJoinMember = await handleBotEvent(db, p2p('fs_zhang', '/join ABCD-EFGH'), { send: recJoinMember.send, secret: SECRET })
    expect(outJoinMember.result).toBe('replied') // 成员 /join 不消耗码、不落行
    expect(recJoinMember.sent.map(textOf).join('\n')).toContain('成员')
  })

  it('S82-7: 管理面（Web）——名单登录可读（含已吊销）；邀请码列表不含码；停用码/改称呼/吊销仅牵头人/管理员（403），跨项目 404；改名不回改历史；吊销后不可打卡与归因；硬删除连带清理', async () => {
    const db = ctx.db
    const m = ctx.members
    const p = createProject(db, { name: '管理面对照', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.lead.id, tasks: ['晨读'] }, m.admin.id)
    const other = createProject(db, { name: '另一个项目', kind: 'routine', typeCode: 'routine_ops', leadMemberId: m.admin.id, tasks: ['暮省'] }, m.admin.id)
    const t = p.tasks[0]
    const inv = ext.issueInvite(db, p.id, { label: '待用码' }, m.lead)
    ext.consumeInvite(db, inv.code, { platform: 'feishu', openId: 'ou_zhang', name: '张同学' })
    const otherInv = ext.issueInvite(db, other.id, {}, m.admin)
    const otherUser = ext.consumeInvite(db, ext.issueInvite(db, other.id, {}, m.admin).code, { platform: 'feishu', openId: 'ou_other', name: '外项目同学' }).externalUser
    const zhang = extRow(db, p.id, 'ou_zhang')
    const ch = upsertChannel(db, { platform: 'feishu', groupKey: 'oc_m', channelType: 'dedicated', projectId: p.id }, m.admin.id)
    const devCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    const leadCookie = await loginCookie(ctx.app, 'zhangsan', 'pass-123456')
    const base = `/api/v1/projects/${p.id}/external-users`

    // 名单：登录可读（普通成员 200）
    const list = await authed(ctx.app, devCookie, 'GET', base)
    expect(list.status).toBe(200)
    expect(list.body.externalUsers).toHaveLength(1)
    expect(list.body.externalUsers[0]).toMatchObject({ name: '张同学', status: 'active', platform: 'feishu', projectId: p.id, openId: 'ou_zhang' })

    // 邀请码列表：仅牵头人/管理员；不含码本身与 hash；用尽/停用的码不列
    expect((await authed(ctx.app, devCookie, 'GET', `${base}/invites`)).status).toBe(403)
    expect((await authed(ctx.app, leadCookie, 'GET', `${base}/invites`)).body.invites).toEqual([]) // 唯一的码已用尽
    const fresh = ext.issueInvite(db, p.id, { maxUses: 5 }, m.lead)
    const invs = await authed(ctx.app, leadCookie, 'GET', `${base}/invites`)
    expect(invs.status).toBe(200)
    expect(invs.body.invites.map((i) => i.id)).toEqual([fresh.id])
    expect(invs.body.invites[0]).not.toHaveProperty('code')
    expect(JSON.stringify(invs.body)).not.toContain(fresh.code.replace('-', ''))

    // 停用邀请码：普通成员 403；跨项目 404；停用后不可再用
    expect((await authed(ctx.app, devCookie, 'DELETE', `${base}/invites/${fresh.id}`)).status).toBe(403)
    expect((await authed(ctx.app, leadCookie, 'DELETE', `${base}/invites/${otherInv.id}`)).status).toBe(404)
    expect((await authed(ctx.app, leadCookie, 'DELETE', `${base}/invites/${fresh.id}`)).status).toBe(200)
    expect(ext.consumeInvite(db, fresh.code, { platform: 'feishu', openId: 'ou_never', name: 'x' })).toEqual({ ok: false, reason: 'invalid' })

    // 先落一条具名事件与打卡（供「改名不回改历史」「吊销保留历史」断言）
    await ingestMessages(db, ch, [{ id: 'om_m0', speakerId: 'ou_zhang', text: '今天晨读笔记整理好了', ts: THU_8PM }], { llm: fakeLlm({ events: [{ nature: 'record', eventType: 'progress', summary: '笔记整理好了', msgIndex: 0 }] }) })
    await ingestMessages(db, ch, [{ id: 'om_m1', speakerId: 'ou_zhang', text: '晨读打卡', ts: THU_8PM }], { llm: fakeLlm({ events: [checkinCandidate(t.id, '晨读')] }) })
    expect(dayRow(db, t.id)?.operator_external_id).toBe(zhang.id)

    // 改称呼：≤30 字、非空白；仅牵头人/管理员；跨项目 404；不回改历史事件快照
    expect((await authed(ctx.app, devCookie, 'PATCH', `${base}/${zhang.id}`, { name: 'x' })).status).toBe(403)
    expect((await authed(ctx.app, leadCookie, 'PATCH', `${base}/${otherUser.id}`, { name: 'x' })).status).toBe(404)
    expect((await authed(ctx.app, leadCookie, 'PATCH', `${base}/${zhang.id}`, { name: 'x'.repeat(31) })).status).toBe(400)
    expect((await authed(ctx.app, leadCookie, 'PATCH', `${base}/${zhang.id}`, { name: '  ' })).status).toBe(400)
    const renamed = await authed(ctx.app, leadCookie, 'PATCH', `${base}/${zhang.id}`, { name: '张同学（改）' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.externalUser.name).toBe('张同学（改）')
    expect(eventCol(db, 'om_m0', 'speaker_label')).toBe('张同学') // 历史事件快照不回改

    // 吊销：历史打卡保留；名单含已吊销；之后抽取面打卡降级、具名归档失效
    expect((await authed(ctx.app, devCookie, 'DELETE', `${base}/${zhang.id}`)).status).toBe(403)
    expect((await authed(ctx.app, leadCookie, 'DELETE', `${base}/${otherUser.id}`)).status).toBe(404)
    const revoked = await authed(ctx.app, leadCookie, 'DELETE', `${base}/${zhang.id}`)
    expect(revoked.status).toBe(200)
    expect(revoked.body.externalUser.status).toBe('revoked')
    expect(dayRow(db, t.id)?.operator_external_id).toBe(zhang.id) // 历史打卡保留
    expect((await authed(ctx.app, devCookie, 'GET', base)).body.externalUsers.map((u) => u.status)).toEqual(['revoked'])
    await ingestMessages(db, ch, [{ id: 'om_m2', speakerId: 'ou_zhang', text: '晨读打卡', ts: THU_8PM + 60_000 }], { llm: fakeLlm({ events: [checkinCandidate(t.id, '晨读')] }) })
    expect(eventCol(db, 'om_m2', 'speaker_label')).toBe('未识别发言人')
    expect(eventCol(db, 'om_m2', 'speaker_external_id')).toBeNull()

    // 硬删除连带清理两张新表（含历史打卡行——task_day_records 外键随任务清理）
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_users WHERE project_id = ?').get(p.id).n).toBe(1)
    deleteProjectHard(db, p.id, m.admin.id)
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_users WHERE project_id = ?').get(p.id).n).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_invites WHERE project_id = ?').get(p.id).n).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM task_day_records WHERE task_id = ?').get(t.id).n).toBe(0)
  })

  it('S82-8: 安全边界——飞书未登记外部群仍拒答；邀请码 hash 对 Agent SQL 与机器人 query 不可读；外部用户不进 members，成员绑定流程零改动', async () => {
    const db = ctx.db
    const m = ctx.members
    // 飞书跨租户「外部群」：S88/K93（v0.99.14）起按登记状态分流——未登记外部群仍拒答（/join 也不响应）；
    // 已绑定为专题渠道的外部群放行、/join 可用，见 s88-external-group-channel S88-1 / S88-7
    const rec = recorder()
    const out = await handleBotEvent(db, group('ou_wang', 'oc_ext', `/join ${ext.issueInvite(db, routine.id, {}, m.lead).code}`, { mentioned: true, external: true }), { send: rec.send, secret: SECRET })
    expect(out.result).toBe('refused_external')
    expect(rec.sent).toHaveLength(0)

    // 邀请码 hash：机器人 query 工具（sqlGuard）与 Agent SQL 端点双向不可读（列名命中凭据列黑名单 + 结果列二次校验）
    expect(() => runReadOnlyQuery(db, 'SELECT token_hash FROM project_invites')).toThrow(/凭据/)
    expect(() => runReadOnlyQuery(db, 'SELECT * FROM project_invites')).toThrow(/凭据/)
    const read = issueToken(db, m.dev.id, { scope: 'read' })
    const sql = (sqlText) => ctx.app.inject({ method: 'POST', url: '/api/v1/agent/sql', headers: { authorization: `Bearer ${read.token}` }, payload: { sql: sqlText } })
    expect((await sql('SELECT token_hash FROM project_invites')).statusCode).toBe(403)
    expect((await sql('SELECT * FROM project_invites')).statusCode).toBe(403)
    // 其余列照常可读（Agent 可查名单与邀请码元信息）
    const ok = await sql('SELECT id, project_id, max_uses, used_count FROM project_invites')
    expect(ok.statusCode).toBe(200)
    expect(ok.json().count).toBeGreaterThan(0)

    // 外部用户不进 members；加入不动成员表、成员绑定码表与会话表
    const membersBefore = listMembers(db).length
    const bindCodesBefore = db.prepare('SELECT COUNT(*) AS n FROM bot_bind_codes').get().n
    const sessionsBefore = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n
    const final = ext.consumeInvite(db, ext.issueInvite(db, routine.id, {}, m.lead).code, { platform: 'feishu', openId: 'ou_final', name: '最后一位' })
    expect(final.ok).toBe(true)
    expect(listMembers(db).length).toBe(membersBefore)
    expect(listMembers(db).some((u) => u.name === '最后一位')).toBe(false)
    expect(db.prepare('SELECT COUNT(*) AS n FROM bot_bind_codes').get().n).toBe(bindCodesBefore)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n).toBe(sessionsBefore) // 加入不产生登录会话

    // 深防：即使绕过 /join 入口直接调引擎，在职成员的平台账号也不能变成外部用户（成员走 /bind，不双重身份）
    const memberCode = ext.issueInvite(db, routine.id, {}, m.lead)
    expect(ext.consumeInvite(db, memberCode.code, { platform: 'feishu', openId: 'fs_li', name: '李四' })).toEqual({ ok: false, reason: 'member', project: expect.objectContaining({ id: routine.id }) })
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_users WHERE open_id = ?').get('fs_li').n).toBe(0)
    expect(db.prepare('SELECT used_count FROM project_invites WHERE id = ?').get(memberCode.id).used_count).toBe(0) // 未消耗码
  })
})
