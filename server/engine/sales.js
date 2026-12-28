// S79（v0.94，design.md K79）销售成交登记域·数据层：消息台账幂等、成交记录落库（业务幂等=订单号）、
// 汇总统计。与项目管理域零耦合（不产 project_events、不进 metrics.js——销售口径唯一真相源在本文件，
// routes 与 SKILL.md 不得另写销售 SQL）。

import { camelizeRows } from '../db/index.mjs'
import { today, monthStartOf, dayDiff, isCalendarDay } from '../db/time.js'

/** 消息台账幂等插入：message_id 已存在返回 null（重放/刷屏零重复，S79-2），否则落行返回 id。 */
export function recordSalesMessage(db, { messageId, chatId, speakerId = '', text = '', ts, status = 'noise', detail = '' }) {
  try {
    const r = db.prepare(
      `INSERT INTO sales_messages (message_id, chat_id, speaker_id, text, ts, status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(messageId, chatId, speakerId, text, ts, status, detail, Date.now())
    return Number(r.lastInsertRowid)
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return null
    throw e
  }
}

export function updateSalesMessageStatus(db, id, status, detail = '') {
  db.prepare('UPDATE sales_messages SET status = ?, detail = ? WHERE id = ?').run(status, detail, id)
}

/** 游标：销售群已处理消息的最大秒（fetchMessages 的 cursor 语义 = 上一批最后一条创建秒；空表=首启回看 7 天）。 */
export function salesCursor(db, chatId) {
  const r = db.prepare('SELECT MAX(ts) AS t FROM sales_messages WHERE chat_id = ?').get(chatId)
  return r?.t ? Math.floor(r.t / 1000) : null
}

/** 业务查重（S79-2）：订单号是强业务键——有订单号只认订单号（未命中即新单，不走组合键防误伤：
 *  同客户同日同金额是常见复购场景）；无订单号才按 客户昵称+成交日+金额 组合查重
 *  （组合键只对库内无订单号记录——迁移/人工数据——生效）。 */
export function findSalesDuplicate(db, rec) {
  if (rec.orderNo) {
    return db.prepare('SELECT id, message_id FROM sales_records WHERE order_no = ?').get(rec.orderNo) || null
  }
  if (rec.customerNick) {
    // v0.95.3：组合查重对**所有**记录生效（不限无单号记录）——无单号重发（忘填单号）不会重复入库；
    // 边界：同客户同日同金额的两笔真实成交会被误判重（罕见，台账留原文可人工补录），防重优先。
    return db.prepare(
      'SELECT id, message_id FROM sales_records WHERE customer_nick = ? AND deal_day = ? AND amount = ?'
    ).get(rec.customerNick, rec.dealDay, rec.amount) || null
  }
  return null
}

/** 成交记录落库（调用方已完成查重与关键字段校验；订单号冲突由唯一索引兜底抛错；可选字段 ?? '' 归一）。
 *  vouchers（S80）：可选初始凭证引用 JSON（测试/直插路径；抽取链路经 attachVoucher 后置挂）。 */
export function insertSalesRecord(db, rec) {
  const r = db.prepare(
    `INSERT INTO sales_records
     (message_id, order_no, deal_day, deal_ts, amount, product, assistant, customer_nick, customer_name,
      customer_phone, pay_platform, trade_no, self_owned, distribution, note, source, vouchers, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    rec.messageId, rec.orderNo ?? '', rec.dealDay, rec.dealTs, rec.amount, rec.product ?? '', rec.assistant ?? '',
    rec.customerNick ?? '', rec.customerName ?? '', rec.customerPhone ?? '', rec.payPlatform ?? '', rec.tradeNo ?? '',
    rec.selfOwned ?? '', rec.distribution ?? '', rec.note ?? '', rec.source ?? 'bot', rec.vouchers ?? '[]', Date.now()
  )
  return Number(r.lastInsertRowid)
}

export function listSalesRecords(db, { fromDay, toDay, limit = 200 } = {}) {
  const conds = []
  const args = []
  if (fromDay) { conds.push('deal_day >= ?'); args.push(fromDay) }
  if (toDay) { conds.push('deal_day <= ?'); args.push(toDay) }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  return camelizeRows(db.prepare(
    `SELECT * FROM sales_records ${where} ORDER BY deal_day DESC, id DESC LIMIT ?`
  ).all(...args, Math.min(Math.max(limit, 1), 1000)))
}

export function markSalesSynced(db, id, recordId) {
  db.prepare('UPDATE sales_records SET synced_record_id = ?, synced_at = ? WHERE id = ?').run(recordId, Date.now(), id)
}

/** 未同步行（S79-6 补推口径：synced_record_id IS NULL，按落库顺序）。 */
export function listUnsyncedSalesRecords(db, { limit = 50 } = {}) {
  return camelizeRows(db.prepare(
    'SELECT * FROM sales_records WHERE synced_record_id IS NULL ORDER BY id LIMIT ?'
  ).all(Math.min(Math.max(limit, 1), 200)))
}

/**
 * 汇总统计（S79-5）：全部从 sales_records 计算，北京日界（S19）。
 * day 缺省今天；今日/本月单数与金额、按小助手分布、待补发数（当日 pending_fields 计数）。
 */
export function salesSummary(db, { day = today() } = {}) {
  const monthStart = monthStartOf(day)
  const one = (sql, ...args) => db.prepare(sql).get(...args)
  // K91：退款冲销行（amount=0 且 note 含「已退款」）不计成交单数/明细笔数；金额本已为 0，SUM 不受影响
  const t = one(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM sales_records
     WHERE deal_day = ? AND NOT (amount = 0 AND note LIKE ?)`
  , day, '%已退款%')
  const m = one(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM sales_records
     WHERE deal_day >= ? AND deal_day <= ? AND NOT (amount = 0 AND note LIKE ?)`
  , monthStart, day, '%已退款%')
  const byAssistant = camelizeRows(db.prepare(
    `SELECT assistant, COUNT(*) AS n, SUM(amount) AS amount FROM sales_records
     WHERE deal_day >= ? AND deal_day <= ? AND NOT (amount = 0 AND note LIKE ?)
     GROUP BY assistant ORDER BY amount DESC`
  ).all(monthStart, day, '%已退款%')).map((r) => ({ ...r, assistant: r.assistant || '（未填）' }))
  // 本月按产品成交明细（S79-5 用户拍板：日报展示产品分布，不做小助手排行；本月累计的分解口径）
  const byProduct = camelizeRows(db.prepare(
    `SELECT product, COUNT(*) AS n, SUM(amount) AS amount FROM sales_records
     WHERE deal_day >= ? AND deal_day <= ? AND NOT (amount = 0 AND note LIKE ?)
     GROUP BY product ORDER BY amount DESC`
  ).all(monthStart, day, '%已退款%')).map((r) => ({ ...r, product: r.product || '（未填）' }))
  // 待补发数按「今日」窗口（北京日零点起）：sales_messages.ts 是 epoch 毫秒
  const dayStartMs = Date.parse(`${day}T00:00:00+08:00`)
  const nextDayMs = dayStartMs + 86400000
  const pendingToday = one(
    'SELECT COUNT(*) AS n FROM sales_messages WHERE status = \'pending_fields\' AND ts >= ? AND ts < ?'
  , dayStartMs, nextDayMs).n
  return {
    day,
    monthStart,
    today: { count: t.n, amount: t.amount },
    month: { count: m.n, amount: m.amount },
    byAssistant,
    byProduct,
    pendingToday,
  }
}

/** LIKE 通配转义（S83-9）：关键字里的 % _ \ 一律视为字面量（配合 ESCAPE '\'）。 */
const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`)

/** S83-9（v0.99.8，K89 修订）：产品关键字剔除——kws 去重剥空白；orSql = 「product 含任一关键字」，
 *  notSql = 其否定（拼在 scope 之后）；args 与两段 SQL 一一对应（LIKE 通配转义 + ESCAPE '\'）。空表 = 两段皆空串。 */
function excludeProductSql(keywords) {
  const kws = [...new Set((keywords ?? []).map((k) => String(k ?? '').trim()).filter(Boolean))]
  const orSql = kws.map(() => "product LIKE ? ESCAPE '\\'").join(' OR ')
  return { kws, args: kws.map((k) => `%${escapeLike(k)}%`), orSql, notSql: orSql ? ` AND NOT (${orSql})` : '' }
}

/**
 * 目标匹配集（S83-6/S83-7，v0.99.7，K89）：个人目标行 = 目标对象本身 ∪ 包含账号（去重、剥空白）；
 * 总目标行（无目标对象）为空集 = 不过滤。`sales_records.assistant` 同列混有人名（管线报单归发言人）
 * 与账号名（位表手工行），个人完成额必须按整个匹配集统计。
 */
export function targetMatchNames(target) {
  const out = []
  for (const n of [target?.name, ...(Array.isArray(target?.accounts) ? target.accounts : [])]) {
    const s = String(n ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 目标进度（S83，v0.98，K86）：当日命中目标区间时的进度口径。
 * target = { start, end, amount }（北京日串，来自「成交目标设定表」实时读——位表为目标设定真相源，
 * 区间内成交额仍以 sales_records 为准，K79 口径延续）。
 * 区间累计 = deal_day ∈ [start, day] 金额合计（区间外前后记录不计入）；完成率可超 100%；
 * 剩余天数 = 截止 − 当日 + 1（含今日）。无效目标 / 当日不在区间 → null（播报侧整节省略）。
 * v0.99.7（K89）：target 带 name（个人目标行）时按匹配集过滤 assistant，返回体附 name；
 * 无 name 的目标（总目标行/旧形态）不过滤、返回体逐字段不变。
 * v0.99.8（K89 修订）：target.excludeProducts（产品关键字，取自总目标行「不计入产品」）非空时，
 * product 含任一关键字的成交不计入区间累计，并回传 excludedAmount / excludedCount（区间内被剔除的金额与单数）。
 */
export function targetProgress(db, { day = today(), target } = {}) {
  const amount = Number(target?.amount)
  if (!target || !isCalendarDay(target.start) || !isCalendarDay(target.end) || !(amount > 0)) return null
  if (target.start > day || day > target.end) return null
  const names = target.name ? targetMatchNames(target) : []
  const ex = excludeProductSql(target.excludeProducts)
  // scope = 区间窗口（+ 个人匹配集）；剔除金额在同一个 scope 内统计（个人只看自己匹配集内被剔除的部分）
  const scopeSql = 'deal_day >= ? AND deal_day <= ?'
  const scopeArgs = [target.start, day, ...names]
  const scope = names.length ? `${scopeSql} AND assistant IN (${names.map(() => '?').join(', ')})` : scopeSql
  const doneAmount = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount FROM sales_records WHERE ${scope}${ex.notSql}`).get(...scopeArgs, ...ex.args).amount
  const out = { start: target.start, end: target.end, targetAmount: amount, doneAmount, rate: doneAmount / amount, daysLeft: dayDiff(day, target.end) + 1 }
  if (target.name) out.name = target.name
  if (ex.kws.length) {
    const e = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM sales_records WHERE ${scope} AND (${ex.orSql})`).get(...scopeArgs, ...ex.args)
    out.excludedAmount = e.amount
    out.excludedCount = e.n
  }
  return out
}

/**
 * 未分配成交（S83-8，v0.99.7，K89）：总目标区间 [start, day] 内、assistant 不属于任何生效个人匹配集
 * 的金额合计与单数。exclude 为空 = 取区间全部（调用方自行决定是否展示）；start 晚于 day → 0。
 * v0.99.8：excludeProducts（产品关键字）非空时与总目标/个人同口径剔除。
 */
export function unassignedTargetAmount(db, { day = today(), start, exclude = [], excludeProducts = [] } = {}) {
  if (!isCalendarDay(start) || start > day) return { amount: 0, count: 0 }
  const names = [...new Set((exclude ?? []).map((n) => String(n ?? '').trim()).filter(Boolean))]
  const ex = excludeProductSql(excludeProducts)
  const row = (names.length
    ? db.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM sales_records WHERE deal_day >= ? AND deal_day <= ?
         AND assistant NOT IN (${names.map(() => '?').join(', ')})${ex.notSql}`
    ).get(start, day, ...names, ...ex.args)
    : db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM sales_records WHERE deal_day >= ? AND deal_day <= ?${ex.notSql}`).get(start, day, ...ex.args))
  return { amount: row.amount, count: row.n }
}

/**
 * 被剔除成交（S83-9，v0.99.8，K89 修订）：总目标区间 [start, day] 内、product 含任一关键字的金额合计与单数
 * （任一关键字命中即算）。keywords 为空 / start 晚于 day → 0。匹配对象限定归一后产品名，不匹配备注与客户昵称。
 */
export function excludedTargetAmount(db, { day = today(), start, keywords = [] } = {}) {
  const ex = excludeProductSql(keywords)
  if (!isCalendarDay(start) || start > day || !ex.kws.length) return { amount: 0, count: 0 }
  const row = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM sales_records WHERE deal_day >= ? AND deal_day <= ? AND (${ex.orSql})`
  ).get(start, day, ...ex.args)
  return { amount: row.amount, count: row.n }
}

// —— S80（v0.94.1，K80）报单凭证截图归属与记账 ——

/** 归属时间窗：同发言人 ±10 分钟（用户拍板；报单到截图一般几十秒，10 分钟宽而不串单）。 */
export const VOUCHER_WINDOW_MS = 10 * 60 * 1000

/**
 * 截图归属（S80-2）：挂到同发言人 ±窗口内**最近的已落库报单**（sales_messages.status='recorded'
 * 的源消息，|ts 差| 最小）——双向窗口（图先文后/文先图后都认）、跨发言人不抢挂、无主静默返回 false。
 * 幂等：vouchers 源消息号查重，同图重放不重复 append。返回是否挂上。
 */
export function attachVoucher(db, { speakerId, ts, messageId, imageKey }) {
  const row = db.prepare(
    `SELECT r.id, r.vouchers FROM sales_records r
     JOIN sales_messages m ON m.message_id = r.message_id
     WHERE m.speaker_id = ? AND m.status = 'recorded' AND ABS(m.ts - ?) <= ?
     ORDER BY ABS(m.ts - ?) ASC LIMIT 1`
  ).get(speakerId, ts, VOUCHER_WINDOW_MS, ts)
  if (!row) return false
  const vouchers = JSON.parse(row.vouchers || '[]')
  if (vouchers.some((v) => v.msgId === messageId && v.imageKey === imageKey)) return true // 重放幂等
  vouchers.push({ msgId: messageId, imageKey })
  db.prepare('UPDATE sales_records SET vouchers = ? WHERE id = ?').run(JSON.stringify(vouchers), row.id)
  return true
}

/** 读取凭证引用（[{msgId, imageKey}]）。 */
export function getVouchers(db, id) {
  const row = db.prepare('SELECT vouchers FROM sales_records WHERE id = ?').get(id)
  return JSON.parse(row?.vouchers || '[]')
}

/** 已上传 file_token 对位读取（与 vouchers 等长，null=未上传成功）。 */
export function getVoucherTokens(db, id) {
  const row = db.prepare('SELECT voucher_tokens FROM sales_records WHERE id = ?').get(id)
  return JSON.parse(row?.voucher_tokens || '[]')
}

/** token 对位记账（S80-3 幂等）：index 对齐 vouchers，只填空位、已上传不覆盖。 */
export function setVoucherTokenAt(db, id, index, token) {
  const tokens = getVoucherTokens(db, id)
  while (tokens.length < index) tokens.push(null)
  tokens[index] = token ?? null
  db.prepare('UPDATE sales_records SET voucher_tokens = ? WHERE id = ?').run(JSON.stringify(tokens), id)
}

/** 附件未完成行（已同步但 tokens 未对齐 vouchers，或未同步行带图）：backfill 候选。 */
export function listVoucherPending(db, { onlySynced = false, limit = 20 } = {}) {
  const cond = onlySynced ? "synced_record_id IS NOT NULL AND" : ''
  return camelizeRows(db.prepare(
    `SELECT * FROM sales_records WHERE ${cond} vouchers != '[]' AND (
       json_array_length(vouchers) > json_array_length(voucher_tokens)
       OR voucher_tokens LIKE '%null%'
     ) ORDER BY id LIMIT ?`
  ).all(Math.min(Math.max(limit, 1), 100)))
}
