// S87（v0.99.13，design.md K92）— 多维表删行视同退款：完整快照门控、专属标记与误删自动恢复。
// 真临时 SQLite 库；不传 records 时用 stubFetch 模拟真实全量 bitableListRecords 分页拉取。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { setupDb } from './helpers.mjs'
import { setSetting } from '../engine/settings.js'
import { insertSalesRecord, salesSummary } from '../engine/sales.js'
import { ingestBitableDeals } from '../brain/salesBitableSync.js'

const DAY = '2026-12-20'
const DATE_MS = Date.parse(`${DAY}T00:00:00+08:00`)

function row(recordId, over = {}) {
  return {
    recordId,
    fields: {
      成交日期: DATE_MS, 金额: 365, 购买产品: '365连麦', 成交小助手: '光光',
      客户昵称: '删行客户甲', 客户姓名: '', 客户手机号: '', 订单编号: '859000000000101',
      付款平台: '微店', 付款交易号: '', 是否自营产品: '是', 是否涉及分销: '否',
      备注: '', 源消息ID: null,
      ...over,
    },
  }
}

function stubFetch(routes) {
  const real = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    for (const [frag, responder] of routes) {
      if (u.includes(frag)) {
        const r = typeof responder === 'function' ? responder(u, opts) : responder
        return r instanceof Response ? r : new Response(JSON.stringify(r ?? {}), { status: 200 })
      }
    }
    throw new Error('unexpected fetch: ' + u)
  }
  return { restore: () => { globalThis.fetch = real } }
}

function stubBitable(records) {
  return stubFetch([
    ['/auth/v3/tenant_access_token', { code: 0, tenant_access_token: 't-s87' }],
    ['/bitable/v1/apps/', {
      code: 0, msg: 'ok',
      data: { has_more: false, items: records.map((r) => ({ record_id: r.recordId, fields: r.fields })) },
    }],
  ])
}

let env
beforeEach(() => {
  env = setupDb()
  setSetting(env.db, 'im.feishu', { appId: 'cli_s87', appSecret: 'sec_s87' })
})
afterEach(() => {
  env?.db.close()
})

function seedLocal(db, { idKey, amount = 365, note = '', orderNo = '', product = '365连麦', syncedRecordId = null }) {
  const id = insertSalesRecord(db, {
    messageId: idKey, orderNo, dealDay: DAY, dealTs: DATE_MS, amount, product, assistant: '光光',
    customerNick: '客户', note, source: syncedRecordId && idKey.startsWith('om_') ? 'bot' : 'manual',
  })
  if (syncedRecordId) db.prepare('UPDATE sales_records SET synced_record_id = ? WHERE id = ?').run(syncedRecordId, id)
  return id
}

describe('S87-1 完整快照门控与删行冲销', () => {
  it('S87-1: 只传部分 records（未传 fullSnapshot:true）绝不冲销库内其它已同步行；真实全量拉表或 fullSnapshot:true 才触发', async () => {
    const { db } = env
    seedLocal(db, { idKey: 'om_a', amount: 365, syncedRecordId: 'recInTableA' })
    seedLocal(db, { idKey: 'om_b', amount: 2999, syncedRecordId: 'recDeletedB', note: '原备注B', orderNo: '111111111111111' })

    // 1) 只传部分 records（无 fullSnapshot）→ 即便 recDeletedB 不在数组里，也不冲销
    const partial = await ingestBitableDeals(db, { records: [row('recInTableA', { 源消息ID: 'om_a' })] })
    expect(partial.updated).toBe(0)
    expect(db.prepare('SELECT amount, note FROM sales_records WHERE synced_record_id = ?').get('recDeletedB')).toEqual({ amount: 2999, note: '原备注B' })

    // 2) 显式 fullSnapshot: true → 冲销缺失的 recDeletedB（且只写 amount/note）
    const full1 = await ingestBitableDeals(db, { records: [row('recInTableA', { 源消息ID: 'om_a' })], fullSnapshot: true })
    expect(full1.inserted).toBe(0)
    expect(full1.updated).toBe(1)
    expect(Object.keys(full1).sort()).toEqual(['attempted', 'blankSkipped', 'dupSkipped', 'inserted', 'pipelineSkipped', 'unchanged', 'updated'].sort())
    const rowB = db.prepare('SELECT * FROM sales_records WHERE synced_record_id = ?').get('recDeletedB')
    expect(rowB.amount).toBe(0)
    expect(rowB.note).toContain('已退款')
    expect(rowB.note).toContain('多维表删行自动标记')
    expect(rowB.note).toContain('原备注B') // 原备注上下文保留
    expect(rowB.synced_record_id).toBe('recDeletedB')
    expect(db.prepare('SELECT COUNT(*) AS n FROM sales_records').get().n).toBe(2) // 不增不删行

    // 冲销后早报单数与金额自动排除（只剩 A 的 365）
    const s1 = salesSummary(db, { day: DAY })
    expect(s1.today.amount).toBe(365)
    expect(s1.today.count).toBe(1)

    // 重跑幂等：不再二次改写
    const full2 = await ingestBitableDeals(db, { records: [row('recInTableA', { 源消息ID: 'om_a' })], fullSnapshot: true })
    expect(full2.updated).toBe(0)

    // 3) 不传 records（真实全量拉表路径）→ mock 分页拉取也触发删行检测
    seedLocal(db, { idKey: 'om_c', amount: 12800, syncedRecordId: 'recDeletedC', orderNo: '222222222222222' })
    const s = stubBitable([row('recInTableA', { 源消息ID: 'om_a' })])
    try {
      const realFull = await ingestBitableDeals(db)
      expect(realFull.error).toBeUndefined()
      expect(realFull.updated).toBe(1) // recDeletedC 被冲销
      expect(db.prepare('SELECT amount FROM sales_records WHERE synced_record_id = ?').get('recDeletedC').amount).toBe(0)
    } finally {
      s.restore()
    }
  })

  it('S87-1: synced_record_id 为 NULL 的未推送本地新行绝不被当删行冲销', async () => {
    const { db } = env
    seedLocal(db, { idKey: 'om_unsynced_new', amount: 12800, syncedRecordId: null, orderNo: '333333333333333' })
    const r = await ingestBitableDeals(db, { records: [row('recOtherExists')], fullSnapshot: true })
    expect(r.updated).toBe(0)
    expect(db.prepare("SELECT amount FROM sales_records WHERE message_id = 'om_unsynced_new'").get().amount).toBe(12800)
  })
})

describe('S87-2 误删恢复与幂等', () => {
  it('S87-2: 带专属标记的已冲销行源 record_id 重现且金额 >0 时自动还原金额与备注并重新计入早报，重跑幂等；仍为退款形态不恢复', async () => {
    const { db } = env
    // 完整删行冲销准备：本地有 recBack 对应行
    const localId = seedLocal(db, { idKey: 'om_back_pipe', amount: 12800, note: '原来备注', syncedRecordId: 'recBack', orderNo: '444444444444444', product: '女商私董' })
    const s0 = stubBitable([row('recKeepOther', { 订单编号: '999999999999999', 源消息ID: 'om_keep_other' })])
    try {
      await ingestBitableDeals(db) // 真实全量拉表，recBack 不在其中 → 被冲销
    } finally { s0.restore() }
    expect(db.prepare('SELECT amount FROM sales_records WHERE id = ?').get(localId).amount).toBe(0)
    expect(salesSummary(db, { day: DAY }).today.count).toBe(0)

    // 恢复路径 A：recBack 重新出现在位表，但仍是「金额 0 + 已退款」→ 不恢复正数（仍处退款态）
    const rZero = await ingestBitableDeals(db, {
      records: [row('recBack', { 金额: 0, 备注: '已退款（多维表删行自动标记）', 源消息ID: 'om_back_pipe' })],
      fullSnapshot: true,
    })
    expect(db.prepare('SELECT amount FROM sales_records WHERE id = ?').get(localId).amount).toBe(0)
    void rZero

    // 恢复路径 B：源行恢复为正常金额 12800 + 正常备注 → 自动还原并重进早报
    const rBack = await ingestBitableDeals(db, {
      records: [row('recBack', { 金额: 12800, 备注: '恢复后的正常备注', 源消息ID: 'om_back_pipe' })],
      fullSnapshot: true,
    })
    expect(rBack.inserted).toBe(0)
    expect(rBack.updated).toBe(1)
    const backRow = db.prepare('SELECT * FROM sales_records WHERE id = ?').get(localId)
    expect(backRow.amount).toBe(12800)
    expect(backRow.note).toBe('恢复后的正常备注')
    expect(backRow.note).not.toContain('多维表删行自动标记')
    expect(salesSummary(db, { day: DAY }).today.amount).toBe(12800)
    expect(salesSummary(db, { day: DAY }).today.count).toBe(1)

    // 再次重跑：标记已消，管线行走原 pipelineSkipped，updated=0 幂等
    const rAgain = await ingestBitableDeals(db, {
      records: [row('recBack', { 金额: 12800, 备注: '恢复后的正常备注', 源消息ID: 'om_back_pipe' })],
      fullSnapshot: true,
    })
    expect(rAgain.updated).toBe(0)
    expect(db.prepare('SELECT amount, note FROM sales_records WHERE id = ?').get(localId)).toEqual({ amount: 12800, note: '恢复后的正常备注' })
  })
})
