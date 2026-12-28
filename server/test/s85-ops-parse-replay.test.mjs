// S85（v0.99.11，design.md K90）— 简版运营日报日期兼容、假线索止损与历史 pending 重放。
// 真实临时 SQLite 库（不 mock 数据库）；飞书接口走 stubFetch 或注入 send/sync:false 隔离外发；测试日期遵守 S19/K16 北京时区锚。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setupDb, setupApp } from './helpers.mjs'
import { issueToken } from '../engine/auth.js'
import { today, addDays } from '../db/time.js'
import { parseOpsReports, looksLikeOpsReport } from '../engine/opsParser.js'
import { normalizeAssistant, parseAmount } from '../engine/salesParser.js'
import { insertLeadIfAbsent } from '../engine/ops.js'
import { runSalesExtraction, replayPendingSalesMessages } from '../brain/salesExtract.js'
import { ACTIONS, BOT_ACTIONS } from '../agent/actions.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..', '..')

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
const TOKEN_OK = ['/auth/v3/tenant_access_token', { code: 0, tenant_access_token: 't-s85' }]
const secOf = (isoBj) => Math.floor(Date.parse(isoBj) / 1000)
const msOf = (isoBj) => Date.parse(isoBj)
const msg = (id, text, sec, sender = 'ou_s85_a') => ({
  message_id: id, msg_type: 'text', create_time: String(sec), sender: { id: sender },
  body: { content: JSON.stringify({ text }) },
})

let env
beforeEach(() => {
  env = setupDb()
})
afterEach(() => {
  env?.db.close()
})

describe('S85-1 裸日期识别与切段继承顶部日期', () => {
  it('S85-1: 首行裸日期（含 <p> 包裹 / 多种分隔符）识别为日期；多号合报继承顶部日期；显式「日期：」优先', () => {
    // 纯裸日期首行（不带「日期：」）
    const p1 = parseOpsReports('2026-12-25\n运营账号：光光\n当日销售总金额：365\n新增好友：5', { today: '2026-12-28' })
    expect(p1.matched).toBe(true)
    expect(p1.reports[0].fields.day).toBe('2026-12-25')
    expect(p1.reports[0].missing).toEqual([])

    // <p> 富文本包裹裸日期 + 一条消息三个号共用顶部日期 → 第 2、3 段继承日期、不丢号
    const text2 = '<p>2026-12-23</p><p>运营账号：小闪</p><p>当日销售总金额：0X</p><p>新增好友：3</p><p>用户线索：</p>' +
      '<p>运营账号：大发</p><p>当日销售总金额：0</p><p>新增好友：1</p>' +
      '<p>运营账号：小光</p><p>当日销售总金额：0</p><p>新增好友：2</p>'
    const p2 = parseOpsReports(text2, { today: '2026-12-28' })
    expect(p2.matched).toBe(true)
    expect(p2.reports).toHaveLength(3)
    expect(p2.reports.map((r) => [r.fields.account, r.fields.day])).toEqual([
      ['小闪', '2026-12-23'], ['大发', '2026-12-23'], ['小光', '2026-12-23'],
    ])
    expect(p2.reports.every((r) => r.missing.length === 0)).toBe(true)

    // 显式「日期：」标签优先于继承；且显式新日期标签确实开启新的一段（不被继承值误挡）
    const text3 = '2026-12-23\n运营账号：小闪\n新增好友：3\n日期：2026-12-22\n运营账号：大发\n新增好友：4'
    const p3 = parseOpsReports(text3, { today: '2026-12-28' })
    expect(p3.reports.map((r) => [r.fields.account, r.fields.day])).toEqual([
      ['小闪', '2026-12-23'], ['大发', '2026-12-22'],
    ])

    // 常见分隔日期格式
    for (const rawD of ['2026/12/25', '2026.12.25', '2026年12月25日']) {
      const p = parseOpsReports(`${rawD}\n运营账号：光光\n新增好友：2\n当日销售总金额：0`, { today: '2026-12-28' })
      expect(p.reports[0].fields.day).toBe('2026-12-25')
    }
  })
})

describe('S85-2 缺日期默认规则（以消息 ts 为锚，0–4 点归前一天）', () => {
  it('S85-2: 纯函数未传锚仍报 missing；管线层按消息 ts 默认（0–4 点前归前一天、4 点后归当天；ts 非法回退 todayStr）；LLM 兜底路同规则', async () => {
    const noDate = '运营账号：光光\n当日销售总金额：365\n新增好友：5'
    const pure = parseOpsReports(noDate, { today: '2026-12-28' })
    expect(pure.reports[0].fields.day).toBeNull()
    expect(pure.reports[0].missing).toContain('日期')

    // 正常时段（23:40 发送）→ 归当天
    let { db } = env
    setFeishuCfg(db)
    const run1 = await runWithMsgs(db, [
      msg('om_def_late', noDate, secOf('2026-12-25T23:40:00+08:00')),
    ])
    expect(run1.r.pending).toBe(0)
    expect(db.prepare("SELECT account, day FROM ops_reports WHERE account = '光光'").all()).toEqual([{ account: '光光', day: '2026-12-25' }])

    // 凌晨 2:15 发送 → 归前一天（12-25）
    env.db.close()
    env = setupDb()
    db = env.db
    setFeishuCfg(db)
    await runWithMsgs(db, [msg('om_def_early', noDate, secOf('2026-12-26T02:15:00+08:00'))])
    expect(db.prepare("SELECT account, day FROM ops_reports WHERE account = '光光'").all()).toEqual([{ account: '光光', day: '2026-12-25' }])

    // msg.ts 非正数 → 回退本轮 todayStr（today: '2026-12-27' 注入）
    env.db.close()
    env = setupDb()
    db = env.db
    setFeishuCfg(db)
    await runWithMsgs(db, [msg('om_def_zero', noDate, 0)], { today: '2026-12-27' })
    expect(db.prepare("SELECT account, day FROM ops_reports WHERE account = '光光'").all()).toEqual([{ account: '光光', day: '2026-12-27' }])

    // LLM 兜底路（口语日报未给 day）→ 同样默认日期落库
    env.db.close()
    env = setupDb()
    db = env.db
    setFeishuCfg(db)
    const llm = {
      complete: async () => JSON.stringify({ reports: [{ day: '', account: '气球', reportedAmount: '365', newFriends: '2' }] }),
    }
    const s = stubFetch([
      TOKEN_OK,
      ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items: [msg('om_def_llm', '每日汇报：今天大家辛苦啦，有个小助手出了点单但格式不规范', secOf('2026-12-25T22:00:00+08:00'))] } })],
      ['/open-apis/im/v1/messages', { code: 0, data: {} }],
    ])
    try {
      const r = await runSalesExtraction(db, { llm, send: async () => {}, today: '2026-12-28' })
      expect(r.llmUsed).toBeGreaterThanOrEqual(1)
      expect(db.prepare("SELECT day FROM ops_reports WHERE account = '气球'").get()?.day).toBe('2026-12-25')
    } finally { s.restore() }
  })
})

describe('S85-3 假线索停止词与双层拦截', () => {
  it('S85-3: 用户线索下接销售数据/今日成交/目标 不产假线索；停止词终止后重开用户线索可提取真线索；insertLeadIfAbsent 拦假名不杀真名', async () => {
    const simplified = `2026-12-21
运营账号：小闪
一、销售数据
今日成交：0
当日销售总金额：0
二、运营数据
新增好友：3
来源渠道
用户线索：
二、销售数据
今日成交：0
目标 5 万，已销售27009元`
    const p = parseOpsReports(simplified, { today: '2026-12-28' })
    expect(p.reports[0].leads).toEqual([])

    // 线上真实假线索形态（微信名/意向被乱切的三种原文）
    const p2 = parseOpsReports('运营账号：小闪\n新增好友：1\n用户线索：\n销售数据\n今日成交：0 单，合计¥0\n目标 5 万，已销售27009 元', { today: '2026-12-28' })
    expect(p2.reports[0].leads).toEqual([])

    // 停止词终止 inLeads 后，若后面再次出现「用户线索：」头，后面的真线索照常提取
    const withResume = '运营账号：小闪\n新增好友：1\n用户线索：\n销售数据\n目标 5 万\n用户线索：\n1、雪怡，Sher866，意向下午茶，播客'
    const p3 = parseOpsReports(withResume, { today: '2026-12-28' })
    expect(p3.reports[0].leads.length).toBe(1)
    expect(JSON.stringify(p3.reports[0].leads)).toContain('雪怡')

    // 入库层直调拦截（含 LLM 兜底可能给出的假名），真名阿香/沐沐不误杀
    const { db } = env
    for (const wn of ['销售数据', '今日成交：0', '今日成交', '目标', '运营数据', '来源渠道：播客老听友']) {
      const r = insertLeadIfAbsent(db, { wechatName: wn, wechatId: '', intentProduct: '', rawText: wn }, { messageId: 'm_x', day: '2026-12-21', account: '小闪', leadSource: 'digest' })
      expect(r).toBeNull()
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM ops_leads').get().n).toBe(0)
    expect(insertLeadIfAbsent(db, { wechatName: '阿香', wechatId: '', intentProduct: '', rawText: '微信名：阿香' }, { messageId: 'm_a', day: '2026-12-21', account: '光光' })).toBeTruthy()
    expect(insertLeadIfAbsent(db, { wechatName: '沐沐', wechatId: '', intentProduct: '', rawText: '微信名：沐沐' }, { messageId: 'm_b', day: '2026-12-21', account: '光光' })).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS n FROM ops_leads').get().n).toBe(2)

    // 管线层集成：假线索原文整条跑 runSalesExtraction 也不落 ops_leads，不虚报新线索
    env.db.close()
    env = setupDb()
    const db2 = env.db
    setFeishuCfg(db2)
    const res = await runWithMsgs(db2, [msg('om_fake_ops_lead', simplified, secOf('2026-12-21T23:10:00+08:00'))])
    expect(db2.prepare('SELECT COUNT(*) AS n FROM ops_leads').get().n).toBe(0)
    expect(res.r.leads).toBe(0)
  })
})

describe('S85-4 合并提醒、部分入库台账诚实与字段小容错', () => {
  it('S85-4: 多段未来日期只发 1 条合并提醒；部分成功部分失败 status=ops_report 且 detail 含未入说明；0X→0；normalizeAssistant 剥前缀/残缺括号', async () => {
    const fut1 = addDays(today(), 5)
    const fut2 = addDays(today(), 6)
    const threeFut = `日期：${fut1}\n运营账号：号A\n新增好友：1\n运营账号：号B\n日期：${fut2}\n新增好友：2\n运营账号：号C\n日期：${fut3Date()}\n新增好友：3`
    function fut3Date() { return addDays(today(), 7) }

    const { db } = env
    setFeishuCfg(db)
    const r1 = await runWithMsgs(db, [msg('om_multi_future', threeFut, secOf('2026-12-25T22:00:00+08:00'))])
    const warns1 = r1.sent.filter((t) => t.includes('⚠️'))
    expect(warns1).toHaveLength(1) // 三段未入只发 1 条提醒，不刷屏
    expect(r1.r.pending).toBe(3)
    const st1 = db.prepare("SELECT status FROM sales_messages WHERE message_id = 'om_multi_future'").get()
    expect(st1.status).toBe('pending_fields')

    // 部分入库（第 1 段正常 + 第 2 段未来日期）
    const partial = `日期：2026-12-24\n运营账号：甲号\n新增好友：2\n日期：${fut1}\n运营账号：乙号\n新增好友：3`
    const r2 = await runWithMsgs(db, [msg('om_partial', partial, secOf('2026-12-25T22:05:00+08:00'))])
    const warns2 = r2.sent.filter((t) => t.includes('⚠️'))
    expect(warns2).toHaveLength(1)
    const st2 = db.prepare("SELECT status, detail FROM sales_messages WHERE message_id = 'om_partial'").get()
    expect(st2.status).toBe('ops_report')
    expect(st2.detail).toContain('日报 #')
    expect(st2.detail).toContain('未入')

    // 小容错：0X 金额与 normalizeAssistant
    expect(parseAmount('0X')).toBe(0)
    expect(parseAmount('0x')).toBe(0)
    expect(normalizeAssistant('闪光少女-大发（12 月京杭线下')).toBe('大发')
    expect(normalizeAssistant('闪光少女典典')).toBe('典典')
    expect(normalizeAssistant('闪光少女-小闪')).toBe('小闪')
    expect(normalizeAssistant('漫漫（气球）')).toBe('漫漫')
    expect(normalizeAssistant('光光')).toBe('光光')
  })
})

describe('S85-5 历史 pending 重放与手动回灌 action（adminOnly / 禁 LLM / dryRun 回滚 / 静默幂等）', () => {
  function seedPendingRows(db) {
    const now = Date.now()
    const rows = [
      ['om_rp1', '2026-12-25\n运营账号：光光\n一、销售数据\n今日成交：0\n当日销售总金额：0X\n新增好友：3\n用户线索：\n销售数据\n今日成交：0\n目标 5 万', '2026-12-25T23:30:00+08:00'],
      ['om_rp2', '<p>2026-12-24</p><p>运营账号：小闪</p><p>新增好友：1</p><p>运营账号：大发</p><p>新增好友：2</p>', '2026-12-24T23:20:00+08:00'],
      // 讨论日报格式的闲聊：looksLikeOpsReport 因含「运营数据」字样为 true，但 parseOpsReports.matched=false——重放必须跳过
      ['om_rp_chat', '@_user_1 张哥，这种格式发在群里的客户线索、运营数据和销售数据，机器人可以抓取后每天入CRM系统吗？', '2026-11-25T22:55:10+08:00'],
    ]
    for (const [id, text, iso] of rows) {
      expect(looksLikeOpsReport(text)).toBe(true) // 确认三种文本都含日报特征词，防 LLM 误判正是本次场景
      db.prepare("INSERT INTO sales_messages (message_id, chat_id, speaker_id, text, ts, status, detail, created_at) VALUES (?, 'oc_s85', 'ou_s85_a', ?, ?, 'pending_fields', '日报缺 日期', ?)").run(id, text, msOf(iso), now)
    }
  }

  it('S85-5: action 权限矩阵（非 admin PAT 403 / read scope 403 / 不进 BOT_ACTIONS）与 run_sales_bitable_sync 透传', async () => {
    expect(ACTIONS.replay_sales_pending?.adminOnly).toBe(true)
    expect(ACTIONS.run_sales_bitable_sync?.adminOnly).toBe(true)
    expect(BOT_ACTIONS).not.toContain('replay_sales_pending')
    expect(BOT_ACTIONS).not.toContain('run_sales_bitable_sync')

    const ctx = await setupApp()
    try {
      const { db, members, app } = ctx
      setFeishuCfg(db)
      const adminWrite = issueToken(db, members.admin.id, { scope: 'write' }).token
      const memberWrite = issueToken(db, members.lead.id, { scope: 'write' }).token
      const adminRead = issueToken(db, members.admin.id, { scope: 'read' }).token
      const postAction = (tok, action, params = {}) => app.inject({
        method: 'POST', url: '/api/v1/agent/actions',
        headers: { authorization: 'Bearer ' + tok },
        payload: { action, params },
      })

      for (const action of ['replay_sales_pending', 'run_sales_bitable_sync']) {
        expect((await postAction(memberWrite, action, {})).statusCode).toBe(403)
        expect((await postAction(adminRead, action, {})).statusCode).toBe(403)
      }

      seedPendingRows(db)
      // admin 走 replay_sales_pending HTTP 入口（dryRun 预演）正常返回
      const rpRes = await postAction(adminWrite, 'replay_sales_pending', { dryRun: true, sync: false, messageIds: ['om_rp1'] })
      expect(rpRes.statusCode).toBe(200)
      expect(rpRes.json().ok).toBe(true)
      expect(rpRes.json().result.dryRun).toBe(true)

      // run_sales_bitable_sync 走通：stub 位表读取返回 1 条非管线行
      const dealFields = {
        成交日期: msOf('2026-12-20T00:00:00+08:00'), 金额: 365, 购买产品: '365连麦',
        成交小助手: '登登', 客户昵称: '回灌测试客', 订单编号: '860000000000001', 源消息ID: null,
      }
      const s = stubFetch([
        TOKEN_OK,
        ['/bitable/v1/apps/', { code: 0, msg: 'ok', data: { has_more: false, items: [{ record_id: 'recS85bt1', fields: dealFields }] } }],
      ])
      try {
        const res = await postAction(adminWrite, 'run_sales_bitable_sync', {})
        expect(res.statusCode).toBe(200)
        expect(res.json().ok).toBe(true)
        expect(res.json().result.inserted).toBe(1)
        expect(db.prepare("SELECT amount FROM sales_records WHERE synced_record_id = 'recS85bt1'").get().amount).toBe(365)
      } finally { s.restore() }
    } finally {
      await ctx.app.close()
      ctx.db.close()
    }
  })

  it('S85-5: 重放仅确定性日报、禁用 LLM、dryRun 事务回滚零落库、真实重放原地更新不增行且游标不变、默认不发群消息、二次幂等', async () => {
    const { db } = env
    setFeishuCfg(db)
    seedPendingRows(db)
    const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM sales_messages').get().n
    const beforeMaxTs = db.prepare('SELECT MAX(ts) AS m FROM sales_messages').get().m
    const boomLlm = { complete: async () => { throw new Error('重放禁止调用 LLM') } }

    // dryRun：预演结果齐全但 DB 完全不变
    const dry = await replayPendingSalesMessages(db, {
      messageIds: ['om_rp1', 'om_rp2', 'om_rp_chat'],
      dryRun: true, sync: false, llm: boomLlm,
    })
    expect(dry.dryRun).toBe(true)
    expect(dry.opsReports).toBe(3) // 光光 1 + 小闪/大发 2
    expect(dry.llmUsed).toBe(0)
    expect(dry.skipped.some((x) => x.messageId === 'om_rp_chat')).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS n FROM ops_reports').get().n).toBe(0)
    expect(db.prepare("SELECT status FROM sales_messages WHERE message_id = 'om_rp1'").get().status).toBe('pending_fields')
    expect(db.prepare('SELECT COUNT(*) AS n FROM sales_messages').get().n).toBe(beforeCount)

    // 真实重放（sendToGroup 缺省 false → 不发外部消息）
    let externalSent = 0
    const real1 = await replayPendingSalesMessages(db, {
      messageIds: ['om_rp1', 'om_rp2', 'om_rp_chat'],
      dryRun: false, sync: false, llm: boomLlm,
      send: async () => { externalSent++ },
    })
    expect(real1.opsReports).toBe(3)
    expect(real1.llmUsed).toBe(0)
    expect(externalSent).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sales_messages').get().n).toBe(beforeCount) // 不新增台账行
    expect(db.prepare('SELECT MAX(ts) AS m FROM sales_messages').get().m).toBe(beforeMaxTs) // 游标不动
    expect(db.prepare('SELECT COUNT(*) AS n FROM ops_leads').get().n).toBe(0) // 重放也不产假线索
    const days = db.prepare('SELECT account, day FROM ops_reports ORDER BY account, day').all()
    expect(days).toEqual([
      { account: '光光', day: '2026-12-25' },
      { account: '大发', day: '2026-12-24' },
      { account: '小闪', day: '2026-12-24' },
    ])
    expect(db.prepare("SELECT status FROM sales_messages WHERE message_id = 'om_rp1'").get().status).toBe('ops_report')
    expect(db.prepare("SELECT status FROM sales_messages WHERE message_id = 'om_rp_chat'").get().status).toBe('pending_fields') // 闲聊不被改写成日报

    // 二次重放幂等（全部已不再 pending）
    const real2 = await replayPendingSalesMessages(db, {
      messageIds: ['om_rp1', 'om_rp2'], dryRun: false, sync: false,
    })
    expect(real2.opsReports).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM ops_reports').get().n).toBe(3)

    // 默认挑选范围（不传 messageIds）：只收 status='pending_fields' 且确定性模板命中的行；默认 sendToGroup=false 时 notices 收集拟发提醒且不外发
    const fut = addDays(today(), 9)
    const autoText = `2026-12-26\n运营账号：六六\n新增好友：1\n日期：${fut}\n运营账号：小闪\n新增好友：2`
    db.prepare("INSERT INTO sales_messages (message_id, chat_id, speaker_id, text, ts, status, detail, created_at) VALUES ('om_rp_auto', 'oc_s85', 'ou_s85_a', ?, ?, 'pending_fields', '日报缺 日期', ?)")
      .run(autoText, msOf('2026-12-26T01:30:00+08:00'), Date.now())
    const rAuto = await replayPendingSalesMessages(db, { dryRun: false, sync: false, send: async () => { externalSent++ } })
    expect(externalSent).toBe(0)
    expect(rAuto.items.some((x) => x.messageId === 'om_rp_auto')).toBe(true)
    expect(rAuto.notices.length).toBeGreaterThanOrEqual(1) // 未入段提醒进入 notices 返回调用方，不发群
  })
})

describe('S85-6 SKILL schema 生成器与真实迁移一致', () => {
  it('S85-6: SKILL.md 含 sales_messages 全 9 列（含 created_at）、其他建表含 created_at、无 sales_messages_v2', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'skills/gb-pmo/SKILL.md'), 'utf8')
    expect(skill).not.toContain('### sales_messages_v2')
    const m = skill.match(/### sales_messages\n([\s\S]*?)\n(?=### |## )/)
    expect(m).toBeTruthy()
    const cols = [...m[1].matchAll(/^\| (\w+) \|/gm)].map((x) => x[1]).filter((c) => c !== '列')
    expect(cols).toEqual(['id', 'message_id', 'chat_id', 'speaker_id', 'text', 'ts', 'status', 'detail', 'created_at'])
    expect(skill).toMatch(/### ops_reports\n[\s\S]*?\| created_at \| INTEGER \|/)
  })
})

function setFeishuCfg(db) {
  // 直接写 settings 避免额外 import（与 runSalesExtraction 读取的 settings 结构一致）
  const now = Date.now()
  const put = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
  put.run('im.feishu', JSON.stringify({ appId: 'cli_s85', appSecret: 'sec_s85' }), now)
  put.run('sales', JSON.stringify({ chatId: 'oc_s85', baseToken: 'base_s85', tableId: 'tbl_s85', opsTableId: '', leadsTableId: '', targetTableId: '' }), now)
}

async function runWithMsgs(db, items, extra = {}) {
  const sent = []
  const s = stubFetch([
    TOKEN_OK,
    ['/im/v1/messages', () => ({ code: 0, data: { has_more: false, items } })],
    ['/open-apis/im/v1/messages', { code: 0, data: {} }],
  ])
  try {
    const r = await runSalesExtraction(db, { send: async (t) => { sent.push(t) }, ...extra })
    return { r, sent }
  } finally {
    s.restore()
  }
}
