// S83（v0.98，design.md K86）— 销售日报目标进度：目标行解析（位表 ms→北京日，空行跳过）/
// 区间匹配（含边界、多行取开始日最晚）/ 进度口径（区间累计、完成率可超 100%、剩余天数含今日）/
// 卡片与降级文本目标节 / 读取失败降级不阻塞必达 / targetTableId 配置默认值与校验。
// 集成断言经 globalThis.fetch 注桩走真实请求构造路径（S79 同款）；不 mock 数据库（每文件临时真库）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp } from './helpers.mjs'
import { setSetting, getSetting } from '../engine/settings.js'
import { salesSummary, insertSalesRecord, targetProgress } from '../engine/sales.js'
import { dailySalesReport, buildSalesReportText, parseTargetRows, pickTargetInterval } from '../brain/salesReport.js'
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
