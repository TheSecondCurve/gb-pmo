// S81（v0.95，design.md K81）运营动作解析器：日终汇总（模板字段 + 线索区块）与零散线索。
// 纯函数无 LLM 无 db。用户拍板：零散线索无法拟模板、**接受信息不全**——能提多少存多少、
// 缺就空、不猜不拦；口语形态由 brain/salesExtract.js 走 LLM 兜底（结果回本模块同归一）。

import { today } from '../db/time.js' // 日期归一已收敛 salesParser（v0.95.4）
import { normalizeAssistant, parseAmount, parseDealDate } from './salesParser.js'

// —— 数字指标归一：剥括号注释、约数词与「人/位/条/次/个/单/笔」单位，全角数字折半角 → 非负整数；无法解析 null ——

export function parseCount(raw) {
  const s = String(raw ?? '')
    .replace(/（[^）]*）|\([^)]*\)/g, '') // S81-7：剥括号注释，如「6（其中3个为实习生候选人）」→ 6
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .trim()
    .replace(/^(?:大约|大概|约|[~～])\s*/g, '')
    .replace(/\s*(?:左右|上下|余|多|\+|[~～])$/g, '')
    .replace(/[人位条次个单笔]\s*/g, '')
    .replace(/[,，\s]/g, '')
    .trim()
  if (!s) return null
  const n = Number(s)
  return Number.isInteger(n) && n >= 0 ? n : (Number.isFinite(n) && n >= 0 ? Math.round(n) : null)
}

// —— 文本预处理：HTML <p>/<br> 转换行 + 剥行首序号/项目符号/加粗（S81-7，v0.99.6，K88） ——

function normalizeOpsText(text) {
  return String(text ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(?:p|div|li)\s*>/gi, '\n')
    .replace(/<\s*(?:p|div|li)(?:\s+[^>]*)?>/gi, '')
}

function stripOpsLinePrefix(line) {
  return String(line ?? '')
    .trim()
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/^(?:(?:\d+|[一二三四五六七八九十]+)\s*[.．、）)]\s*|[-•·*]\s*)/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .trim()
}

// —— 日终汇总字段（模板别名，长名优先；适配旧 11 项 + 登登新 7 项 + 常见变体） ——

const OPS_FIELD_ALIASES = {
  day: ['汇报日期', '统计日期', '日期'],
  account: ['微信号/运营账号', '运营账号', '销售账号', '助手号', '账号'],
  reportedAmount: ['当日销售总金额', '当日销售金额', '销售总金额', '今日销售额', '当日销售额', '销售金额'],
  products: ['销售产品'],
  newFriends: ['新增好友数', '新增好友', '新加好友'],
  passiveReach: ['被动触达用户', '被动触达'],
  activeReach: ['主动触达用户', '主动触达'],
  momentsCount: ['朋友圈数量', '朋友圈条数', '朋友圈数', '朋友圈'],
  passiveInteract: ['被点赞评论互动', '被点赞评论', '被互动'],
  activeInteract: ['主动点赞评论互动', '主动点赞评论', '主动互动'],
}
// 运营日报专属字段（排除仅 day 撞车其他消息，且绝不与成交报单字段冲突）
const OPS_EXCLUSIVE_KEYS = new Set([
  'account', 'reportedAmount', 'products', 'newFriends',
  'passiveReach', 'activeReach', 'momentsCount', 'passiveInteract', 'activeInteract',
])
const OPS_MATCHERS = Object.entries(OPS_FIELD_ALIASES)
  .flatMap(([key, aliases]) => aliases.map((a) => [a, key]))
  .sort((a, b) => b[0].length - a[0].length)
  .map(([alias, key]) => [new RegExp(`^\\s*${alias}\\s*[:：]\\s*(.*)$`), key])

const OPS_LEADS_HEADER = /^\s*(?:有效询单线索|询单线索|用户线索)/
const OPS_TITLE_RE = /运营数据|每日汇报|助手号/
const OPS_TEMPLATE_DECL_RE = /(?:汇报|日报|新的?)模板|示范模板|示例模板|模板如下|按(?:照)?(?:这个|以下)(?:新的?)?模板/
// K90：整行裸日期（剥 HTML <p> 与行首序号后整行只含日期，可带空白）；非线索停止行（简化模板「销售数据/今日成交/目标」等）
const BARE_DAY_LINE_RE = /^\s*(\d{4}\s*[-./年]\s*\d{1,2}\s*[-./月]\s*\d{1,2}\s*日?)\s*$/
const OPS_NONLEAD_STOP_RE = /(?:^(?:销售数据|运营数据|业绩数据|运营总结)$|^今日成交|^当日成交|^成交合计|^目标(?:\s|[:：]|$|[0-9０-９一二三四五六七八九十百千万])|^(?:来源渠道|新增好友|新加好友|销售产品|被动触达|主动触达)\s*[:：]?|^朋友圈数量?\s*[:：]?)/

/** 日期归一复用报单实现（v0.95.4 起单一真相源——大容忍归一器在 salesParser.parseDealDate）。 */
export { parseDealDate } from './salesParser.js'

/** 日终汇总特征（S81-1/S81-7 分流）：标题词或剥序号后 ≥2 个日报字段行（含至少 1 个运营专属字段）。 */
export function looksLikeOpsReport(text) {
  const s = normalizeOpsText(text)
  if (!s.trim()) return false
  if (OPS_TITLE_RE.test(s)) return true
  let n = 0
  let hasExclusive = false
  for (const line of s.split(/\n/)) {
    const clean = stripOpsLinePrefix(line)
    for (const [re, key] of OPS_MATCHERS) {
      if (re.test(clean)) {
        n++
        if (OPS_EXCLUSIVE_KEYS.has(key)) hasExclusive = true
        break
      }
    }
  }
  return n >= 2 && hasExclusive
}

/** S81-7（v0.99.6）：口语运营日报强信号（供确定性未命中时走 LLM 宽容兜底，防闲聊烧 token）。 */
export function looksLikeOpsSignal(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (OPS_TEMPLATE_DECL_RE.test(s)) return false
  return /运营数据|运营日报|每日汇报|助手号|新增好友|朋友圈/.test(s)
}

/** 零散线索特征：「线索」+ 可提取子字段（微信名/微信号/意向/来源任一字段行或分隔串）。 */
export function looksLikeLeadsMessage(text) {
  const s = String(text ?? '')
  if (!/线索/.test(s)) return false
  if (/微信名|微信号|意向产品|意向|来源渠道|来源/.test(s)) return true
  // 无字段词但有「线索」+多段分隔（宽容形态：线索一个：xxx，wx_xxx，想要下午茶，来自小红书）
  return /线索.{0,8}[：:]/.test(s) && s.split(/[，,、]/).length >= 3 // 「线索一个：」「线索：」等引导语宽容
}

/** 解析一条线索子串（编号行或字段行）：分隔宽容（、，,／/|-与空格混用），能提多少提多少；忽略 a./b./c. 空占位。 */
export function parseLeadLine(line) {
  const raw = String(line ?? '')
    .replace(/^\s*(?:\d+|[a-zA-Z])\s*[.．、）)]\s*/, '') // 剥数字或字母子项编号（防模板 a. b. c. 产假线索）
    .replace(/^\s*[-•·*]\s*/, '')
    .trim()
  if (!raw) return null
  const out = { wechatName: '', wechatId: '', intentProduct: '', sourceChannel: '', rawText: raw.slice(0, 200) }
  // 字段词锚定：微信名：xxx / 微信号：xxx / 意向：xxx / 来源：xxx（行内任意位置）
  const grab = (re) => { const m = raw.match(re); return m ? m[1].trim().slice(0, 60) : '' }
  out.wechatName = grab(/(?:微信名|昵称)[：:]\s*([^，,、|/\s]+)/)
  out.wechatId = grab(/(?:微信号|vx号?|wx)[：:]\s*([A-Za-z0-9_-]+)/i)
  out.intentProduct = grab(/(?:意向产品|意向)[：:]\s*([^，,、|/]+)/)
  out.sourceChannel = grab(/(?:来源渠道|渠道|来自)[：:]?\s*([^，,、|/]+)/)
  if (out.wechatName || out.wechatId) return out
  // 无字段词：按分隔切片启发——含微信号特征（字母开头带数字/_-，或 wx 前缀）的切片为 id；
  // 含「来自/渠道」段为来源；首片为微信名；其余并入意向
  const parts = raw.split(/[，,、|/\s]+/).map((x) => x.trim()).filter(Boolean) // 空格也是分隔（群消息常见）
  if (parts.length < 2) {
    if (parts.length === 1) return { ...out, wechatName: parts[0].slice(0, 60) }
    return out.wechatName || out.wechatId ? out : null
  }
  out.wechatName = parts[0].slice(0, 60)
  const rest = parts.slice(1)
  const idxFrom = rest.findIndex((x) => /来自|渠道/.test(x))
  if (idxFrom >= 0) out.sourceChannel = rest[idxFrom].replace(/^(来自|渠道)[：:]?\s*/, '').slice(0, 60)
  const candidates = rest.filter((_, i) => i !== idxFrom)
  const idPart = candidates.find((x) => /^[A-Za-z][A-Za-z0-9_-]{4,}$/.test(x))
    ?? candidates.find((x) => /^(wx|vx)[-_:]?[A-Za-z0-9_-]{3,}$/i.test(x))
  if (idPart) out.wechatId = idPart.replace(/^(wx|vx)[-_:]?/i, '')
  const intentParts = candidates.filter((x) => x !== idPart)
  if (intentParts.length) out.intentProduct = intentParts.join('、').slice(0, 80)
  return out
}

/** S81-7（v0.99.6）：显式模板/示范声明词（空白示范模板静默忽略的判定依据之一）。 */
export function isOpsTemplateDecl(text) {
  return OPS_TEMPLATE_DECL_RE.test(normalizeOpsText(text))
}

/**
 * 归一后的字段 → 日报对象（确定性解析与 LLM 兜底共用：缺字段清单 / 示范模板 / 未来日期标记）。
 * - missing：关键字段（day）缺失清单——非空则 pending 提醒（S81-2；账号不必填，归属=发言人名册名）
 * - isTemplate：全部实值为空，或带模板声明且缺关键字段（S81-7 静默忽略）
 * - futureDate：day 晚于北京今日（手误未来日期，S81-7 拦截提醒不猜改）
 */
export function finalizeOpsReport(fields, leads, { today: todayStr = today(), templateDecl = false } = {}) {
  const missing = []
  if (!fields.day) missing.push('日期')
  const allEmpty = !fields.day && fields.reportedAmount == null
    && [fields.newFriends, fields.passiveReach, fields.activeReach, fields.momentsCount, fields.passiveInteract, fields.activeInteract]
      .every((v) => v == null)
    && leads.length === 0
  return {
    fields,
    leads,
    missing,
    isTemplate: allEmpty || (templateDecl && missing.length > 0),
    futureDate: Boolean(fields.day && fields.day > todayStr),
  }
}

/**
 * 解析日终汇总（确定性，无 LLM；S81-7 起支持一条消息含多份多账号汇报）。
 * 预处理：HTML <p>/<br> 转换行、剥行首序号/列表符；遇重复的「日期/运营账号」字段即另起一份。
 * 返回 { matched, isTemplate, reports, fieldLineCount }：
 * - matched：至少一份汇报命中（剥序号后 ≥2 个字段行且含日期或运营专属字段）
 * - reports：[{ fields, leads, missing, isTemplate, futureDate, fieldLineCount }]，按出现顺序
 *   - fields：day（北京日）/account（名册归一）/reportedAmount（元，对账口径）+ 六项指标（非负整数或 null）
 *   - leads：线索区块条目（已 parseLeadLine；可能为空数组）
 * - isTemplate：命中的汇报全部为空白/示范模板
 */
export function parseOpsReports(text, opts = {}) {
  const s = normalizeOpsText(text)
  const segments = []
  let cur = null
  let inLeads = false
  let pendingInheritedDay // 切段时传给下一新建段的继承日期（存独立字段，不写入 raw.day）
  const ensure = () => {
    if (!cur) {
      cur = { raw: {}, leadLines: [], inheritedDay: pendingInheritedDay }
      pendingInheritedDay = undefined
      segments.push(cur)
    }
    return cur
  }
  for (const rawLine of s.split(/\n/)) {
    // K90：裸日期必须在 stripOpsLinePrefix 剥行首序号【之前】判——否则「2026.12.25」的「2026.」会被当数字序号剥掉年份
    const rawBare = String(rawLine ?? '').trim().replace(/^\*\*|\*\*$/g, '').trim().match(BARE_DAY_LINE_RE)
    const clean = stripOpsLinePrefix(rawLine)
    if (OPS_LEADS_HEADER.test(clean)) { ensure(); inLeads = true; continue }
    let hit = null
    let val = ''
    for (const [re, key] of OPS_MATCHERS) {
      const m = clean.match(re)
      if (m) { hit = key; val = m[1].trim(); break }
    }
    if (hit) {
      // 本段已出现过显式同名锚点字段（日期/运营账号）= 下一份汇报的起点（继承的 inheritedDay 不在 raw 里，不触发误切）
      if (cur && ((hit === 'day' && 'day' in cur.raw) || (hit === 'account' && 'account' in cur.raw))) {
        const prevDay = 'day' in cur.raw ? cur.raw.day : cur.inheritedDay
        cur = null
        pendingInheritedDay = prevDay
      }
      ensure().raw[hit] = val
      inLeads = false // 线索区块遇已知字段行即结束
      continue
    }
    // K90：整行裸日期作为当前段日期（显式「日期：」标签优先不覆盖）；裸日期行不进线索
    const bm = rawBare || clean.match(BARE_DAY_LINE_RE)
    if (bm) {
      const seg = ensure()
      if (seg.raw.day === undefined) seg.raw.day = bm[1]
      inLeads = false
      continue
    }
    // K90：线索区块遇非线索停止词立即结束，停止行本身不入线索
    if (inLeads && OPS_NONLEAD_STOP_RE.test(clean)) { inLeads = false; continue }
    if (inLeads && /\S/.test(clean) && !/^[-—=]{3,}$/.test(clean) && !/^\d{1,4}[xX]?$/.test(clean)) ensure().leadLines.push(clean)
  }

  const todayStr = opts.today ?? today()
  const templateDecl = OPS_TEMPLATE_DECL_RE.test(s)
  const reports = []
  for (const seg of segments) {
    const raw = seg.raw
    const fieldLineCount = Object.keys(raw).length
    const hasExclusive = Object.keys(raw).some((k) => OPS_EXCLUSIVE_KEYS.has(k))
    if (!(fieldLineCount >= 2 && (hasExclusive || 'day' in raw))) continue
    const dayRaw = raw.day !== undefined ? raw.day : seg.inheritedDay
    const fields = {
      day: dayRaw !== undefined && dayRaw !== null ? parseDealDate(dayRaw, { today: todayStr }) : null, // v0.95.4：复用大容忍归一器；K90：raw.day 缺席回退继承日期
      account: normalizeAssistant(raw.account),
      reportedAmount: raw.reportedAmount !== undefined ? parseAmount(raw.reportedAmount) : null,
      products: String(raw.products ?? '').trim(),
      newFriends: raw.newFriends !== undefined ? parseCount(raw.newFriends) : null,
      passiveReach: raw.passiveReach !== undefined ? parseCount(raw.passiveReach) : null,
      activeReach: raw.activeReach !== undefined ? parseCount(raw.activeReach) : null,
      momentsCount: raw.momentsCount !== undefined ? parseCount(raw.momentsCount) : null,
      passiveInteract: raw.passiveInteract !== undefined ? parseCount(raw.passiveInteract) : null,
      activeInteract: raw.activeInteract !== undefined ? parseCount(raw.activeInteract) : null,
    }
    const leads = seg.leadLines.map(parseLeadLine).filter(Boolean)
    reports.push({ ...finalizeOpsReport(fields, leads, { today: todayStr, templateDecl }), fieldLineCount })
  }
  return {
    matched: reports.length > 0,
    isTemplate: reports.length > 0 && reports.every((r) => r.isTemplate),
    reports,
    fieldLineCount: reports.reduce((n, r) => n + r.fieldLineCount, 0),
  }
}

/** 兼容包装：只取第一份汇报的旧单份形态（多份时取首份；无命中 fields=null）。 */
export function parseOpsReport(text, opts = {}) {
  const p = parseOpsReports(text, opts)
  const first = p.reports[0]
  return {
    matched: p.matched,
    isTemplate: p.isTemplate,
    fields: first?.fields ?? null,
    leads: first?.leads ?? [],
    missing: first?.missing ?? [],
    fieldLineCount: p.fieldLineCount,
  }
}

/**
 * 解析零散线索消息（确定性层）：行式字段（微信名：x / 微信号：x…）收集为若干条；
 * 单条口语串（线索：a，b，c）交 parseLeadLine。LLM 兜底在 brain 层，结果组装回同结构。
 */
export function parseLeadsMessage(text) {
  const s = String(text ?? '')
  const leads = []
  let current = {}
  let sawField = false
  const flush = () => {
    if (sawField && (current.wechatName || current.wechatId)) {
      leads.push({
        wechatName: current.wechatName || '', wechatId: current.wechatId || '',
        intentProduct: current.intentProduct || '', sourceChannel: current.sourceChannel || '',
        rawText: (current.raw || '').slice(0, 200),
      })
    }
    current = {}; sawField = false
  }
  for (const line of s.split(/\n/)) {
    const m = line.match(/^\s*(微信名|昵称|微信号|vx|vx号|wx|意向产品|意向|来源渠道|渠道|来源)\s*[:：]\s*(.*)$/)
    if (m) {
      const val = m[2].trim().slice(0, 60)
      if (/微信名|昵称/.test(m[1])) current.wechatName = val
      else if (/微信号|vx|wx/.test(m[1]) && /^[A-Za-z0-9_-]+$/.test(val)) current.wechatId = val
      else if (/意向/.test(m[1])) current.intentProduct = val
      else current.sourceChannel = val
      current.raw = (current.raw ? current.raw + '；' : '') + `${m[1]}:${val}`
      sawField = true
    } else if (sawField && /\S/.test(line)) {
      // 连续非字段行并入当前线索原文（多行线索）
      current.raw = (current.raw ? current.raw + '；' : '') + line.trim().slice(0, 80)
    } else if (!sawField && /线索[：:]/.test(line)) {
      const single = parseLeadLine(line.replace(/^\s*[^：:]*线索[：:]\s*/, '线索：').replace(/^线索[：:]\s*/, ''))
      if (single && (single.wechatName || single.wechatId)) leads.push(single)
    }
  }
  flush()
  return leads
}
