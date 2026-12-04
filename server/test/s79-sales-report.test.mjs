// S79（v0.94，design.md K79）— 销售成交登记域：模板解析归一 / 双幂等 / 噪音与 LLM 兜底 /
// 缺字段回执 / 汇总统计（北京日界）/ 多维表格同步补推 / 配置默认值与开关。
// 集成断言经 globalThis.fetch 注桩走真实请求构造路径（S78 同款）；不 mock 数据库（每文件临时真库）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp } from './helpers.mjs'
import { scriptedLlm } from './bot-kit.mjs'
import { setSetting, getSetting } from '../engine/settings.js'
import { parseReport, parseAmount, parseDealDate, looksLikeReport } from '../engine/salesParser.js'
import { runSalesExtraction } from '../brain/salesExtract.js'
import { syncPendingToBitable } from '../brain/salesSync.js'
import { salesSummary, targetProgress, listSalesRecords, insertSalesRecord, recordSalesMessage } from '../engine/sales.js'
import { dailySalesReport, buildSalesReportText } from '../brain/salesReport.js'
import { dueTasks } from '../brain/scheduler.js'
import { today, addDays } from '../db/time.js'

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

const TOKEN_OK = ['/auth/v3/tenant_access_token', { code: 0, tenant_access_token: 't-s79' }]
const msg = (id, text, sec, extra = {}) => ({
  message_id: id, msg_type: 'text', create_time: String(sec), sender: { id: 'ou_sales_1' },
  body: { content: JSON.stringify({ text }) }, ...extra,
})

const FULL_REPORT = `【销售成交报单】
成交日期：2026年11月18日
成交金额：¥12,800
成交产品：26女商私董
成交小助手：漫漫（气球）
客户昵称/标识：吉莹
订单号：856933389853563
付款平台：对公转账
付款账号或交易号：TX998
成交凭证：截图
是否属于自营产品：是
是否涉及分销：否
备注：老客户续费`

let ctx
beforeAll(async () => {
  ctx = await setupApp()
  setSetting(ctx.db, 'im.feishu', { appId: 'cli_s79', appSecret: 'sec_s79' })
  setSetting(ctx.db, 'sales', { targetTableId: '' }) // S83：目标节默认读位表——本套件保持零触网，关闭（S83 套件自测）
})
afterAll(() => ctx?.db.close())

describe('S79-1 模板报单确定性解析（归一化，无 LLM）', () => {
  it('S79-1: 标准模板全字段——金额千分位/名册/枚举/布尔全归一', () => {
    const { matched, fields, missing } = parseReport(FULL_REPORT)
    expect(matched).toBe(true)
    expect(missing).toEqual([])
    expect(fields.dealDay).toBe('2026-11-18')
    expect(fields.amount).toBe(12800)
    expect(fields.product).toBe('2026女商私董')
    expect(fields.assistant).toBe('漫漫')
    expect(fields.customerNick).toBe('吉莹')
    expect(fields.orderNo).toBe('856933389853563')
    expect(fields.payPlatform).toBe('线下')
    expect(fields.tradeNo).toBe('TX998')
    expect(fields.selfOwned).toBe('是')
    expect(fields.distribution).toBe('否')
    expect(fields.note).toBe('老客户续费')
  })
  it('S79-1: 金额形态——万元/半角逗号/纯数字；非法为 null（不猜）', () => {
    expect(parseAmount('3.5万')).toBe(35000)
    expect(parseAmount('0.35万')).toBe(3500)
    expect(parseAmount('¥2,990.00')).toBe(2990)
    expect(parseAmount('2999元')).toBe(2999)
    expect(parseAmount('待定')).toBeNull()
  })
  it('S79-1: 日期形态——中文/斜杠/月日缺省当年（未来归明年）/相对词（K16：显式传 today 锚）', () => {
    const opt = { today: '2026-11-18' }
    expect(parseDealDate('2026年11月19 日', opt)).toBe('2026-11-19') // 数字与「日」之间空格（线上实证）
    expect(parseDealDate('11.19', opt)).toBe('2026-11-19') // 点分隔（线上实证 v0.95.3）
    // v0.95.4 大容忍归一器：全角/号后缀/混分隔/空格分隔
    for (const c of ['11月19号', '2026年11月19号', '２０２６年１１月１９日', '2026年11.19', '2026-11月19号', '11 19', '2026 11 19']) {
      expect(parseDealDate(c, opt)).toBe('2026-11-19')
    }
    for (const bad of ['2026年13月1日', '11-32', '19号', '下周三']) {
      expect(parseDealDate(bad, opt)).toBeNull() // 非真实日历日/歧义不猜
    }
    expect(parseDealDate('2026-11-18', opt)).toBe('2026-11-18')
    expect(parseDealDate('2026/11/18', opt)).toBe('2026-11-18')
    expect(parseDealDate('11-18', opt)).toBe('2026-11-18')
    expect(parseDealDate('11-20', opt)).toBe('2026-11-20') // 近期未来单：正常今年
    expect(parseDealDate('12-30', opt)).toBe('2026-12-30') // 一个月后的未来单：今年
    expect(parseDealDate('1-15', opt)).toBe('2027-01-15') // 次年月日 → 明年
    expect(parseDealDate('3-15', opt)).toBe('2027-03-15') // 已过半年前月日 = 下一周期
    expect(parseDealDate('今天', opt)).toBe('2026-11-18')
    expect(parseDealDate('昨天', opt)).toBe('2026-11-17')
    expect(parseDealDate('下周三', opt)).toBeNull()
  })
})

describe('S79-2/S79-3/S79-4 抽取管线（fetch 注桩，真实请求路径）', () => {
  it('S79-2: message_id 重放零重复；同订单号不同消息判重；无订单号组合查重；无新成交轮静默', async () => {
    const items = [msg('om_t1', FULL_REPORT, 10001)]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    const send = (t) => sent.push(t)
    try {
      const r1 = await runSalesExtraction(ctx.db, { send })
      expect(r1.recorded).toBe(1)
      expect(sent).toEqual(['收到 1 条成交入库，恭喜！']) // 轮末合并回执（S81 起「成交/日报/线索」合并一句）
      const r2 = await runSalesExtraction(ctx.db, { send }) // 同消息重放
      expect(r2.recorded).toBe(0)
      expect(listSalesRecords(ctx.db, {}).length).toBe(1)

      items.length = 0 // 换消息：同订单号不同 message_id
      items.push(msg('om_t2', FULL_REPORT.replace('¥12,800', '¥12,800 '), 10002))
      const r3 = await runSalesExtraction(ctx.db, { send })
      expect(r3.duplicates).toBe(1)
      expect(listSalesRecords(ctx.db, {}).length).toBe(1)

      // 无订单号组合查重：库内已有无订单号记录（迁移/人工数据），同 客户+日+金额 报单再来判重。
      // （无订单号的新报单本身会进 pending——S79-4 缺关键字段不落账，故用直插构造存量。）
      const noOrder = FULL_REPORT.split('\n').filter((l) => !l.startsWith('订单号')).join('\n')
      insertSalesRecord(ctx.db, { // 金额错开主报单（v0.95.3 组合查重对全量记录生效，同客户同日同金额会互撞）
        messageId: 'om_seed_no_order', orderNo: '', dealDay: '2026-11-18', dealTs: Date.parse('2026-11-18T00:00:00+08:00'),
        amount: 97531, product: '2026女商私董', assistant: '漫漫', customerNick: '吉莹', source: 'manual',
      })
      items.length = 0
      items.push(msg('om_t3b', noOrder, 10004)) // 同客户+同日+同金额、无订单号重发
      const r4 = await runSalesExtraction(ctx.db, { send })
      expect(r4.duplicates).toBe(1) // v0.95.3：组合查重命中已有单号记录（忘填单号的重发不重复入库）
      expect(listSalesRecords(ctx.db, {}).length).toBe(2)
      expect(sent.length).toBe(1) // 重放/判重轮全部静默（重复不回执，台账留痕）
    } finally { s.restore() }
  })

  it('S79-3: 纯聊天/目标讨论噪音确定性跳过（零 LLM）；口语化报单走 LLM 兜底同校验落库', async () => {
    const { calls, llm } = scriptedLlm(JSON.stringify({
      isReport: true, confidence: 0.9,
      fields: { dealDate: '2026-11-18', amount: '12800', orderNo: '856', product: '1v1咨询', assistant: '小胖', customerNick: '王总' },
    }))
    const items = [
      msg('om_n1', '加油冲业绩！', 10101),
      msg('om_n2', '这个月冲30万成交目标！', 10102), // 裸「成交」=目标讨论，非强信号
      msg('om_n3', '出单了！客户王总 12800 订单号 856', 10103),
      msg('om_n4', '', 10104, { msg_type: 'image' }), // 图片消息空文本
    ]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    try {
      const sent = []
      const r = await runSalesExtraction(ctx.db, { llm, send: (t) => sent.push(t) })
      expect(r.noise).toBe(3) // 闲聊 + 目标讨论 + 图片
      expect(r.llmUsed).toBe(1) // 只有口语化报单烧 LLM
      expect(calls.length).toBe(1)
      expect(r.recorded).toBeGreaterThanOrEqual(1)
      const rec = listSalesRecords(ctx.db, { fromDay: '2026-11-18', toDay: '2026-11-18' }).find((x) => x.orderNo === '856')
      expect(rec).toBeTruthy()
      expect(rec.amount).toBe(12800)
      expect(rec.product).toBe('1V1商业咨询') // 兜底结果同样过名册归一
      expect(sent.filter((t) => t.includes('恭喜'))).toHaveLength(1) // 一条汇总恭喜，噪音零逐条回执
    } finally { s.restore() }
  })

  it('S79-4: 模板缺关键字段——不落账、群回执列缺失项；补发同订单号合流不重复', async () => {
    const ORDER = '856P4ORDER0001'
    const incomplete = FULL_REPORT.split('\n').filter((l) => !l.startsWith('成交金额')).join('\n').replace('856933389853563', ORDER)
    const items = [msg('om_p1', incomplete, 10201)]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r.pending).toBe(1)
      expect(r.recorded).toBe(0)
      expect(sent.some((t) => t.includes('成交金额') && t.includes('补发'))).toBe(true)

      items.length = 0 // 补发完整报单（新消息，同订单号）
      items.push(msg('om_p2', FULL_REPORT.replace('856933389853563', ORDER), 10202))
      const r2 = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r2.recorded).toBe(1)
      const rows = listSalesRecords(ctx.db, {}).filter((x) => x.orderNo === ORDER)
      expect(rows.length).toBe(1) // 补发合流：该订单仅一条记录
    } finally { s.restore() }
  })
})

describe('S79-6 多维表格同步（失败补推）', () => {
  it('S79-6: 成功回填 record_id；失败不回填不阻塞，恢复后补推', async () => {
    ctx.db.prepare('DELETE FROM sales_records').run() // 隔离：本轮只含同步用例的两条
    // 造两条未同步记录（直插数据层）
    const a = insertSalesRecord(ctx.db, {
      messageId: 'om_sync1', orderNo: 'SY1', dealDay: '2026-11-18', dealTs: Date.parse('2026-11-18T00:00:00+08:00'),
      amount: 999, product: '365连麦', assistant: '小胖', customerNick: '同步测试A', payPlatform: '微信',
    })
    const b = insertSalesRecord(ctx.db, {
      messageId: 'om_sync2', orderNo: 'SY2', dealDay: '2026-11-18', dealTs: Date.parse('2026-11-18T00:00:00+08:00'),
      amount: 1999, product: '播客闭门会', assistant: '漫漫', customerNick: '同步测试B',
    })
    const fail = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', () => new Response('boom', { status: 500 })]])
    try {
      const r1 = await syncPendingToBitable(ctx.db)
      expect(r1.synced).toBe(0)
      expect(r1.error).toBeTruthy() // 失败不抛：调用方不阻塞
    } finally { fail.restore() }

    const bodies = []
    const ok = stubFetch([TOKEN_OK, ['/bitable/v1/apps/', (u, opts) => {
      bodies.push(JSON.parse(opts.body))
      return { code: 0, data: { records: [{ id: 'recSY1' }, { id: 'recSY2' }] } } // 真实形态：record_id 平铺在 records[i].id
    }]])
    try {
      const r2 = await syncPendingToBitable(ctx.db)
      expect(r2.synced).toBe(2)
      const rows = listSalesRecords(ctx.db, {}).filter((x) => ['SY1', 'SY2'].includes(x.orderNo))
      expect(rows.every((x) => x.syncedRecordId)).toBe(true)
      // 字段映射：select 数组 / datetime 毫秒 / 来源
      const f = bodies[0].records[0].fields
      expect(f.金额).toBe(999)
      expect(f.付款平台).toBe('微信') // v1 应用身份单选须字符串（1254062 实证）
      expect(f.来源).toBe('群报单')
      expect(f.源消息ID).toBe('om_sync1')
      expect(typeof f.成交日期).toBe('number')
      void a; void b
    } finally { ok.restore() }
  })
})

describe('S79-5 汇总统计与每日播报（北京日界，日级幂等）', () => {
  it('S79-5: 今日/本月/按小助手分布/待补发数——全部从 sales_records|sales_messages 计算', () => {
    ctx.db.prepare('DELETE FROM sales_records').run()
    ctx.db.prepare('DELETE FROM sales_messages').run()
    const ts = (d) => Date.parse(`${d}T10:00:00+08:00`)
    insertSalesRecord(ctx.db, { messageId: 'om_s1', orderNo: 'S1', dealDay: '2026-11-18', dealTs: ts('2026-11-18'), amount: 12800, product: '2026女商私董', assistant: '漫漫', customerNick: 'c1' })
    insertSalesRecord(ctx.db, { messageId: 'om_s2', orderNo: 'S2', dealDay: '2026-11-18', dealTs: ts('2026-11-18'), amount: 2999, product: '商业下午茶·上桌', assistant: '小胖', customerNick: 'c2' })
    insertSalesRecord(ctx.db, { messageId: 'om_s3', orderNo: 'S3', dealDay: '2026-11-17', dealTs: ts('2026-11-17'), amount: 365, product: '365连麦', assistant: '漫漫', customerNick: 'c3' })
    insertSalesRecord(ctx.db, { messageId: 'om_s4', orderNo: 'S4', dealDay: '2026-10-30', dealTs: ts('2026-10-30'), amount: 9801, product: '播客闭门会', assistant: '小闪', customerNick: 'c4' })
    recordSalesMessage(ctx.db, { messageId: 'om_s5', chatId: 'oc_test', text: 'x', ts: ts('2026-11-18'), status: 'pending_fields', detail: '缺 成交金额' })

    const s = salesSummary(ctx.db, { day: '2026-11-18' })
    expect(s.today).toEqual({ count: 2, amount: 15799 })
    expect(s.month).toEqual({ count: 3, amount: 16164 }) // 11 月：18 日 2 + 17 日 1
    expect(s.pendingToday).toBe(1)
    const top = s.byAssistant.find((x) => x.assistant === '漫漫')
    expect(top).toEqual({ assistant: '漫漫', n: 2, amount: 13165 })
    const prod = s.byProduct.find((x) => x.product === '2026女商私董')
    expect(prod).toEqual({ product: '2026女商私董', n: 1, amount: 12800 })
    expect(buildSalesReportText({ day: s.day, sales: s, ops: null })).toContain('当日成交 2 单')
    expect(buildSalesReportText({ day: s.day, sales: s, ops: null })).toContain('15,799')
  })

  it('S79-5: 每日播报为汇总卡片（K41 模板）；卡片失败降级文本；日级幂等不重发；次日 09:00 默认汇总昨日且不误撞昨日运行记录', async () => {
    const D = '2026-11-18' // 与上一 it 落的数据同日（显式传 day，不依赖真实时钟）
    const mk = (cards, texts, failCard = false) => ({
      card: async (c) => { if (failCard) throw new Error('card boom'); cards.push(c) },
      text: async (t) => texts.push(t),
    })
    // 成功路径：只发卡片
    const cards = []; const texts = []
    const r1 = await dailySalesReport(ctx.db, { send: mk(cards, texts), force: true, day: D })
    expect(r1.pushed).toBe(true)
    expect(cards.length).toBe(1)
    expect(texts.length).toBe(0)
    const c = cards[0]
    expect(c.header.template).toBe('green')
    expect(c.header.title.content).toContain(`销售日报 ${D}`)
    const flat = JSON.stringify(c)
    expect(flat).toContain('当日成交 2 单')
    expect(flat).toContain('15,799')
    expect(flat).toContain('产品') // column_set 明细表头（产品/单数/金额）
    expect(flat).toContain('2026女商私董')
    expect(flat).toContain('12,800')
    expect(flat).not.toContain('小助手榜') // 用户拍板：不发排行榜

    // 降级路径：卡片发送失败 → 纯文本补发（S55 必达），内容口径与卡片一致
    const c2 = []; const t2 = []
    const r2 = await dailySalesReport(ctx.db, { send: mk(c2, t2, true), force: true, day: D })
    expect(r2.pushed).toBe(true)
    expect(r2.degraded).toBe(true)
    expect(c2.length).toBe(0) // 卡片未送达
    expect(t2.length).toBe(1)
    expect(t2[0]).toContain('当日成交 2 单')
    expect(t2[0]).toContain('15,799')

    // 日级幂等：同汇总日已有成功播报不重发
    ctx.db.prepare(
      `INSERT INTO scheduler_runs (task, origin, started_at, duration_ms, ok, summary, created_at)
       VALUES ('salesReport', 'cron', ?, 1, 1, NULL, ?)`
    ).run(Date.parse(`${D}T20:00:00+08:00`), Date.parse(`${D}T20:00:01+08:00`))
    const c3 = []; const t3 = []
    const r3 = await dailySalesReport(ctx.db, { send: mk(c3, t3), day: D })
    expect(r3.pushed).toBe(false)
    expect(c3.length).toBe(0)
    expect(t3.length).toBe(0) // 未重发

    // v0.99.6（K88）：默认不传 day → 汇总昨日全天（00:00–24:00）；且昨日 09:00 跑过（播报前天）不会误拦今天 09:00 播报昨日
    ctx.db.prepare("DELETE FROM scheduler_runs WHERE task = 'salesReport'").run()
    const yest = addDays(today(), -1)
    const dayBefore = addDays(today(), -2)
    ctx.db.prepare(
      `INSERT INTO scheduler_runs (task, origin, started_at, duration_ms, ok, summary, created_at)
       VALUES ('salesReport', 'cron', ?, 1, 1, ?, ?)`
    ).run(Date.parse(`${yest}T09:00:00+08:00`), JSON.stringify({ pushed: true, day: dayBefore }), Date.parse(`${yest}T09:00:02+08:00`))
    const c4 = []; const t4 = []
    const r4 = await dailySalesReport(ctx.db, { send: mk(c4, t4) })
    expect(r4.pushed).toBe(true)
    expect(r4.day).toBe(yest) // 默认汇总昨日
    expect(c4[0].header.title.content).toContain(`销售日报 ${yest}`)
    // 今天已成功播报昨日后，同日重跑幂等跳过
    ctx.db.prepare(
      `INSERT INTO scheduler_runs (task, origin, started_at, duration_ms, ok, summary, created_at)
       VALUES ('salesReport', 'cron', ?, 1, 1, ?, ?)`
    ).run(Date.now(), JSON.stringify({ pushed: true, day: yest }), Date.now())
    const c5 = []; const t5 = []
    const r5 = await dailySalesReport(ctx.db, { send: mk(c5, t5) })
    expect(r5.pushed).toBe(false)
    expect(c5.length).toBe(0)
  })
})

describe('S79-7 配置：默认值即生产值、可改、开关默认关', () => {
  it('S79-7: sales 默认值（chatId/baseToken/tableId）与 scheduler 键；可改；非法值 400', () => {
    const def = getSetting(ctx.db, 'sales')
    expect(def.chatId).toMatch(/^oc_/)
    expect(def.baseToken).toMatch(/^\w+$/)
    expect(def.tableId).toMatch(/^tbl/)

    setSetting(ctx.db, 'sales', { chatId: 'oc_new_group' })
    expect(getSetting(ctx.db, 'sales').chatId).toBe('oc_new_group')
    expect(getSetting(ctx.db, 'sales').baseToken).toBe(def.baseToken) // deepMerge：未提交键保留

    expect(() => setSetting(ctx.db, 'sales', { chatId: ' ' })).toThrow(/非空/)

    const sched = getSetting(ctx.db, 'scheduler')
    expect(sched.salesEnabled).toBe(false)
    expect(sched.salesReportEnabled).toBe(false)
    expect(sched.salesCron).toBe('*/30 * * * *')
    expect(sched.salesReportCron).toBe('0 9 * * *') // v0.99.6（K88）：默认次日早 09:00 汇总昨日
    expect(dueTasks(sched, { salesExtraction: 0 }, Date.now())).not.toContain('salesExtraction')

    setSetting(ctx.db, 'scheduler', { salesEnabled: true, salesCron: '* * * * *' })
    expect(dueTasks(getSetting(ctx.db, 'scheduler'), { salesExtraction: 0 }, Date.now())).toContain('salesExtraction')
    expect(() => setSetting(ctx.db, 'scheduler', { salesCron: 'not-a-cron' })).toThrow()
  })
  it('S79-7: looksLikeReport 强信号词驱动兜底；裸「成交」不触发', () => {
    expect(looksLikeReport('出单了 客户王总')).toBe(true)
    expect(looksLikeReport('【销售成交报单】')).toBe(true)
    expect(looksLikeReport('这个月冲30万成交目标！')).toBe(false)
    expect(looksLikeReport('早上好')).toBe(false)
  })
})

describe('S79-8 分销入账口径：女商入账销售额入 amount、原成交金额入备注（v0.99.5，K79 修订）', () => {
  it('S79-8: 模板同时填成交金额与女商入账销售额——以入账额入账、原总额拼备注；不强依赖分销标记', () => {
    const withNote = `【销售成交报单】
成交日期：2026年12月02日
成交金额：¥10,000
女商入账销售额：¥3,000
成交产品：合作机构私董课
成交小助手：漫漫
客户昵称/标识：李总
订单号：DIST001
备注：合作机构分销`
    const r1 = parseReport(withNote)
    expect(r1.matched).toBe(true)
    expect(r1.missing).toEqual([])
    expect(r1.fields.amount).toBe(3000)
    expect(r1.fields.note).toBe('合作机构分销；成交总金额 ¥10,000')

    // 原备注为空或模板占位符：不带前导分号
    const noNote = withNote.replace('备注：合作机构分销', '备注：____')
    const r2 = parseReport(noNote)
    expect(r2.fields.amount).toBe(3000)
    expect(r2.fields.note).toBe('成交总金额 ¥10,000')
  })

  it('S79-8: 字段别名容错 / 仅填入账额可独立入账 / 模板留空或占位符回退成交金额', () => {
    for (const alias of ['女商入账销售额', '女商入账金额', '女商入账额', '入账销售额', '入账金额', '女商入账']) {
      const txt = `成交日期：2026-12-02\n成交金额：1万\n${alias}：0.3万`
      const r = parseReport(txt)
      expect(r.matched).toBe(true)
      expect(r.missing).toEqual([])
      expect(r.fields.amount).toBe(3000)
      expect(r.fields.note).toBe('成交总金额 ¥10,000')
    }

    // 仅填女商入账销售额（未填成交金额）：直接入账且不往备注写总金额
    const netOnly = `成交日期：2026-12-02\n女商入账销售额：2500元\n客户昵称：周姐`
    const rNet = parseReport(netOnly)
    expect(rNet.matched).toBe(true)
    expect(rNet.missing).toEqual([])
    expect(rNet.fields.amount).toBe(2500)
    expect(rNet.fields.note).toBe('')

    // 统一模板自营单：女商入账销售额留空或占位符 → 回退使用成交金额
    for (const blank of ['', '   ', '无', '-', '——', '____']) {
      const selfDeal = `成交日期：2026-12-02\n成交金额：¥3,650\n女商入账销售额：${blank}\n备注：自营`
      const rSelf = parseReport(selfDeal)
      expect(rSelf.missing).toEqual([])
      expect(rSelf.fields.amount).toBe(3650)
      expect(rSelf.fields.note).toBe('自营')
    }

    expect(looksLikeReport('客户张总买了合作课，女商入账 3000')).toBe(true)
  })

  it('S79-8: 「女商销售金额」等字段名容错（v0.99.9，K79 修订补充）——线上原文按 ¥1,500 入账、总额进备注；裸「销售金额」不当作入账额', () => {
    // 线上实证（2026-12-03 23:50 报单）：入账额写在「女商销售金额」，此前不在别名表 → 整行被静默忽略、按 ¥2,999 入账
    const live = `【销售成交报单】
成交日期：2026年12 月 3日
成交金额：2999
女商销售金额：1500
成交产品：吕白一对一咨询
成交小助手：六六
客户昵称/标识：柯柯Cakey
订单号：859752161992931
付款平台：微店
付款账号或交易号：
成交凭证：
是否属于自营产品：否
是否涉及分销：否
备注：`
    const r = parseReport(live)
    expect(r.matched).toBe(true)
    expect(r.missing).toEqual([])
    expect(r.fields.amount).toBe(1500)
    expect(r.fields.note).toBe('成交总金额 ¥2,999')

    for (const alias of ['女商销售金额', '女商销售额', '女商入账销售金额', '女商金额', '女商实际入账金额', '女商实收金额']) {
      const x = parseReport(`成交日期：2026-12-03\n成交金额：2999\n${alias}：1500\n备注：`)
      expect(x.fields.amount).toBe(1500)
      expect(x.fields.note).toBe('成交总金额 ¥2,999')
    }

    // 裸「销售金额」与「成交金额」同义：不当作入账额（防自营单被改小）——照常按成交金额入账、不写总额备注
    const plain = parseReport('成交日期：2026-12-03\n成交金额：2999\n销售金额：1500')
    expect(plain.matched).toBe(true)
    expect(plain.fields.amount).toBe(2999)
    expect(plain.fields.note).toBe('')
  })

  it('S79-8: 端到端管线（模板+LLM 兜底）→ 入库/汇总/目标进度/多维表格同步全按入账额口径', async () => {
    ctx.db.prepare('DELETE FROM sales_records').run()
    ctx.db.prepare('DELETE FROM sales_messages').run()
    setSetting(ctx.db, 'sales', { chatId: 'oc_s79_8', baseToken: 'base_s79_8', tableId: 'tbl_s79_8', targetTableId: '' })

    const tplReport = `【销售成交报单】
成交日期：2026年12月02日
成交金额：¥10,000
女商入账销售额：¥3,000
成交产品：合作机构课
客户昵称/标识：分销客A
订单号：S798DIST01
是否涉及分销：是
备注：联合课程`
    const { llm } = scriptedLlm(JSON.stringify({
      isReport: true, confidence: 0.92,
      fields: {
        dealDate: '2026-12-02', amount: '2万', netAmount: '5000元',
        orderNo: 'S798DIST02', product: '合作机构课', assistant: '漫漫',
        customerNick: '分销客B', distribution: '是', note: '口语补报',
      },
    }))
    const items = [
      msg('om_s798_1', tplReport, 20001),
      msg('om_s798_2', '合作课客户分销客B 总价2万 女商入账5000 订单号S798DIST02', 20002),
    ]
    const bitablePayloads = []
    const s = stubFetch([
      TOKEN_OK,
      ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })],
      ['/bitable/v1/apps/', (u, opts) => {
        bitablePayloads.push(JSON.parse(opts.body))
        return { code: 0, data: { records: [{ id: 'recD1' }, { id: 'recD2' }] } }
      }],
    ])
    try {
      const r = await runSalesExtraction(ctx.db, { llm, send: () => {} })
      expect(r.recorded).toBe(2)
      expect(r.llmUsed).toBe(1)
      expect(r.synced).toBe(2)

      const rows = listSalesRecords(ctx.db, { fromDay: '2026-12-02', toDay: '2026-12-02' })
      const rec1 = rows.find((x) => x.orderNo === 'S798DIST01')
      const rec2 = rows.find((x) => x.orderNo === 'S798DIST02')
      expect(rec1.amount).toBe(3000)
      expect(rec1.note).toBe('联合课程；成交总金额 ¥10,000')
      expect(rec2.amount).toBe(5000)
      expect(rec2.note).toBe('口语补报；成交总金额 ¥20,000')

      // 日/月汇总与 S83 目标进度自动按入账额统计（3000 + 5000 = 8000，非 30000）
      const summary = salesSummary(ctx.db, { day: '2026-12-02' })
      expect(summary.today).toEqual({ count: 2, amount: 8000 })
      expect(summary.month).toEqual({ count: 2, amount: 8000 })
      const tp = targetProgress(ctx.db, { day: '2026-12-02', target: { start: '2026-12-01', end: '2026-12-31', amount: 100000 } })
      expect(tp.doneAmount).toBe(8000)
      expect(tp.rate).toBeCloseTo(0.08)

      // 多维表格同步的「金额」为入账额、「备注」带原成交总金额
      const syncedFields = bitablePayloads[0].records.map((x) => x.fields)
      expect(syncedFields.find((f) => f.订单编号 === 'S798DIST01')).toMatchObject({ 金额: 3000, 备注: '联合课程；成交总金额 ¥10,000' })
      expect(syncedFields.find((f) => f.订单编号 === 'S798DIST02')).toMatchObject({ 金额: 5000, 备注: '口语补报；成交总金额 ¥20,000' })
    } finally { s.restore() }
  })
})

describe('S79-9 示范模板过滤与未来日期拦截（v0.99.6，K88）', () => {
  it('S79-9: 空白示范模板（仅含示例日期/显式模板声明）静默判噪音，不进 pending、不报错、不挂黄牌', async () => {
    ctx.db.prepare('DELETE FROM sales_records').run()
    ctx.db.prepare('DELETE FROM sales_messages').run()
    setSetting(ctx.db, 'sales', { chatId: 'oc_s79_9', baseToken: 'base_s79_9', tableId: 'tbl_s79_9', targetTableId: '' })

    // 线上实证（2026-12-02 16:39 小胖示范模板）：除示例日期外其余业务字段全空
    const blankTpl = `【销售成交报单】
成交日期：2026年12 月 1 日 
成交金额：
女商入账销售额：
成交产品：
成交小助手：
客户昵称/标识：
订单号：
付款平台：
付款账号或交易号：
成交凭证：
是否属于自营产品：
是否涉及分销：
备注：`
    const demoTpl = `大家以后按这个报单模板填：
【销售成交报单】
成交日期：2026-12-02
成交金额：
成交产品：示例产品`
    expect(parseReport(blankTpl).isTemplate).toBe(true)
    expect(parseReport(demoTpl).isTemplate).toBe(true)

    const items = [
      msg('om_s799_blank', blankTpl, 30001),
      msg('om_s799_demo', demoTpl, 30002),
    ]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t), today: '2026-12-03' })
      expect(r.pending).toBe(0)
      expect(r.recorded).toBe(0)
      expect(r.noise).toBe(2)
      expect(sent).toEqual([]) // 零报错零打扰
      expect(listSalesRecords(ctx.db, {})).toHaveLength(0)
      const statuses = ctx.db.prepare('SELECT status FROM sales_messages').all().map((x) => x.status)
      expect(statuses).toEqual(['noise', 'noise'])
    } finally { s.restore() }
  })

  it('S79-9: 未来手误日期（确定性与 LLM 兜底两路）——拦截不落账、群提醒核对修改，绝不静默猜改日期', async () => {
    ctx.db.prepare('DELETE FROM sales_records').run()
    ctx.db.prepare('DELETE FROM sales_messages').run()
    setSetting(ctx.db, 'sales', { chatId: 'oc_s79_9b', baseToken: 'base_s79_9b', tableId: 'tbl_s79_9b', targetTableId: '' })

    const todayStr = '2026-12-03'
    // 线上实证（2026-12-02 23:05 小胖手误写 2026年12 月 12日）
    const futureDeal = `【销售成交报单】
成交日期：2026年12 月 12日 
成交金额：900
女商入账销售额：900
成交产品：amier产品分成
成交小助手：圆圆
客户昵称/标识：amier
订单号：
付款平台：转蔫蔫支付宝`

    const { llm } = scriptedLlm(JSON.stringify({
      isReport: true, confidence: 0.95,
      fields: { dealDate: '2026-12-20', amount: '1299', product: '商业下午茶旁听', customerNick: '未来客' },
    }))
    const items = [
      msg('om_s799_fut1', futureDeal, 30101),
      msg('om_s799_fut2', '出单了！客户未来客 1299 成交日期12月20日', 30102),
    ]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(ctx.db, { llm, send: (t) => sent.push(t), today: todayStr })
      expect(r.recorded).toBe(0)
      expect(r.pending).toBe(2)
      expect(listSalesRecords(ctx.db, {})).toHaveLength(0) // 不落库不猜改
      expect(sent.some((t) => t.includes('2026-12-12') && t.includes('未来日期'))).toBe(true)
      expect(sent.some((t) => t.includes('2026-12-20') && t.includes('未来日期'))).toBe(true)

      // 修正日期补发后正常入库
      items.length = 0
      items.push(msg('om_s799_fix1', futureDeal.replace('2026年12 月 12日', '2026年12月2日'), 30103))
      const r2 = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t), today: todayStr })
      expect(r2.recorded).toBe(1)
      const rows = listSalesRecords(ctx.db, {})
      expect(rows).toHaveLength(1)
      expect(rows[0].dealDay).toBe('2026-12-02')
      expect(rows[0].amount).toBe(900)
    } finally { s.restore() }
  })
})
