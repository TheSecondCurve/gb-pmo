// S86（v0.99.12，design.md K91）— 多维表退款「金额改 0 + 已退款备注」回写冲销与统计排除。
// 真临时 SQLite 库（不 mock 数据库）；ingestBitableDeals 通过 opts.records 注入位表行，零外网请求。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { setupDb } from './helpers.mjs'
import { setSetting } from '../engine/settings.js'
import { insertSalesRecord, salesSummary, targetProgress } from '../engine/sales.js'
import { ingestBitableDeals, parseBitableDealRow, parseRefundBitableRow } from '../brain/salesBitableSync.js'

const DAY = '2026-12-20'
const DATE_MS = Date.parse(`${DAY}T00:00:00+08:00`)

function row(recordId, over = {}) {
  return {
    recordId,
    fields: {
      成交日期: DATE_MS, 金额: 12800, 购买产品: '女商私董', 成交小助手: '光光',
      客户昵称: '退款客户甲', 客户姓名: '', 客户手机号: '', 订单编号: '859000000000001',
      付款平台: '微店', 付款交易号: '', 是否自营产品: '是', 是否涉及分销: '否',
      备注: '原备注', 源消息ID: null,
      ...over,
    },
  }
}

let env
beforeEach(() => {
  env = setupDb()
  setSetting(env.db, 'im.feishu', { appId: 'cli_s86', appSecret: 'sec_s86' })
})
afterEach(() => {
  env?.db.close()
})

function seedLocalSale(db, { idKey = 'om_local_1', amount = 12800, note = '原备注', source = 'bot', syncedRecordId = null, orderNo = '859000000000001', product = '女商私董', assistant = '光光' }) {
  const id = insertSalesRecord(db, {
    messageId: idKey, orderNo, dealDay: DAY, dealTs: DATE_MS, amount, product, assistant,
    customerNick: '退款客户甲', payPlatform: '微店', note, source,
  })
  if (syncedRecordId) db.prepare('UPDATE sales_records SET synced_record_id = ? WHERE id = ?').run(syncedRecordId, id)
  return id
}

describe('S86-1 退款行识别与精准回写', () => {
  it('S86-1: parseRefundBitableRow 只认数字 0 + 已退款备注 + 有效日期；空 null/字符串 0/负数/不退款/普通 0 元均不认；parseBitableDealRow 原契约不变', () => {
    expect(parseRefundBitableRow(row('r1', { 金额: 0, 备注: '已退款；客户临时取消' }).fields)).toEqual({ amount: 0, note: '已退款；客户临时取消' })
    expect(parseRefundBitableRow(row('r2', { 金额: 0, 备注: '原备注已退款' }).fields)?.amount).toBe(0)

    for (const bad of [
      { 金额: null, 备注: '已退款' },           // 空金额不是显式 0
      { 金额: undefined, 备注: '已退款' },
      { 金额: '0', 备注: '已退款' },            // 字符串 0 不认（飞书数字格元为 number）
      { 金额: -100, 备注: '已退款' },
      { 金额: 0, 备注: '不退款，预存后续活动' }, // 不含「已退款」
      { 金额: 0, 备注: '未退款' },
      { 金额: 0, 备注: '私董划卡' },
      { 金额: 0, 备注: '' },
      { 金额: 0, 备注: '已退款', 成交日期: null },
    ]) {
      expect(parseRefundBitableRow(row('rb', bad).fields)).toBeNull()
    }
    expect(parseRefundBitableRow(null)).toBeNull()
    // S84-1 原函数原封不动
    expect(parseBitableDealRow(row('r9', { 金额: 0, 备注: '已退款' }).fields)).toBeNull()
  })

  it('S86-1: 管线行按 synced_record_id 只冲销 amount/note 不动其它字段；非管线行按 bt_ 键冲销；本地无行不新插、普通 0 元仍跳过', async () => {
    const { db } = env
    const pipeId = seedLocalSale(db, { idKey: 'om_pipe_1', syncedRecordId: 'recPipeR1', orderNo: '859000000000011', amount: 12800, note: '原备注甲' })
    const manualId = seedLocalSale(db, { idKey: 'bt_recManR1', source: 'manual', syncedRecordId: 'recManR1', orderNo: '859000000000022', amount: 365, product: '365连麦', note: '' })
    // 本地两条普通 0 元单（划卡 0 元无退款备注）
    seedLocalSale(db, { idKey: 'bt_recZeroCard', source: 'manual', syncedRecordId: 'recZeroCard', orderNo: '', amount: 0, product: '365连麦', note: '' })

    const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM sales_records').get().n
    const r = await ingestBitableDeals(db, {
      records: [
        row('recPipeR1', { 金额: 0, 备注: '已退款；客户取消', 源消息ID: 'om_pipe_1', 成交小助手: '错误名字不应覆盖', 购买产品: '错误产品不应覆盖' }),
        row('recManR1', { 金额: 0, 备注: '已退款', 源消息ID: null }),
        // 本地不存在的管线退款行 → 不新插
        row('recPipeMissing', { 金额: 0, 备注: '已退款', 源消息ID: 'om_pipe_missing' }),
        // 本地不存在的新非管线退款行 → 不新插
        row('recManMissing', { 金额: 0, 备注: '已退款', 源消息ID: null }),
        // 普通 0 元（无已退款备注）非管线行 → 仍走 blankSkipped 不更新
        row('recZeroCard', { 金额: 0, 备注: '私董划卡', 源消息ID: null }),
      ],
    })
    expect(r.inserted).toBe(0)
    expect(r.pipelineSkipped).toBe(1)
    expect(r.blankSkipped).toBe(2) // recManMissing + recZeroCard
    expect(db.prepare('SELECT COUNT(*) AS n FROM sales_records').get().n).toBe(beforeCount) // 零新增行

    const p = db.prepare('SELECT * FROM sales_records WHERE id = ?').get(pipeId)
    expect(p.amount).toBe(0)
    expect(p.note).toBe('已退款；客户取消')
    expect(p.product).toBe('女商私董')          // 不被位表其它字段改动
    expect(p.assistant).toBe('光光')            // 不被「错误名字」改动
    expect(p.deal_day).toBe(DAY)
    expect(p.order_no).toBe('859000000000011')
    expect(p.synced_record_id).toBe('recPipeR1')

    const m = db.prepare('SELECT * FROM sales_records WHERE id = ?').get(manualId)
    expect(m.amount).toBe(0)
    expect(m.note).toBe('已退款')
  })

  it('S86-1: 幂等重跑与 summary 键集合（与原 S84 七键完全一致）', async () => {
    const { db } = env
    seedLocalSale(db, { idKey: 'om_pipe_2', syncedRecordId: 'recPipeR2', amount: 9999 })
    const records = [row('recPipeR2', { 金额: 0, 备注: '已退款', 源消息ID: 'om_pipe_2' })]

    const r1 = await ingestBitableDeals(db, { records })
    expect(r1.updated).toBe(1)
    expect(Object.keys(r1).sort()).toEqual(['attempted', 'blankSkipped', 'dupSkipped', 'inserted', 'pipelineSkipped', 'unchanged', 'updated'].sort())

    const r2 = await ingestBitableDeals(db, { records })
    expect(r2.updated).toBe(0)
    expect(r2.inserted).toBe(0)
    expect(r2.unchanged).toBe(1)
    expect(Object.keys(r2).sort()).toEqual(Object.keys(r1).sort())
  })
})

describe('S86-2 统计排除退款冲销行（金额、单数、明细一致）', () => {
  it('S86-2: salesSummary 单数/按助手/按产品排除退款行但保留普通 0 元业务单；退款行本地保留留痕；目标金额归零；不误伤不退款备注', async () => {
    const { db } = env
    // 正常成交 1：365（小胖 / 产品A）
    seedLocalSale(db, { idKey: 'm_norm1', amount: 365, product: '正常产品A', assistant: '小胖', orderNo: '800000000000001', note: '' })
    // 正常成交 2：12800（光光 / 产品B）
    seedLocalSale(db, { idKey: 'm_norm2', amount: 12800, product: '正常产品B', assistant: '光光', orderNo: '800000000000002', note: '' })
    // 退款冲销行（amount 已被冲销为 0，note 含已退款）
    seedLocalSale(db, { idKey: 'm_ref', amount: 0, product: '退款专属产品', assistant: '退款专属助手', orderNo: '', note: '已退款；取消' })
    // 普通 0 元业务单（私董划卡，无已退款备注）→ 仍计 1 单
    seedLocalSale(db, { idKey: 'm_card0', amount: 0, product: '普通划卡产品', assistant: '慢持', orderNo: '', note: '私董划卡' })
    // 「不退款」备注且非 0（或 0）也不被误排除（500 元不退款单）
    seedLocalSale(db, { idKey: 'm_norefund', amount: 500, product: '不退款产品', assistant: '真实', orderNo: '800000000000005', note: '不退款，预存后续活动' })

    const s = salesSummary(db, { day: DAY })
    // 金额 = 365 + 12800 + 0 + 0 + 500 = 13665（退款行本已为 0）
    expect(s.today.amount).toBe(13665)
    expect(s.month.amount).toBe(13665)
    // 单数 = 5（正常 2 + 普通 0 元划卡 1 + 不退款单 1 + …… 等等：正常2 + 划卡0元1 + 不退款500 1 = 4 笔，退款专属行 1 被排除 → 5 - 1 = 4）
    expect(s.today.count).toBe(4)
    expect(s.month.count).toBe(4)

    expect(s.byProduct.some((x) => x.product === '退款专属产品')).toBe(false)
    expect(s.byProduct.some((x) => x.product === '普通划卡产品' && x.n === 1)).toBe(true)
    expect(s.byProduct.some((x) => x.product === '不退款产品' && x.n === 1)).toBe(true)
    expect(s.byAssistant.some((x) => x.assistant === '退款专属助手')).toBe(false)
    expect(s.byAssistant.some((x) => x.assistant === '慢持' && x.n === 1)).toBe(true)

    // 退款行本地保留留痕（不硬删）
    expect(db.prepare('SELECT COUNT(*) AS n FROM sales_records').get().n).toBe(5)
    expect(db.prepare("SELECT amount FROM sales_records WHERE id = (SELECT id FROM sales_records WHERE message_id = 'm_ref')").get().amount).toBe(0)

    // 目标进度金额不含退款（与核准实收一致 = 13665）
    const tp = targetProgress(db, { day: DAY, target: { start: DAY, end: DAY, amount: 100000 } })
    expect(tp.doneAmount).toBe(13665)
  })
})
