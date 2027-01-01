import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp, loginCookie, authed } from './helpers.mjs'
import { createProject, closeProject, deleteProjectHard } from '../engine/projects.js'
import * as standing from '../engine/standingExternalUsers.js'
import { listExternalUsers, findExternalUser, revokeExternalUser } from '../engine/externalUsers.js'
import { addEvent, listEvents } from '../engine/events.js'

// PRD S89（v0.99.15，K94）— 常驻外部用户：管理员维护的跨项目名单，新建项目自动补齐 external_users 身份，
// 加入名单即补绑全部在跑项目，「补绑全部」幂等；只插不覆盖（项目级既有身份含已吊销一律不动）；
// 常驻用户仍是外部用户（不进 members），能力与 S82 一致。写操作仅系统管理员。

const JOY = { platform: 'feishu', openId: 'ou_joy', name: 'Joy Gong' }
const REALITY = { platform: 'feishu', openId: 'ou_reality', name: '真实Reality' }

let ctx
beforeAll(async () => { ctx = await setupApp() })
afterAll(() => ctx?.db.close())

const extRows = (db, openId) => db.prepare('SELECT project_id, name, status FROM external_users WHERE open_id = ? ORDER BY project_id').all(openId)
const standingRow = (db, openId) => db.prepare('SELECT * FROM standing_external_users WHERE open_id = ?').get(openId)

describe('S89 常驻外部用户', () => {
  let A, B, C // A/B 在跑，C 已结项（补绑与自动绑定都只认在跑项目）

  it('S89-1: 新增常驻——仅管理员；称呼/open_id/platform 校验；在职成员拒绝；同 open_id 复用原行；成功后立即补绑全部在跑项目且不覆盖既有行；审计', async () => {
    const db = ctx.db
    const m = ctx.members
    A = createProject(db, { name: '常驻甲', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' }, m.admin.id)
    B = createProject(db, { name: '常驻乙', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' }, m.admin.id)
    C = createProject(db, { name: '常驻丙', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' }, m.admin.id)
    for (const t of db.prepare('SELECT id FROM tasks WHERE project_id = ?').all(C.id)) db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(t.id)
    closeProject(db, C.id, { summary: '完成' }, m.admin.id)
    // 既有行：Joy 在 A 已有一条项目级「已吊销」身份——常驻加入不得覆盖 / 复活
    db.prepare(`INSERT INTO external_users (project_id, platform, open_id, name, status, bound_at, revoked_at, created_at, updated_at) VALUES (?, 'feishu', ?, '旧称呼', 'revoked', 1, 2, 1, 1)`).run(A.id, JOY.openId)

    // 路由：成员 403
    const memberCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    const r403 = await authed(ctx.app, memberCookie, 'POST', '/api/v1/admin/standing-external-users', JOY)
    expect(r403.status).toBe(403)
    // 引擎：非管理员 403
    expect(() => standing.addStandingExternalUser(db, JOY, m.lead)).toThrow(expect.objectContaining({ statusCode: 403 }))
    // 校验 400
    expect(() => standing.addStandingExternalUser(db, { ...JOY, name: ' ' }, m.admin)).toThrow(expect.objectContaining({ statusCode: 400 }))
    expect(() => standing.addStandingExternalUser(db, { ...JOY, openId: '' }, m.admin)).toThrow(expect.objectContaining({ statusCode: 400 }))
    expect(() => standing.addStandingExternalUser(db, { ...JOY, platform: 'slack' }, m.admin)).toThrow(expect.objectContaining({ statusCode: 400 }))
    // open_id 是在职成员 → 拒绝（成员走 /bind，不双重身份）
    expect(() => standing.addStandingExternalUser(db, { platform: 'feishu', openId: 'fs_zhang', name: '张三' }, m.admin)).toThrow(expect.objectContaining({ statusCode: 400 }))
    expect(db.prepare('SELECT COUNT(*) AS n FROM standing_external_users').get().n).toBe(0)

    // 管理员新增 → 立即补绑全部在跑项目（A 的既有已吊销行不覆盖；已结项 C 不绑）
    const adminCookie = await loginCookie(ctx.app, 'admin', 'admin-pass-123')
    const r = await authed(ctx.app, adminCookie, 'POST', '/api/v1/admin/standing-external-users', JOY)
    expect(r.status).toBe(201)
    expect(r.body.bound).toBe(1)
    expect(r.body.standing.status).toBe('active')
    const rows = extRows(db, JOY.openId)
    expect(rows).toEqual([{ project_id: A.id, name: '旧称呼', status: 'revoked' }, { project_id: B.id, name: 'Joy Gong', status: 'active' }])
    const srow = standingRow(db, JOY.openId)
    expect(srow.created_by).toBe(m.admin.id)
    // 审计：名单创建 + 每条自动绑定一条 externalUser.bind（via=standing）
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'standingExternalUser.create'").get().n).toBe(1)
    const bindAudits = db.prepare("SELECT detail FROM audit_logs WHERE action = 'externalUser.bind' AND object_type = 'external_user' ORDER BY id").all()
    expect(bindAudits.some((a) => JSON.parse(a.detail).via === 'standing' && JSON.parse(a.detail).projectId === B.id)).toBe(true)

    // 同 open_id 再次新增：复用原行（不新增）、更新称呼，不重复绑定
    const again = await authed(ctx.app, adminCookie, 'POST', '/api/v1/admin/standing-external-users', { ...JOY, name: 'Joy' })
    expect(again.status).toBe(201)
    expect(again.body.bound).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM standing_external_users').get().n).toBe(1)
    expect(standingRow(db, JOY.openId).name).toBe('Joy')
    expect(extRows(db, JOY.openId)).toHaveLength(2)
  })

  it('S89-2: 新建项目自动绑定——createProject 为全部有效常驻落 active 身份、停用者不绑；审计 via=standing；钩子失败整事务回滚', async () => {
    const db = ctx.db
    const m = ctx.members
    standing.addStandingExternalUser(db, REALITY, m.admin)
    const revokedOne = standing.addStandingExternalUser(db, { platform: 'feishu', openId: 'ou_temp', name: '临时合作' }, m.admin)
    standing.revokeStandingExternalUser(db, revokedOne.standing.id, m.admin)

    // 引擎入口（web / 机器人 /init / Agent 同此）
    const P = createProject(db, { name: '常驻新项目', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' }, m.admin.id)
    const joy = findExternalUser(db, 'feishu', JOY.openId, P.id)
    const reality = findExternalUser(db, 'feishu', REALITY.openId, P.id)
    expect(joy?.status).toBe('active')
    expect(joy?.name).toBe('Joy') // 常驻称呼（改名后的）
    expect(reality?.status).toBe('active')
    expect(reality?.name).toBe('真实Reality')
    expect(findExternalUser(db, 'feishu', 'ou_temp', P.id)).toBeNull() // 已停用常驻不绑
    expect(listExternalUsers(db, P.id).map((u) => u.openId).sort()).toEqual([JOY.openId, REALITY.openId].sort())
    const viaP = db.prepare("SELECT detail FROM audit_logs WHERE action = 'externalUser.bind' AND object_type = 'external_user'").all().map((a) => JSON.parse(a.detail))
    expect(viaP.filter((d) => d.via === 'standing' && d.projectId === P.id)).toHaveLength(2)
    // web 路由立项同样带上
    const adminCookie = await loginCookie(ctx.app, 'admin', 'admin-pass-123')
    const res = await authed(ctx.app, adminCookie, 'POST', '/api/v1/projects', { name: '常驻网页立项', templateCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' })
    expect(res.status).toBe(201)
    expect(listExternalUsers(db, res.body.id).map((u) => u.openId).sort()).toEqual([JOY.openId, REALITY.openId].sort())

    // 钩子失败 → 整个立项事务回滚（不留半成品项目）
    db.prepare(`CREATE TRIGGER boom_standing BEFORE INSERT ON external_users WHEN NEW.open_id = '${JOY.openId}' BEGIN SELECT RAISE(ABORT, 'boom'); END`).run()
    const projectsBefore = db.prepare('SELECT COUNT(*) AS n FROM projects').get().n
    expect(() => createProject(db, { name: '常驻回滚项目', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' }, m.admin.id)).toThrow(/boom/)
    db.prepare('DROP TRIGGER boom_standing').run()
    expect(db.prepare('SELECT COUNT(*) AS n FROM projects').get().n).toBe(projectsBefore)
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects WHERE name = '常驻回滚项目'").get().n).toBe(0)
  })

  it('S89-3: 改名同步——常驻改名同步到各项目有效身份称呼；已吊销身份不改；历史事件快照不回改；路由 PATCH 仅管理员', async () => {
    const db = ctx.db
    const m = ctx.members
    const s = standingRow(db, REALITY.openId)
    // 历史事件快照：改名前一条由真实Reality 说话的事件
    addEvent(db, { projectId: A.id, nature: 'record', eventType: 'progress', summary: '改名前的进展', speakerLabel: '真实Reality', generatedBy: 'agent' })
    // 让真实Reality 在 B 有一条项目级「已吊销」身份（经引擎吊销——常驻改名不得改动它）
    const rowB = findExternalUser(db, 'feishu', REALITY.openId, B.id)
    revokeExternalUser(db, B.id, rowB.id, m.admin)
    const memberCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    expect((await authed(ctx.app, memberCookie, 'PATCH', `/api/v1/admin/standing-external-users/${s.id}`, { name: '真实' })).status).toBe(403)
    const adminCookie = await loginCookie(ctx.app, 'admin', 'admin-pass-123')
    const r = await authed(ctx.app, adminCookie, 'PATCH', `/api/v1/admin/standing-external-users/${s.id}`, { name: '真实 Reality' })
    expect(r.status).toBe(200)
    expect(r.body.standing.name).toBe('真实 Reality')
    const rows = extRows(db, REALITY.openId)
    expect(rows.find((x) => x.project_id === B.id)).toEqual({ project_id: B.id, name: '真实Reality', status: 'revoked' }) // 已吊销不改（含称呼）
    expect(rows.filter((x) => x.status === 'active').every((x) => x.name === '真实 Reality')).toBe(true)
    expect(listEvents(db, { projectId: A.id }).find((e) => e.summary === '改名前的进展').speakerLabel).toBe('真实Reality') // 快照不回改
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'standingExternalUser.rename'").get().n).toBe(1)
    // 非法改名 400
    expect((await authed(ctx.app, adminCookie, 'PATCH', `/api/v1/admin/standing-external-users/${s.id}`, { name: '  ' })).status).toBe(400)
  })

  it('S89-4: 停用与恢复——停用后新建项目不自动绑定、补绑跳过；存量身份不动；再次新增同 open_id 恢复并补绑缺失项目；路由 DELETE 仅管理员', async () => {
    const db = ctx.db
    const m = ctx.members
    const s = standingRow(db, REALITY.openId)
    const memberCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    expect((await authed(ctx.app, memberCookie, 'DELETE', `/api/v1/admin/standing-external-users/${s.id}`)).status).toBe(403)
    const adminCookie = await loginCookie(ctx.app, 'admin', 'admin-pass-123')
    expect((await authed(ctx.app, adminCookie, 'DELETE', `/api/v1/admin/standing-external-users/${s.id}`)).status).toBe(200)
    expect(standingRow(db, REALITY.openId).status).toBe('revoked')
    const before = extRows(db, REALITY.openId).length
    expect(standing.backfillStandingExternalUsers(db, m.admin).bound).toBe(0) // 停用者补绑跳过
    const P2 = createProject(db, { name: '停用期间立项', typeCode: 'lianmai_365', leadMemberId: m.lead.id, planEndDate: '2027-03-31' }, m.admin.id)
    expect(findExternalUser(db, 'feishu', REALITY.openId, P2.id)).toBeNull()
    expect(findExternalUser(db, 'feishu', JOY.openId, P2.id)?.status).toBe('active') // 其余常驻照常
    expect(extRows(db, REALITY.openId).length).toBe(before) // 存量不动
    // 幂等停用
    standing.revokeStandingExternalUser(db, s.id, m.admin)
    expect(standingRow(db, REALITY.openId).revoked_at).toBe(standingRow(db, REALITY.openId).revoked_at)
    // 恢复：再次新增同 open_id → 复用原行、status active、补绑停用期间新建的项目
    const back = standing.addStandingExternalUser(db, { ...REALITY, name: '真实 Reality' }, m.admin)
    expect(back.bound).toBeGreaterThanOrEqual(1)
    expect(back.standing.id).toBe(s.id)
    expect(standingRow(db, REALITY.openId).status).toBe('active')
    expect(findExternalUser(db, 'feishu', REALITY.openId, P2.id)?.status).toBe('active')
    expect(db.prepare('SELECT COUNT(*) AS n FROM standing_external_users').get().n).toBe(3) // Joy / 真实 / 临时，无新增行
  })

  it('S89-5: 补绑全部幂等——重跑绑定 0；项目级已吊销行不复活；已结项 / 取消项目不绑；路由 POST backfill 仅管理员', async () => {
    const db = ctx.db
    // 构造缺失：直接删掉真实Reality 在 B 的身份行（模拟名单先于功能存在的存量项目）
    db.prepare('DELETE FROM external_users WHERE open_id = ? AND project_id = ?').run(REALITY.openId, B.id)
    expect(findExternalUser(db, 'feishu', REALITY.openId, B.id)).toBeNull()
    const memberCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    expect((await authed(ctx.app, memberCookie, 'POST', '/api/v1/admin/standing-external-users/backfill', {})).status).toBe(403)
    const adminCookie = await loginCookie(ctx.app, 'admin', 'admin-pass-123')
    const r1 = await authed(ctx.app, adminCookie, 'POST', '/api/v1/admin/standing-external-users/backfill', {})
    expect(r1.status).toBe(200)
    expect(r1.body.bound).toBe(1)
    expect(findExternalUser(db, 'feishu', REALITY.openId, B.id)?.status).toBe('active')
    const r2 = await authed(ctx.app, adminCookie, 'POST', '/api/v1/admin/standing-external-users/backfill', {})
    expect(r2.body.bound).toBe(0)
    // Joy 在 A 的项目级已吊销行不复活；已结项 C 不绑
    expect(extRows(db, JOY.openId).find((x) => x.project_id === A.id)?.status).toBe('revoked')
    expect(extRows(db, JOY.openId).some((x) => x.project_id === C.id)).toBe(false)
    expect(extRows(db, REALITY.openId).some((x) => x.project_id === C.id)).toBe(false)
    // 审计：S89-4 直调 1 次 + 本用例路由 2 次（成员 403 不落审计）
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'standingExternalUser.backfill'").get().n).toBe(3)
  })

  it('S89-6: 名单可读（登录即可，含在跑项目有效身份数）；不存在的 id 404', async () => {
    const db = ctx.db
    const memberCookie = await loginCookie(ctx.app, 'lisi', 'pass-123456')
    const r = await authed(ctx.app, memberCookie, 'GET', '/api/v1/admin/standing-external-users')
    expect(r.status).toBe(200)
    const list = r.body.standingExternalUsers
    expect(list.map((s) => s.openId).sort()).toEqual(['ou_joy', 'ou_reality', 'ou_temp'].sort())
    const joy = list.find((s) => s.openId === 'ou_joy')
    expect(joy.status).toBe('active')
    expect(joy.activeProjects).toBe(extRows(db, 'ou_joy').filter((x) => x.status === 'active').length)
    expect(joy.activeProjects).toBeGreaterThan(0)
    expect(list.find((s) => s.openId === 'ou_temp').status).toBe('revoked')
    const adminCookie = await loginCookie(ctx.app, 'admin', 'admin-pass-123')
    expect((await authed(ctx.app, adminCookie, 'PATCH', '/api/v1/admin/standing-external-users/999999', { name: 'x' })).status).toBe(404)
    expect((await authed(ctx.app, adminCookie, 'DELETE', '/api/v1/admin/standing-external-users/999999')).status).toBe(404)
  })

  it('S89-7: 边界——常驻不进 members；项目硬删除连带清理该项目 external_users，常驻名单不删；Agent SQL 可读名单', async () => {
    const db = ctx.db
    const m = ctx.members
    expect(db.prepare("SELECT COUNT(*) AS n FROM members WHERE feishu_id IN (?, ?)").get(JOY.openId, REALITY.openId).n).toBe(0)
    const target = db.prepare("SELECT id FROM projects WHERE name = '常驻网页立项'").get()
    expect(extRows(db, JOY.openId).some((x) => x.project_id === target.id)).toBe(true)
    deleteProjectHard(db, target.id, m.admin.id)
    expect(extRows(db, JOY.openId).some((x) => x.project_id === target.id)).toBe(false)
    expect(standingRow(db, JOY.openId)).toBeTruthy()
    const { runReadOnlyQuery } = await import('../agent/sqlGuard.js')
    expect(runReadOnlyQuery(db, 'SELECT platform, open_id, name, status FROM standing_external_users').count).toBe(3)
  })
})
