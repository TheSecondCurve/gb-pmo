// S84（v0.99，design.md K87）销售域·位表回灌：多维表格手工/迁移成交行每日同步入库（位表→SQLite 反向）。
// K79 单向投影（库→表）只覆盖管线行；位表自身也是录入面（历史迁移/手工补录），本模块把「源消息ID 为空」
// 的非管线行按位表为准灌入 sales_records（source='manual'，0041 预留值）。删除不镜像（用户拍板）。
// 幂等 = 合成 message_id 'bt_<recordId>'；synced_record_id 即刻回填防正向补推回流；全表 upsert 天然幂等。

import { getSetting } from '../engine/settings.js'
import { findSalesDuplicate } from '../engine/sales.js'
import { today } from '../db/time.js'
import { normalizeProduct, normalizeAssistant, normalizePayPlatform, normalizeYesNo } from '../engine/salesParser.js'
import { bitableListRecords } from './connectors/feishu.js'

/**
 * 订单编号归一（v0.99.3 线上实证误杀修复）：位表「订单编号」栏常填平台字样（支付宝/对公转账/润宇老师财务）
 * 或带修饰符（:857612031768604），按原值查重会把同字样的不同成交全误判重复。剥出数字 ≥6 位才作订单键，
 * 否则置空（不猜；订单号是强业务键，宁缺勿错）。存量垃圾键由 update 路径按位表值自动收敛。
 */
const sanitizeOrderNo = (v) => {
  const digits = String(v ?? '').replace(/\D/g, '')
  return digits.length >= 6 ? digits : ''
}

const FIELD_MAP = [
  ['订单编号', 'orderNo', sanitizeOrderNo],
  ['购买产品', 'product', (v) => normalizeProduct(String(v ?? '').trim())],
  ['成交小助手', 'assistant', (v) => normalizeAssistant(String(v ?? '').trim())],
  ['客户昵称', 'customerNick', (v) => String(v ?? '').trim()],
  ['客户姓名', 'customerName', (v) => String(v ?? '').trim()],
  ['客户手机号', 'customerPhone', (v) => String(v ?? '').trim()],
  ['付款平台', 'payPlatform', (v) => normalizePayPlatform(String(v ?? '').trim())],
  ['付款交易号', 'tradeNo', (v) => String(v ?? '').trim()],
  ['是否自营产品', 'selfOwned', (v) => normalizeYesNo(String(v ?? '').trim())],
  ['是否涉及分销', 'distribution', (v) => normalizeYesNo(String(v ?? '').trim())],
  ['备注', 'note', (v) => String(v ?? '').trim()],
]

/**
 * 位表行解析（纯函数）：非管线行（源消息ID 空）→ 与管线行同口径的成交对象；不合规则 null。
 * 跳过规则：缺成交日期（datetime ms）或金额 ≤0（空白行/半填行不炸）；有源消息ID = 管线行（正向同步辖区）。
 */
export function parseBitableDealRow(fields) {
  if (!fields) return null
  const srcMsg = fields['源消息ID']
  if (typeof srcMsg === 'string' && srcMsg.trim()) return null
  const dateMs = fields['成交日期']
  if (typeof dateMs !== 'number') return null
  const amount = Number(fields['金额'])
  if (!(amount > 0)) return null
  const dealDay = today(dateMs)
  const rec = { dealDay, dealTs: Date.parse(`${dealDay}T00:00:00+08:00`), amount }
  for (const [field, key, norm] of FIELD_MAP) rec[key] = norm(fields[field])
  return rec
}

// K91：退款标记固定词（选「已退款」三字，天然不含于「不退款 / 未退款」中，避开线上「不退款，预存…」备注误伤）
export const REFUND_MARK = '已退款'
// K92：系统因多维表删行自动冲销时写入 note 的专属标记（含「已退款」以直接命中早报排除条件，同时标识可随源行恢复自动还原）
export const AUTO_DELETE_NOTE_TAG = '多维表删行自动标记'
const AUTO_DELETE_NOTE = `已退款（${AUTO_DELETE_NOTE_TAG}）`

/**
 * 退款冲销行解析（纯函数，K91 / S86）：金额格元为显式数字 0（空 null 不算，字符串 '0' 不算）+ 备注含「已退款」+ 有效成交日期。
 * 只返回 amount/note（回写也只写这两列）；不满足条件返回 null。与 parseBitableDealRow 职责分离，S84-1 契约不变。
 */
export function parseRefundBitableRow(fields) {
  if (!fields) return null
  if (typeof fields['成交日期'] !== 'number') return null
  const rawAmt = fields['金额']
  if (typeof rawAmt !== 'number' || rawAmt !== 0) return null
  const note = String(fields['备注'] ?? '').trim()
  if (!note.includes(REFUND_MARK)) return null
  return { amount: 0, note }
}

/** 比对库内行与位表行的 13 个映射字段是否一致（updated_at 不存在，只比业务字段）。 */
function sameDeal(row, rec) {
  return row.order_no === rec.orderNo && row.deal_day === rec.dealDay && row.amount === rec.amount
    && row.product === rec.product && row.assistant === rec.assistant && row.customer_nick === rec.customerNick
    && row.customer_name === rec.customerName && row.customer_phone === rec.customerPhone
    && row.pay_platform === rec.payPlatform && row.trade_no === rec.tradeNo
    && row.self_owned === rec.selfOwned && row.distribution === rec.distribution && row.note === rec.note
}

/**
 * 位表回灌（调度器 salesBitableSyncCron / 手动触发）。
 * opts.records 注入位表行（测试）；缺省实时读「成交登记总表」（sales.baseToken/tableId）。
 * 返回 { attempted, inserted, updated, unchanged, dupSkipped, blankSkipped, pipelineSkipped }；
 * 配置未全 → { skipped: true, reason }；读取失败 → { error }（不抛，台账可见）。
 */
export async function ingestBitableDeals(db, { records, fullSnapshot } = {}) {
  // K92：完整性门控——仅真实全量拉表（未传 records）或显式 fullSnapshot:true 才做删行差集扫描
  const allowDeleteScan = fullSnapshot === true || records === undefined
  const salesCfg = getSetting(db, 'sales')
  const feishuCfg = getSetting(db, 'im.feishu')
  if (!feishuCfg.appId || !salesCfg.baseToken || !salesCfg.tableId) {
    return { skipped: true, reason: 'im.feishu.appId 或 sales.baseToken/tableId 未配置' }
  }
  try {
    const rows = records ?? await bitableListRecords(feishuCfg, salesCfg.baseToken, salesCfg.tableId)
    const out = { attempted: 0, inserted: 0, updated: 0, unchanged: 0, dupSkipped: 0, blankSkipped: 0, pipelineSkipped: 0 }
    for (const { recordId, fields } of rows) {
      // K91：退款冲销优先分支（金额 0 + 备注含「已退款」）——只冲销本地已存在行，绝不新插 0 元成交；
      // 管线行按 synced_record_id 找本地行、非管线行按 bt_ 合成键找本地行；只写 amount/note 两列，其余边界不动。
      const refund = parseRefundBitableRow(fields)
      if (refund) {
        const srcMsg = fields['源消息ID']
        const isPipeline = typeof srcMsg === 'string' && srcMsg.trim()
        const existing = isPipeline
          ? db.prepare('SELECT id, amount, note FROM sales_records WHERE synced_record_id = ?').get(recordId)
          : db.prepare('SELECT id, amount, note FROM sales_records WHERE message_id = ?').get(`bt_${recordId}`)
        if (!existing) {
          if (isPipeline) out.pipelineSkipped++
          else out.blankSkipped++
          continue
        }
        out.attempted++
        if (Number(existing.amount) === 0 && String(existing.note ?? '') === refund.note) { out.unchanged++; continue }
        db.prepare('UPDATE sales_records SET amount = 0, note = ? WHERE id = ?').run(refund.note, existing.id)
        out.updated++
        continue
      }

      // K92：误删恢复窄分支——本地行带「删行自动标记」且源行重现且金额 >0 → 还原 amount/note（清标记后下轮走原分支）
      const amtRaw = fields ? fields['金额'] : undefined
      if (typeof amtRaw === 'number' && amtRaw > 0) {
        const srcMsgR = fields['源消息ID']
        const isPipeR = typeof srcMsgR === 'string' && srcMsgR.trim()
        const cand = isPipeR
          ? db.prepare('SELECT id, amount, note FROM sales_records WHERE synced_record_id = ?').get(recordId)
          : db.prepare('SELECT id, amount, note FROM sales_records WHERE message_id = ?').get(`bt_${recordId}`)
        if (cand && Number(cand.amount) === 0 && String(cand.note ?? '').includes(AUTO_DELETE_NOTE_TAG)) {
          const restoredNote = String(fields['备注'] ?? '').trim()
          db.prepare('UPDATE sales_records SET amount = ?, note = ? WHERE id = ?').run(amtRaw, restoredNote, cand.id)
          out.updated++
          continue
        }
      }

      const srcMsg = fields ? fields['源消息ID'] : undefined
      if (typeof srcMsg === 'string' && srcMsg.trim()) { out.pipelineSkipped++; continue }
      const rec = parseBitableDealRow(fields)
      if (!rec) { out.blankSkipped++; continue }
      out.attempted++
      const key = `bt_${recordId}`
      const existing = db.prepare('SELECT * FROM sales_records WHERE message_id = ?').get(key)
      if (existing) {
        if (sameDeal(existing, rec) && existing.synced_record_id) { out.unchanged++; continue }
        db.prepare(
          `UPDATE sales_records SET order_no = ?, deal_day = ?, deal_ts = ?, amount = ?, product = ?, assistant = ?,
           customer_nick = ?, customer_name = ?, customer_phone = ?, pay_platform = ?, trade_no = ?,
           self_owned = ?, distribution = ?, note = ?, synced_record_id = ? WHERE id = ?`
        ).run(rec.orderNo, rec.dealDay, rec.dealTs, rec.amount, rec.product, rec.assistant, rec.customerNick,
          rec.customerName, rec.customerPhone, rec.payPlatform, rec.tradeNo, rec.selfOwned, rec.distribution,
          rec.note, recordId, existing.id)
        out.updated++
        continue
      }
      // 新行防撞：订单号优先/组合兜底（v0.95.3 对全量记录生效）——位表行与管线行重复时不重复计数
      if (findSalesDuplicate(db, rec)) { out.dupSkipped++; continue }
      db.prepare(
        `INSERT INTO sales_records
         (message_id, order_no, deal_day, deal_ts, amount, product, assistant, customer_nick, customer_name,
          customer_phone, pay_platform, trade_no, self_owned, distribution, note, source, synced_record_id, synced_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?)`
      ).run(key, rec.orderNo, rec.dealDay, rec.dealTs, rec.amount, rec.product, rec.assistant, rec.customerNick,
        rec.customerName, rec.customerPhone, rec.payPlatform, rec.tradeNo, rec.selfOwned, rec.distribution,
        rec.note, recordId, Date.now(), Date.now())
      out.inserted++
    }

    // K92：删行视同退款——仅完整全量快照下，本地已同步（synced_record_id 非空）但源表 record_id 已不存在的未冲销行 → 置 0 打专属标记。
    // 不删本地行、不改其它列；标记含「已退款」直接命中 salesSummary 排除条件，再次运行因已处退款态而幂等跳过。
    if (allowDeleteScan) {
      const currentIds = new Set(rows.map((r) => r && r.recordId).filter(Boolean))
      const localSynced = db.prepare(
        "SELECT id, amount, note, synced_record_id FROM sales_records WHERE synced_record_id IS NOT NULL AND NOT (amount = 0 AND note LIKE '%已退款%')"
      ).all()
      for (const row of localSynced) {
        if (currentIds.has(row.synced_record_id)) continue
        const prev = String(row.note ?? '').trim()
        const nextNote = (prev ? `${prev}；` : '') + AUTO_DELETE_NOTE
        db.prepare('UPDATE sales_records SET amount = 0, note = ? WHERE id = ?').run(nextNote, row.id)
        out.updated++
      }
    }
    return out
  } catch (e) {
    return { attempted: 0, inserted: 0, updated: 0, unchanged: 0, dupSkipped: 0, blankSkipped: 0, pipelineSkipped: 0, error: e.message }
  }
}
