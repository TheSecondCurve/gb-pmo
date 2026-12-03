// S84（v0.99，design.md K87）— 销售位表回灌：多维表格手工/迁移成交行每日同步入库。
// 只摄取「源消息ID 为空」的非管线行；bt_<recordId> 合成键幂等；以位表为准新增+更新（删除不镜像）；
// synced_record_id 即刻回填防正向回流；22:00 调度可配置可关。
// 集成断言经 globalThis.fetch 注桩；不 mock 数据库（每文件临时真库）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp } from './helpers.mjs'
import { setSetting, getSetting } from '../engine/settings.js'
import { insertSalesRecord, listSalesRecords } from '../engine/sales.js'
import { parseBitableDealRow, ingestBitableDeals } from '../brain/salesBitableSync.js'
import { dueTasks, initialLastRun, runTask } from '../brain/scheduler.js'
import { bjDayStartMs } from '../db/time.js'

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

const TOKEN_OK = ['/auth/v3/tenant_access_token', { code: 0, tenant_access_token: 't-s84' }]

// 真实位表行形态（历史迁移行样例：来源单选数组、datetime ms、中文表头）
const row = (recordId, over = {}) => ({
  recordId,
  fields: {
    成交日期: Date.parse('2026-11-05T00:00:00+08:00'),
    金额: 365,
    购买产品: '365连麦(微店)',
    成交小助手: '漫漫（气球）',
    客户昵称: 'U 雅',
    客户姓名: '',
    客户手机号: '',
    订单编号: '',
    付款平台: '微店',
    付款交易号: '',
    是否自营产品: '是',
    是否涉及分销: '否',
    备注: '历史迁移',
    ...over,
  },
})

let ctx
beforeAll(async () => {
  ctx = await setupApp()
  setSetting(ctx.db, 'im.feishu', { appId: 'cli_s84', appSecret: 'sec_s84' })
  // sales 默认值即生产值（chatId/baseToken/tableId），无需覆盖
})
afterAll(() => ctx?.db.close())

const clear = () => ctx.db.prepare('DELETE FROM sales_records').run()

describe('S84-1 行解析与归一', () => {
  it('S84-1: parseBitableDealRow——归一与管线行同口径（产品/小助手剥括号/平台枚举）；缺日期/金额≤0/有源消息ID 跳过', () => {
    const d = parseBitableDealRow(row('r0').fields)
    expect(d).toEqual({
      orderNo: '', dealDay: '2026-11-05', dealTs: Date.parse('2026-11-05T00:00:00+08:00'),
      amount: 365, product: '365连麦', assistant: '漫漫', customerNick: 'U 雅', customerName: '',
      customerPhone: '', payPlatform: '微店', tradeNo: '', selfOwned: '是', distribution: '否', note: '历史迁移',
    })
    // unmatched 产品原样保留（不猜）
    expect(parseBitableDealRow(row('r1', { 购买产品: '润宇线下课' }).fields).product).toBe('润宇线下课')
    expect(parseBitableDealRow(row('r2', { 购买产品: '小众新品' }).fields).product).toBe('小众新品')
    // 跳过规则
    expect(parseBitableDealRow(row('r3', { 成交日期: null }).fields)).toBeNull() // 空白行
    expect(parseBitableDealRow(row('r4', { 成交日期: undefined }).fields)).toBeNull()
    expect(parseBitableDealRow(row('r5', { 金额: 0 }).fields)).toBeNull()
    expect(parseBitableDealRow(row('r6', { 金额: null }).fields)).toBeNull()
    expect(parseBitableDealRow(row('r7', { 源消息ID: 'om_pipeline_1' }).fields)).toBeNull() // 管线行不摄取
    expect(parseBitableDealRow(null)).toBeNull()
  })
})

describe('S84-2/S84-3/S84-4 摄取（幂等/以位表为准/防回流）', () => {
  it('S84-2: 首次摄取——source=manual、bt_ 合成键、synced_record_id 回填、归一字段落库；重放零重复', async () => {
    clear()
    const records = [
      row('recA'),
      row('recB', { 订单编号: '857000000000001', 金额: 12800, 购买产品: '2026女商私董', 客户昵称: '吉莹' }),
      row('recBlank', { 成交日期: null }), // 空白行
      row('recZero', { 金额: 0 }), // 金额≤0
      row('recPipe', { 源消息ID: 'om_pipe_9' }), // 管线行
    ]
    const r1 = await ingestBitableDeals(ctx.db, { records })
    expect(r1.inserted).toBe(2)
    expect(r1.updated).toBe(0)
    expect(r1.blankSkipped).toBe(2) // 缺日期 + 金额 0
    expect(r1.pipelineSkipped).toBe(1)
    expect(r1.dupSkipped).toBe(0)
    const rows = listSalesRecords(ctx.db, {})
    expect(rows.length).toBe(2)
    const a = rows.find((x) => x.messageId === 'bt_recA')
    expect(a.source).toBe('manual')
    expect(a.syncedRecordId).toBe('recA') // 防回流：正向补推不会再选它
    expect(a.product).toBe('365连麦')
    expect(a.assistant).toBe('漫漫')
    expect(a.dealDay).toBe('2026-11-05')
    expect(a.payPlatform).toBe('微店')
    expect(a.selfOwned).toBe('是')
    const b = rows.find((x) => x.orderNo === '857000000000001')
    expect(b.messageId).toBe('bt_recB')
    expect(b.amount).toBe(12800)

    // 重放：全部命中已有行，零新增零更新
    const r2 = await ingestBitableDeals(ctx.db, { records })
    expect(r2.inserted).toBe(0)
    expect(r2.updated).toBe(0)
    expect(r2.unchanged).toBe(2)
    expect(listSalesRecords(ctx.db, {}).length).toBe(2)
  })

  it('S84-3: 位表改金额 → 按合成键更新库内行（删除不镜像的 upsert 半边）', async () => {
    clear()
    const records = [row('recA', { 金额: 365 })]
    await ingestBitableDeals(ctx.db, { records })
    const r2 = await ingestBitableDeals(ctx.db, { records: [row('recA', { 金额: 980 })] })
    expect(r2.updated).toBe(1)
    expect(r2.inserted).toBe(0)
    const a = listSalesRecords(ctx.db, {}).find((x) => x.messageId === 'bt_recA')
    expect(a.amount).toBe(980)
  })

  it('S84-2c: 订单编号归一（v0.99.3 线上实证误杀修复）——非纯数字 ≥6 位数字才作订单键；同垃圾字样两行都入库', async () => {
    clear()
    // 线上实证:位表「订单编号」栏常填平台字样(支付宝/对公转账/润宇老师财务),按原值查重会把同字样
    // 的不同成交全误判为重复(含 ¥47,001 一笔)。归一:剥非数字后 ≥6 位才作订单键,否则置空。
    const records = [
      row('recPay1', { 订单编号: '支付宝', 客户昵称: '吴亚曈', 成交日期: Date.parse('2026-11-01T00:00:00+08:00'), 金额: 300 }),
      row('recPay2', { 订单编号: '支付宝', 客户昵称: '裴落落', 成交日期: Date.parse('2026-11-02T00:00:00+08:00'), 金额: 300 }),
      row('recColon', { 订单编号: ':857612031768604', 客户昵称: '有冒号', 成交日期: Date.parse('2026-11-03T00:00:00+08:00'), 金额: 1299 }),
      row('recGarbage', { 订单编号: '润宇老师财务', 客户昵称: '璐璐', 成交日期: Date.parse('2026-10-11T00:00:00+08:00'), 金额: 5980 }),
    ]
    const r = await ingestBitableDeals(ctx.db, { records })
    expect(r.dupSkipped).toBe(0) // 不再被垃圾订单字样误杀
    expect(r.inserted).toBe(4)
    const rows = listSalesRecords(ctx.db, {})
    const colon = rows.find((x) => x.customerNick === '有冒号')
    expect(colon.orderNo).toBe('857612031768604') // 剥冒号后保留真订单号
    for (const nick of ['吴亚曈', '裴落落', '璐璐']) {
      expect(rows.find((x) => x.customerNick === nick).orderNo).toBe('') // 平台字样不作订单键
    }
    // parse 层:数字订单保留;杂音剥净不足 6 位 → 空
    expect(parseBitableDealRow(row('r9', { 订单编号: '856933389853563' }).fields).orderNo).toBe('856933389853563')
    expect(parseBitableDealRow(row('r10', { 订单编号: '微博下单365' }).fields).orderNo).toBe('')
  })

  it('S84-2b: 订单号撞既有管线行 → dupSkipped 不落行（组合键兜底同样防重）', async () => {
    clear()
    const ts = (d) => Date.parse(`${d}T00:00:00+08:00`)
    insertSalesRecord(ctx.db, { messageId: 'om_bot1', orderNo: '857000000000002', dealDay: '2026-11-20', dealTs: ts('2026-11-20'), amount: 365, product: '365连麦', customerNick: '老客户' })
    // 订单号撞
    let r = await ingestBitableDeals(ctx.db, { records: [row('recDup1', { 订单编号: '857000000000002' })] })
    expect(r.dupSkipped).toBe(1)
    expect(r.inserted).toBe(0)
    // 无订单号：客户+日+金额组合撞（findSalesDuplicate v0.95.3 对全量记录生效）
    r = await ingestBitableDeals(ctx.db, { records: [row('recDup2', { 订单编号: '', 客户昵称: '老客户', 成交日期: ts('2026-11-20'), 金额: 365 })] })
    expect(r.dupSkipped).toBe(1)
    expect(listSalesRecords(ctx.db, {}).length).toBe(1)
  })
})

describe('S84-5 配置与调度', () => {
  it('S84-5: 配置缺失 skipped；位表读取失败 error 不抛', async () => {
    clear()
    setSetting(ctx.db, 'im.feishu', { appId: '' }) // appId/baseToken/tableId 均为必填坐标（校验器拒绝空串），可置空的只有 appId
    const r1 = await ingestBitableDeals(ctx.db)
    expect(r1.skipped).toBe(true)
    setSetting(ctx.db, 'im.feishu', { appId: 'cli_s84' })

    const boom = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => new Response('boom', { status: 500 })]])
    try {
      const r2 = await ingestBitableDeals(ctx.db)
      expect(r2.error).toBeTruthy()
      expect(r2.inserted).toBe(0)
    } finally { boom.restore() }
  })

  it('S84-5: 调度注册——08:45 触发（v0.99.6 赶在 09:00 战报前）、日级锚补跑、可关；手动 runTask 落台账；未知任务 400', async () => {
    const D = '2026-11-29'
    const at = (h, m, s = 0) => Date.parse(`${D}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}+08:00`)
    let cfg = getSetting(ctx.db, 'scheduler')
    expect(cfg.salesBitableCron).toBe('45 8 * * *')
    expect(cfg.salesBitableSyncEnabled).toBe(true)
    expect(dueTasks(cfg, { salesBitableSync: 0 }, at(8, 45, 30))).toContain('salesBitableSync')
    expect(dueTasks(cfg, { salesBitableSync: at(8, 50) }, at(8, 55))).not.toContain('salesBitableSync') // 当日已跑不再触发
    expect(initialLastRun(ctx.db, 'salesBitableSync', at(10, 0))).toBe(bjDayStartMs(at(10, 0))) // 日级锚：停机跨 08:45 补跑

    setSetting(ctx.db, 'scheduler', { salesBitableSyncEnabled: false })
    cfg = getSetting(ctx.db, 'scheduler')
    expect(dueTasks(cfg, { salesBitableSync: 0 }, at(8, 45, 30))).not.toContain('salesBitableSync')
    setSetting(ctx.db, 'scheduler', { salesBitableSyncEnabled: true })

    // 手动触发走真实 runner（fetch 注桩），落 scheduler_runs 台账
    clear()
    const s = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => ({ code: 0, data: { items: [row('recM1')], has_more: false } })]])
    try {
      const result = await runTask(ctx.db, 'salesBitableSync', {})
      expect(result.inserted).toBe(1)
      const run = ctx.db.prepare("SELECT task, origin, ok FROM scheduler_runs WHERE task = 'salesBitableSync' ORDER BY id DESC LIMIT 1").get()
      expect(run.origin).toBe('manual')
      expect(run.ok).toBe(1)
      await expect(runTask(ctx.db, 'nope', {})).rejects.toThrow(/未知调度任务/)
    } finally { s.restore() }
  })

  it('S84-5: settings 校验——cron 非法 400、enabled 非布尔 400、合法值落库', () => {
    expect(() => setSetting(ctx.db, 'scheduler', { salesBitableCron: 'not-a-cron' })).toThrow()
    expect(() => setSetting(ctx.db, 'scheduler', { salesBitableSyncEnabled: 'yes' })).toThrow(/布尔/)
    setSetting(ctx.db, 'scheduler', { salesBitableCron: '30 21 * * *' })
    expect(getSetting(ctx.db, 'scheduler').salesBitableCron).toBe('30 21 * * *')
  })
})
