# 通用 OIDC 登录

`AUTH_PROVIDER=oidc` 让 EdgeSSH 直接作为标准 **OpenID Connect（OIDC）授权码 + PKCE** 客户端登录，由你选择的身份提供商（Keycloak、Authentik、Okta、Entra ID、Google、Auth0 等）完成身份认证。应用仍部署在 Cloudflare Workers，不需要 Cloudflare Zero Trust、Access 应用或 GitHub OAuth App；登录后仍然只有一个固定管理员、同一份主机资料与同一个 `ENCRYPTION_KEY`。

## 1. 准备 OIDC Provider

在你的身份提供商创建一个 **Web / Confidential 客户端**，并配置：

- **回调地址（Redirect URI）**：`https://<你的入口>/auth/callback`（使用 `workers.dev` 时把域名换成实际的 `*.workers.dev` 地址；只填一个正式入口）。
- **授权方式**：Authorization Code + PKCE（`S256`）。EdgeSSH 发送 `response_type=code`、`scope=openid profile email`、随机 `state`、随机 `nonce` 与 `code_challenge_method=S256`。
- **客户端认证**：`client_secret_post`（`client_id` 与 `client_secret` 放在 token endpoint 的表单请求体中）。
- **端点要求**：发现文档 `${OIDC_ISSUER}/.well-known/openid-configuration`、授权端点、token 端点与 JWKS 端点都必须是 `https://`；发现文档返回的 `issuer` 必须与配置的 `OIDC_ISSUER` 完全一致（忽略末尾斜杠差异）。
- **ID Token**：使用非对称签名（RS/PS/ES/EdDSA，如 `RS256`），包含 `iss`、`aud`（等于 Client ID）、`sub`、`nonce`、`exp`、`iat`。EdgeSSH 通过远程 JWKS 校验签名与声明，不接受对称算法。
- **管理员固定身份**：记录唯一管理员的 `sub` 作为 `OIDC_ADMIN_SUB`。它必须是稳定、不可被普通用户更改的 OIDC Subject 标识；不要填用户名、邮箱或显示名称。

EdgeSSH 会在 isolate 内缓存发现文档与 JWKS（约 1 小时），减少每次登录的往返；发现文档或 token endpoint 异常时只返回通用错误，不会把 `client_secret`、授权码、`id_token` 或上游错误体写入响应、日志、Cookie 或数据库。

## 2. 配置 Actions Variables 与 Secrets

在 Fork 的 **Settings → Secrets and variables → Actions** 中保存：

| 名称 | 保存位置 | 值 |
| --- | --- | --- |
| `AUTH_PROVIDER` | Variable | `oidc`（小写） |
| `CLOUDFLARE_API_TOKEN` | Secret | Workers/D1 部署 Token（无需 Access/IdP 权限） |
| `CUSTOM_DOMAIN` | Variable | 推荐填写实际主机名，如 `ssh.example.com`；使用 `workers.dev` 时留空 |
| `OIDC_ISSUER` | Variable | Issuer 的 HTTPS URL（如 `https://idp.example.com/realms/edgessh`，不能带 query、fragment、凭据或空白） |
| `OIDC_CLIENT_ID` | Variable | OIDC 客户端 ID（≤256 字符） |
| `OIDC_ADMIN_SUB` | Variable | 唯一管理员的固定 `sub`（≤512 字符，不能含控制字符） |
| `OIDC_CLIENT_SECRET` | Secret | 同一 OIDC 客户端的 Client Secret |

可选：`SESSION_IDLE_TIMEOUT_MINUTES`、`AUDIT_LIMIT`、`AUDIT_SESSION_CREATE` 等通用配置与其它登录方式相同。`OIDC_CLIENT_SECRET` 与 `CLOUDFLARE_API_TOKEN` 必须是 Secret，不能放 Variable。工作流只读取当前模式需要的变量与 Secret。

Deploy 会：

1. 校验 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_ADMIN_SUB`、`OIDC_CLIENT_SECRET` 均存在且格式合法。
2. 不调用 Zero Trust API、不调用 GitHub API、不创建 Access 应用；若旧域名仍被 Cloudflare Access 保护会停止并提示先解除旧网关。
3. 将 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_ADMIN_SUB` 写入 Worker 普通变量，将 `OIDC_CLIENT_SECRET` 作为 Worker Secret 同步。
4. 把固定 `sub` 与 `issuer` 写入 D1 `workspace_state`（迁移 `0033_workspace_state_oidc.sql`），并在后续重部署保留；轮换 `sub` 或 `issuer` 会提升 `authRevision`，使旧会话与 CLI 令牌失效。
5. 运行摘要会给出口 `OIDC` 与回调地址 `https://<入口>/auth/callback`。

## 3. 固定 `sub` 的意义

EdgeSSH 是单管理员应用：OIDC 身份提供商可能允许许多用户登录你的客户端，但只有 `sub` 等于部署时写入 `workspace_state.oidc_admin_sub`、且当前 issuer 等于 `workspace_state.oidc_issuer`（同时等于 `OIDC_ISSUER`）的身份可以获得会话。其他任何签名有效、`aud`/`nonce` 正确的 OIDC 身份都会收到 **403「此 OIDC 身份不是本实例固定的管理员」**，且不会创建会话或写 `auth.login` 审计。

- `sub` 不是用户名或邮箱；用户改名、换邮箱不会改变 `sub`。更换 IdP、迁移用户或更换客户端时 `sub` 可能变化，需要在 Actions 更新 `OIDC_ADMIN_SUB` 并重新部署。
- 不要依赖 IdP 侧“只允许一个人登录”作为唯一保护；Worker 始终再次固定校验 `sub` 与 `issuer`。
- 会话受众种子使用 `OIDC_CLIENT_ID` + `OIDC_ADMIN_SUB`，与 GitHub 模式（`GH_CLIENT_ID` + `GH_ADMIN_ID`）签发的 Cookie/令牌互不通用。

## 4. CLI 登录与 MFA

OIDC 模式与 GitHub 模式共用网页会话与 CLI 授权流程：

- `edgessh login` 通过 `/api/health` 识别 `authProvider: "oidc"`，打开浏览器完成 OIDC 授权后进入 `/cli-auth`，仅向本机回环回调地址回传 60 秒有效的一次性授权码；CLI 再用本地 PKCE verifier 调用 `POST /api/cli-token` 兑换不透明 CLI 令牌。
- 也支持 `edgessh login --url ... --token <TOKEN>` / `EDGESSH_TOKEN` 使用网页「安全与审计 → CLI 令牌」创建的受限令牌。
- 会话 Cookie、`DELETE /api/auth/session` 单设备吊销、`POST /api/auth/logout` 全量退出（提升 `authRevision`）与 GitHub 模式一致。
- 注册 Passkey 后，OIDC 登录同样进入 `/?login=mfa` 二次验证，通过 `POST /api/auth/login/options` 与 `POST /api/auth/login/verify` 完成 Passkey、TOTP 或恢复码验证后才签发正式会话。未注册 Passkey 时回退普通登录；TOTP/Passkey/恢复码仍用于敏感操作 step-up。
- Remote MCP（`/mcp`）在 OIDC 模式下同样可用，使用 `Authorization: Bearer edgessh_cli_...`。

OIDC 模式不依赖 `cloudflared`；CLI 的 `forward` / `edgessh-sftp` 等能力与 GitHub 模式一致。

## 5. 切换、回退与迁移注意

- **与 GitHub 互切**：把 `AUTH_PROVIDER` 改为 `oidc`（或改回 `github`）并填好目标模式参数后重新 Deploy，沿用原 Worker、D1、`ENCRYPTION_KEY` 与主机资料。切换会提升 `authRevision`，旧方式的浏览器会话与 CLI 令牌立即失效，需重新登录；旧模式 Secret 可以保留但运行时不读取。
- **与 Cloudflare Access 互切**：从 Access 切换到 OIDC 前，先在 Zero Trust 控制台解除该入口 hostname 的 Access 保护；从 OIDC 切换回 Access 时提供 `ADMIN_EMAIL` 与含 Access/IdP 权限的 Token。部署脚本不会自动删除安全策略，详见[切换登录方式](/deploy/switch-login)。
- **迁移 0033**：`migrations/0033_workspace_state_oidc.sql` 通过 `workspace_state_new` → `INSERT ... SELECT` → `DROP` → `RENAME` 重建 `workspace_state`，放宽 `auth_provider` 的 CHECK 以接受 `oidc`，并新增 `oidc_admin_sub`/`oidc_issuer` 两列；保留 `id=1` 行及全部既有列，不改动 `hosts`/`audit_log` 等表。升级前已有行会保留原 `auth_provider` 与管理员配置，新列为 `NULL`。
- **回滚注意**：代码回滚到不含 `oidc` 的旧版本前，应先把 `AUTH_PROVIDER` 切回 `cloudflare` 或 `github` 并重新部署，让 `workspace_state.auth_provider` 回到旧代码接受的值；旧代码仍可读取重建后的表（新增列会被忽略）。不要删除 D1、修改数据库名或更换 `ENCRYPTION_KEY`。若需彻底移除新增列，需自行编写并校验新的重建迁移，不要直接手工改生产表。
- **轮换 OIDC Client Secret**：在 IdP 控制台生成新 Secret，更新 Actions Secret `OIDC_CLIENT_SECRET` 后重跑 Deploy；不需要更换 `ENCRYPTION_KEY` 或重新录入主机。旧 Secret 失效后未完成的登录流程需重新发起。

## 6. 排障

- 回调报 `redirect_uri` 不一致：确认 IdP 中登记的回调地址与正式入口完全一致（`https://<入口>/auth/callback`），且访问地址没有 `www`/非正式域名差异。
- 登录后 403「此 OIDC 身份不是本实例固定的管理员」：检查 `OIDC_ADMIN_SUB` 与 IdP 返回的 `sub` 完全一致，且 `OIDC_ISSUER` 与发现文档 `issuer` 一致。
- 502「OIDC 登录服务暂时不可用」：检查 Worker 出站能否访问发现文档、token endpoint 与 JWKS 的 HTTPS 地址，以及 `OIDC_ISSUER` 是否少了路径（如 `/realms/<name>`）。
- 页面仍弹 Cloudflare Access：说明入口前还保留旧 Access 应用，按[切换登录方式](/deploy/switch-login)解除后再部署。
