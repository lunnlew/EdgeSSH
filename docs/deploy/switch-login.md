# 切换登录方式，资料不用搬家

EdgeSSH 设计为**一个管理员、一份主机库**。Cloudflare Access、GitHub OAuth 与通用 OIDC 是三种可替换的身份验证入口，不是三个独立账号系统。

## 常规切换

1. 修改 Actions Variable `AUTH_PROVIDER` 为 `cloudflare`、`github` 或 `oidc`。
2. 填好目标方式对应的变量与 Secret（OIDC 见[通用 OIDC 登录](/deploy/oidc)）。
3. 保持 Worker、D1 与加密密钥不变，运行 Deploy。
4. 用新的方式登录，核对原主机列表与凭据。

不需要绑定两个账号、修改主机记录或重加密。Action 会读取旧库的唯一资料所有者并沿用其 ID；新库使用固定 `admin`。如果旧库实际有多个所有者，部署会停止，要求先明确归属，不会擅自合并。

## Cloudflare Access → GitHub / OIDC 的域名网关

只改 Worker 内的登录变量，无法取消已经部署在域名前面的 Access 网关。

若入口原先有 Access 应用，请先在 Zero Trust 控制台解除**这个入口 hostname** 的 Access 保护，再运行 GitHub 模式或 OIDC 模式部署。不要删除 Worker、D1 或 `ENCRYPTION_KEY`。解除网关后，在新版本发布前，旧 Worker 的受保护 API 仍要求有效 Access JWT，不会降级为匿名 SSH；建议在维护窗口执行切换。

部署脚本发现入口仍跳转 Access 时会停止，并提示解除旧保护。它不会自动删除用户的安全策略，更不会保留一个必须“先 Access、再 GitHub/OIDC”的双重登录流程。

## GitHub ↔ OIDC

两种原生网页登录方式可以直接互切：保留同一 Worker、D1、`ENCRYPTION_KEY` 与主机资料，修改 `AUTH_PROVIDER` 并填好目标模式变量与 Secret 后重新 Deploy。

- GitHub → OIDC：准备 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`、管理员的 `OIDC_ADMIN_SUB`，并把回调地址 `https://<入口>/auth/callback` 加到 OIDC 客户端。
- OIDC → GitHub：准备 `GH_CLIENT_ID`、`GH_CLIENT_SECRET`、`GH_ADMIN`（首次固定管理员）或 `GH_ADMIN_ID`。
- 两种模式签发的浏览器会话、CLI 授权码与 CLI 令牌受众种子分别绑定各自 Client ID 与固定管理员标识，互不通用；切换会提升 `authRevision`，双方旧会话与 CLI 令牌都立即失效，必须重新登录。

## GitHub / OIDC → Cloudflare

先启用 Zero Trust，准备带 Access/IdP 权限的 Token 和 `ADMIN_EMAIL`，再把模式改为 `cloudflare`。Action 创建或复用 Access 应用并部署。旧 GitHub/OIDC Cookie 和原生模式下创建的 CLI 令牌不再被接受（切换会提升 `authRevision`）；Cloudflare 模式下 CLI 使用 `cloudflared` 与 Access 登录，不使用 CLI 令牌。

## 什么会保留

- 同一个 D1 和所有已有主机。
- 同一个资料所有者 ID，以及密文使用的 AAD。
- 同一个 `ENCRYPTION_KEY`。
- 管理员会话与 CLI 令牌不会跨登录方式保留，需要重新登录；EdgeSSH 不提供匿名访问。
- 旧方式的固定管理员标识（如 `github_admin_id`、`access_admin_email`、`oidc_admin_sub`/`oidc_issuer`）可在 `workspace_state` 中保留供审计/回切参考，但运行时不读取非当前方式的认证凭据；切回该方式时仍以本次部署参数或已固定值为准，改变固定标识会提升 `authRevision`。

旧方式的 Worker Secret 可以暂时保留，但代码只读取当前方式的认证凭据，它们不是第二套有效授权状态。切换 `AUTH_PROVIDER` 不会更改 D1 迁移 0033 重建后的 `workspace_state` 表结构或主机资料。

不要通过改数据库名、更换 Worker 或生成新密钥来“切换登录”，这些操作会改变存储边界，而不是仅更换登录方式。
