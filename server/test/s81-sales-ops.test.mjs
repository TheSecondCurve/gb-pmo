// S81（v0.95，K81）— 运营动作域：三类分流 / 日终修订覆盖与成交不重复入库红线 /
// 线索去重与归属（接受信息不全）/ 名册学习与代报提醒 / 汇总对账 / 表格 upsert 同步。
// fetch 注桩走真实请求构造路径（S78/S79 同款）；不 mock 数据库。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setupApp } from './helpers.mjs'
import { scriptedLlm } from './bot-kit.mjs'
import { setSetting } from '../engine/settings.js'
import { parseLeadsMessage, parseLeadLine, parseCount, looksLikeLeadsMessage, parseOpsReports } from '../engine/opsParser.js'
import { insertLeadIfAbsent, opsSummary, syncAssistantsFromMembers, learnAssistantBinding, resolveAssistantByOpenId, listOpsPending, upsertOpsReport } from '../engine/ops.js'
import { insertSalesRecord } from '../engine/sales.js'
import { runSalesExtraction } from '../brain/salesExtract.js'
import { buildSalesDailyCard, } from '../brain/bot/cards.js'
import { buildSalesReportText } from '../brain/salesReport.js'
import { toOpsFields, toLeadFields, syncOpsToBitable } from '../brain/opsSync.js'

function stubFetch(routes) {
  const real = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    for (const [frag, responder] of routes) {
      if (u.includes(frag)) {
        const r = typeof responder === 'function' ? responder(u, opts) : responder
        if (r instanceof Response) return r
        return new Response(JSON.stringify(r ?? {}), { status: 200 })
      }
    }
    throw new Error('unexpected fetch: ' + u)
  }
  return { restore: () => { globalThis.fetch = real } }
}
const TOKEN_OK = ['/auth/v3/tenant_access_token', { code: 0, tenant_access_token: 't-s81' }]
const msg = (id, text, sec, sender = 'ou_seller_1') => ({
  message_id: id, msg_type: 'text', create_time: String(sec), sender: { id: sender },
  body: { content: JSON.stringify({ text }) },
})

const REPORT = `【助手号运营数据每日汇报】
日期：2026年11月19日
运营账号：漫漫（气球）
当日销售总金额：¥3,500
销售产品：365连麦
新增好友：5人
被动触达用户：18
主动触达用户：32次
用户线索（微信名、微信号、意向产品、来源渠道）：
1. 王姐，wangjie_88，商业下午茶，来自小红书
朋友圈数量：3条
被点赞评论互动：12
主动点赞评论互动：41次`

const DEAL = `【销售成交报单】
成交日期：2026年11月19日
成交金额：¥2,000
成交产品：365连麦
成交小助手：漫漫
客户昵称/标识：王姐
订单号：S81DEAL0001`

const SCATTER_LEAD = `【用户线索】
微信名：张三
微信号：zs123456
意向产品：365连麦
来源渠道：朋友介绍`

let ctx
beforeAll(async () => {
  ctx = await setupApp()
  setSetting(ctx.db, 'im.feishu', { appId: 'cli_s81', appSecret: 'sec_s81' })
})
afterAll(() => ctx?.db.close())

describe('S81-1/S81-2/S81-3 三类分流与日终红线（抽取管线集成）', () => {
  it('S81-1/S81-2/S81-3: 同轮四类消息正确路由；日报金额不进 sales_records；线索去重合流；轮末合并回执', async () => {
    syncAssistantsFromMembers(ctx.db, [{ openId: 'ou_seller_1', name: '漫漫' }])
    const items = [
      msg('om_o1', REPORT, 50001),          // 日终汇总（含线索区块：王姐）
      msg('om_d1', DEAL, 50002),            // 成交报单（漫漫 ¥2000 —— 对账将差 ¥1500）
      msg('om_l1', SCATTER_LEAD, 50003),    // 零散线索（张三）
      msg('om_l2', `【用户线索】
微信名：王姐
微信号：wangjie_88
意向产品：商业下午茶`, 50004), // 与日报区块重复（同微信号）→ 判重
      msg('om_n1', '今天大家都辛苦啦～', 50005), // 噪音
    ]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r.recorded).toBe(1)
      expect(r.opsReports).toBe(1)
      expect(r.leads).toBe(2) // 日报区块王姐 + 零散张三（om_l2 重复不计）
      expect(r.noise).toBe(1)
      // 轮末合并回执一条
      expect(sent.filter((t) => t.includes('恭喜'))).toHaveLength(1)
      expect(sent[0]).toContain('1 条成交')
      expect(sent[0]).toContain('1 份运营日报')
      expect(sent[0]).toContain('2 条新线索')
      // 红线：日报金额 ¥3500 不进 sales_records（只有一笔 ¥2000 报单）
      const amounts = ctx.db.prepare('SELECT amount FROM sales_records').all().map((x) => x.amount)
      expect(amounts).toEqual([2000])
      // 重复线索判重：om_l2 台账 duplicate
      const l2 = ctx.db.prepare("SELECT status FROM sales_messages WHERE message_id = 'om_l2'").get()
      expect(l2.status).toBe('duplicate')
      // 日报台账 ops_report
      const o1 = ctx.db.prepare("SELECT status, detail FROM sales_messages WHERE message_id = 'om_o1'").get()
      expect(o1.status).toBe('ops_report')
      expect(o1.detail).toContain('r1')
      // v0.95.2（K81 修订）：归属=发言人名册名——om_o1/om_d1 由 ou_seller_1（名册「漫漫」）发，
      // 即使 om_d1 文本写「成交小助手：漫漫」、换人 ou_other 发的修订也归发言人名下
      const d1 = ctx.db.prepare("SELECT assistant FROM sales_records WHERE message_id = 'om_d1'").get()
      expect(d1.assistant).toBe('漫漫')
    } finally { s.restore() }
  })

  it('S81-2: 修订覆盖——重发更新 revision、同发言人静默；换 open_id 提醒后仍覆盖；金额口径更新', async () => {
    const items = [msg('om_o2', REPORT.replace('¥3,500', '¥3,600'), 51001)] // 同发言人修正金额
    let s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r.opsRevised).toBe(1)
      expect(r.opsReports).toBe(0)
      const row = ctx.db.prepare("SELECT revision, reported_amount FROM ops_reports WHERE account = '漫漫' AND day = '2026-11-19'").get()
      expect(row.revision).toBe(2)
      expect(row.reported_amount).toBe(3600)
      expect(sent.some((t) => t.includes('与以往发言人不同'))).toBe(false) // 同发言人：静默覆盖
    } finally { s.restore() }

    // v0.95.2：换人代报——不再提醒（代发是常态）；ou_other 名册未配置 → 日报归文本账号名回退，
    // 修订覆盖同一 (account, day) 行（缓慢归位：配置名册后归发言人）
    items.length = 0
    items.push(msg('om_o3', REPORT.replace('¥3,500', '¥3,700'), 51002, 'ou_other'))
    s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r.opsRevised).toBe(1)
      expect(sent.some((t) => t.includes('与以往发言人不同'))).toBe(false) // 提醒已删（K81 修订）
      const row = ctx.db.prepare("SELECT revision, reported_amount FROM ops_reports WHERE account = '漫漫' AND day = '2026-11-19'").get()
      expect(row.revision).toBe(3)
      expect(row.reported_amount).toBe(3700) // 仍覆盖
    } finally { s.restore() }
  })

  it('S81-2: 日报缺日期按消息发送时间默认北京日入库（v0.99.11 K90 修订）；缺运营账号 → 正常入库归发言人名册名', async () => {
    // 缺日期 → K90 修订：以消息发送时间 ts 为锚默认北京当天落库，不再仅因缺日期 pending
    const sec1 = Math.floor(Date.parse('2026-11-21T23:30:00+08:00') / 1000)
    const items = [msg('om_o4', REPORT.split('\n').filter((l) => !l.startsWith('日期')).join('\n'), sec1)]
    let s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r.pending).toBe(0)
      const rowDef = ctx.db.prepare("SELECT account, day FROM ops_reports WHERE day = '2026-11-21' AND account = '漫漫'").get()
      expect(rowDef).toEqual({ account: '漫漫', day: '2026-11-21' })
    } finally { s.restore() }
    // 缺运营账号 → 不再 pending：归属=发言人名册名（ou_seller_1=漫漫），日期改 11-20 隔离主链
    items.length = 0
    items.push(msg('om_o5', REPORT.split('\n').filter((l) => !l.startsWith('运营账号')).join('\n').replace('2026年11月19日', '2026年11月20日'), sec1 + 10))
    s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    try {
      const r = await runSalesExtraction(ctx.db, { send: (t) => sent.push(t) })
      expect(r.pending).toBe(0)
      expect(r.opsReports).toBe(1)
      const row = ctx.db.prepare("SELECT account FROM ops_reports WHERE day = '2026-11-20'").get()
      expect(row.account).toBe('漫漫') // 文本无账号字段——归发言人名册名
    } finally { s.restore() }
  })
})

describe('S81-3 线索解析与去重（纯函数 + 数据层）', () => {
  it('S81-3: 信息不全可接受——空行/无字段词/单字段都能解析或安全跳过', () => {
    expect(parseCount('5人')).toBe(5)
    expect(parseCount('abc')).toBeNull()
    expect(parseLeadLine('王姐，wangjie_88，商业下午茶，来自小红书').wechatId).toBe('wangjie_88')
    expect(parseLeadLine('只有名字')).toEqual(expect.objectContaining({ wechatName: '只有名字' }))
    expect(parseLeadLine('')).toBeNull()
    const leads = parseLeadsMessage(SCATTER_LEAD)
    expect(leads).toHaveLength(1)
    expect(leads[0]).toMatchObject({ wechatName: '张三', wechatId: 'zs123456', intentProduct: '365连麦', sourceChannel: '朋友介绍' })
    expect(looksLikeLeadsMessage('线索一个：李四，lisi_abc，想要私董，来自抖音')).toBe(true)
    expect(looksLikeLeadsMessage('加油冲业绩！')).toBe(false)
  })
  it('S81-3: (账号,微信号) 去重；无微信号按 (账号,日,微信名) 组合去重', () => {
    const db = ctx.db
    const a = insertLeadIfAbsent(db, { wechatName: 'A', wechatId: 'wx_a', intentProduct: 'x' }, { messageId: 'm1', day: '2026-11-19', account: '漫漫' })
    expect(a).toBeTruthy()
    expect(insertLeadIfAbsent(db, { wechatName: 'A', wechatId: 'wx_a' }, { messageId: 'm2', day: '2026-11-19', account: '漫漫' })).toBeNull() // 微信号撞
    expect(insertLeadIfAbsent(db, { wechatName: 'B', wechatId: '' }, { messageId: 'm3', day: '2026-11-19', account: '漫漫' })).toBeTruthy()
    expect(insertLeadIfAbsent(db, { wechatName: 'B', wechatId: '' }, { messageId: 'm4', day: '2026-11-19', account: '漫漫' })).toBeNull() // 组合撞
    expect(insertLeadIfAbsent(db, { wechatName: 'B', wechatId: '' }, { messageId: 'm5', day: '2026-11-20', account: '漫漫' })).toBeTruthy() // 跨日不撞
  })
  it('S81-4: 名册——群成员灌表（名册名=群昵称）、改名生效、反查、共现学习 mismatch', () => {
    const db = ctx.db
    const before = db.prepare('SELECT COUNT(*) AS n FROM sales_assistants').get().n
    const added = syncAssistantsFromMembers(db, [{ openId: 'ou_zhang', name: '张三丰' }, { openId: 'ou_seller_1', name: '漫漫' }])
    expect(added).toBe(1) // ou_seller_1 已在册跳过
    expect(db.prepare('SELECT COUNT(*) AS n FROM sales_assistants').get().n).toBe(before + 1)
    const zhang = db.prepare("SELECT * FROM sales_assistants WHERE open_id = 'ou_zhang'").get()
    expect(zhang.assistant_name).toBe('张三丰') // 名册名初值=群昵称
    db.prepare('UPDATE sales_assistants SET assistant_name = ?, status = ?, bound_at = ? WHERE id = ?').run('小闪', 'confirmed', Date.now(), zhang.id)
    expect(resolveAssistantByOpenId(db, 'ou_zhang')).toBe('小闪')
    // 共现学习：confirmed 的「小闪」名下 ou_zhang；ou_li 用「小闪」名发 → mismatch
    // v0.95.2（K81 修订）：共现学习退出归属链路（名册=用户配置唯一真相）——学习函数保留但管线不再调用
    expect(learnAssistantBinding(db, { assistantName: '小闪', openId: 'ou_li' })).toBe('mismatch')
    expect(learnAssistantBinding(db, { assistantName: '新助手甲', openId: 'ou_new1' })).toBe('learned')
    expect(db.prepare("SELECT COUNT(*) AS n FROM sales_assistants WHERE open_id = 'ou_new1'").get().n).toBe(1)
  })
})

describe('S81-5 汇总与对账 + 播报三节', () => {
  it('S81-5: opsSummary 行/合计/对账差；卡片与降级文本三节渲染', () => {
    const db = ctx.db
    // 已有数据：漫漫 2026-11-19 报单 ¥2000、日报 r3 ¥3700（前序 it 落）；补一笔无日报账号的报单
    db.prepare(`INSERT INTO sales_records (message_id, order_no, deal_day, deal_ts, amount, product, assistant, customer_nick, source, created_at)
      VALUES ('om_extra', 'X1', '2026-11-19', 0, 500, '365连麦', '光光', 'x', 'bot', ?)`).run(Date.now())
    const o = opsSummary(db, { day: '2026-11-19' })
    const mm = o.rows.find((r) => r.account === '漫漫')
    expect(mm).toBeTruthy()
    expect(mm.reportedAmount).toBe(3700)
    expect(mm.actualAmount).toBe(2000)
    expect(mm.diff).toBe(1700) // 3700 - 2000
    const gg = o.rows.find((r) => r.account === '光光') // 无日报但有报单 → extra 行
    expect(gg.reportedAmount).toBeNull()
    expect(gg.actualAmount).toBe(500)
    expect(o.totals.actualAmount).toBe(2500)

    const sales = { day: '2026-11-19', today: { count: 2, amount: 2500 }, month: { count: 2, amount: 2500 }, byProduct: [{ product: '365连麦', n: 2, amount: 2500 }], byAssistant: [], pendingToday: 0 }
    const card = buildSalesDailyCard({ day: '2026-11-19', sales, ops: o })
    const flat = JSON.stringify(card)
    expect(card.header.title.content).toContain('销售日报 2026-11-19')
    expect(flat).toContain('当日运营动作')
    expect(flat).toContain('漫漫')
    expect(flat).toContain('对账')
    expect(flat).toContain('1,700')
    const text = buildSalesReportText({ day: '2026-11-19', sales, ops: o })
    expect(text).toContain('当日运营动作')
    expect(text).toContain('漫漫：好友5 触达32/18 朋友圈3 线索')
    expect(text).toContain('差 ¥1,700')
  })

  it('S81-5: 对账按人（v0.99.9，K81 修订）——匹配集内日报/实收按人汇总、重名归先出现的人、无主账号仍按账号、未传 persons 形态不变', () => {
    const db = ctx.db
    const DAY = '2026-12-03'
    // 独立日期造数（不碰 11-19 的既有用例）：运营日报显式填的运营账号保留小号名（K88），报单按发言人名册名记（K81 修订）
    const opsRow = (account, reported, k) => upsertOpsReport(db, { account, day: DAY, reportedAmount: reported }, { messageId: `om_recon_${k}`, speakerId: 'ou_seller_1' })
    opsRow('六六', 1500, 'a'); opsRow('漫漫', 365, 'b'); opsRow('大发', 365, 'c'); opsRow('光光', 0, 'd'); opsRow('斯斯', 800, 'e'); opsRow('小光', 500, 'f')
    const deal = (k, amount, assistant) => insertSalesRecord(db, { messageId: `om_recond_${k}`, orderNo: `RECON${k}`, dealDay: DAY, dealTs: 0, amount, product: '365连麦', assistant, customerNick: 'c' })
    deal('1', 1500, '小胖'); deal('2', 365, '气球'); deal('3', 365, '登登')
    try {
      const persons = [
        { name: '小胖', names: ['小胖', '六六', '圆圆'] },
        { name: '气球', names: ['气球', '漫漫', '糖糖'] },
        { name: '登登', names: ['登登', '小闪', '大发'] },
        { name: '光光', names: ['光光'] },
        { name: '慢持', names: ['慢持', '小光'] },
      ]
      const o = opsSummary(db, { day: DAY, persons })
      const by = (label) => o.recon.find((r) => r.label === label)
      // 日报在账号名下、报单在人名下 → 按人闭环，不再报假差异
      expect(by('小胖')).toMatchObject({ kind: 'person', reportedAmount: 1500, actualAmount: 1500, diff: 0 })
      expect(by('气球')).toMatchObject({ kind: 'person', reportedAmount: 365, actualAmount: 365, diff: 0 })
      expect(by('登登')).toMatchObject({ kind: 'person', reportedAmount: 365, actualAmount: 365, diff: 0 })
      expect(by('光光')).toMatchObject({ kind: 'person', reportedAmount: 0, actualAmount: 0, diff: 0 })
      expect(by('慢持')).toMatchObject({ kind: 'person', reportedAmount: 500, actualAmount: 0, diff: 500 }) // 真缺口照常算出差
      expect(by('斯斯')).toMatchObject({ kind: 'account', reportedAmount: 800, actualAmount: 0, diff: 800 }) // 无主账号：仍按账号
      expect(o.recon.map((r) => r.label)).toEqual(['小胖', '气球', '登登', '光光', '慢持', '斯斯'])
      // 按账号的 rows 形态不变
      expect(o.rows.find((r) => r.account === '漫漫')).toMatchObject({ reportedAmount: 365, actualAmount: 0, diff: 365 })

      // 重名归先出现的人：甲、乙都列了「漫漫」→ 只进甲，乙只剩大发
      const dup = opsSummary(db, { day: DAY, persons: [{ name: '甲', names: ['漫漫'] }, { name: '乙', names: ['漫漫', '大发'] }] })
      expect(dup.recon.find((r) => r.label === '甲')).toMatchObject({ reportedAmount: 365, actualAmount: 0, diff: 365 })
      expect(dup.recon.find((r) => r.label === '乙')).toMatchObject({ reportedAmount: 365, actualAmount: 0, diff: 365 })
      expect(dup.recon.find((r) => r.label === '六六')).toMatchObject({ kind: 'account', reportedAmount: 1500, diff: 1500 }) // 无人认领 → 回到按账号

      // 卡片与降级文本：标题注明「按人」，只列差值非零的行
      const sales = { day: DAY, today: { count: 3, amount: 2365 }, month: { count: 3, amount: 2365 }, byProduct: [], byAssistant: [], pendingToday: 0 }
      const flat = JSON.stringify(buildSalesDailyCard({ day: DAY, sales, ops: o }))
      expect(flat).toContain('**对账**（日报口径 − 报单实收，按人）')
      expect(flat).toContain('⚠️ 慢持：日报 ¥500 / 实收 ¥0，差 ¥500')
      expect(flat).toContain('⚠️ 斯斯：日报 ¥800 / 实收 ¥0，差 ¥800')
      expect(flat).not.toContain('漫漫：日报')
      expect(flat).not.toContain('小胖：日报')
      const text = buildSalesReportText({ day: DAY, sales, ops: o })
      expect(text).toContain('对账（日报口径 − 报单实收，按人）：')
      expect(text).toContain('慢持：日报 ¥500 / 实收 ¥0，差 ¥500')
      expect(text).not.toContain('漫漫：日报')

      // 未传 persons：无 recon 键，渲染回到按账号形态（与 v0.99.8 一致）
      const legacy = opsSummary(db, { day: DAY })
      expect(legacy.recon).toBeUndefined()
      const legacyCard = JSON.stringify(buildSalesDailyCard({ day: DAY, sales, ops: legacy }))
      expect(legacyCard).toContain('**对账**（日报口径 − 报单实收）')
      expect(legacyCard).toContain('漫漫：日报 ¥365 / 实收 ¥0，差 ¥365')
      const legacyText = buildSalesReportText({ day: DAY, sales, ops: legacy })
      expect(legacyText).toContain('对账（日报口径 − 报单实收）：')
      expect(legacyText).toContain('漫漫：日报 ¥365 / 实收 ¥0，差 ¥365')
    } finally {
      db.prepare('DELETE FROM ops_reports WHERE day = ?').run(DAY)
      db.prepare("DELETE FROM sales_records WHERE order_no LIKE 'RECON%'").run()
    }
  })
})

describe('S81-6 表格同步（upsert + insert-only）', () => {
  it('S81-6: 未配表静默跳过；日报 create→修订 PATCH；线索 insert-only；失败不阻塞', async () => {
    const db = ctx.db
    // 未配 opsTableId/leadsTableId（显式清空——默认值已是生产表 id）→ 跳过
    setSetting(db, 'sales', { opsTableId: '', leadsTableId: '' })
    const r0 = await syncOpsToBitable(db)
    expect(r0.skipped).toBe(true)

    setSetting(db, 'sales', { opsTableId: 'tblOPS', leadsTableId: 'tblLEAD' })
    const bodies = []
    const s = stubFetch([
      TOKEN_OK,
      ['/bitable/v1/apps/', (u, opts) => {
        bodies.push({ url: u, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null })
        if (opts.method === 'POST') return { code: 0, data: { records: [{ id: 'recOPS_' + bodies.length }, { id: 'recLEAD_' + bodies.length }] } }
        return { code: 0, data: { record: {} } }
      }],
    ])
    try {
      const r1 = await syncOpsToBitable(db)
      expect(r1.reports.created + r1.reports.updated).toBeGreaterThanOrEqual(1) // 漫漫日报（r3 未同步过 → create）
      expect(r1.leads.created).toBeGreaterThanOrEqual(1) // 线索批
      const create = bodies.find((b) => b.method === 'POST')
      expect(create.url).toContain('tblOPS')
      const f = create.body.records[0].fields
      expect(f.运营账号).toBe('漫漫') // 单选/文本字段字符串（1254062 口径）
      expect(f.对账差异).toBe(1700) // 同步时现算
      expect(typeof f.日期).toBe('number')
      expect(f.来源).toBe('群日报')

      // 修订：改金额 → synced_at < updated_at → PATCH 既有行
      // 修订时间戳须严格晚于 r1 落库的 synced_at、又严格早于 r2 的——自旋等时钟跳毫秒取「下一个时刻」，
      // 同毫秒 Date.now() 会让严格 < 判脏失效（偶发绿）；固定 +N 推到未来则 r3 「无脏行」必挂，都不可取
      const syncedAt = db.prepare("SELECT synced_at FROM ops_reports WHERE account = '漫漫' AND day = '2026-11-19'").get().synced_at
      let revisedAt = Date.now()
      while (revisedAt <= syncedAt) revisedAt = Date.now()
      db.prepare("UPDATE ops_reports SET reported_amount = 4000, updated_at = ? WHERE account = '漫漫' AND day = '2026-11-19'").run(revisedAt)
      bodies.length = 0
      const r2 = await syncOpsToBitable(db)
      expect(r2.reports.updated).toBeGreaterThanOrEqual(1)
      const patch = bodies.find((b) => b.method === 'PUT')
      expect(patch).toBeTruthy()
      expect(patch.url).toContain('/records/recOPS_')
      expect(patch.body.fields.日报口径销售额).toBe(4000)
      // 再跑：无脏行 → 零写入
      bodies.length = 0
      const r3 = await syncOpsToBitable(db)
      expect(r3.reports.created + r3.reports.updated).toBe(0)
      expect(listOpsPending(db, {}).length).toBe(0)
    } finally { s.restore() }
  })
  it('S81-6: toLeadFields 字段映射', () => {
    const f = toLeadFields({ day: '2026-11-19', account: '漫漫', wechatName: '王姐', wechatId: 'w88', intentProduct: '下午茶', sourceChannel: '小红书', leadSource: 'digest', rawText: '原文', messageId: 'om_x' })
    expect(f.线索来源).toBe('日终汇总')
    expect(f.微信名).toBe('王姐')
    expect(typeof f.记录日期).toBe('number')
    void toOpsFields
  })
})

describe('S81-7 运营日报宽容解析兜底与入库优先（v0.99.6，K88）', () => {
  it('S81-7: 行首序号 / 数字括号注记与约数 / HTML <p> 粘贴 / 一消息多账号拆分', () => {
    // 数字容错：括号注释 + 左右/约
    expect(parseCount('6（其中3个为实习生候选人）')).toBe(6)
    expect(parseCount('20左右')).toBe(20)
    expect(parseCount('15 左右')).toBe(15)
    expect(parseCount('约12人')).toBe(12)
    expect(parseCount('abc')).toBeNull()

    // 线上实证（2026-12-02 23:03 小胖一条消息发 4 个小号）
    const multi4 = `1. 日期：12.2
2. 运营账号：六六
3. 当日销售总金额：50000
4. 销售产品：创始私董
5. 新增好友：0
6. 被动触达用户：3
7. 主动触达用户：2
8. 用户线索（微信名、微信号、意向产品、来源渠道）：
9. 朋友圈数量：3
10. 被点赞评论互动：7
11. 主动点赞评论互动：3

1. 日期：12.2
2. 运营账号：圆圆
3. 当日销售总金额：900
4. 销售产品：创始私董amier产品分成
5. 新增好友：0
6. 被动触达用户：3
7. 主动触达用户：1
8. 用户线索（微信名、微信号、意向产品、来源渠道）：
9. 朋友圈数量：1
10. 被点赞评论互动：0
11. 主动点赞评论互动：2

1. 日期：12.2
2. 运营账号：乐乐
3. 当日销售总金额：0
4. 销售产品：
5. 新增好友：0
9. 朋友圈数量：1

1. 日期：12.2
2. 运营账号：洋洋
3. 当日销售总金额：0
5. 新增好友：0
9. 朋友圈数量：1

销售目标15万，已完成58656`
    const p4 = parseOpsReports(multi4, { today: '2026-12-03' })
    expect(p4.matched).toBe(true)
    expect(p4.isTemplate).toBe(false)
    expect(p4.reports).toHaveLength(4)
    expect(p4.reports.map((r) => [r.fields.account, r.fields.reportedAmount, r.fields.momentsCount])).toEqual([
      ['六六', 50000, 3],
      ['圆圆', 900, 1],
      ['乐乐', 0, 1],
      ['洋洋', 0, 1],
    ])

    // 线上实证（2026-12-01 23:37 带 <p> HTML 粘贴 + 线索区块）
    const htmlOps = '<p>1. 日期：12.1</p><p>2. 运营账号：圆圆</p><p>3. 当日销售总金额：0</p><p>8. 用户线索（微信名、微信号、意向产品、来源渠道）：</p><p>Better茜，WX1997624，深圳下午茶，也有好友渠道未知</p><p>9. 朋友圈数量：2</p>'
    const pHtml = parseOpsReports(htmlOps, { today: '2026-12-03' })
    expect(pHtml.matched).toBe(true)
    expect(pHtml.reports).toHaveLength(1)
    expect(pHtml.reports[0].fields).toMatchObject({ day: '2026-12-01', account: '圆圆', momentsCount: 2 })
    expect(pHtml.reports[0].leads).toHaveLength(1)
    expect(pHtml.reports[0].leads[0].wechatName).toBe('Better茜')
    // 微信号走 parseLeadLine 既有归一（剥 wx/vx 前缀作去重键）——既有口径，非本次改动范围
    expect(pHtml.reports[0].leads[0].wechatId).toBe('1997624')
  })

  it('S81-7: 端到端——登登 post 顶层结构 7 项新模板分两条不互盖 / 多账号全入库 / 示范模板忽略 / 未来日期拦截 / 口语 LLM 兜底', async () => {
    const db = ctx.db
    db.prepare('DELETE FROM ops_reports').run()
    db.prepare('DELETE FROM ops_leads').run()
    db.prepare('DELETE FROM sales_messages').run()
    db.prepare('DELETE FROM sales_records').run()
    setSetting(db, 'sales', { chatId: 'oc_s81_7', baseToken: 'base_s81_7', tableId: 'tbl_s81_7', opsTableId: '', leadsTableId: '', targetTableId: '' })
    syncAssistantsFromMembers(db, [
      { openId: 'ou_deng', name: '登登' },
      { openId: 'ou_pang', name: '小胖' },
      { openId: 'ou_qiu', name: '气球' },
    ])

    // 昨晚登登 23:19 / 23:20 真实飞书 post 顶层结构（新 7 项模板，分两条发小闪与大发）
    const postMsg = (id, lines, sec, sender) => ({
      message_id: id, msg_type: 'post', create_time: String(sec), sender: { id: sender },
      body: { content: JSON.stringify({ title: '', content: lines.map((l) => [{ tag: 'text', text: l }]) }) },
    })
    const dengTemplate = `从明天起，咱们的运营日报按照这个新的模板写，减少了一些项目

**【助手号运营数据每日汇报模板】**

1. 日期：
2. 运营账号：
3. 当日销售总金额：
4. 销售产品：
5. 新增好友：
6. 用户线索（微信名、微信号、意向产品、来源渠道）：
  a. 
  b. 
  c. 
7. 朋友圈数量：`

    const { llm } = scriptedLlm(JSON.stringify({
      isOpsReport: true,
      reports: [
        { day: '2026-12-02', account: '小光', reportedAmount: 0, newFriends: 3, momentsCount: 2, leads: [] },
      ],
    }))

    const items = [
      // 1. 登登示范模板 → 静默忽略，零报错零线索
      msg('om_817_tpl', dengTemplate, 60001, 'ou_deng'),
      // 2. 登登 7 项新模板 post（小闪 + 括号注记）
      postMsg('om_817_xs', [
        '1. 日期：12月2日',
        '2. 运营账号：小闪',
        '3. 当日销售总金额：0',
        '4. 销售产品：',
        '5. 新增好友：6（其中3个为实习生候选人）',
        '6. 用户线索（微信名、微信号、意向产品、来源渠道）：',
        '7. 朋友圈数量：3',
      ], 60002, 'ou_deng'),
      // 3. 登登 7 项新模板 post（大发）——同发言人，保留小号名，不得覆盖小闪
      postMsg('om_817_df', [
        '1. 日期：12月2日',
        '2. 运营账号：大发',
        '3. 当日销售总金额：0',
        '4. 销售产品：',
        '5. 新增好友：8',
        '6. 用户线索（微信名、微信号、意向产品、来源渠道）：',
        '7. 朋友圈数量：2',
      ], 60003, 'ou_deng'),
      // 4. 气球一条消息发 2 个号（漫漫 + 糖糖）
      msg('om_817_qiu', `1. 日期：12.2\n2. 运营账号：漫漫\n3. 当日销售总金额：0\n5. 新增好友：7\n9. 朋友圈数量：2\n\n1. 日期：12.2\n2. 运营账号：糖糖\n3. 当日销售总金额：0\n5. 新增好友：2\n9. 朋友圈数量：2`, 60004, 'ou_qiu'),
      // 5. 未来日期运营日报 → 拦截提醒不入库
      msg('om_817_fut', `1. 日期：12.12\n2. 运营账号：真实\n3. 当日销售总金额：0\n5. 新增好友：1\n7. 朋友圈数量：2`, 60005, 'ou_pang'),
      // 6. 非模板口语运营日报 → LLM 兜底入库
      msg('om_817_oral', '汇报一下12月2日运营数据：小光号今天新增好友3个，发了2条朋友圈，暂未出单', 60006, 'ou_pang'),
    ]
    const s = stubFetch([TOKEN_OK, ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })]])
    const sent = []
    try {
      const r = await runSalesExtraction(db, { llm, send: (t) => sent.push(t), today: '2026-12-03' })
      expect(r.opsReports).toBe(5) // 小闪 + 大发 + 漫漫 + 糖糖 + 口语小光
      expect(r.pending).toBe(1) // 未来日期 12.12 被拦
      expect(r.leads).toBe(0) // 示范模板里的 a./b./c. 不产假线索
      expect(sent.some((t) => t.includes('2026-12-12') && t.includes('未来日期'))).toBe(true)
      expect(sent.some((t) => t.includes('缺关键字段'))).toBe(false) // 示范模板不报缺日期

      const rows = db.prepare("SELECT account, new_friends, moments_count FROM ops_reports WHERE day = '2026-12-02' ORDER BY account").all()
      expect(rows).toEqual([
        { account: '大发', new_friends: 8, moments_count: 2 },
        { account: '小光', new_friends: 3, moments_count: 2 },
        { account: '小闪', new_friends: 6, moments_count: 3 },
        { account: '漫漫', new_friends: 7, moments_count: 2 },
        { account: '糖糖', new_friends: 2, moments_count: 2 },
      ])

      // 精简 7 项（触达/互动全空）时卡片自动精简为 4 列（不渲染触达/互动列）
      const o = opsSummary(db, { day: '2026-12-02' })
      const sales = { day: '2026-12-02', today: { count: 0, amount: 0 }, month: { count: 0, amount: 0 }, byProduct: [], byAssistant: [], pendingToday: 0 }
      const card = buildSalesDailyCard({ day: '2026-12-02', sales, ops: o })
      const flat = JSON.stringify(card)
      expect(flat).toContain('当日运营动作')
      expect(flat).toContain('小闪')
      expect(flat).toContain('大发')
      expect(flat).not.toContain('触达(主/被)')
      expect(flat).not.toContain('互动(主/被)')
    } finally { s.restore() }
  })
})
