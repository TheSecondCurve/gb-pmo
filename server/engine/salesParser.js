// S79（v0.94，design.md K79）销售报单确定性解析器：模板报单逐行「字段名：值」匹配 + 归一化。
// 纯函数、无 LLM 无 db——报单是结构化模板消息，确定性层覆盖 90%+（K79 决策②），
// 非模板的成交语义消息由 brain/salesExtract.js 走 LLM 兜底（结果回本模块同一套归一校验）。

import { today, addDays, dayDiff, isCalendarDay } from '../db/time.js'

// —— 名册归一（迁移存量时实证的清洗规则；归一失败保留原值，新名册自然生长）——

// 小助手名/账号名归一：剥括号注释（含未闭合尾巴）+ 剥「闪光少女/闪光」前缀（K90，v0.99.11）：
// 「漫漫（气球）」→「漫漫」、「小光（慢持）」→「小光」、「闪光少女-大发（12 月京杭线下」→「大发」、「闪光少女典典」→「典典」
export function normalizeAssistant(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const t = s.replace(/（[^）]*）|\([^)]*\)/g, '').replace(/[（(][^）)]*$/, '').trim()
  const stripped = t.replace(/^(?:闪光少女|闪光)\s*[-—_]?\s*/, '').trim()
  return stripped || t
}

// 产品名归一：存量 24 种写法 → 规范名（全半角括号/年份缩写/简称）；未命中保留 trim 原值
const PRODUCT_MAP = {
  '365连麦': '365连麦', '365 连麦': '365连麦', '365': '365连麦',
  '2026女商私董': '2026女商私董', '26女商私董': '2026女商私董',
  '商业下午茶（旁听）': '商业下午茶·旁听', '商业下午茶旁听': '商业下午茶·旁听', '下午茶旁听': '商业下午茶·旁听',
  '商业下午茶上桌': '商业下午茶·上桌', '下午茶上桌': '商业下午茶·上桌', '商业下午茶（上桌）': '商业下午茶·上桌', '商业下午茶': '商业下午茶·上桌',
  '1v1咨询': '1V1商业咨询', '1v1商业咨询': '1V1商业咨询', '1V1咨询': '1V1商业咨询',
  '刘润年度演讲单日': '刘润年度演讲·单日', '刘润年度演讲套票': '刘润年度演讲·套票',
}
export function normalizeProduct(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (PRODUCT_MAP[s]) return PRODUCT_MAP[s]
  // 「365连麦(微店)」→ 括号前主体归一（渠道后缀保留区分度时先归主体）
  const m = s.match(/^(.+?)[（(]([^）)]*)[）)]$/)
  if (m) {
    const base = PRODUCT_MAP[m[1].trim()]
    if (base) return base
  }
  return s
}

// 付款平台归一到五枚举（微信/支付宝/微店/线下/其他）；未识别返回 ''（不猜，S79-1）
const PAY_PLATFORM_MAP = {
  微信: '微信', wechat: '微信', 微信支付: '微信',
  支付宝: '支付宝', alipay: '支付宝', 蔫蔫支付宝: '支付宝',
  微店: '微店', weidian: '微店',
  线下: '线下', 对公转账: '线下', 公对公转账: '线下', 对公: '线下', 银行转账: '线下', 转账: '线下',
  其他: '其他', 微博: '其他', 链接: '其他', 快手: '其他', 抖音: '其他',
}
export function normalizePayPlatform(raw) {
  const s = String(raw ?? '').trim()
  return PAY_PLATFORM_MAP[s] || ''
}

// 是/否布尔归一（是|属于自营|yes|y|true → 是；否|no|n|false → 否；其余 ''）
export function normalizeYesNo(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (['是', 'yes', 'y', 'true', '1', '属于自营'].includes(s)) return '是'
  if (['否', 'no', 'n', 'false', '0', '不属于'].includes(s)) return '否'
  return ''
}

// 金额归一（元）：¥3,500 / 3500元 / 3.5万 / 0.35万 / ¥12,800.00 → number；先剥括号备注；无法解析返回 null（不猜）
export function parseAmount(raw) {
  const s = String(raw ?? '')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .replace(/[¥￥,，\s元]/gi, '')
    .trim()
  if (!s) return null
  if (/^0[xXＸｘ]{1,3}$/.test(s)) return 0 // K90：「0X」手误占位按 0 计
  const m = s.match(/^(\d+(?:\.\d+)?)(万|w|W)?$/)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 0) return null
  return m[2] ? Math.round(n * 10000 * 100) / 100 : Math.round(n * 100) / 100
}

const formatMoney = (n) => `¥${Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`

/**
 * 分销入账口径归一（S79-8，v0.99.5，K79 修订）：模板解析与 LLM 兜底共用。
 * 只要给出有效 netAmount（女商入账销售额），即作为实际入账 amount；若同时给出原成交金额
 * grossAmount，则将「成交总金额 ¥…」追加至 note（已有备注以「；」拼接，已有同类标记不重复拼）。
 * 未给出有效 netAmount 时回退 grossAmount，备注保持原样（兼容自营单沿用含空行的统一模板）。
 */
export function resolveBookingAmount({ grossAmount = null, netAmount = null, note = '' } = {}) {
  const baseNote = String(note ?? '').trim().replace(/^[_＿\s]+$/, '')
  if (netAmount != null) {
    let mergedNote = baseNote
    if (grossAmount != null) {
      const tag = `成交总金额 ${formatMoney(grossAmount)}`
      if (!/成交总金额\s*[¥￥]?\s*[\d,]/.test(mergedNote)) {
        mergedNote = mergedNote ? `${mergedNote}；${tag}` : tag
      }
    }
    return { amount: netAmount, note: mergedNote }
  }
  return { amount: grossAmount, note: baseNote }
}

// 成交日期归一 → 北京日历日（S19）。v0.95.4「大幅度容忍」（用户拍板）：
// 全角数字/全角标点自动折半角；年/月/日/号 与 - / . 空格任意混用作分隔（2026年11.19、11月19号、
// 2026 11 19 全认）；相对词 今天/昨天/前天。月日缺年缺省当年（早于半年前归明年）。
// 解析出仍非真实日历日（13 月/32 日）返回 null（不猜）；无法解析返回 null（缺日期走 pending）。
const pad2 = (x) => String(x).padStart(2, '0')
export function parseDealDate(raw, { today: todayStr = today() } = {}) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  if (s === '今天' || s === '今日' || s === '当天') return todayStr
  if (s === '昨天') return addDays(todayStr, -1)
  if (s === '前天') return addDays(todayStr, -2)
  const t = s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)) // 全角数字 → 半角
    .replace(/[．・。]/g, '.').replace(/[－—–～]/g, '-').replace(/[／]/g, '/')
    .replace(/[，、,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  let m = t.match(/^(\d{4})\s*[年\-/. ]\s*(\d{1,2})\s*[月\-/. ]\s*(\d{1,2})\s*[日号]?$/)
  if (m) {
    const day = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`
    return isCalendarDay(day) ? day : null
  }
  if ((m = t.match(/^(\d{1,2})\s*[月\-/. ]\s*(\d{1,2})\s*[日号]?$/))) {
    let y = Number(todayStr.slice(0, 4))
    const md = `${pad2(m[1])}-${pad2(m[2])}`
    if (dayDiff(todayStr, `${y}-${md}`) < -180) y += 1 // 已过半年前的月日 = 下一周期（明年）
    const day = `${y}-${md}`
    return isCalendarDay(day) ? day : null
  }
  return null
}

// —— 模板解析 ——

// 字段别名表：模板字段名 + 常见简写（越长越优先匹配，防「客户昵称」被「客户」截胡）
const FIELD_ALIASES = {
  dealDate: ['成交日期', '日期'],
  amount: ['成交金额', '金额'],
  // v0.99.9（K79 修订补充）：线上实证「女商销售金额：1500」被静默忽略、按成交总额入账——补齐「女商 + 金额措辞」；
  // 裸「销售金额」与「成交金额」同义，不收（误当入账额会把自营单金额改小）
  netAmount: ['女商入账销售额', '女商入账销售金额', '女商实际入账金额', '女商实收金额', '女商入账金额', '女商入账额',
    '女商销售额', '女商销售金额', '女商金额', '入账销售额', '入账金额', '女商入账'],
  product: ['成交产品', '购买产品', '产品'],
  assistant: ['成交小助手', '小助手'],
  customerNick: ['客户昵称/标识', '客户昵称', '客户标识'],
  orderNo: ['订单编号', '订单号'],
  payPlatform: ['付款平台', '支付平台'],
  tradeNo: ['付款账号或交易号', '付款交易号', '交易号', '付款账号'],
  voucher: ['成交凭证'],
  selfOwned: ['是否属于自营产品', '是否自营产品', '是否自营'],
  distribution: ['是否涉及分销', '是否分销'],
  note: ['备注'],
  customerName: ['客户姓名'],
  customerPhone: ['客户手机号', '客户电话', '手机号'],
}
// 别名展平并按长度降序（长名优先），形如 [/^(别名)[:：]/, key]
const LINE_MATCHERS = Object.entries(FIELD_ALIASES)
  .flatMap(([key, aliases]) => aliases.map((a) => [a, key]))
  .sort((a, b) => b[0].length - a[0].length)
  .map(([alias, key]) => [new RegExp(`^\\s*${alias}\\s*[:：]\\s*(.*)$`), key, alias])

// 剥离行首有序编号/列表符与加粗星号（容错「1. 成交日期：」「- 成交金额：」「**成交日期**：」）
function stripFieldLinePrefix(line) {
  return String(line ?? '')
    .trim()
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/^(?:(?:\d+|[一二三四五六七八九十]+)\s*[.．、）)]\s*|[-•·*]\s*)/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .trim()
}

// 示范/空白模板声明词（S79-9，v0.99.6，K88）：显式说明这是报单模板且缺关键字段时静默忽略
const SALES_TEMPLATE_DECL_RE = /(?:报单|登记|填写|以下|新的?)模板|示范模板|示例模板|模板如下|按(?:照)?(?:这个|以下)(?:新的?)?模板/

/** S79-9：空白示范模板判定——除示例日期外全部业务实值均空，或显式模板声明且缺关键字段。 */
export function isBlankSalesTemplate(text, fields, missing) {
  if (!fields) return false
  const noSubstance = fields.amount == null
    && !fields.product && !fields.assistant && !fields.customerNick
    && !fields.customerName && !fields.customerPhone && !fields.orderNo
    && !fields.payPlatform && !fields.tradeNo && !fields.voucher && !fields.note
  if (noSubstance) return true
  return SALES_TEMPLATE_DECL_RE.test(String(text ?? '')) && (missing?.length ?? 0) > 0
}

// 报单强信号关键词（S79-3）：驱动 LLM 兜底——收窄到「报单/出单/开单/签单/成交了」类动作词，
// 裸「成交」不进（「这个月冲 30 万成交目标」是目标讨论不是报单，防闲聊烧 LLM）；S79-8 增「女商入账」。
const REPORT_HINTS = /报单|出单|开单|签单|成交了|成交一单|成交 1|成交1|女商入账/
export function looksLikeReport(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  if (REPORT_HINTS.test(s)) return true
  return countFieldLines(s) >= 1
}

function countFieldLines(text) {
  let n = 0
  for (const line of String(text ?? '').split(/\n/)) {
    const clean = stripFieldLinePrefix(line)
    for (const [re] of LINE_MATCHERS) {
      if (re.test(clean)) { n++; break }
    }
  }
  return n
}

/**
 * 解析一条模板报单（确定性，无 LLM）。
 * 返回 { matched, fields, missing, fieldLineCount, isTemplate }：
 * - matched：**模板结构命中**（≥2 个「字段名：值」行被识别）——确定性层只认结构不猜关键词
 *   （关键词命中的口语化消息由 brain/salesExtract.js 走 LLM 兜底，判定权交给模型）
 * - fields：归一后的字段（camelCase；dealDay 北京日、amount 元、枚举已归一）
 * - missing：关键字段（amount/dealDay）缺失清单——非空则不落账（S79-4）
 * - fieldLineCount：识别出的字段行数
 * - isTemplate：是否为空白/示范模板（S79-9，静默忽略不报 pending）
 */
export function parseReport(text, opts = {}) {
  const raw = {}
  for (const line of String(text ?? '').split(/\n/)) {
    const clean = stripFieldLinePrefix(line)
    for (const [re, key] of LINE_MATCHERS) {
      const m = clean.match(re)
      if (m) { raw[key] = m[1].trim(); break } // 一行只归第一个（最长别名）字段
    }
  }
  const fieldLineCount = Object.keys(raw).length
  const matched = fieldLineCount >= 2
  if (!matched) return { matched: false, fields: null, missing: [], fieldLineCount, isTemplate: false }

  const dealDay = raw.dealDate !== undefined ? parseDealDate(raw.dealDate, opts) : null
  const grossAmount = raw.amount !== undefined ? parseAmount(raw.amount) : null
  const netAmount = raw.netAmount !== undefined ? parseAmount(raw.netAmount) : null
  const { amount, note } = resolveBookingAmount({ grossAmount, netAmount, note: raw.note })
  const fields = {
    dealDay,
    amount,
    orderNo: String(raw.orderNo ?? '').trim(),
    product: normalizeProduct(raw.product),
    assistant: normalizeAssistant(raw.assistant),
    customerNick: String(raw.customerNick ?? '').trim(),
    customerName: String(raw.customerName ?? '').trim(),
    customerPhone: String(raw.customerPhone ?? '').trim().replace(/\s+/g, ''),
    payPlatform: normalizePayPlatform(raw.payPlatform),
    tradeNo: String(raw.tradeNo ?? '').trim(),
    voucher: String(raw.voucher ?? '').trim(),
    selfOwned: normalizeYesNo(raw.selfOwned),
    distribution: normalizeYesNo(raw.distribution),
    note,
  }
  // v0.95.3（K81 边界修订）：订单号降级可选——外部渠道成交（线下/外部链接）天然无单号
  // （线上实证：刘润链接单被拦 pending）。防重改由组合查重兜底（客户+日+金额，对所有记录生效）。
  const missing = []
  if (fields.amount == null) missing.push('成交金额')
  if (!fields.dealDay) missing.push('成交日期')
  const isTemplate = isBlankSalesTemplate(text, fields, missing)
  return { matched: true, fields, missing, fieldLineCount, isTemplate }
}
