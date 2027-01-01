-- 0046_standing_external_users.sql — S89（v0.99.15，design.md K94）：常驻外部用户
-- standing_external_users：系统管理员维护的跨项目名单（platform + open_id 唯一）——本身不授予任何能力，
--   能力仍只来自各项目的 external_users 行（K85）。名单驱动「自动补齐」：createProject 事务内为新项目落
--   effective 常驻用户的 external_users（active，称呼=常驻称呼）；加入名单即补绑全部在跑项目；「补绑全部」幂等。
--   只插不覆盖：项目级既有身份（有效或已吊销）一律不动。
--   revoked=已停用（只停止后续自动绑定，存量身份不动；再次新增同 open_id 恢复有效）。
-- 常驻用户不进 members（无登录 / PAT / 权限面）；open_id 非凭据，Agent SQL 端点可读。

CREATE TABLE IF NOT EXISTS standing_external_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,                          -- feishu | wecom
  open_id TEXT NOT NULL,                           -- 平台 open_id（服务端可信身份）
  name TEXT NOT NULL,                              -- 称呼（各项目自动绑定时的缺省称呼；改名同步到各项目有效身份）
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')), -- active=有效 revoked=已停用
  revoked_at INTEGER,                              -- 停用时刻（NULL=有效）
  revoked_by INTEGER REFERENCES members(id),       -- 停用操作人（系统管理员）
  created_by INTEGER REFERENCES members(id),       -- 加入名单的操作人
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(platform, open_id)
);
