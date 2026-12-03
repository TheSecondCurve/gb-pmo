-- K88（v0.99.6，2026-12-03 用户拍板）：调度默认值变更对存量库生效。
-- getSetting 与默认值深合并时「已落库的行优先」——线上 settings.scheduler 行保存过旧值，只改 DEFAULT_SETTINGS
-- 不会生效（18:00 个人日报与 22:00 战报照发）。本迁移对该行做一次性升级，其余自定义键原样保留：
--   ① reportEnabled      → false        彻底关闭每日 18:00 个人待办推送
--   ② salesReportCron    → '0 9 * * *'  销售战报改次日早 09:00 汇总昨日 0–24 点
--   ③ salesBitableCron   → '45 8 * * *' 位表回灌改 08:45，赶在 09:00 战报前
-- 无该行（全新库/从未保存过调度配置）时不插入——默认值由 DEFAULT_SETTINGS 提供。幂等：迁移只执行一次（migrations_meta）。
UPDATE settings
SET value = json_set(
        value,
        '$.reportEnabled', json('false'),
        '$.salesReportCron', '0 9 * * *',
        '$.salesBitableCron', '45 8 * * *'
    ),
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE key = 'scheduler' AND json_valid(value);
