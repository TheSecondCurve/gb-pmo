// S83（v0.98，design.md K86）— 销售日报目标进度：目标行解析（位表 ms→北京日，空行跳过）/
// 区间匹配（含边界、多行取开始日最晚）/ 进度口径（区间累计、完成率可超 100%、剩余天数含今日）/
// 卡片与降级文本目标节 / 读取失败降级不阻塞必达 / targetTableId 配置默认值与校验。
// 集成断言经 globalThis.fetch 注桩走真实请求构造路径（S79 同款）；不 mock 数据库（每文件临时真库）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp } from './helpers.mjs'
import { setSetting, getSetting } from '../engine/settings.js'
import { salesSummary, insertSalesRecord, targetProgress, unassignedTargetAmount, excludedTargetAmount } from '../engine/sales.js'
import { upsertOpsReport } from '../engine/ops.js'
import { dailySalesReport, buildSalesReportText, parseTargetRows, pickTargetInterval, splitTargetRows, pickPersonTargets, matchNamesOf } from '../brain/salesReport.js'
import { bitableListRecords } from '../brain/connectors/feishu.js'
import { buildSalesDailyCard } from '../brain/bot/cards.js'

function stubFetch(routes) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body })
    for (const [frag, responder] of routes) {
      if (u.includes(frag)) {
        const r = typeof responder === 'function' ? responder(u, opts) : responder
        if (r instanceof Response) return r
        return new Response(JSON.stringify(r ?? {}), { status: 200 })
      }
    }
    throw new Error('unexpected fetch: ' + u)
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

const TOKEN_OK = ['/auth/v3/tenant_access_token', { code: 0, tenant_access_token: 't-s83' }]
const BASE = 'OzZcbBHa5aDnVvscpyxc6QE1nzg'
const TARGET_TABLE = 'tbld7zs4CkDnACwi' // 真实生产表（2026-11 实测：1 有效行 + 4 空白行）
// 与真实表同构的目标行：datetime 格元 = 北京零点 epoch ms
const TARGET_RECORDS = [
  { record_id: 'recT1', fields: { 目标开始日期: Date.parse('2026-11-13T00:00:00+08:00'), 目标截止日期: Date.parse('2026-12-31T00:00:00+08:00'), 目标金额: 300000 } },
  { record_id: 'recT2', fields: {} },
  { record_id: 'recT3', fields: {} },
  { record_id: 'recT4', fields: {} },
  { record_id: 'recT5', fields: {} },
]

// 报告日 2026-11-29 的区间口径样例：区间内 12800+2999+500=16299；区间前 5000、区间内未来 777 均不计入
const D = '2026-11-29'
const seed = () => {
  ctx.db.prepare('DELETE FROM sales_records').run()
  const ts = (d) => Date.parse(`${d}T10:00:00+08:00`)
  const rows = [
    ['om_83a', 'T83A', '2026-11-13', 12800], // 区间首日（含边界计入）
    ['om_83b', 'T83B', '2026-11-20', 2999],
    ['om_83c', 'T83C', '2026-11-29', 500], // 报告日当日
    ['om_83d', 'T83D', '2026-11-10', 5000], // 区间开始前 → 不计入
    ['om_83e', 'T83E', '2026-12-15', 777], // 区间内但在报告日之后 → 不计入
  ]
  for (const [mid, no, day, amount] of rows) {
    insertSalesRecord(ctx.db, { messageId: mid, orderNo: no, dealDay: day, dealTs: ts(day), amount, product: '2026女商私董', assistant: '漫漫', customerNick: 'c' })
  }
}

let ctx
beforeAll(async () => {
  ctx = await setupApp()
  setSetting(ctx.db, 'im.feishu', { appId: 'cli_s83', appSecret: 'sec_s83' })
})
afterAll(() => ctx?.db.close())

describe('S83-1 目标行解析与位表读原语', () => {
  it('S83-1: parseTargetRows——ms→北京日历日；空白行/缺字段/金额≤0 跳过', () => {
    const rows = parseTargetRows([
      { recordId: 'recT1', fields: { 目标开始日期: Date.parse('2026-11-13T00:00:00+08:00'), 目标截止日期: Date.parse('2026-12-31T00:00:00+08:00'), 目标金额: 300000, 备注: '' } },
      { recordId: 'recT2', fields: {} }, // 空白行
      { recordId: 'recT3', fields: { 目标开始日期: Date.parse('2026-01-01T00:00:00+08:00'), 目标截止日期: Date.parse('2026-01-31T00:00:00+08:00') } }, // 缺金额
      { recordId: 'recT4', fields: { 目标开始日期: Date.parse('2026-02-01T00:00:00+08:00'), 目标金额: 100 } }, // 缺截止
      { recordId: 'recT5', fields: { 目标开始日期: Date.parse('2026-03-01T00:00:00+08:00'), 目标截止日期: Date.parse('2026-03-31T00:00:00+08:00'), 目标金额: 0 } }, // 金额≤0
      { recordId: 'recT6', fields: { 目标开始日期: null, 目标截止日期: Date.parse('2026-04-30T00:00:00+08:00'), 目标金额: 100 } }, // 日期空
    ])
    expect(rows).toEqual([{ start: '2026-11-13', end: '2026-12-31', amount: 300000 }])
    expect(parseTargetRows(null)).toEqual([])
  })

  it('S83-1: bitableListRecords——page_token 分页拉全量，返回 [{recordId, fields}]', async () => {
    const seen = []
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', (u) => {
      seen.push(u)
      if (!u.includes('page_token=')) return { code: 0, data: { items: [TARGET_RECORDS[0]], has_more: true, page_token: 'p2' } } // 真实形态:v1 list records 数组键为 items（v0.99.2 线上实证）
      return { code: 0, data: { items: [TARGET_RECORDS[1]], has_more: false } }
    }]])
    try {
      const rows = await bitableListRecords({ appId: 'cli_s83', appSecret: 'sec_s83' }, BASE, TARGET_TABLE)
      expect(rows).toEqual([
        { recordId: 'recT1', fields: TARGET_RECORDS[0].fields },
        { recordId: 'recT2', fields: {} },
      ])
      expect(seen.length).toBe(2)
      expect(seen[0]).toContain(`/bitable/v1/apps/${BASE}/tables/${TARGET_TABLE}/records`)
      expect(seen[0]).toContain('page_size=')
    } finally { s.restore() }
  })
})

describe('S83-2 区间匹配（含边界，多行取开始日最晚）', () => {
  it('S83-2: 当日命中含起止边界；无命中 null；多条命中取开始日最晚、同始取截止最晚', () => {
    const one = [{ start: '2026-11-13', end: '2026-12-31', amount: 300000 }]
    expect(pickTargetInterval(one, D)).toEqual(one[0])
    expect(pickTargetInterval(one, '2026-11-13')).toEqual(one[0]) // 开始日当天
    expect(pickTargetInterval(one, '2026-12-31')).toEqual(one[0]) // 截止日当天
    expect(pickTargetInterval(one, '2026-11-12')).toBeNull()
    expect(pickTargetInterval(one, '2027-01-01')).toBeNull()
    expect(pickTargetInterval([], D)).toBeNull()
    expect(pickTargetInterval(null, D)).toBeNull()

    const overlap = [
      { start: '2026-01-01', end: '2026-12-31', amount: 100000 },
      { start: '2026-11-01', end: '2026-12-15', amount: 200000 },
    ]
    expect(pickTargetInterval(overlap, D)).toEqual(overlap[1]) // 开始日最晚者胜
    const tie = [
      { start: '2026-11-01', end: '2026-12-01', amount: 1 },
      { start: '2026-11-01', end: '2026-12-31', amount: 2 },
    ]
    expect(pickTargetInterval(tie, '2026-11-15')).toEqual(tie[1]) // 同始取截止最晚
  })
})

describe('S83-3 进度口径（区间累计/完成率/剩余天数）', () => {
  it('S83-3: 区间累计只含 [开始,当日]；完成率可超 100%；剩余天数含今日', () => {
    seed()
    const t = targetProgress(ctx.db, { day: D, target: { start: '2026-11-13', end: '2026-12-31', amount: 300000 } })
    expect(t).toEqual({ start: '2026-11-13', end: '2026-12-31', targetAmount: 300000, doneAmount: 16299, rate: 16299 / 300000, daysLeft: 33 })
    // 完成率超 100%（可超，不做截断）
    const over = targetProgress(ctx.db, { day: D, target: { start: '2026-11-13', end: '2026-11-30', amount: 10000 } })
    expect(over.doneAmount).toBe(16299) // 截止 11-30 仍含当日，区间外 12-15 不计入
    expect(over.rate).toBeGreaterThan(1)
    expect(over.daysLeft).toBe(2) // 11-29 → 11-30 含今日两天
    // 零成交区间：doneAmount 0、rate 0（节照常显示）
    const zero = targetProgress(ctx.db, { day: '2026-11-12', target: { start: '2026-11-13', end: '2026-12-31', amount: 300000 } })
    expect(zero).toBeNull() // 当日早于开始 → 不算进行中（上游区间匹配已滤，防御同口径）
    // 无效目标 → null
    expect(targetProgress(ctx.db, { day: D, target: null })).toBeNull()
    expect(targetProgress(ctx.db, { day: D, target: { start: 'x', end: '2026-12-31', amount: 1 } })).toBeNull()
    expect(targetProgress(ctx.db, { day: D, target: { start: '2026-11-13', end: '2026-12-31', amount: 0 } })).toBeNull()
  })
})

describe('S83-4 卡片与降级文本（同位置同口径；降级链不阻塞）', () => {
  const mk = (cards, texts, failCard = false) => ({
    card: async (c) => { if (failCard) throw new Error('card boom'); cards.push(c) },
    text: async (t) => texts.push(t),
  })

  it('S83-4: 卡片/文本目标行渲染在「本月累计」之后；无 target 整节省略；超 100% 原样展示', () => {
    seed()
    const sales = salesSummary(ctx.db, { day: D })
    const target = { start: '2026-11-13', end: '2026-12-31', targetAmount: 300000, doneAmount: 16299, rate: 16299 / 300000, daysLeft: 33 }
    const card = buildSalesDailyCard({ day: D, sales, ops: null, target })
    expect(card.elements[2].text.content).toContain('目标进度') // 紧跟今日/本月两行之后
    expect(card.elements[2].text.content).toContain('2026-11-13 ~ 2026-12-31')
    const flat = JSON.stringify(card)
    expect(flat).toContain('16,299')
    expect(flat).toContain('300,000')
    expect(flat).toContain('5.4%')
    expect(flat).toContain('剩余 33 天')

    const text = buildSalesReportText({ day: D, sales, ops: null, target })
    expect(text).toContain('🎯 目标进度（2026-11-13 ~ 2026-12-31）')
    expect(text).toContain('16,299')
    expect(text).toContain('5.4%')
    expect(text).toContain('剩余 33 天')

    // 无 target：卡片与文本均无目标节（其余三节结构不动）
    expect(JSON.stringify(buildSalesDailyCard({ day: D, sales, ops: null }))).not.toContain('目标进度')
    expect(buildSalesReportText({ day: D, sales, ops: null })).not.toContain('目标进度')

    // 完成率超 100% 原样展示（不截断）
    const over = { ...target, doneAmount: 320000, rate: 3.2 }
    expect(JSON.stringify(buildSalesDailyCard({ day: D, sales, ops: null, target: over }))).toContain('320.0%')
  })

  it('S83-4: 端到端——播报实时读目标表，卡片含目标节', async () => {
    seed()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => ({ code: 0, data: { items: TARGET_RECORDS, has_more: false } })]])
    const cards = []; const texts = []
    try {
      const r = await dailySalesReport(ctx.db, { send: mk(cards, texts), force: true, day: D })
      expect(r.pushed).toBe(true)
      expect(cards.length).toBe(1)
      const flat = JSON.stringify(cards[0])
      expect(flat).toContain('目标进度')
      expect(flat).toContain('16,299')
      expect(flat).toContain('剩余 33 天')
      expect(r.targetError).toBeUndefined()
    } finally { s.restore() }
  })

  it('S83-4: 目标表读取失败 → 省节不阻塞必达（S55），targetError 随返回可见', async () => {
    seed()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const boom = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => new Response('boom', { status: 500 })]])
    const cards = []; const texts = []
    try {
      const r = await dailySalesReport(ctx.db, { send: mk(cards, texts), force: true, day: D })
      expect(r.pushed).toBe(true) // 日报照常发出
      expect(cards.length).toBe(1)
      expect(JSON.stringify(cards[0])).not.toContain('目标进度')
      expect(r.targetError).toBeTruthy()
    } finally { boom.restore() }
  })

  it('S83-4: targetTableId 未配置（空）→ 不触网、省节', async () => {
    seed()
    setSetting(ctx.db, 'sales', { targetTableId: '' })
    const cards = []; const texts = []
    const s = stubFetch([['/bitable/v1/apps/', () => new Response('nope', { status: 500 })]]) // 若触网即失败并被断言抓住
    try {
      const r = await dailySalesReport(ctx.db, { send: mk(cards, texts), force: true, day: D })
      expect(r.pushed).toBe(true)
      expect(s.calls.length).toBe(0) // 零网络请求
      expect(JSON.stringify(cards[0])).not.toContain('目标进度')
    } finally { s.restore() }
  })

  it('S83-4b: 周期外降级本月口径（v0.99.1）——端到端卡片含「目标进度（本月）」，分母取最近设定目标', async () => {
    ctx.db.prepare('DELETE FROM sales_records').run()
    insertSalesRecord(ctx.db, { messageId: 'om_83f', orderNo: 'T83F', dealDay: '2027-01-10', dealTs: Date.parse('2027-01-10T10:00:00+08:00'), amount: 12345, product: '2026女商私董', assistant: '漫漫', customerNick: 'c' })
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const D2 = '2027-01-15' // 11-13~12-31 周期外
    const records = [
      { record_id: 'recOld', fields: { 目标开始日期: Date.parse('2026-01-01T00:00:00+08:00'), 目标截止日期: Date.parse('2026-06-30T00:00:00+08:00'), 目标金额: 100000 } },
      ...TARGET_RECORDS, // 最近设定（开始日最晚）= 11-13~12-31 ¥300,000
    ]
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => ({ code: 0, data: { items: records, has_more: false } })]])
    const cards = []; const texts = []
    try {
      const r = await dailySalesReport(ctx.db, { send: mk(cards, texts), force: true, day: D2 })
      expect(r.pushed).toBe(true)
      const flat = JSON.stringify(cards[0])
      expect(flat).toContain('**目标进度**（本月）')
      expect(flat).toContain('12,345') // 分子 = 当日自然月累计
      expect(flat).toContain('300,000') // 分母 = 最近设定目标（非最旧 100,000）
      expect(flat).not.toContain('100,000')
      expect(flat).toContain('4.1%')
      expect(flat).not.toContain('剩余') // 周期外无剩余天数
      expect(texts).toEqual([]) // 卡片正常，不降级
    } finally { s.restore() }
  })

  it('S83-4c: 目标表无有效行（仅空白行）→ 目标节省略（本月降级也不做）', async () => {
    seed()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const blankOnly = TARGET_RECORDS.map((r) => ({ record_id: r.record_id, fields: {} }))
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => ({ code: 0, data: { items: blankOnly, has_more: false } })]])
    const cards = []; const texts = []
    try {
      const r = await dailySalesReport(ctx.db, { send: mk(cards, texts), force: true, day: D })
      expect(r.pushed).toBe(true)
      expect(JSON.stringify(cards[0])).not.toContain('目标进度')
    } finally { s.restore() }
  })

  it('S83-4d: 本月口径渲染（v0.99.1）——「目标进度（本月）」无剩余天数；无 scope 对象按周期形态兼容', () => {
    seed()
    const sales = salesSummary(ctx.db, { day: D })
    const month = { scope: 'month', start: '2027-01-01', end: '2027-01-31', targetAmount: 300000, doneAmount: 12345, rate: 12345 / 300000 }
    const card = buildSalesDailyCard({ day: '2027-01-15', sales, ops: null, target: month })
    const line = card.elements[2].text.content
    expect(line).toContain('**目标进度**（本月）')
    expect(line).toContain('本月累计 ¥12,345 / ¥300,000')
    expect(line).toContain('完成率 4.1%')
    expect(line).not.toContain('剩余')
    const text = buildSalesReportText({ day: '2027-01-15', sales, ops: null, target: month })
    expect(text).toContain('🎯 目标进度（本月）：本月累计 ¥12,345 / ¥300,000，完成率 4.1%')
    // 无 scope（旧形态对象）按周期口径渲染（兼容）
    const period = { start: '2026-11-13', end: '2026-12-31', targetAmount: 300000, doneAmount: 16299, rate: 16299 / 300000, daysLeft: 33 }
    expect(buildSalesDailyCard({ day: D, sales, ops: null, target: period }).elements[2].text.content).toContain('剩余 33 天')
  })
})

describe('S83-5 配置：默认即生产表 id、可改可空、非法值 400', () => {
  it('S83-5: targetTableId 默认生产值；可改；空串放行（=关闭目标节）；非字符串 400', () => {
    ctx.db.prepare("DELETE FROM settings WHERE key = 'sales'").run() // 还原纯默认
    expect(getSetting(ctx.db, 'sales').targetTableId).toBe(TARGET_TABLE)

    setSetting(ctx.db, 'sales', { targetTableId: 'tblOther' })
    expect(getSetting(ctx.db, 'sales').targetTableId).toBe('tblOther')
    setSetting(ctx.db, 'sales', { targetTableId: '' }) // 可空 = 关闭目标节
    expect(getSetting(ctx.db, 'sales').targetTableId).toBe('')
    expect(() => setSetting(ctx.db, 'sales', { targetTableId: 123 })).toThrow(/字符串/)
  })
})

// —— v0.99.7（K89）：目标表对象维度 / 个人完成率 / 未分配提示 ——
const ms = (d) => Date.parse(`${d}T00:00:00+08:00`)
const PERIOD = { 目标开始日期: ms('2026-11-14'), 目标截止日期: ms('2026-12-31') }
const XIAOPANG = { start: '2026-11-14', end: '2026-12-31', amount: 7000, name: '小胖', accounts: ['六六', '圆圆'] }
const mkSend = (cards, texts, failCard = false) => ({
  card: async (c) => { if (failCard) throw new Error('card boom'); cards.push(c) },
  text: async (t) => texts.push(t),
})
const targetRecords = () => ({ code: 0, data: { items: [
  { record_id: 'recTotal', fields: { ...PERIOD, 目标金额: 300000 } },
  { record_id: 'recP1', fields: { ...PERIOD, 目标金额: 7000, 目标对象: '小胖', 包含账号: '六六、圆圆' } },
  { record_id: 'recP2', fields: { ...PERIOD, 目标金额: 50000, 目标对象: '光光' } },
], has_more: false } })

// 个人口径样例（报告日 2026-11-29）：小胖匹配集 {小胖, 六六, 圆圆}，光光只匹配自身，张三不在任何个人行
const seedPersons = (withStranger = true) => {
  ctx.db.prepare('DELETE FROM sales_records').run()
  const ts = (d) => Date.parse(`${d}T10:00:00+08:00`)
  const rows = [
    ['om_83p1', 'T83P1', '2026-11-20', 1000, '小胖'], // 人名（管线报单归发言人）
    ['om_83p2', 'T83P2', '2026-11-21', 2000, '六六'], // 账号名（位表手工行）
    ['om_83p3', 'T83P3', '2026-11-22', 4000, '圆圆'], // 账号名
    ['om_83p4', 'T83P4', '2026-11-10', 9999, '六六'], // 区间开始前 → 不计入
    ['om_83p5', 'T83P5', '2026-12-15', 8888, '六六'], // 汇总日之后 → 不计入
    ['om_83p6', 'T83P6', '2026-11-23', 500, '光光'],
    ['om_83p7', 'T83P7', '2026-11-24', 300, '张三'], // 不在任何个人目标 → 未分配
  ]
  for (const [mid, no, day, amount, assistant] of rows) {
    if (!withStranger && assistant === '张三') continue
    insertSalesRecord(ctx.db, { messageId: mid, orderNo: no, dealDay: day, dealTs: ts(day), amount, product: '2026女商私董', assistant, customerNick: 'c' })
  }
}

describe('S83-6 目标表对象维度：「目标对象」/「包含账号」解析与分组（v0.99.7，K89）', () => {
  it('S83-6: parseTargetRows——无新列与汇总词行返回不变；成员名行带 name；包含账号多分隔符切分去重、留空为空集', () => {
    const base = { ...PERIOD, 目标金额: 300000 }
    const plain = { start: '2026-11-14', end: '2026-12-31', amount: 300000 }
    expect(parseTargetRows([{ recordId: 'r1', fields: base }])).toEqual([plain]) // 无新列：与 v0.99.6 逐字段一致
    expect(parseTargetRows([{ recordId: 'r1', fields: { ...base, 目标对象: ' 总计 ' } }])).toEqual([plain]) // 汇总词 = 总目标行
    expect(parseTargetRows([{ recordId: 'r1', fields: { ...base, 目标对象: '全组', 包含账号: '六六' } }])).toEqual([plain]) // 汇总词行的包含账号无意义（忽略）
    expect(parseTargetRows([{ recordId: 'r1', fields: { ...base, 目标对象: '   ' } }])).toEqual([plain]) // 纯空白对象 = 总目标行
    expect(parseTargetRows([{ recordId: 'r2', fields: { ...PERIOD, 目标金额: 150000, 目标对象: '小胖', 包含账号: '六六、圆圆,乐乐；洋洋 六六' } }]))
      .toEqual([{ start: '2026-11-14', end: '2026-12-31', amount: 150000, name: '小胖', accounts: ['六六', '圆圆', '乐乐', '洋洋'] }])
    expect(parseTargetRows([{ recordId: 'r3', fields: { ...PERIOD, 目标金额: 50000, 目标对象: '光光' } }]))
      .toEqual([{ start: '2026-11-14', end: '2026-12-31', amount: 50000, name: '光光', accounts: [] }]) // 留空 = 空集（只按目标对象匹配）
  })

  it('S83-6: splitTargetRows——总目标行与个人行分组；matchNamesOf = 目标对象 ∪ 包含账号去重', () => {
    const rows = parseTargetRows([
      { recordId: 'r1', fields: { ...PERIOD, 目标金额: 300000 } },
      { recordId: 'r2', fields: { ...PERIOD, 目标金额: 150000, 目标对象: '小胖', 包含账号: '六六、小胖、圆圆' } },
      { recordId: 'r3', fields: { ...PERIOD, 目标金额: 50000, 目标对象: '光光' } },
    ])
    const { total, persons } = splitTargetRows(rows)
    expect(total).toEqual([rows[0]])
    expect(persons).toEqual([rows[1], rows[2]])
    expect(matchNamesOf(rows[1])).toEqual(['小胖', '六六', '圆圆']) // 去重，目标对象在前
    expect(matchNamesOf(rows[2])).toEqual(['光光'])
    expect(matchNamesOf(rows[0])).toEqual([]) // 总目标行无匹配集（恒取全表）
    expect(splitTargetRows(null)).toEqual({ total: [], persons: [] })
  })

  it('S83-6: pickPersonTargets——每人取开始日最晚（同始取截止最晚）的命中行；区间外不展示；保持首次出现顺序', () => {
    const rows = parseTargetRows([
      { recordId: 'r1', fields: { 目标开始日期: ms('2026-10-01'), 目标截止日期: ms('2026-11-30'), 目标金额: 1, 目标对象: '小胖' } },
      { recordId: 'r2', fields: { ...PERIOD, 目标金额: 2, 目标对象: '小胖' } }, // 开始日更晚 → 胜出
      { recordId: 'r3', fields: { 目标开始日期: ms('2026-11-14'), 目标截止日期: ms('2026-12-15'), 目标金额: 3, 目标对象: '光光' } },
      { recordId: 'r4', fields: { ...PERIOD, 目标金额: 4, 目标对象: '光光' } }, // 同始取截止最晚 → 胜出
      { recordId: 'r5', fields: { 目标开始日期: ms('2027-01-01'), 目标截止日期: ms('2027-01-31'), 目标金额: 5, 目标对象: '典典' } }, // 汇总日不在区间 → 不展示
    ])
    const picked = pickPersonTargets(rows, D)
    expect(picked.map((t) => t.name)).toEqual(['小胖', '光光'])
    expect(picked.map((t) => t.amount)).toEqual([2, 4])
    expect(pickPersonTargets([], D)).toEqual([])
    expect(pickPersonTargets(null, D)).toEqual([])
  })
})

describe('S83-7 个人完成率（匹配集 = 目标对象 ∪ 包含账号，v0.99.7，K89）', () => {
  it('S83-7: targetProgress 带个人目标——人名与账号名的成交都计入；区间外不计；完成率可超 100%；无 name 的目标返回体不变', () => {
    seedPersons()
    expect(targetProgress(ctx.db, { day: D, target: XIAOPANG }))
      .toEqual({ name: '小胖', start: '2026-11-14', end: '2026-12-31', targetAmount: 7000, doneAmount: 7000, rate: 1, daysLeft: 33 }) // 1000+2000+4000；区间前 9999、汇总日后 8888 不计
    expect(targetProgress(ctx.db, { day: D, target: { ...XIAOPANG, amount: 5000 } }).rate).toBe(1.4) // 超 100% 不截断
    expect(targetProgress(ctx.db, { day: D, target: { start: '2026-11-14', end: '2026-12-31', amount: 1000, name: '光光', accounts: [] } }).doneAmount).toBe(500) // 包含账号留空 = 只匹配自身
    // 无 name 的目标（总目标/旧形态）：返回体与 v0.99.6 逐字段一致，恒取全表
    expect(targetProgress(ctx.db, { day: D, target: { start: '2026-11-14', end: '2026-12-31', amount: 300000 } }))
      .toEqual({ start: '2026-11-14', end: '2026-12-31', targetAmount: 300000, doneAmount: 7800, rate: 7800 / 300000, daysLeft: 33 })
    expect(targetProgress(ctx.db, { day: '2026-11-01', target: XIAOPANG })).toBeNull() // 汇总日不在该人区间 → null
  })

  it('S83-7: 端到端——卡片含个人目标明细（按完成率降序）；降级文本逐行同口径', async () => {
    seedPersons()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', targetRecords]])
    try {
      const cards = []; const texts = []
      const r = await dailySalesReport(ctx.db, { send: mkSend(cards, texts), force: true, day: D })
      expect(r.pushed).toBe(true)
      const flat = JSON.stringify(cards[0])
      expect(flat).toContain('**个人目标**')
      expect(flat).toContain('小胖'); expect(flat).toContain('7,000'); expect(flat).toContain('100.0%') // 7000/7000
      expect(flat).toContain('光光'); expect(flat).toContain('50,000'); expect(flat).toContain('1.0%') // 500/50000
      expect(flat.indexOf('小胖')).toBeLessThan(flat.indexOf('光光')) // 按完成率降序
      expect(flat).toContain('7,800') // 总目标行仍是全表区间累计（不等于个人相加）
      const texts2 = []
      const r2 = await dailySalesReport(ctx.db, { send: mkSend([], texts2, true), force: true, day: D })
      expect(r2.degraded).toBe(true)
      expect(texts2[0]).toContain('个人目标')
      expect(texts2[0]).toContain('小胖：¥7,000 / ¥7,000，完成率 100.0%')
      expect(texts2[0]).toContain('光光：¥500 / ¥50,000，完成率 1.0%')
    } finally { s.restore() }
  })

  it('S83-7: 汇总日不在任何个人行区间 → 不渲染个人节，总目标行照常', async () => {
    seedPersons()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const records = { code: 0, data: { items: [
      { record_id: 'recTotal', fields: { ...PERIOD, 目标金额: 300000 } },
      { record_id: 'recP1', fields: { 目标开始日期: ms('2027-01-01'), 目标截止日期: ms('2027-01-31'), 目标金额: 20000, 目标对象: '小胖', 包含账号: '六六' } },
    ], has_more: false } }
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => records]])
    try {
      const cards = []
      await dailySalesReport(ctx.db, { send: mkSend(cards, []), force: true, day: D })
      const flat = JSON.stringify(cards[0])
      expect(flat).toContain('目标进度')
      expect(flat).toContain('7,800')
      expect(flat).not.toContain('个人目标')
    } finally { s.restore() }
  })
})

describe('S83-8 未分配提示（总目标区间内不属于任何生效个人匹配集的成交，v0.99.7，K89）', () => {
  it('S83-8: unassignedTargetAmount——排除集外成交的金额与单数；排除集为空取区间全部；区间起点生效', () => {
    seedPersons()
    expect(unassignedTargetAmount(ctx.db, { day: D, start: '2026-11-14', exclude: ['小胖', '六六', '圆圆', '光光'] })).toEqual({ amount: 300, count: 1 }) // 仅张三
    expect(unassignedTargetAmount(ctx.db, { day: D, start: '2026-11-14', exclude: [] })).toEqual({ amount: 7800, count: 5 }) // 区间内全部（区间前 9999、汇总日后 8888 不计）
    expect(unassignedTargetAmount(ctx.db, { day: D, start: '2026-11-24', exclude: [] })).toEqual({ amount: 300, count: 1 })
  })

  it('S83-8: 端到端——周期口径下列「未分配」行且 个人合计 + 未分配 = 总目标区间累计；本月降级口径列个人不列未分配', async () => {
    seedPersons()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', targetRecords]])
    const texts = []
    try {
      await dailySalesReport(ctx.db, { send: mkSend([], texts, true), force: true, day: D })
      expect(texts[0]).toContain('未分配：¥300（1 单')
      expect(texts[0]).toContain('7,800') // 个人 7,000 + 500 + 未分配 300 = 总目标区间累计 7,800
    } finally { s.restore() }

    ctx.db.prepare('DELETE FROM sales_records').run()
    insertSalesRecord(ctx.db, { messageId: 'om_83q', orderNo: 'T83Q', dealDay: '2027-01-10', dealTs: Date.parse('2027-01-10T10:00:00+08:00'), amount: 12345, product: '2026女商私董', assistant: '小胖', customerNick: 'c' })
    const monthOnly = { code: 0, data: { items: [
      { record_id: 'recOld', fields: { 目标开始日期: ms('2026-10-01'), 目标截止日期: ms('2026-10-31'), 目标金额: 100000 } }, // 总目标行不在区间 → 本月降级
      { record_id: 'recP1', fields: { 目标开始日期: ms('2027-01-01'), 目标截止日期: ms('2027-01-31'), 目标金额: 20000, 目标对象: '小胖', 包含账号: '六六' } },
    ], has_more: false } }
    const s2 = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => monthOnly]])
    const texts2 = []
    try {
      await dailySalesReport(ctx.db, { send: mkSend([], texts2, true), force: true, day: '2027-01-15' })
      expect(texts2[0]).toContain('目标进度（本月）')
      expect(texts2[0]).toContain('小胖：¥12,345 / ¥20,000，完成率 61.7%')
      expect(texts2[0]).not.toContain('未分配')
    } finally { s2.restore() }
  })

  it('S83-8: 未分配金额为 0 → 卡片与降级文本均不列未分配行', async () => {
    seedPersons(false)
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', targetRecords]])
    try {
      const cards = []; const texts = []
      await dailySalesReport(ctx.db, { send: mkSend(cards, texts), force: true, day: D })
      expect(JSON.stringify(cards[0])).toContain('**个人目标**')
      expect(JSON.stringify(cards[0])).not.toContain('未分配')
      const texts2 = []
      await dailySalesReport(ctx.db, { send: mkSend([], texts2, true), force: true, day: D })
      expect(texts2[0]).toContain('个人目标')
      expect(texts2[0]).not.toContain('未分配')
    } finally { s.restore() }
  })
})

// —— v0.99.8（K89 修订）：目标口径例外·产品关键字剔除 ——
// 样例（报告日 2026-11-29）：小胖匹配集 {小胖, 六六}；张三不在任何个人行 → 未分配；刘润门票为命中关键字的成交
const seedExclude = () => {
  ctx.db.prepare('DELETE FROM sales_records').run()
  const ts = (d) => Date.parse(`${d}T10:00:00+08:00`)
  const rows = [
    ['om_83x1', 'T83X1', '2026-11-20', 1000, '小胖', '2026女商私董'],
    ['om_83x2', 'T83X2', '2026-11-21', 10000, '六六', '刘润年度演讲·套票'], // 命中关键字（个人匹配集内）
    ['om_83x3', 'T83X3', '2026-11-22', 500, '张三', '刘润年度演讲单日票'], // 命中关键字（未分配）
    ['om_83x3b', 'T83X3B', '2026-11-22', 300, '张三', '商业下午茶·旁听'], // 未分配、不命中
    ['om_83x4', 'T83X4', '2026-11-10', 9999, '六六', '刘润年度演讲·套票'], // 区间开始前 → 既不计入也不算剔除
  ]
  for (const [mid, no, day, amount, assistant, product] of rows) {
    insertSalesRecord(ctx.db, { messageId: mid, orderNo: no, dealDay: day, dealTs: ts(day), amount, product, assistant, customerNick: 'c' })
  }
}
const KW_TOTAL = { start: '2026-11-14', end: '2026-12-31', amount: 100000, excludeProducts: ['刘润'] }

describe('S83-9 目标口径例外·产品关键字剔除（v0.99.8，K89 修订）', () => {
  it('S83-9: parseTargetRows——「不计入产品」切分去重；留空不带该键（形态与 v0.99.7 一致）', () => {
    expect(parseTargetRows([{ recordId: 'r1', fields: { ...PERIOD, 目标金额: 300000, 不计入产品: ' 刘润、润宇, 刘润 ' } }]))
      .toEqual([{ start: '2026-11-14', end: '2026-12-31', amount: 300000, excludeProducts: ['刘润', '润宇'] }])
    expect(parseTargetRows([{ recordId: 'r1', fields: { ...PERIOD, 目标金额: 300000, 不计入产品: '   ' } }]))
      .toEqual([{ start: '2026-11-14', end: '2026-12-31', amount: 300000 }])
  })

  it('S83-9: targetProgress 带 excludeProducts——含关键字的成交不计入并回传剔除单数与金额；无关键字返回体不变', () => {
    seedExclude()
    const total = targetProgress(ctx.db, { day: D, target: KW_TOTAL })
    expect(total.doneAmount).toBe(1300) // 1000 + 300；两笔刘润（10000 + 500）剔除，区间前的 9999 不在窗口内
    expect(total.excludedAmount).toBe(10500)
    expect(total.excludedCount).toBe(2)
    const person = targetProgress(ctx.db, { day: D, target: { ...XIAOPANG, amount: 1000, excludeProducts: ['刘润'] } })
    expect(person.doneAmount).toBe(1000)
    expect(person.excludedAmount).toBe(10000)
    expect(person.excludedCount).toBe(1)
    expect(person.name).toBe('小胖')
    // 无关键字：返回体与 v0.99.7 逐字段一致（含刘润全额 11800）
    expect(targetProgress(ctx.db, { day: D, target: { start: '2026-11-14', end: '2026-12-31', amount: 100000 } }))
      .toEqual({ start: '2026-11-14', end: '2026-12-31', targetAmount: 100000, doneAmount: 11800, rate: 11800 / 100000, daysLeft: 33 })
    expect(excludedTargetAmount(ctx.db, { day: D, start: '2026-11-14', keywords: ['刘润'] })).toEqual({ amount: 10500, count: 2 })
    expect(excludedTargetAmount(ctx.db, { day: D, start: '2026-11-14', keywords: [] })).toEqual({ amount: 0, count: 0 })
  })

  it('S83-9: unassignedTargetAmount 带 excludeProducts——未分配同样剔除，口径与总目标/个人一致', () => {
    seedExclude()
    expect(unassignedTargetAmount(ctx.db, { day: D, start: '2026-11-14', exclude: ['小胖', '六六'], excludeProducts: ['刘润'] })).toEqual({ amount: 300, count: 1 })
    expect(unassignedTargetAmount(ctx.db, { day: D, start: '2026-11-14', exclude: ['小胖', '六六'] })).toEqual({ amount: 800, count: 2 })
  })

  it('S83-9: 端到端——总目标行填「刘润」：总目标/个人/未分配统一剔除但不注明（v0.99.10）；不填则按全额；本月降级口径不剔除', async () => {
    seedExclude()
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    const withKw = () => ({ code: 0, data: { items: [
      { record_id: 'recTotal', fields: { ...PERIOD, 目标金额: 100000, 不计入产品: '刘润' } },
      { record_id: 'recP1', fields: { ...PERIOD, 目标金额: 1000, 目标对象: '小胖', 包含账号: '六六' } },
    ], has_more: false } })
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', withKw]])
    try {
      const cards = []
      await dailySalesReport(ctx.db, { send: mkSend(cards, []), force: true, day: D })
      const flat = JSON.stringify(cards[0])
      // v0.99.10（K89 修订，用户拍板「不需要写」）：剔除照常生效，但卡片不写注明
      expect(flat).not.toContain('目标口径不含')
      expect(flat).not.toContain('已剔除')
      expect(flat).toContain('区间累计 ¥1,300 / ¥100,000') // 1000 + 300
      expect(flat).toContain('未分配：¥300（1 单') // 张三 的 500 被剔除
      const texts = []
      await dailySalesReport(ctx.db, { send: mkSend([], texts, true), force: true, day: D })
      expect(texts[0]).toContain('小胖：¥1,000 / ¥1,000，完成率 100.0%') // 个人 1,000 + 未分配 300 = 总目标 1,300
      expect(texts[0]).not.toContain('目标口径不含') // 降级文本同样不注明
    } finally { s.restore() }

    // 不填关键字：无注明行，按全额统计
    const noKw = () => ({ code: 0, data: { items: [
      { record_id: 'recTotal', fields: { ...PERIOD, 目标金额: 100000 } },
      { record_id: 'recP1', fields: { ...PERIOD, 目标金额: 1000, 目标对象: '小胖', 包含账号: '六六' } },
    ], has_more: false } })
    const s2 = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', noKw]])
    try {
      const cards = []
      await dailySalesReport(ctx.db, { send: mkSend(cards, []), force: true, day: D })
      const flat = JSON.stringify(cards[0])
      expect(flat).toContain('区间累计 ¥11,800 / ¥100,000')
      expect(flat).not.toContain('目标口径不含')
    } finally { s2.restore() }

    // 本月降级口径（总目标行不在区间）：不剔除、不注明
    const monthScope = () => ({ code: 0, data: { items: [
      { record_id: 'recOld', fields: { 目标开始日期: ms('2026-10-01'), 目标截止日期: ms('2026-10-31'), 目标金额: 100000, 不计入产品: '刘润' } },
      { record_id: 'recP1', fields: { ...PERIOD, 目标金额: 50000, 目标对象: '小胖', 包含账号: '六六' } },
    ], has_more: false } })
    const s3 = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', monthScope]])
    const texts3 = []
    try {
      await dailySalesReport(ctx.db, { send: mkSend([], texts3, true), force: true, day: D })
      expect(texts3[0]).toContain('目标进度（本月）')
      expect(texts3[0]).toContain('小胖：¥11,000 / ¥50,000') // 1000 + 10000（含刘润，未剔除）
      expect(texts3[0]).not.toContain('目标口径不含')
    } finally { s3.restore() }
  })
})

// —— v0.99.9（K81 修订）：日报对账按人 ——
describe('S81-5 修订（v0.99.9）：日报对账按人——目标表有生效个人行时 dailySalesReport 按匹配集对账', () => {
  it('S81-5: 日报在账号名下、报单在人名下——有个人行时不再报假差异；无个人行时仍按账号提示', async () => {
    ctx.db.prepare('DELETE FROM sales_records').run()
    ctx.db.prepare('DELETE FROM ops_reports').run()
    insertSalesRecord(ctx.db, { messageId: 'om_83r1', orderNo: 'T83R1', dealDay: D, dealTs: ms(D), amount: 365, product: '365连麦', assistant: '气球', customerNick: 'c' })
    upsertOpsReport(ctx.db, { account: '漫漫', day: D, reportedAmount: 365 }, { messageId: 'om_83r2', speakerId: 'ou_83' })
    setSetting(ctx.db, 'sales', { targetTableId: TARGET_TABLE })
    try {
      // 无个人行：按账号对账 → 假差异（漫漫日报 ¥365 / 实收 ¥0，报单其实记在气球名下）
      const totalOnly = () => ({ code: 0, data: { items: [{ record_id: 'recTotal', fields: { ...PERIOD, 目标金额: 100000 } }], has_more: false } })
      const s1 = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', totalOnly]])
      try {
        const cards = []
        await dailySalesReport(ctx.db, { send: mkSend(cards, []), force: true, day: D })
        expect(JSON.stringify(cards[0])).toContain('⚠️ 漫漫：日报 ¥365 / 实收 ¥0，差 ¥365')
      } finally { s1.restore() }

      // 有生效个人行（气球 ⊇ 漫漫）：按人对账 → 闭环，卡片与降级文本都无对账节
      const withPerson = () => ({ code: 0, data: { items: [
        { record_id: 'recTotal', fields: { ...PERIOD, 目标金额: 100000 } },
        { record_id: 'recP1', fields: { ...PERIOD, 目标金额: 50000, 目标对象: '气球', 包含账号: '漫漫、糖糖' } },
      ], has_more: false } })
      const s2 = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', withPerson]])
      try {
        const cards = []
        const texts = []
        await dailySalesReport(ctx.db, { send: mkSend(cards, []), force: true, day: D })
        expect(JSON.stringify(cards[0])).toContain('气球')
        expect(JSON.stringify(cards[0])).not.toContain('对账')
        await dailySalesReport(ctx.db, { send: mkSend([], texts, true), force: true, day: D })
        expect(texts[0]).toContain('气球')
        expect(texts[0]).not.toContain('对账')
      } finally { s2.restore() }
    } finally {
      ctx.db.prepare('DELETE FROM ops_reports').run()
    }
  })
})
