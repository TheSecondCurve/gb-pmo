// S82（v0.97，design.md K85）：项目级外部用户 + 邀请码。
// 外部用户 = 平台账号不在 members 表里的协作者，经项目邀请码绑定到**单个项目**（(platform, open_id, project_id) 唯一）。
// 不进 members：无登录 / PAT / 权限面；身份只在绑定项目内有效——findExternalUser 是 mapSpeaker 之后的二级查找
// （「平台 id × 项目」），不改成员身份脊柱。管理面写操作（发码 / 停用码 / 改称呼 / 吊销）与渠道管理同口径
// （canManageChannel：admin 或项目牵头人），读全员透明（D1）。邀请码只存 hash：列名 token_hash 命中凭据列黑名单
// （agent/sqlGuard.js CREDENTIAL_COLS）——Agent SQL 端点与机器人 query 工具均读不到。

import crypto from 'node:crypto'
import { camelizeRow, camelizeRows } from '../db/index.mjs'
import { audit } from './auth.js'
import { canManageChannel } from './tasks.js'

export const INVITE_TTL_MS = 24 * 3600_000
export const INVITE_MAX_USES_MAX = 200
export const EXTERNAL_NAME_MAX = 30
// 31 字符表：去掉 I/L/O/U/0/1（手抄、口述易混淆）；8 位 ≈ 8.5×10¹¹ 空间，大小写不敏感
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const INVITE_CODE_LEN = 8

const USER_COLS = 'id, project_id, platform, open_id, name, status, bound_at, revoked_at, revoked_by, created_at, updated_at'
// 不含 token_hash（只写不读：消费走 hash 比对，列表/详情永不回显）
const INVITE_COLS = 'id, project_id, label, max_uses, used_count, expires_at, revoked_at, revoked_by, created_by, created_at'

function http(statusCode, message) {
  return Object.assign(new Error(message), { statusCode })
}

function assertActiveProject(db, projectId) {
  const project = db.prepare('SELECT id, name, status FROM projects WHERE id = ?').get(Number(projectId))
  if (!project) throw http(404, '项目不存在')
  if (project.status !== 'active') throw http(409, '项目已结项/取消，不能再签发邀请码')
  return project
}

/** 管理权限：与渠道管理同口径（管理员或项目牵头人）。 */
function assertManager(db, projectId, member) {
  if (!canManageChannel(db, member, { channelType: 'dedicated', projectId })) {
    throw http(403, '仅项目牵头人或管理员可管理外部用户')
  }
}

/** 邀请码归一：去空白与连字符、转大写（大小写不敏感；可带分隔符手输）。 */
export function normalizeInviteCode(raw) {
  return String(raw ?? '').replace(/[\s-]/g, '').toUpperCase()
}

function hashToken(normalized) {
  return crypto.createHash('sha256').update(normalized).digest('hex')
}

/** 拒绝采样消除取模偏差（256 不是 31 的整数倍）。 */
function randomCode() {
  let out = ''
  while (out.length < INVITE_CODE_LEN) {
    const b = crypto.randomBytes(1)[0]
    if (b < 248) out += CODE_ALPHABET[b % CODE_ALPHABET.length]
  }
  return out
}

/** 称呼归一：折叠空白、去首尾；optional 时空白 → null，否则 400；超长 400。 */
function normalizeName(value, { optional = false, field = '称呼' } = {}) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) {
    if (optional) return null
    throw http(400, `${field}不能为空白（≤${EXTERNAL_NAME_MAX} 字）`)
  }
  if (text.length > EXTERNAL_NAME_MAX) throw http(400, `${field}过长（≤${EXTERNAL_NAME_MAX} 字）`)
  return text
}

// —— 身份解析（抽取面 / 机器人面共用） ——

/** 平台 open_id × 项目 → 有效外部用户（camelCase）；未绑定 / 已吊销 → null。 */
export function findExternalUser(db, platform, openId, projectId) {
  if (!openId || projectId == null) return null
  const row = db.prepare(
    `SELECT ${USER_COLS} FROM external_users WHERE platform = ? AND open_id = ? AND project_id = ? AND status = 'active'`
  ).get(platform, openId, Number(projectId))
  return row ? camelizeRow(row) : null
}

/** 该平台账号的全部有效外部身份（私聊无项目上下文时用于识别「你是外部用户」与 /help 文案）。 */
export function listExternalUsersByOpenId(db, platform, openId) {
  if (!openId) return []
  return camelizeRows(
    db.prepare(`SELECT ${USER_COLS} FROM external_users WHERE platform = ? AND open_id = ? AND status = 'active' ORDER BY id`).all(platform, openId)
  )
}

export function getExternalUser(db, id) {
  return camelizeRow(db.prepare(`SELECT ${USER_COLS} FROM external_users WHERE id = ?`).get(Number(id))) ?? null
}

export function listExternalUsers(db, projectId) {
  if (!db.prepare('SELECT 1 AS ok FROM projects WHERE id = ?').get(Number(projectId))) throw http(404, '项目不存在')
  return camelizeRows(db.prepare(`SELECT ${USER_COLS} FROM external_users WHERE project_id = ? ORDER BY id`).all(Number(projectId)))
}

// —— 邀请码：签发 / 列表 / 停用（管理面，仅牵头人/管理员） ——

/**
 * 签发项目邀请码：8 位（形如 7QK2-M4XP）只在此处回显一次，库内只存 hash；24 小时有效；maxUses 1~200 缺省 1。
 * label 为可选备注名（加入时未给称呼则用作称呼）。
 */
export function issueInvite(db, projectId, { label, maxUses = 1 } = {}, by, { ttlMs = INVITE_TTL_MS, now = Date.now() } = {}) {
  assertActiveProject(db, projectId)
  assertManager(db, projectId, by)
  const uses = Number(maxUses)
  if (!Number.isInteger(uses) || uses < 1 || uses > INVITE_MAX_USES_MAX) {
    throw http(400, `maxUses 须为 1~${INVITE_MAX_USES_MAX} 的整数`)
  }
  const cleanLabel = normalizeName(label, { optional: true, field: 'label' })
  const code = randomCode()
  const info = db.prepare(
    'INSERT INTO project_invites (project_id, token_hash, label, max_uses, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(Number(projectId), hashToken(code), cleanLabel, uses, now + ttlMs, by?.id ?? null, now)
  const invite = {
    id: Number(info.lastInsertRowid), projectId: Number(projectId), code: `${code.slice(0, 4)}-${code.slice(4)}`,
    label: cleanLabel, maxUses: uses, usedCount: 0, expiresAt: now + ttlMs, createdAt: now,
  }
  audit(db, {
    memberId: by.id, action: 'externalInvite.create', objectType: 'project', objectId: projectId,
    detail: { inviteId: invite.id, maxUses: uses, label: cleanLabel, expiresAt: invite.expiresAt },
  })
  return invite
}

/** 未停用、未过期、未用尽的邀请码元信息（不含码本身与 hash）。 */
export function listInvites(db, projectId, by, { now = Date.now() } = {}) {
  assertManager(db, projectId, by)
  return camelizeRows(
    db.prepare(
      `SELECT ${INVITE_COLS} FROM project_invites WHERE project_id = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses ORDER BY id`
    ).all(Number(projectId), now)
  )
}

/** 停用邀请码（幂等）：之后不可再用；跨项目 id 视为不存在。 */
export function revokeInvite(db, projectId, inviteId, by) {
  assertManager(db, projectId, by)
  const row = db.prepare('SELECT id, revoked_at FROM project_invites WHERE id = ? AND project_id = ?').get(Number(inviteId), Number(projectId))
  if (!row) throw http(404, '邀请码不存在')
  if (row.revoked_at == null) {
    db.prepare('UPDATE project_invites SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(Date.now(), by.id, row.id)
    audit(db, { memberId: by.id, action: 'externalInvite.revoke', objectType: 'project', objectId: projectId, detail: { inviteId: row.id } })
  }
  return { ok: true, id: row.id }
}

// —— 加入（机器人 /join 消费；零 LLM） ——

/**
 * 消费邀请码：校验码 → 事务内 upsert external_users + used_count+1 + 审计。不抛业务错，一律返回判定：
 *   { ok: true, externalUser, project }
 *   { ok: false, reason: 'invalid' }                       码无效 / 过期 / 已停用 / 已用尽
 *   { ok: false, reason: 'closed', project }               项目已结项 / 取消
 *   { ok: false, reason: 'member' }                        该平台账号是在职成员（成员走 /bind，不双重身份）
 *   { ok: false, reason: 'already', externalUser, project } 同项目已加入（不消耗码）
 * 称呼：加入时给的称呼 > 码备注 > 「外部用户#id」。被吊销后持新码重新加入恢复原行（历史归因不断链）。
 */
export function consumeInvite(db, rawCode, { platform, openId, name, via = null, chatId = null, now = Date.now() } = {}) {
  const normalized = normalizeInviteCode(rawCode)
  const row = normalized.length === INVITE_CODE_LEN
    ? db.prepare(
        'SELECT * FROM project_invites WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses'
      ).get(hashToken(normalized), now)
    : null
  if (!row) return { ok: false, reason: 'invalid' }
  const project = db.prepare('SELECT id, name, status FROM projects WHERE id = ?').get(row.project_id)
  if (!project || project.status !== 'active') return { ok: false, reason: 'closed', project: project ?? null }
  const memberCol = platform === 'wecom' ? 'wecom_id' : 'feishu_id'
  if (db.prepare(`SELECT 1 AS ok FROM members WHERE ${memberCol} = ? AND status = 'active'`).get(openId)) {
    return { ok: false, reason: 'member', project }
  }
  const cleanName = normalizeName(name, { optional: true })
    || (row.label ? String(row.label).trim() : '')
    || null
  const result = db.transaction(() => {
    const cur = db.prepare('SELECT * FROM external_users WHERE platform = ? AND open_id = ? AND project_id = ?')
      .get(platform, openId, row.project_id)
    if (cur?.status === 'active') return { already: true, externalUser: camelizeRow(cur) }
    let id
    if (cur) {
      id = cur.id
      db.prepare(
        `UPDATE external_users SET name = ?, status = 'active', bound_at = ?, revoked_at = NULL, revoked_by = NULL, updated_at = ? WHERE id = ?`
      ).run(cleanName ?? cur.name, now, now, id)
    } else {
      const info = db.prepare(
        `INSERT INTO external_users (project_id, platform, open_id, name, status, bound_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`
      ).run(row.project_id, platform, openId, cleanName ?? '', now, now, now)
      id = Number(info.lastInsertRowid)
      if (!cleanName) db.prepare('UPDATE external_users SET name = ? WHERE id = ?').run(`外部用户#${id}`, id)
    }
    db.prepare('UPDATE project_invites SET used_count = used_count + 1 WHERE id = ?').run(row.id)
    audit(db, {
      action: 'externalUser.bind', objectType: 'external_user', objectId: id,
      detail: { projectId: row.project_id, inviteId: row.id, platform, openId, via, chatId, rejoined: Boolean(cur) },
    })
    return { already: false, externalUser: getExternalUser(db, id) }
  })()
  if (result.already) return { ok: false, reason: 'already', externalUser: result.externalUser, project }
  return { ok: true, externalUser: result.externalUser, project }
}

// —— 名单维护（管理面，仅牵头人/管理员） ——

/** 改称呼（≤30 字）：只改名单与之后的归因，历史事件 / 打卡行的快照不回改（append-only）。 */
export function renameExternalUser(db, projectId, userId, { name } = {}, by) {
  assertManager(db, projectId, by)
  const row = db.prepare('SELECT id, name FROM external_users WHERE id = ? AND project_id = ?').get(Number(userId), Number(projectId))
  if (!row) throw http(404, '外部用户不存在')
  const cleanName = normalizeName(name)
  if (cleanName !== row.name) {
    db.prepare('UPDATE external_users SET name = ?, updated_at = ? WHERE id = ?').run(cleanName, Date.now(), row.id)
    audit(db, { memberId: by.id, action: 'externalUser.rename', objectType: 'external_user', objectId: row.id, detail: { projectId: Number(projectId), from: row.name, to: cleanName } })
  }
  return getExternalUser(db, row.id)
}

/** 吊销（幂等软删）：status=revoked，历史打卡 / 事件保留；之后视同未识别，直到持新码重新加入。 */
export function revokeExternalUser(db, projectId, userId, by) {
  assertManager(db, projectId, by)
  const row = db.prepare('SELECT id, status FROM external_users WHERE id = ? AND project_id = ?').get(Number(userId), Number(projectId))
  if (!row) throw http(404, '外部用户不存在')
  if (row.status !== 'revoked') {
    db.prepare(`UPDATE external_users SET status = 'revoked', revoked_at = ?, revoked_by = ?, updated_at = ? WHERE id = ?`)
      .run(Date.now(), by.id, Date.now(), row.id)
    audit(db, { memberId: by.id, action: 'externalUser.revoke', objectType: 'external_user', objectId: row.id, detail: { projectId: Number(projectId) } })
  }
  return getExternalUser(db, row.id)
}
