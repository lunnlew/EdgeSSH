-- 通用 OIDC 登录：SQLite 不能修改既有 CHECK，重建 workspace_state 以允许 auth_provider='oidc'
-- 并新增部署时固定的管理员 OIDC sub 与 issuer。保留 id=1 行及全部既有列，其它表不受影响。
CREATE TABLE workspace_state_new (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  account_id TEXT NOT NULL,
  auth_provider TEXT NOT NULL CHECK (auth_provider IN ('cloudflare', 'github', 'oidc')),
  auth_revision INTEGER NOT NULL,
  access_not_before INTEGER NOT NULL,
  github_admin_id TEXT,
  access_admin_email TEXT,
  oidc_admin_sub TEXT,
  oidc_issuer TEXT
);

INSERT INTO workspace_state_new (
  id, account_id, auth_provider, auth_revision, access_not_before, github_admin_id, access_admin_email,
  oidc_admin_sub, oidc_issuer
)
SELECT id, account_id, auth_provider, auth_revision, access_not_before, github_admin_id, access_admin_email,
  NULL, NULL
FROM workspace_state;

DROP TABLE workspace_state;
ALTER TABLE workspace_state_new RENAME TO workspace_state;
