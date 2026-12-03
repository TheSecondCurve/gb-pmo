// S79（v0.94，design.md K79）销售域·每日汇总播报：汇总日单数与金额、本月累计、按产品分布、待补发数
// 以**飞书汇总卡片**推送销售群（K41 确定性模板；卡片发送失败自动降级纯文本补发——S55 必达语义）。
// S83（v0.98，K86）：目标进度节——汇总日命中「成交目标设定表」区间按周期口径；v0.99.1（K86 修订）周期外
// 降级本月口径（本月累计/最近设定目标金额），目标节永不缺席（仅表无有效行/读取失败省节，不阻塞必达）。
// v0.99.6（K88）：播报改次日早 09:00 汇总**昨日全天（00:00–24:00）**——销售群报单与运营日报多在 22:50 后发送，
// 当晚播报必漏晚单；幂等改按「汇总日」判定（scheduler_runs.summary 带 "day"），跨次日不误撞前一日运行记录。
// 日级幂等——当日已成功播报（scheduler_runs 有 ok 行）不重发，force 可越（S67-5 手动语义）。

import { getSetting } from '../engine/settings.js'
import { salesSummary, targetProgress } from '../engine/sales.js'
import { opsSummary } from '../engine/ops.js'
import { today, monthStartOf, nextMonthStartOf, addDays } from '../db/time.js'
import { buildSalesDailyCard } from './bot/cards.js'
import * as feishu from './connectors/feishu.js'

const fmt = (n) => `¥${Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`
const ratePct = (rate) => `${(rate * 100).toFixed(1)}%`

/** 目标进度行（S83；卡片与降级文本同口径，展示层各自持有格式化——salesMoney/fmt 同款约定）。
 *  v0.99.1 两形态：period=区间累计+剩余天数（默认，兼容无 scope 旧对象）；month=本月累计，无剩余天数。 */
const targetLine = (t) => t.scope === 'month'
  ? `🎯 目标进度（本月）：本月累计 ${fmt(t.doneAmount)} / ${fmt(t.targetAmount)}，完成率 ${ratePct(t.rate)}`
  : `🎯 目标进度（${t.start} ~ ${t.end}）：区间累计 ${fmt(t.doneAmount)} / ${fmt(t.targetAmount)}，完成率 ${ratePct(t.rate)}，剩余 ${t.daysLeft} 天`

/**
 * S83 目标行解析：位表行（bitableListRecords 返回体）→ [{ start, end, amount }]。
 * datetime 格元为 epoch ms，转北京日历日（S19）；缺开始/截止/金额或金额 ≤0 的行跳过（表内空白行不炸）。
 */
export function parseTargetRows(rows) {
  const out = []
  for (const row of rows ?? []) {
    const f = row?.fields || {}
    const start = typeof f['目标开始日期'] === 'number' ? today(f['目标开始日期']) : null
    const end = typeof f['目标截止日期'] === 'number' ? today(f['目标截止日期']) : null
    const amount = Number(f['目标金额'])
    if (!start || !end || !(amount > 0)) continue
    out.push({ start, end, amount })
  }
  return out
}

/** 「更新」比较器：开始日更晚者新，同始取截止最晚（S83 区间命中与 v0.99.1 本月降级分母共用）。 */
const isLaterTarget = (t, best) => !best || t.start > best.start || (t.start === best.start && t.end > best.end)

/** S83 区间匹配：start ≤ day ≤ end 含边界（起止日当天均算进行中）；多条命中取开始日最晚、同始取截止最晚；无命中 null。 */
export function pickTargetInterval(targets, day) {
  let best = null
  for (const t of targets ?? []) {
    if (!(t.start <= day && day <= t.end)) continue
    if (isLaterTarget(t, best)) best = t
  }
  return best
}

/** v0.99.1 本月降级口径的分母锚：最近设定的目标行（开始日最晚、同始取截止最晚）；无有效行 null。 */
export function latestTarget(targets) {
  let best = null
  for (const t of targets ?? []) if (isLaterTarget(t, best)) best = t
  return best
}

/**
 * S83 目标节装配（K86；v0.99.1 K86 修订）：targetTableId/baseToken 未配置 → 不触网直接省节。
 * 实时读表 → 解析 → 当日命中区间行 → 周期口径（targetProgress，scope='period'）；无命中但有有效行
 * → 本月口径降级（分子 = sales.month 当日自然月累计、分母 = 最近设定目标金额，scope='month'）；
 * 表无有效行 → 省节。读取链任一失败 → { target: null, targetError }——省节不阻塞日报必达（S55）。
 */
async function resolveTarget(db, { feishuCfg, salesCfg, day, sales }) {
  const tableId = String(salesCfg.targetTableId || '').trim()
  if (!tableId || !salesCfg.baseToken) return { target: null }
  try {
    const rows = parseTargetRows(await feishu.bitableListRecords(feishuCfg, salesCfg.baseToken, tableId))
    const picked = pickTargetInterval(rows, day)
    if (picked) return { target: { scope: 'period', ...targetProgress(db, { day, target: picked }) } }
    const latest = latestTarget(rows)
    if (!latest) return { target: null }
    return {
      target: {
        scope: 'month',
        start: monthStartOf(day),
        end: addDays(nextMonthStartOf(day), -1),
        targetAmount: latest.amount,
        doneAmount: sales.month.amount,
        rate: sales.month.amount / latest.amount,
      },
    }
  } catch (e) {
    return { target: null, targetError: e.message }
  }
}

/** 降级/兜底播报文案（纯函数，与卡片三节同口径；卡片投递失败时补发）。 */
export function buildSalesReportText({ day, sales, ops, target }) {
  const lines = [
    `📊 销售日报 ${day}`,
    `当日成交 ${sales.today.count} 单，合计 ${fmt(sales.today.amount)}`,
    `本月累计 ${sales.month.count} 单，合计 ${fmt(sales.month.amount)}`,
  ]
  if (target) lines.push(targetLine(target))
  if (sales.byProduct && sales.byProduct.length) {
    lines.push('本月产品成交明细：')
    for (const p of sales.byProduct) lines.push(`  ${p.product}：${p.n} 单 ${fmt(p.amount)}`)
  }
  if (ops && ops.rows && ops.rows.length) {
    lines.push('当日运营动作：')
    const dash = (v) => (v == null ? '-' : v)
    const compact = opsReachAllEmpty(ops.rows) // S81-7：触达/互动全空（精简 7 项模板）时不渲染这两组
    for (const r of ops.rows) {
      lines.push(compact
        ? `  ${r.account}：好友${dash(r.newFriends)} 朋友圈${dash(r.momentsCount)} 线索${r.leadCount}`
        : `  ${r.account}：好友${dash(r.newFriends)} 触达${dash(r.activeReach)}/${dash(r.passiveReach)} 朋友圈${dash(r.momentsCount)} 线索${r.leadCount}`)
    }
    const diffs = ops.rows.filter((r) => r.diff != null && Math.abs(r.diff) >= 0.01)
    if (diffs.length) {
      lines.push('对账（日报口径 − 报单实收）：')
      for (const r of diffs) lines.push(`  ${r.account}：日报 ${fmt(r.reportedAmount)} / 实收 ${fmt(r.actualAmount)}，差 ${fmt(Math.abs(r.diff))}`)
    }
  }
  if (sales.pendingToday > 0) lines.push(`⚠️ 当日有 ${sales.pendingToday} 条报单缺关键字段待补发`)
  return lines.join('\n')
}

/** S81-7：触达与互动四项指标全空（团队已砍掉这 4 项、改精简模板）→ 卡片与文本运营动作节精简。 */
export function opsReachAllEmpty(rows) {
  return (rows ?? []).every((r) => [r.activeReach, r.passiveReach, r.activeInteract, r.passiveInteract].every((v) => v == null))
}

/**
 * 每日汇总播报（调度器 salesReportCron / 手动触发）。
 * opts.send 双通道注入 { card, text }（测试收集/故障注入）；缺省走飞书真实投递。
 * opts.day 显式指定汇总日（缺省北京**昨日**，S19/K88——次日早 09:00 汇总昨日 0–24 点全天），
 * 同时驱动目标区间匹配（S83）与幂等判定。
 * 返回 { pushed, day, text, targetError? } 或 { pushed: false, reason }；降级后仍失败上抛（调度器落台账）。
 * targetError 仅在目标表读取失败时出现（S83 省节不阻塞；undefined = 目标链路正常）。
 */
export async function dailySalesReport(db, { send, force = false, day = addDays(today(), -1) } = {}) {
  const salesCfg = getSetting(db, 'sales')
  const feishuCfg = getSetting(db, 'im.feishu')
  if (!salesCfg.chatId || !feishuCfg.appId) return { pushed: false, reason: 'sales.chatId 或 im.feishu 凭证未配置' }

  if (!force) {
    // 幂等（K88）：该汇总日已有成功播报即不重发。运行记录 summary 携带 "day":"<汇总日>"（summarizeResult 截断 400 字，
    // day 位于头部不受影响）；无 summary 的历史行退回「汇总日零点起有成功运行」的旧口径。
    const ran = db.prepare(
      `SELECT COUNT(*) AS n FROM scheduler_runs WHERE task = 'salesReport' AND ok = 1
        AND (summary LIKE ? OR (summary IS NULL AND created_at >= ?))`
    ).get(`%"day":"${day}"%`, Date.parse(`${day}T00:00:00+08:00`)).n
    if (ran > 0) return { pushed: false, reason: '该汇总日已播报（日级幂等）' }
  }

  const s = salesSummary(db, { day })
  const o = opsSummary(db, { day }) // S81：运营动作与对账（无日报数据时 rows 为空，卡片自动省节）
  const { target, targetError } = await resolveTarget(db, { feishuCfg, salesCfg, day, sales: s }) // S83：无有效行/失败省节；周期外本月降级（v0.99.1）
  const cardPayload = buildSalesDailyCard({ day, sales: s, ops: o, target })
  const fallbackText = buildSalesReportText({ day, sales: s, ops: o, target })
  const reply = send || {
    card: (c) => feishu.sendCard(feishuCfg, salesCfg.chatId, c),
    text: (t) => feishu.sendText(feishuCfg, salesCfg.chatId, t),
  }
  try {
    await reply.card(cardPayload)
  } catch (e) {
    await reply.text(fallbackText) // 卡片失败降级纯文本（S55 必达；仍失败则上抛）
    return { pushed: true, day: s.day, text: fallbackText, degraded: true, error: e.message, targetError }
  }
  return { pushed: true, day: s.day, card: cardPayload, text: fallbackText, targetError }
}
