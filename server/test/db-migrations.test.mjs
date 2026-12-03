import { describe, it, expect } from 'vitest'
import { setupDb } from './helpers.mjs'
import { openDb, migrate } from '../db/index.mjs'

// engineering-standards §4：迁移幂等（跑两次不出错）+ fresh 库全量迁移后可启动

describe('迁移', () => {
  it('幂等：重复执行不报错、不重复种子', () => {
    const { db } = setupDb()
    const again = migrate(db)
    expect(again).toBe(0)
    // v0.18：模板对象并入项目类型——模板表已裁撤，任务清单挂在类型下
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('project_templates','template_tasks','template_stages','stages','dependencies')`).all()).toEqual([])
    const types = db.prepare('SELECT COUNT(*) AS n FROM project_types').get().n
    expect(types).toBe(17) // v0.30（S31）：3 个占位（已停用）+ 4 类交付类型；v0.32（S32）：+ 9 类业务线类型；v0.80（S69）：+ 1 常态项目类型（空清单）
    const tasks = db.prepare('SELECT COUNT(*) AS n FROM project_type_tasks').get().n
    expect(tasks).toBe(143) // 占位种子 10 + 交付四类 56（14+12+16+14）+ 业务线九类 77（11+7+13+11+9+9+6+6+5）
    // default_template_id 列已随迁移删除
    expect(db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('project_types') WHERE name = 'default_template_id'`).get().n).toBe(0)
    migrate(db)
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_type_tasks').get().n).toBe(tasks)
    // v0.6：阶段与依赖已裁剪，表不存在；任务状态无遗留 blocked/cancelled
    expect(db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status IN ('blocked','cancelled')`).get().n).toBe(0)
    db.close()
  })

  it('备份恢复冒烟：从 .backup 重建库 → 数据完整 → 应用可用（构建即启动路径）', async () => {
    const { db, dir } = setupDb()
    db.prepare(
      `INSERT INTO members (name, username, password_hash, role, status, created_at, updated_at)
       VALUES ('恢复者', 'restorer', NULL, 'member', 'active', ?, ?)`
    ).run(Date.now(), Date.now())
    db.prepare(
      `INSERT INTO projects (name, template_code, status, priority, lead_member_id, created_at, updated_at)
       VALUES ('恢复验证', 'software_delivery', 'active', 'high', 1, ?, ?)`
    ).run(Date.now(), Date.now())
    db.prepare(`INSERT INTO project_events (project_id, business_time, created_at, nature, event_type, summary, status, generated_by, pushed_to)
       VALUES (1, ?, ?, 'record', 'progress', '备份前写入的事件', 'effective', 'system', '[]')`).run(Date.now(), Date.now())

    // 备份的承诺是"可恢复"——用在线 backup API（等价 sqlite3 .backup，禁 cp 热库）
    const backupFile = `${dir}/backup.db`
    await db.backup(backupFile)

    const restored = openDb(backupFile)
    migrate(restored) // 恢复后迁移向前兼容
    expect(restored.prepare(`SELECT name FROM projects WHERE id = 1`).get().name).toBe('恢复验证')
    expect(restored.prepare(`SELECT summary FROM project_events LIMIT 1`).get().summary).toContain('备份前写入')

    const { buildApp } = await import('../routes/app.js')
    const app = buildApp(restored, { baseUrl: 'http://t', cookieSecret: 'restore-smoke-cookie-secret-32bytes!' })
    await app.ready()
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' })
    expect(res.statusCode).toBe(200)
    db.close()
    restored.close()
  })

  it('0015 渠道游标回填：存量空游标渠道按升级时刻起算，不回灌历史（S3-6）', () => {
    const { db } = setupDb()
    // 造一行「旧版 web/Agent 建的空游标渠道」（首拉本会回看 7 天），再模拟升级前状态重跑迁移
    db.prepare(
      `INSERT INTO channels (platform, group_key, channel_type, project_id, cursor, created_at, updated_at)
       VALUES ('feishu', 'oc_legacy', 'general', NULL, NULL, ?, ?)`
    ).run(Date.now(), Date.now())
    db.prepare(`DELETE FROM migrations_meta WHERE name = '0015_channel_cursor_backfill.sql'`).run()
    const applied = migrate(db)
    expect(applied).toBeGreaterThanOrEqual(1)
    const cursor = Number(db.prepare(`SELECT cursor FROM channels WHERE group_key = 'oc_legacy'`).get().cursor)
    expect(cursor).toBeGreaterThan(0)
    // 幂等：已回填的行不重复动
    migrate(db)
    expect(Number(db.prepare(`SELECT cursor FROM channels WHERE group_key = 'oc_legacy'`).get().cursor)).toBe(cursor)
    db.close()
  })

  it('【工程防线】0039 游标毫秒→秒：13 位存量归秒、回看窗封顶 7 天、秒级行不动（K70 修订，v0.91）', () => {
    const { db } = setupDb()
    const now = Math.floor(Date.now() / 1000)
    const rows = [
      // [group_key, cursor, 期望断言用]：近期冻结（转秒后仍在 7 天窗内）→ 精确转秒
      ['oc_recent_ms', String((now - 2 * 86400) * 1000)],
      // 远古冻结（转秒后早于 now-7d）→ 封顶到 now-7d（防无幂等键的 record 重放重复）
      ['oc_ancient_ms', String((now - 40 * 86400) * 1000)],
      // 正常秒级行 → 原样不动
      ['oc_sec', String(now - 86400)],
    ]
    for (const [key, cursor] of rows) {
      db.prepare(
        `INSERT INTO channels (platform, group_key, channel_type, project_id, cursor, created_at, updated_at)
         VALUES ('feishu', ?, 'dedicated', NULL, ?, ?, ?)`
      ).run(key, cursor, Date.now(), Date.now())
    }
    db.prepare(`DELETE FROM migrations_meta WHERE name = '0039_channel_cursor_ms_to_sec.sql'`).run()
    const applied = migrate(db)
    expect(applied).toBeGreaterThanOrEqual(1)
    const get = (key) => Number(db.prepare(`SELECT cursor FROM channels WHERE group_key = ?`).get(key).cursor)
    expect(get('oc_recent_ms')).toBe(now - 2 * 86400) // 毫秒→秒，窗内精确转
    expect(get('oc_ancient_ms')).toBe(now - 7 * 86400) // 封顶：不早于 7 天前（容差 2s 内）
    expect(Math.abs(get('oc_ancient_ms') - (now - 7 * 86400))).toBeLessThanOrEqual(2)
    expect(get('oc_sec')).toBe(now - 86400) // 秒级行不动
    // 全库不再有 13 位游标
    expect(db.prepare(`SELECT COUNT(*) AS n FROM channels WHERE length(cursor) = 13`).get().n).toBe(0)
    // 幂等：重跑不动
    migrate(db)
    expect(get('oc_recent_ms')).toBe(now - 2 * 86400)
    db.close()
  })

  it('【工程防线】0045 存量 scheduler 升级：关闭 18:00 个人日报 + 销售战报切 09:00 + 位表回灌切 08:45，保留其余配置且幂等（K88，v0.99.6）', () => {
    const { db } = setupDb()
    // 模拟线上存量库：曾手动保存过 reportEnabled:true、salesReportCron:22:00、salesBitableCron:21:45、salesEnabled:true
    db.prepare(
      `INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by)
       VALUES ('scheduler', ?, ?, 1)`
    ).run(JSON.stringify({
      extractionCron: '*/15 * * * *',
      reportEnabled: true,
      salesEnabled: true,
      salesReportEnabled: true,
      salesReportCron: '0 22 * * *',
      salesBitableCron: '45 21 * * *',
    }), Date.now())
    db.prepare(`DELETE FROM migrations_meta WHERE name = '0045_scheduler_defaults_v0996.sql'`).run()
    const applied = migrate(db)
    expect(applied).toBeGreaterThanOrEqual(1)
    const saved = JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'scheduler'`).get().value)
    expect(saved.reportEnabled).toBe(false)
    expect(saved.salesReportCron).toBe('0 9 * * *')
    expect(saved.salesBitableCron).toBe('45 8 * * *')
    // 其余线上自定义项原样保留
    expect(saved.extractionCron).toBe('*/15 * * * *')
    expect(saved.salesEnabled).toBe(true)
    expect(saved.salesReportEnabled).toBe(true)
    // 幂等：重跑不出错不覆盖
    expect(migrate(db)).toBe(0)
    db.close()
  })
})
