-- 0044_external_users.sql — S82（v0.97，design.md K85）：项目级外部身份 + 邀请码
-- external_users：不在 members 表里的协作者（同租户飞书/企微账号）经邀请码绑定到单个项目——
--   (platform, open_id, project_id) 唯一；不进 members（无登录/PAT/权限面），身份只在绑定项目内有效；
--   revoked=已吊销（历史打卡/事件保留，不可再打卡与归因；持新码重新加入恢复原行）。
-- project_invites：项目邀请码——只存 hash（列名 token_hash 命中凭据列黑名单：Agent SQL 与机器人 query 不可读）、
--   24 小时有效、max_uses 可用次数（缺省 1）、可停用（revoked_at）。
-- 归因列：project_events.speaker_external_id / task_day_records.operator_external_id（与 *_member_id 互斥）。

CREATE TABLE IF NOT EXISTS external_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  platform TEXT NOT NULL,                          -- feishu | wecom
  open_id TEXT NOT NULL,                           -- 平台 open_id（服务端可信身份，不按昵称识别）
  name TEXT NOT NULL,                              -- 称呼（加入时给的称呼 > 码备注 > 外部用户#id，牵头人可改）
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')), -- active=有效 revoked=已吊销
  bound_at INTEGER NOT NULL,                       -- 最近一次加入时刻
  revoked_at INTEGER,                              -- 吊销时刻（NULL=未吊销或已重新加入）
  revoked_by INTEGER REFERENCES members(id),       -- 吊销操作人
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(platform, open_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_external_users_project ON external_users(project_id);

CREATE TABLE IF NOT EXISTS project_invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  token_hash TEXT NOT NULL UNIQUE,                 -- 邀请码 sha256（归一化后），明文只在签发时回显一次
  label TEXT,                                      -- 备注名（可空，加入时未给称呼则用作称呼）
  max_uses INTEGER NOT NULL DEFAULT 1,             -- 可用次数上限（1~200，大于 1 即群发自助加入）
  used_count INTEGER NOT NULL DEFAULT 0,           -- 已使用次数（每次成功加入 +1）
  expires_at INTEGER NOT NULL,                     -- 过期时刻（签发后 24 小时）
  revoked_at INTEGER,                              -- 停用时刻（NULL=有效）
  revoked_by INTEGER REFERENCES members(id),       -- 停用操作人
  created_by INTEGER REFERENCES members(id),       -- 签发人（项目牵头人或管理员）
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_invites_project ON project_invites(project_id);

ALTER TABLE project_events ADD COLUMN speaker_external_id INTEGER REFERENCES external_users(id); -- 外部发言人（S82，与 speaker_member_id 互斥，speaker_label 落外部称呼）
ALTER TABLE task_day_records ADD COLUMN operator_external_id INTEGER REFERENCES external_users(id); -- 外部操作人（S82，与 operator_member_id 互斥）
