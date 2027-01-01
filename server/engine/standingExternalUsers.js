// S89（v0.99.15，design.md K94）：常驻外部用户——跨项目名单驱动的 external_users 自动补齐。
// standing_external_users 是系统管理员维护的名单（platform + open_id 唯一），本身不授予任何能力——能力仍只来自
// 各项目的 external_users 行（S82/K85）。本模块只做「把身份行补齐」：①createProject 事务内为新项目落全部有效常驻
// 的身份；②加入名单即为该 open_id 补绑全部在跑项目；③「补绑全部」幂等。
// 只插不覆盖（安全阀）：(platform, open_id, project_id) 已有行——有效或已吊销——一律不动，常驻不得复活项目级吊销。
// 写操作仅系统管理员（常驻跨项目生效，比 K85 发码的「牵头人或管理员」更严）；名单读全员透明（D1）。

import { camelizeRow, camelizeRows } from '../db/index.mjs'
import { audit } from './auth.js'
import { assertValue } from './enums.js'

export const STANDING_NAME_MAX = 30
const OPEN_ID_MAX = 128
const COLS = 'id, platform, open_id, name, status, revoked_at, revoked_by, created_by, created_at, updated_at'
const ACTIVE_PROJECTS_SQL = "SELECT id FROM projects WHERE status = 'active' ORDER BY id"
const ACTIVE_STANDING_SQL = "SELECT platform, open_id, name FROM standing_external_users WHERE status = 'active' ORDER BY id"

function http(statusCode, message) {
  return Object.assign(new Error(message), { statusCode })
}

/** 常驻名单写权限：仅系统管理员。 */
function assertAdmin(member) {
  if (!member || member.role !== 'admin') throw http(403, '仅系统管理员可维护常驻外部用户')
}

function normalizeName(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) throw http(400, `称呼不能为空白（≤${STANDING_NAME_MAX} 字）`)
  if (text.length > STANDING_NAME_MAX) throw http(400, `称呼过长（≤${STANDING_NAME_MAX} 字）`)
  return text
}

function normalizePlatform(platform) {
  if (platform == null || platform === '') return 'feishu'
  return assertValue('channelPlatform', String(platform))
}

function normalizeOpenId(openId) {
  const text = String(openId ?? '').trim()
  if (!text) throw http(400, 'open_id 必填（飞书 / 企微的平台账号 id）')
  if (text.length > OPEN_ID_MAX) throw http(400, `open_id 过长（≤${OPEN_ID_MAX} 字符）`)
  return text
}

function getStanding(db, id) {
  return camelizeRow(db.prepare(`SELECT ${COLS} FROM standing_external_users WHERE id = ?`).get(Number(id))) ?? null
}

/** 只插不覆盖：为 openId 在 projectId 落一条 active 身份；已有行（有效或已吊销）不动。返回是否新插。入参用行形态（snake_case）。 */
function bindOpenIdToProject(db, { platform, open_id: openId, name }, projectId, now) {
  const pid = Number(projectId)
  if (db.prepare('SELECT 1 AS ok FROM external_users WHERE platform = ? AND open_id = ? AND project_id = ?').get(platform, openId, pid)) return false
  const info = db.prepare(
    `INSERT INTO external_users (project_id, platform, open_id, name, status, bound_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`
  ).run(pid, platform, openId, name, now, now, now)
  audit(db, {
    action: 'externalUser.bind', objectType: 'external_user', objectId: Number(info.lastInsertRowid),
    detail: { projectId: pid, platform, openId, via: 'standing', standing: true },
  })
  return true
}

function bindOpenIdToActiveProjects(db, user, now) {
  let bound = 0
  for (const p of db.prepare(ACTIVE_PROJECTS_SQL).all()) {
    if (bindOpenIdToProject(db, user, p.id, now)) bound += 1
  }
  return bound
}

/**
 * createProject 事务内调用：为全部有效常驻用户新建项目身份（已停用者不绑）。
 * web 立项 / 机器人 /init 快速立项（S70）/ Agent create_project 同走 createProject，三入口天然同享。
 * 返回新插身份数；调用方已在事务内，钩子抛错整事务回滚（不留半成品项目）。
 */
export function bindStandingUsersToProject(db, projectId, { now = Date.now() } = {}) {
  let bound = 0
  for (const u of db.prepare(ACTIVE_STANDING_SQL).all()) {
    if (bindOpenIdToProject(db, u, projectId, now)) bound += 1
  }
  return bound
}

/** 名单（登录可读）：附各人在在跑项目里的有效身份数（展示用聚合）。 */
export function listStandingExternalUsers(db) {
  const rows = camelizeRows(db.prepare(`SELECT ${COLS} FROM standing_external_users ORDER BY id`).all())
  const countStmt = db.prepare(
    `SELECT COUNT(*) AS n FROM external_users e JOIN projects p ON p.id = e.project_id
     WHERE e.platform = ? AND e.open_id = ? AND e.status = 'active' AND p.status = 'active'`
  )
  return rows.map((r) => ({ ...r, activeProjects: countStmt.get(r.platform, r.openId).n }))
}

/**
 * 新增常驻（仅管理员）：同 platform+open_id 复用原行（有效则仅更新称呼，已停用则恢复有效），不新增行；
 * 成功后立即为该 open_id 补绑全部在跑项目的缺失身份（既有行不覆盖）。
 * open_id 是在职成员 → 400（成员走 /bind，不双重身份，与 consumeInvite 同一规则）。
 * 返回 { standing, bound }。
 */
export function addStandingExternalUser(db, { platform = 'feishu', openId, name } = {}, by) {
  assertAdmin(by)
  const p = normalizePlatform(platform)
  const oid = normalizeOpenId(openId)
  const cleanName = normalizeName(name)
  const memberCol = p === 'wecom' ? 'wecom_id' : 'feishu_id'
  if (db.prepare(`SELECT 1 AS ok FROM members WHERE ${memberCol} = ? AND status = 'active'`).get(oid)) {
    throw http(400, '该账号是在职成员，不能设为常驻外部用户（成员用 /bind 绑定即可）')
  }
  const now = Date.now()
  return db.transaction(() => {
    const cur = db.prepare('SELECT id, status, name FROM standing_external_users WHERE platform = ? AND open_id = ?').get(p, oid)
    let id
    if (cur) {
      id = cur.id
      db.prepare("UPDATE standing_external_users SET name = ?, status = 'active', revoked_at = NULL, revoked_by = NULL, updated_at = ? WHERE id = ?")
        .run(cleanName, now, id)
      audit(db, {
        memberId: by.id, action: 'standingExternalUser.update', objectType: 'standing_external_user', objectId: id,
        detail: { platform: p, openId: oid, from: cur.name, to: cleanName, reactivated: cur.status === 'revoked' },
      })
    } else {
      const info = db.prepare(
        "INSERT INTO standing_external_users (platform, open_id, name, status, created_by, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?)"
      ).run(p, oid, cleanName, by.id, now, now)
      id = Number(info.lastInsertRowid)
      audit(db, {
        memberId: by.id, action: 'standingExternalUser.create', objectType: 'standing_external_user', objectId: id,
        detail: { platform: p, openId: oid, name: cleanName },
      })
    }
    const bound = bindOpenIdToActiveProjects(db, { platform: p, open_id: oid, name: cleanName }, now)
    return { standing: getStanding(db, id), bound }
  })()
}

/** 改名（仅管理员）：同步该 open_id 在各项目**有效**身份的称呼（已吊销不改；历史事件 / 打卡行快照不回改）。 */
export function renameStandingExternalUser(db, id, { name } = {}, by) {
  assertAdmin(by)
  const row = db.prepare('SELECT id, platform, open_id, name FROM standing_external_users WHERE id = ?').get(Number(id))
  if (!row) throw http(404, '常驻外部用户不存在')
  const cleanName = normalizeName(name)
  return db.transaction(() => {
    db.prepare('UPDATE standing_external_users SET name = ?, updated_at = ? WHERE id = ?').run(cleanName, Date.now(), row.id)
    const synced = db.prepare("UPDATE external_users SET name = ?, updated_at = ? WHERE platform = ? AND open_id = ? AND status = 'active'")
      .run(cleanName, Date.now(), row.platform, row.open_id).changes
    audit(db, {
      memberId: by.id, action: 'standingExternalUser.rename', objectType: 'standing_external_user', objectId: row.id,
      detail: { from: row.name, to: cleanName, syncedExternalUsers: synced },
    })
    return getStanding(db, row.id)
  })()
}

/** 停用（仅管理员，幂等软删）：只停止后续自动绑定与补绑，各项目既有身份不动；再次新增同 open_id 恢复有效。 */
export function revokeStandingExternalUser(db, id, by) {
  assertAdmin(by)
  const row = db.prepare('SELECT id, status FROM standing_external_users WHERE id = ?').get(Number(id))
  if (!row) throw http(404, '常驻外部用户不存在')
  if (row.status !== 'revoked') {
    const now = Date.now()
    db.prepare("UPDATE standing_external_users SET status = 'revoked', revoked_at = ?, revoked_by = ?, updated_at = ? WHERE id = ?").run(now, by.id, now, row.id)
    audit(db, { memberId: by.id, action: 'standingExternalUser.revoke', objectType: 'standing_external_user', objectId: row.id })
  }
  return getStanding(db, row.id)
}

/** 补绑全部（仅管理员，幂等）：为所有有效常驻 × 在跑项目补缺失身份；项目级已吊销行不复活；已结项 / 取消项目不绑。 */
export function backfillStandingExternalUsers(db, by) {
  assertAdmin(by)
  return db.transaction(() => {
    const now = Date.now()
    let bound = 0
    const projects = db.prepare(ACTIVE_PROJECTS_SQL).all()
    for (const u of db.prepare(ACTIVE_STANDING_SQL).all()) {
      for (const p of projects) {
        if (bindOpenIdToProject(db, u, p.id, now)) bound += 1
      }
    }
    audit(db, { memberId: by.id, action: 'standingExternalUser.backfill', objectType: 'standing_external_user', detail: { bound } })
    return { bound }
  })()
}
