// S79（v0.94，design.md K79）销售域·抽取管线：拉销售群增量消息 → 确定性模板解析（salesParser）
// → LLM 兜底非模板 → 双幂等落库 → 群回执 → 触发表格同步。复用飞书连接器（游标语义同 channels），
// 但销售群不进 channels 表（独立域，游标 = sales_messages MAX(ts) 派生）。
// S81（v0.95，K81）：一轮内三类消息分流——报单（既有）/ 日终汇总（修订覆盖+对账）/
// 零散线索（去重入库+名册反查归属）；名册共现学习横跨三类。

import { getSetting } from '../engine/settings.js'
import { getLlm, parseJsonLoose } from './llm.js'
import { parseReport, looksLikeReport, normalizeAssistant, normalizeProduct, normalizePayPlatform, normalizeYesNo, parseAmount, parseDealDate, resolveBookingAmount } from '../engine/salesParser.js'
import {
  parseOpsReports, looksLikeOpsReport, looksLikeOpsSignal, isOpsTemplateDecl, finalizeOpsReport,
  looksLikeLeadsMessage, parseLeadsMessage, parseCount,
} from '../engine/opsParser.js'
import {
  recordSalesMessage, updateSalesMessageStatus, salesCursor,
  findSalesDuplicate, insertSalesRecord, attachVoucher,
} from '../engine/sales.js'
import {
  upsertOpsReport, insertLeadIfAbsent, resolveAssistantByOpenId,
} from '../engine/ops.js'
import { today } from '../db/time.js'
import * as feishu from './connectors/feishu.js'
import { syncPendingToBitable, syncVoucherBackfill } from './salesSync.js'
import { syncOpsToBitable } from './opsSync.js'

/** LLM 兜底（S79-3/S79-8）：非模板但含成交语义的消息 → 结构化 JSON（同一套字段名，落库前同归一校验）。 */
async function llmFallback(llm, text, { today: todayStr }) {
  const sys = [
    '你是销售成交报单解析器。用户消息是销售群里的成交报单（可能不按模板格式）。',
    '提取字段并以 JSON 返回：{"isReport":boolean,"confidence":number,',
    '"fields":{"dealDate":"YYYY-MM-DD 或 2026年11月18日 等原样","amount":"原成交总金额（含万/元单位）",',
    '"netAmount":"女商入账销售额（分销合作产品若单独报了女商入账金额/女商销售金额则填，否则留空字符串）",',
    '"orderNo":"订单号","product":"","assistant":"","customerNick":"","payPlatform":"","tradeNo":"",',
    '"selfOwned":"是/否","distribution":"是/否","note":""}}',
    '若消息同时提及成交总金额与女商入账销售额，分别填入 amount 与 netAmount，不要自行把总金额写进 note。',
    '不是成交报单（闲聊/动员/目标讨论）则 {"isReport":false}。只回 JSON，不要多余文本。',
  ].join('\n')
  const raw = await llm.complete([{ role: 'system', content: sys }, { role: 'user', content: text }], { json: true })
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object' || !parsed.isReport) return null
  if (typeof parsed.confidence === 'number' && parsed.confidence < 0.6) return null
  const f = parsed.fields || {}
  const grossAmount = f.amount != null ? parseAmount(String(f.amount)) : null
  const netAmount = f.netAmount != null ? parseAmount(String(f.netAmount)) : null
  const { amount, note } = resolveBookingAmount({ grossAmount, netAmount, note: f.note })
  return {
    dealDay: f.dealDate ? parseDealDate(f.dealDate, { today: todayStr }) : null,
    amount,
    orderNo: String(f.orderNo ?? '').trim(),
    product: normalizeProduct(f.product),
    assistant: normalizeAssistant(f.assistant),
    customerNick: String(f.customerNick ?? '').trim(),
    customerName: String(f.customerName ?? '').trim(),
    customerPhone: String(f.customerPhone ?? '').trim().replace(/\s+/g, ''),
    payPlatform: normalizePayPlatform(f.payPlatform),
    tradeNo: String(f.tradeNo ?? '').trim(),
    voucher: '',
    selfOwned: normalizeYesNo(f.selfOwned),
    distribution: normalizeYesNo(f.distribution),
    note,
  }
}

function missingOf(f) {
  const missing = [] // v0.95.3：订单号可选（外部成交无单号，组合查重兜底）
  if (f.amount == null) missing.push('成交金额')
  if (!f.dealDay) missing.push('成交日期')
  return missing
}

/** LLM 兜底（S81-3）：口语线索 → JSON 数组（能提多少提多少，接受不全）。 */
async function llmLeadsFallback(llm, text) {
  const sys = [
    '你是销售线索提取器。用户消息是销售群里发的用户线索（格式自由）。',
    '提取全部线索并以 JSON 数组返回：[{"wechatName":"","wechatId":"","intentProduct":"","sourceChannel":""}]',
    '字段能认出多少填多少，认不出留空字符串。消息里没有线索则返回 []。只回 JSON。',
  ].join('\n')
  const raw = await llm.complete([{ role: 'system', content: sys }, { role: 'user', content: text }], { json: true })
  const parsed = parseJsonLoose(raw)
  if (!Array.isArray(parsed)) return []
  return parsed.filter((x) => x && typeof x === 'object').map((x) => ({
    wechatName: String(x.wechatName ?? '').trim().slice(0, 60),
    wechatId: String(x.wechatId ?? '').trim().slice(0, 60),
    intentProduct: String(x.intentProduct ?? '').trim().slice(0, 80),
    sourceChannel: String(x.sourceChannel ?? '').trim().slice(0, 60),
  }))
}

/** LLM 兜底（S81-7，v0.99.6）：口语/非模板运营日报 → JSON（一条消息可含多份多账号），结果回 opsParser 同一套归一校验。
 *  返回日报对象数组（空数组=非运营日报）；示范模板与未来日期标记由 finalizeOpsReport 统一判定。 */
async function llmOpsFallback(llm, text, { today: todayStr }) {
  const sys = [
    '你是销售群运营日报解析器。用户消息是运营助手的当日运营数据汇报（可能不按模板、口语化，一条消息可含多个账号的多份汇报）。',
    '提取并以 JSON 返回：{"reports":[{"day":"YYYY-MM-DD 或 12月2日 等原样","account":"","reportedAmount":"当日销售总金额原样数字，无则空串",',
    '"products":"","newFriends":"","passiveReach":"","activeReach":"","momentsCount":"","passiveInteract":"","activeInteract":"",',
    '"leads":[{"wechatName":"","wechatId":"","intentProduct":"","sourceChannel":""}]}]}。',
    '日期认不出则留空字符串；数字只填数值不带单位；一条消息含多个账号时每个账号一份。消息里没有运营数据则返回 {"reports":[]}。只回 JSON。',
  ].join('\n')
  const raw = await llm.complete([{ role: 'system', content: sys }, { role: 'user', content: text }], { json: true })
  const parsed = parseJsonLoose(raw)
  if (!Array.isArray(parsed?.reports)) return []
  const count = (v) => (v == null || v === '' ? null : parseCount(String(v)))
  const templateDecl = isOpsTemplateDecl(text)
  return parsed.reports
    .filter((x) => x && typeof x === 'object')
    .map((x) => finalizeOpsReport({
      day: x.day ? parseDealDate(String(x.day), { today: todayStr }) : null,
      account: normalizeAssistant(x.account),
      reportedAmount: x.reportedAmount != null && x.reportedAmount !== '' ? parseAmount(String(x.reportedAmount)) : null,
      products: String(x.products ?? '').trim(),
      newFriends: count(x.newFriends),
      passiveReach: count(x.passiveReach),
      activeReach: count(x.activeReach),
      momentsCount: count(x.momentsCount),
      passiveInteract: count(x.passiveInteract),
      activeInteract: count(x.activeInteract),
    }, (Array.isArray(x.leads) ? x.leads : []).filter((l) => l && typeof l === 'object').map((l) => ({
      wechatName: String(l.wechatName ?? '').trim().slice(0, 60),
      wechatId: String(l.wechatId ?? '').trim().slice(0, 60),
      intentProduct: String(l.intentProduct ?? '').trim().slice(0, 80),
      sourceChannel: String(l.sourceChannel ?? '').trim().slice(0, 60),
    })).filter((l) => l.wechatName || l.wechatId), { today: todayStr, templateDecl }))
}

/**
 * 消息发送时间锚定的缺省运营日期（K90）：发送时刻北京时间 0–4 点归前一天、4 点后归当天。
 * ts 非正数/非有限数（测试桩或异常数据）回退本轮 todayStr——用消息 ts 而非重跑墙钟，保证历史重放不串日期。
 */
export function defaultOpsDayOf(ts, todayStr) {
  const t = Number(ts)
  return Number.isFinite(t) && t > 0 ? today(t - 4 * 3600 * 1000) : todayStr
}

/**
 * 运营日报落库纯同步内核（确定性与 LLM 兜底共用，K90）：
 * - 缺日期先用 defaultDay 兜底再判 missing 与未来日期；显式日期优先于默认日期。
 * - 待发送提醒以数组返回而不在此 await 发送：使外层可被 db.transaction 同步包裹（dryRun 回滚真正生效），
 *   且同一源消息无论多少段未入都只产生最多 1 条提醒（单段保留原文案兼容）。
 * - 归属（v0.95.2/K81 修订 + K88）：显式填了「运营账号」保留小号名，缺账号回退发言人名册名。
 * 返回 { warns: string[] }；就地更新 out 计数与 sales_messages 状态/detail。
 */
function storeOpsReportsSync(db, reports, rowId, msg, { out, todayStr, defaultDay }) {
  const owner = resolveAssistantByOpenId(db, msg.speakerId)
  const stored = []
  const failed = [] // { type: 'future'|'missing', day?, missing? }
  for (const r of reports) {
    const day = r.fields.day || defaultDay || null
    if (day && day > todayStr) {
      failed.push({ type: 'future', day })
      continue
    }
    const missing = (r.missing || []).filter((m) => !(m === '日期' && day))
    if (missing.length) {
      failed.push({ type: 'missing', missing })
      continue
    }
    const account = r.fields.account || owner
    const fields = { ...r.fields, day, account }
    const up = upsertOpsReport(db, fields, { messageId: msg.id, speakerId: msg.speakerId ?? '' })
    for (const lead of r.leads) {
      const lid = insertLeadIfAbsent(db, { ...lead, account }, { messageId: msg.id, day: fields.day, account, leadSource: 'digest' })
      if (lid) out.leads++
    }
    if (up.created) out.opsReports++; else out.opsRevised++
    stored.push(up)
  }

  out.pending += failed.length
  const warns = []
  if (failed.length === 1) {
    const f = failed[0]
    warns.push(f.type === 'future'
      ? `⚠️ 一份运营日报的日期为未来日期（${f.day}），请核对修改后重新发送～`
      : `⚠️ 一份运营日报缺关键字段（${f.missing.join('、')}），请补发完整日报～`)
  } else if (failed.length > 1) {
    const futDays = [...new Set(failed.filter((f) => f.type === 'future').map((f) => f.day))]
    const missFields = [...new Set(failed.filter((f) => f.type === 'missing').flatMap((f) => f.missing))]
    const parts = []
    if (futDays.length) parts.push(`日期为未来日期（${futDays.join('、')}）`)
    if (missFields.length) parts.push(`缺关键字段（${missFields.join('、')}）`)
    warns.push(`⚠️ 一份运营日报消息中有 ${failed.length} 份未入库（${parts.join('；')}），请核对修改后补发完整日报～`)
  }

  // 台账状态与 detail：单段失败保留原 detail 格式（兼容「日报缺 …」筛选）；部分成功时 detail 如实附未入说明
  const allMissingFields = [...new Set(failed.filter((f) => f.type === 'missing').flatMap((f) => f.missing))]
  const allFutureDays = [...new Set(failed.filter((f) => f.type === 'future').map((f) => f.day))]
  const failParts = []
  if (allFutureDays.length) failParts.push(`未来日期 ${allFutureDays.join('、')}`)
  if (allMissingFields.length) failParts.push(`缺 ${allMissingFields.join('/')}`)
  const failSummary = failParts.join('；')

  if (stored.length) {
    const changed = stored.some((up) => up.speakerChanged)
    const head = `${stored.map((up) => `日报 #${up.id} r${up.revision}`).join('、')}${changed ? '（换人代报）' : ''}`
    updateSalesMessageStatus(db, rowId, 'ops_report', `${head}${failed.length ? `；另有 ${failed.length} 份未入（${failSummary}）` : ''}`)
  } else if (failed.length) {
    const detail = failed.length === 1
      ? (failed[0].type === 'future' ? `日报日期为未来日期（${failed[0].day}）` : `日报缺 ${failed[0].missing.join('/')}`)
      : (allMissingFields.length && !allFutureDays.length ? `日报缺 ${allMissingFields.join('/')}` : `日报未入 ${failed.length} 份（${failSummary}）`)
    updateSalesMessageStatus(db, rowId, 'pending_fields', detail)
  }
  return { warns }
}

/** 重放候选过滤（K90）：只收 status='pending_fields' 且确定性 parseOpsReports 模板命中、非示范模板的消息。 */
function selectReplayCandidates(db, { messageIds, limit = 200 } = {}, todayStr) {
  let rows
  if (Array.isArray(messageIds) && messageIds.length) {
    const ids = [...new Set(messageIds.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 500)
    if (!ids.length) return { candidates: [], skipped: [] }
    rows = db.prepare(`SELECT * FROM sales_messages WHERE message_id IN (${ids.map(() => '?').join(', ')})`).all(...ids)
  } else {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500)
    rows = db.prepare("SELECT * FROM sales_messages WHERE status = 'pending_fields' ORDER BY ts ASC, id ASC LIMIT ?").all(cap)
  }
  rows = rows.slice().sort((a, b) => (a.ts - b.ts) || (a.id - b.id))
  const candidates = []
  const skipped = []
  for (const row of rows) {
    if (row.status !== 'pending_fields') { skipped.push({ messageId: row.message_id, reason: 'not_pending' }); continue }
    const p = parseOpsReports(String(row.text ?? ''), { today: todayStr })
    if (!p.matched || p.isTemplate) {
      skipped.push({ messageId: row.message_id, reason: 'not_deterministic_ops_report' })
      continue
    }
    candidates.push({ row, reports: p.reports })
  }
  return { candidates, skipped }
}

const DRY_RUN_ROLLBACK = Symbol('replay_sales_dry_run_rollback')

/**
 * 历史 pending 日报重放（K90 / S85-5，仅 adminOnly Agent action 调用）：
 * - 只处理确定性 parseOpsReports 命中的 pending_fields 行，全程禁用 LLM（不 import/不调用 llm）。
 * - 原地更新既有 sales_messages 行（不新增台账行、不动 ts、游标 MAX(ts) 不变）；同 (account,day) 走 upsertOpsReport 修订语义。
 * - dryRun=true：在 db.transaction 内同步跑完核心处理后抛哨兵触发 SQLite 原生回滚——零落库、不发外部消息、不同步位表，
 *   但返回与真实执行一致的预演计数与拟发提醒 notices。
 * - 默认 sendToGroup=false：不向群里补发历史提醒，只把拟发提醒放进返回 notices；sendToGroup=true 才经 send（或飞书）发出。
 * - 非 dryRun 且 sync!==false 时 best-effort 同步运营表/成交表到多维表（syncPendingToBitable / syncOpsToBitable）。
 */
export async function replayPendingSalesMessages(db, opts = {}) {
  const dryRun = Boolean(opts.dryRun)
  const sendToGroup = Boolean(opts.sendToGroup)
  const todayStr = opts.today ?? today()
  const { candidates, skipped } = selectReplayCandidates(db, opts, todayStr)
  const out = { recorded: 0, duplicates: 0, pending: 0, noise: 0, llmUsed: 0, opsReports: 0, opsRevised: 0, leads: 0 }
  const notices = []
  const items = []
  const getRow = db.prepare('SELECT status, detail FROM sales_messages WHERE id = ?')

  const core = db.transaction(() => {
    for (const { row, reports } of candidates) {
      const msg = { id: row.message_id, speakerId: row.speaker_id ?? '', ts: row.ts }
      const { warns } = storeOpsReportsSync(db, reports, row.id, msg, {
        out, todayStr, defaultDay: defaultOpsDayOf(row.ts, todayStr),
      })
      notices.push(...warns)
      const after = getRow.get(row.id)
      items.push({ messageId: row.message_id, status: after?.status ?? '', detail: after?.detail ?? '' })
    }
    if (dryRun) throw DRY_RUN_ROLLBACK
  })

  try {
    core()
  } catch (e) {
    if (e !== DRY_RUN_ROLLBACK) throw e
  }

  // 外部副作用一律在事务提交/回滚结束后进行（dryRun 一律跳过）
  if (!dryRun && sendToGroup && notices.length) {
    const salesCfg = getSetting(db, 'sales')
    const feishuCfg = getSetting(db, 'im.feishu')
    const sender = opts.send || ((t) => feishu.sendText(feishuCfg, salesCfg.chatId, t))
    for (const t of notices) await sender(t)
  }

  let syncSummary = null
  let syncError = null
  if (!dryRun && opts.sync !== false) {
    try {
      const s1 = await syncPendingToBitable(db)
      const s2 = await syncOpsToBitable(db)
      syncSummary = {
        salesSynced: s1?.synced ?? 0,
        opsSynced: (s2?.reports?.created ?? 0) + (s2?.reports?.updated ?? 0) + (s2?.leads?.created ?? 0),
      }
      if (s1?.error || s2?.error) syncError = s1?.error || s2?.error
    } catch (e) {
      syncError = e?.message ?? String(e)
    }
  }

  return {
    dryRun,
    processed: candidates.length,
    skipped,
    opsReports: out.opsReports,
    opsRevised: out.opsRevised,
    pending: out.pending,
    leads: out.leads,
    llmUsed: out.llmUsed,
    notices,
    items,
    sync: syncSummary,
    ...(syncError ? { syncError } : {}),
  }
}

/**
 * 定时/手动触发入口（调度器 / 管理端 scheduler/run）。
 * opts.send 注入回执发送（测试收集；缺省走 feishu.sendText）；opts.fetchMessages 注入拉取桩；
 * opts.today 注入「北京今日」锚（测试确定性；缺省 today()——相对日期与未来日期拦截的判定基准）。
 * 返回 { pulled, recorded, duplicates, pending, noise, llmUsed, synced }。
 */
export async function runSalesExtraction(db, { llm, send, today: todayOpt } = {}) {
  const salesCfg = getSetting(db, 'sales')
  const feishuCfg = getSetting(db, 'im.feishu')
  if (!salesCfg.chatId || !feishuCfg.appId || !feishuCfg.appSecret) {
    return { skipped: true, reason: 'sales.chatId 或 im.feishu 凭证未配置' }
  }
  const reply = send || ((text) => feishu.sendText(feishuCfg, salesCfg.chatId, text))
  const cursor = salesCursor(db, salesCfg.chatId)
  const { messages } = await feishu.fetchMessages(feishuCfg, { groupKey: salesCfg.chatId }, cursor)
  const out = { pulled: messages.length, recorded: 0, duplicates: 0, pending: 0, noise: 0, llmUsed: 0, opsReports: 0, opsRevised: 0, leads: 0 }
  const todayStr = todayOpt ?? today() // 北京日（S19；相对日期「今天/昨天」与未来日期拦截的锚）

  const storeOpsReports = async (reports, rowId, msg) => {
    const { warns } = storeOpsReportsSync(db, reports, rowId, msg, {
      out, todayStr, defaultDay: defaultOpsDayOf(msg?.ts, todayStr),
    })
    for (const w of warns) await reply(w)
  }
  const images = [] // S80：本轮图片消息（纯图与图文混排都收集，第二遍归属）

  // 第一遍：三类消息分流（S81：日报 → 线索 → 报单，模板特征互斥）+ 各自落库
  for (const msg of messages) {
    const text = String(msg.text ?? '').trim()
    const hasImage = (msg.imageKeys || []).length > 0
    if (hasImage) images.push(msg) // S80：混排消息文本照常解析，图也收集
    const base = { messageId: msg.id, chatId: salesCfg.chatId, speakerId: msg.speakerId ?? '', text, ts: msg.ts }
    if (!text) {
      // 纯图片消息不落台账（S80：归属幂等靠 vouchers 查重；无图的空文本——卡片/系统消息——仍记噪音）
      if (!hasImage) { recordSalesMessage(db, { ...base, status: 'noise', detail: '空文本（卡片等）' }); out.noise++ }
      continue
    }
    const rowId = recordSalesMessage(db, { ...base, status: 'noise' })
    if (!rowId) continue // message_id 幂等：重放/刷屏零重复（S79-2）

    // —— S81-2/S81-7 日终汇总：修订覆盖 + 线索区块去重并入 + 一人多号分份；示范模板静默忽略 ——
    if (looksLikeOpsReport(text)) {
      const p = parseOpsReports(text, { today: todayStr })
      if (p.matched) {
        if (p.isTemplate) { out.noise++; continue } // 空白/示范模板：不报缺字段、不挂黄牌（S81-7）
        await storeOpsReports(p.reports, rowId, msg)
        continue
      }
      // 结构未命中（口语汇报，仅标题词命中）→ 落到下方 LLM 宽容兜底，不在此按噪音丢弃（入库优先）
    }

    // —— S81-7 非模板口语运营日报：LLM 宽容兜底（未配置/判非日报则落回下方常规分流，不阻塞）——
    if (looksLikeOpsSignal(text) && !looksLikeLeadsMessage(text) && !parseReport(text, { today: todayStr }).matched) {
      const adapter = getLlm(db, llm, { purpose: 'extraction' })
      if (adapter) {
        try {
          out.llmUsed++
          const reports = await llmOpsFallback(adapter, text, { today: todayStr })
          const usable = reports.filter((r) => !r.isTemplate)
          if (usable.length) { await storeOpsReports(usable, rowId, msg); continue }
          if (reports.length) { out.noise++; continue } // 模型只认出示范模板：静默忽略
        } catch { /* 兜底失败按下方常规分流处理 */ }
      }
    }

    // —— S81-3 零散线索：确定性 + LLM 兜底，去重入库；归属按发言人名册反查 ——
    if (looksLikeLeadsMessage(text) && !looksLikeReport(text)) {
      let leads = parseLeadsMessage(text)
      if (!leads.length) {
        const adapter = getLlm(db, llm, { purpose: 'extraction' })
        if (adapter) {
          try { out.llmUsed++; leads = await llmLeadsFallback(adapter, text) } catch { /* 兜底失败按噪音 */ }
        }
      }
      leads = (leads || []).filter((l) => l.wechatName || l.wechatId || l.intentProduct)
      if (!leads.length) { out.noise++; continue }
      const account = resolveAssistantByOpenId(db, msg.speakerId) ?? ''
      const leadDay = today(msg.ts)
      let n = 0
      for (const lead of leads) {
        const lid = insertLeadIfAbsent(db, { ...lead, account }, { messageId: msg.id, day: leadDay, account, leadSource: 'scatter' })
        if (lid) n++
      }
      if (!n) { // 全部与已有线索重复（如日报区块后再单发）——静默判重
        updateSalesMessageStatus(db, rowId, 'duplicate', '线索全部重复')
        out.duplicates++
        continue
      }
      updateSalesMessageStatus(db, rowId, 'ops_lead', `线索 x${n}${account ? `（${account}）` : ''}`)
      out.leads += n
      continue
    }

    const parsed = parseReport(text, { today: todayStr })
    if (parsed.isTemplate) { out.noise++; continue } // S79-9：空白/示范模板静默忽略——不报缺字段、不挂黄牌
    let fields = parsed.matched ? parsed.fields : null
    let missing = parsed.matched ? parsed.missing : []

    // 模板结构未命中但含报单强信号 → LLM 兜底（S79-3；llm 未配置则按噪音，不阻塞）
    if (!parsed.matched && looksLikeReport(text)) {
      const adapter = getLlm(db, llm, { purpose: 'extraction' })
      if (adapter) {
        try {
          out.llmUsed++
          const f = await llmFallback(adapter, text, { today: todayStr })
          if (f) { fields = f; missing = missingOf(f) }
        } catch { /* 兜底失败按噪音处理，不阻塞后续消息 */ }
      }
    }

    if (!fields) { out.noise++; continue } // 噪音：无结构无强信号，或 LLM 判非报单/兜底失败

    // S79-9（v0.99.6）：未来手误日期——拦截不落账、不静默猜改（确定性与 LLM 兜底两路），提醒核对后补发
    if (fields.dealDay && fields.dealDay > todayStr) {
      updateSalesMessageStatus(db, rowId, 'pending_fields', `成交日期为未来日期（${fields.dealDay}）`)
      out.pending++
      await reply(`⚠️ 收到一条成交报单的成交日期为未来日期（${fields.dealDay}），请核对修改后重新发送～`)
      continue
    }

    // 业务查重前置（S79-2）：同一订单的残缺重发/刷屏一律判重（静默——重复不回执，台账留痕）
    const dup = findSalesDuplicate(db, fields)
    if (dup) {
      updateSalesMessageStatus(db, rowId, 'duplicate', `与记录 #${dup.id} 重复（源消息 ${dup.message_id}）`)
      out.duplicates++
      continue
    }

    if (missing.length) {
      // 只有模板结构命中或 LLM 判定为报单才提醒补发（S79-4）；防误扰闸门在此收口
      updateSalesMessageStatus(db, rowId, 'pending_fields', `缺 ${missing.join('/')}`)
      out.pending++
      await reply(`⚠️ 收到一条疑似报单但缺关键字段（${missing.join('、')}），请按模板补发完整报单～`)
      continue
    }

    // v0.95.2（K81 修订）：成交归属 = 发言人名册名（用户拍板「永远归发言人」）——
    // 文本「成交小助手」字段不再参与归属（照存做参考）；名册未配置回退文本名暂记
    const owner = resolveAssistantByOpenId(db, msg.speakerId)
    const assistant = owner ?? fields.assistant
    const dealTs = Date.parse(`${fields.dealDay}T00:00:00+08:00`)
    const id = insertSalesRecord(db, { ...fields, assistant, dealTs, messageId: msg.id, source: 'bot' })
    updateSalesMessageStatus(db, rowId, 'recorded', `记录 #${id}${owner ? '' : '（名册未配置，暂记文本助手名）'}`)
    out.recorded++
  }

  // 轮末汇总回执（S79-4/S81 静默哲学）：任一新数据才发一条合并回执、无事零打扰
  const bits = []
  if (out.recorded > 0) bits.push(`${out.recorded} 条成交`)
  if (out.opsReports + out.opsRevised > 0) bits.push(`${out.opsReports + out.opsRevised} 份运营日报`)
  if (out.leads > 0) bits.push(`${out.leads} 条新线索`)
  if (bits.length) await reply(`收到 ${bits.join('、')}入库，恭喜！`)

  // S80 第二遍：图片归属（本轮报单已全部落库——图先文后同轮也能挂上；无主图静默）
  let voucherAttached = 0
  for (const img of images) {
    for (const imageKey of img.imageKeys || []) {
      if (attachVoucher(db, { speakerId: img.speakerId ?? '', ts: img.ts, messageId: img.id, imageKey })) voucherAttached++
    }
  }
  out.voucherAttached = voucherAttached

  // 表格同步（best-effort：失败不阻塞，下轮补推）+ 已同步行的凭证补挂（S80-3 PATCH）
  try {
    const sync = await syncPendingToBitable(db)
    out.synced = sync.synced
    if (sync.error) out.syncError = sync.error
    const back = await syncVoucherBackfill(db)
    out.voucherPatched = back.patched
    // S81：运营两张表（日报 upsert + 线索 insert-only；未建表时静默跳过）
    const ops = await syncOpsToBitable(db)
    out.opsSynced = (ops.reports?.created ?? 0) + (ops.reports?.updated ?? 0) + (ops.leads?.created ?? 0)
    if (ops.reports?.errors?.length || ops.leads?.errors?.length) out.opsSyncError = [...(ops.reports?.errors ?? []), ...(ops.leads?.errors ?? [])].join('；').slice(0, 300)
  } catch (e) {
    out.syncError = e.message
  }
  return out // 游标由 sales_messages MAX(ts) 派生，无需另行落库
}
