// S79（v0.94，design.md K79）销售域·每日汇总播报：汇总日单数与金额、本月累计、按产品分布、待补发数
// 以**飞书汇总卡片**推送销售群（K41 确定性模板；卡片发送失败自动降级纯文本补发——S55 必达语义）。
// S83（v0.98，K86）：目标进度节——汇总日命中「成交目标设定表」区间按周期口径；v0.99.1（K86 修订）周期外
// 降级本月口径（本月累计/最近设定目标金额），目标节永不缺席（仅表无有效行/读取失败省节，不阻塞必达）。
// v0.99.6（K88）：播报改次日早 09:00 汇总**昨日全天（00:00–24:00）**——销售群报单与运营日报多在 22:50 后发送，
// 当晚播报必漏晚单；幂等改按「汇总日」判定（scheduler_runs.summary 带 "day"），跨次日不误撞前一日运行记录。
// 日级幂等——当日已成功播报（scheduler_runs 有 ok 行）不重发，force 可越（S67-5 手动语义）。
// v0.99.7（K89）：目标表加「目标对象」「包含账号」两列——无对象（或汇总词）的行为总目标行（口径不变），
// 填成员名的行为个人目标行：按「目标对象 ∪ 包含账号」匹配 sales_records.assistant 逐人算区间累计与完成率
// （人名与账号名混存的成交归属列由此对齐到人），总目标为周期口径时另列区间内未归属任何个人的「未分配」成交。
// v0.99.9（K81 修订）：对账按人——目标表有生效个人行时把匹配集传给 opsSummary（返回 recon），卡片/文本的「对账」节按人渲染。

import { getSetting } from '../engine/settings.js'
import { salesSummary, targetProgress, unassignedTargetAmount, targetMatchNames } from '../engine/sales.js'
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

/** 「目标对象」填这些汇总词时视同总目标行（留空同义，K89）；其余非空值 = 成员名（个人目标行）。 */
export const TARGET_TOTAL_ALIASES = ['总计', '全组', '合计', '总目标', '全体', '团队', '整体', '全队']

/** 「包含账号」分隔符（K89）：顿号/逗号/分号/斜杠/竖线/空白。 */
const ACCOUNT_SPLIT_RE = /[、,，;；/|\s]+/

/** 位表文本格元取值（K89）：v1 字符串 或 分段数组 [{text}] 两种形态都归一为字符串。 */
const cellText = (v) => (Array.isArray(v)
  ? v.map((x) => (typeof x === 'string' ? x : String(x?.text ?? ''))).join('')
  : typeof v === 'string' ? v : '')

/**
 * S83 目标行解析：位表行（bitableListRecords 返回体）→ [{ start, end, amount }]。
 * datetime 格元为 epoch ms，转北京日历日（S19）；缺开始/截止/金额或金额 ≤0 的行跳过（表内空白行不炸）。
 * v0.99.7（K89）：「目标对象」为成员名的行附 name/accounts（个人目标行）；留空或汇总词 → 总目标行，形态不变。
 */
export function parseTargetRows(rows) {
  const out = []
  for (const row of rows ?? []) {
    const f = row?.fields || {}
    const start = typeof f['目标开始日期'] === 'number' ? today(f['目标开始日期']) : null
    const end = typeof f['目标截止日期'] === 'number' ? today(f['目标截止日期']) : null
    const amount = Number(f['目标金额'])
    if (!start || !end || !(amount > 0)) continue
    const parsed = { start, end, amount }
    const owner = cellText(f['目标对象']).trim()
    if (owner && !TARGET_TOTAL_ALIASES.includes(owner)) {
      parsed.name = owner
      parsed.accounts = [...new Set(cellText(f['包含账号']).split(ACCOUNT_SPLIT_RE).map((s) => s.trim()).filter(Boolean))]
    }
    // v0.99.8（K89 修订）：「不计入产品」关键字（写在总目标行；留空不带该键，形态与 v0.99.7 一致）
    const excludeProducts = [...new Set(cellText(f['不计入产品']).split(ACCOUNT_SPLIT_RE).map((s) => s.trim()).filter(Boolean))]
    if (excludeProducts.length) parsed.excludeProducts = excludeProducts
    out.push(parsed)
  }
  return out
}

/** K89：目标行分组——无目标对象（或汇总词）= 总目标行；带成员名 = 个人目标行。 */
export function splitTargetRows(targets) {
  const total = []
  const persons = []
  for (const t of targets ?? []) (t.name ? persons : total).push(t)
  return { total, persons }
}

/** K89：每人取汇总日命中区间里开始日最晚（同始取截止最晚）的一行；区间外不展示；按首次出现顺序。 */
export function pickPersonTargets(persons, day) {
  const byName = new Map()
  for (const t of persons ?? []) {
    if (!(t.start <= day && day <= t.end)) continue
    const cur = byName.get(t.name)
    if (!cur || isLaterTarget(t, cur)) byName.set(t.name, t)
  }
  return [...byName.values()]
}

/** K89：目标匹配集（引擎单一真相源，卡片/播报侧共用）。 */
export { targetMatchNames as matchNamesOf }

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
 * S83 目标节装配（K86；v0.99.1 K86 修订；v0.99.7 K89）：targetTableId/baseToken 未配置 → 不触网直接省节。
 * 实时读表 → 解析 → 总目标行：当日命中区间行 → 周期口径（targetProgress，scope='period'）；无命中但有有效行
 * → 本月口径降级（分子 = sales.month 当日自然月累计、分母 = 最近设定目标金额，scope='month'）；
 * 表无有效行 → 省节。个人目标行（K89）：仅汇总日落在其区间内的行逐人算进度，按完成率降序挂到 target.persons；
 * 总目标为周期口径时另算区间内未归属任何生效个人的成交（金额 > 0 挂 target.others）。
 * 读取链任一失败 → { target: null, targetError }——省节不阻塞日报必达（S55）。
 */
async function resolveTarget(db, { feishuCfg, salesCfg, day, sales }) {
  const tableId = String(salesCfg.targetTableId || '').trim()
  if (!tableId || !salesCfg.baseToken) return { target: null }
  try {
    const { total, persons } = splitTargetRows(parseTargetRows(await feishu.bitableListRecords(feishuCfg, salesCfg.baseToken, tableId)))
    const picked = pickTargetInterval(total, day)
    let target = null
    // v0.99.8（K89 修订）：产品关键字剔除取自当日命中的总目标行；本月降级口径不剔除（总目标行不在区间，不强行对账）
    const excludeProducts = picked?.excludeProducts ?? []
    if (picked) {
      const tp = targetProgress(db, { day, target: picked })
      target = { scope: 'period', ...tp }
      if (tp.excludedCount > 0) target.excluded = { keywords: excludeProducts, amount: tp.excludedAmount, count: tp.excludedCount }
    } else {
      const latest = latestTarget(total)
      if (latest) {
        target = {
          scope: 'month',
          start: monthStartOf(day),
          end: addDays(nextMonthStartOf(day), -1),
          targetAmount: latest.amount,
          doneAmount: sales.month.amount,
          rate: sales.month.amount / latest.amount,
        }
      }
    }
    const active = pickPersonTargets(persons, day)
    const personProgress = active
      .map((t) => targetProgress(db, { day, target: { ...t, excludeProducts } }))
      .filter(Boolean)
      .sort((a, b) => b.rate - a.rate || b.doneAmount - a.doneAmount || a.name.localeCompare(b.name, 'zh-CN'))
    if (target && personProgress.length) {
      target.persons = personProgress
      if (target.scope === 'period') {
        const others = unassignedTargetAmount(db, { day, start: picked.start, exclude: active.flatMap(targetMatchNames), excludeProducts })
        if (others.amount > 0) target.others = others
      }
    }
    // v0.99.9（K81 修订）：当日生效个人行的匹配集回传给调用侧——对账按人（S81-5）
    return { target, personSets: active.map((t) => ({ name: t.name, names: targetMatchNames(t) })) }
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
  if (target) {
    lines.push(targetLine(target))
    // v0.99.8（K89 修订）：目标口径剔除注明（总目标行「不计入产品」且区间内确有命中时）
    if (target.excluded) lines.push(`（目标口径不含「${target.excluded.keywords.join('、')}」：已剔除 ${target.excluded.count} 单 ${fmt(target.excluded.amount)}）`)
    // K89：个人目标明细（逐行，与卡片同口径）+ 未分配行
    if (target.persons && target.persons.length) {
      lines.push('个人目标（区间累计 / 目标）：')
      for (const p of target.persons) lines.push(`  ${p.name}：${fmt(p.doneAmount)} / ${fmt(p.targetAmount)}，完成率 ${ratePct(p.rate)}`)
      if (target.others && target.others.amount > 0) lines.push(`  未分配：${fmt(target.others.amount)}（${target.others.count} 单，不在任何个人目标的账号内）`)
    }
  }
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
    const diffs = ops.recon?.length ? ops.recon : ops.rows // v0.99.9（K81 修订）：按人对账行存在时优先，否则沿用按账号行
    const shown = diffs.filter((r) => r.diff != null && Math.abs(r.diff) >= 0.01)
    if (shown.length) {
      lines.push(`对账（日报口径 − 报单实收${ops.recon ? '，按人' : ''}）：`)
      for (const r of shown) lines.push(`  ${r.label ?? r.account}：日报 ${fmt(r.reportedAmount)} / 实收 ${fmt(r.actualAmount)}，差 ${fmt(Math.abs(r.diff))}`)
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
  const { target, targetError, personSets } = await resolveTarget(db, { feishuCfg, salesCfg, day, sales: s }) // S83：无有效行/失败省节；周期外本月降级（v0.99.1）
  const o = opsSummary(db, { day, persons: personSets }) // S81：运营动作与对账（无日报数据时 rows 为空，卡片自动省节）；v0.99.9：有生效个人行时对账按人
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
