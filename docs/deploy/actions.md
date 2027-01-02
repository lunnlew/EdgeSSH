# 使用 GitHub Actions 部署

**先确定访问域名，再选一种登录方式，填对应变量并运行一次 Deploy。** 应用始终部署到 Cloudflare Workers；`AUTH_PROVIDER` 只决定管理员怎样登录，不是选择云服务商。

## 1. Fork、确定域名并准备 Token

使用 [EdgeSSH](https://github.com/lunnlew/EdgeSSH)（或 Fork 本仓库），启用 Actions。在仓库 **设置（Settings）→ 机密和变量（Secrets and variables）→ Actions** 中保存 `CLOUDFLARE_API_TOKEN` **Secret**。

多数用户建议准备一个由同一 Cloudflare 账户管理的自定义域名，例如 `ssh.example.com`，并将主机名保存为 `CUSTOM_DOMAIN` **Variable**。只填主机名，不带 `https://`、路径或通配符。Action 会自动绑定 Worker，Cloudflare 负责 DNS 与证书。

不打算使用自定义域名时，可将 `CUSTOM_DOMAIN` 留空，Action 会使用 `workers.dev` 地址；不要把 `*.workers.dev` 填进该变量。Token 权限见[创建 API Token](/deploy/api-token)。账户 ID、D1 ID 和加密密钥通常不需要填写。

部署模板不再声明 R2 桶绑定，部署流程不调用 R2 API，也**不需要 R2 权限**；云端加密备份、后台打包导出、审计 R2 归档与录制 R2 存储路径均已停用，详见 [R2 相关功能已停用](/deploy/api-token#r2-相关功能已停用)。

## 2. 三选一填写配置

### 方案 A：Cloudflare Access

适合已经启用 Zero Trust 的用户。先完成 Cloudflare Zero Trust 的组织开通与团队域设置，再填写：

| 名称 | 保存位置 | 值 |
| --- | --- | --- |
| `AUTH_PROVIDER` | Variable | `cloudflare`（不填也默认此模式） |
| `CLOUDFLARE_API_TOKEN` | Secret | 含 Access/IdP 管理权限的 Cloudflare Token |
| `CUSTOM_DOMAIN` | Variable | 推荐填写实际主机名，如 `ssh.example.com`；使用 `workers.dev` 时留空 |
| `ADMIN_EMAIL` | Variable | 你的管理员邮箱；也可在 Run workflow 输入。Worker 会固定校验该邮箱，更换后需重新部署 |

Action 自动创建/复用 Access 应用、明确邮箱 Allow 策略与 OTP，获取 Team Domain 和 AUD，并写入 Worker Secrets。不需要手工复制这些参数。

### 方案 B：原生 GitHub OAuth

**不需要开通 Cloudflare Zero Trust，也不需要 Access/IdP 权限。** 这不是在 Access 中添加 GitHub 身份提供程序，而是直接由 EdgeSSH 验证 GitHub 登录。

| 名称 | 保存位置 | 值 |
| --- | --- | --- |
| `AUTH_PROVIDER` | Variable | `github` |
| `CLOUDFLARE_API_TOKEN` | Secret | Workers/D1 部署 Token |
| `CUSTOM_DOMAIN` | Variable | 推荐填写实际主机名，如 `ssh.example.com`；使用 `workers.dev` 时留空 |
| `GH_CLIENT_ID` | Variable | GitHub OAuth App 的 Client ID |
| `GH_CLIENT_SECRET` | Secret | 同一 OAuth App 的 Client Secret |
| `GH_ADMIN` | Variable | 唯一允许登录的个人 GitHub 用户名 |
| `GH_ADMIN_ID` | Variable | 通常不填；仅显式更换管理员时填写数字用户 ID |

第一次使用建议直接按 [GitHub OAuth 五步教程](/deploy/github-oauth)操作，其中逐项说明了个人 OAuth App 页面、Fork 的 Variables/Secrets 页签、预期结果与出错阶段。回调地址为 `https://你的入口/auth/callback`。GitHub 模式不填管理员邮箱，也不填任何 Access 或 OIDC 参数。

### 方案 C：通用 OIDC

**不需要开通 Cloudflare Zero Trust、不需要 Access/IdP 权限，也不依赖 GitHub。** EdgeSSH 作为标准 OpenID Connect 授权码 + PKCE 客户端，在你的 OIDC 身份提供商完成登录，并固定校验唯一管理员的 `sub` 与 `issuer`。

| 名称 | 保存位置 | 值 |
| --- | --- | --- |
| `AUTH_PROVIDER` | Variable | `oidc` |
| `CLOUDFLARE_API_TOKEN` | Secret | Workers/D1 部署 Token |
| `CUSTOM_DOMAIN` | Variable | 推荐填写实际主机名，如 `ssh.example.com`；使用 `workers.dev` 时留空 |
| `OIDC_ISSUER` | Variable | OIDC Issuer 的 HTTPS URL，不带 query、fragment、凭据或空白 |
| `OIDC_CLIENT_ID` | Variable | OIDC 客户端 ID |
| `OIDC_CLIENT_SECRET` | Secret | 同一客户端的 Client Secret |
| `OIDC_ADMIN_SUB` | Variable | 唯一管理员的固定 OIDC `sub`（不是用户名或邮箱） |

准备步骤与回调地址 `https://你的入口/auth/callback`、固定 `sub` 的含义、CLI 登录与 MFA、切换与回退详见[通用 OIDC 登录](/deploy/oidc)。OIDC 模式不填管理员邮箱，也不填任何 Access 或 GitHub 参数。

::: warning 不要混淆 Variable 与 Secret
API Token、Client Secret 和加密密钥不能放普通 Variable。其他模式遗留的变量不参与认证；工作流只验证当前模式必需的值。
:::

旧版的 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_ADMIN`、`GITHUB_ADMIN_ID` 必须迁移到对应的 `GH_*` 名称；`GITHUB_` 是 GitHub 保留前缀，不能用于 Actions 配置。

## 3. 运行 Deploy

进入 **Actions → Deploy → 运行工作流（Run workflow）**，选择 `main`。Cloudflare 模式可在邮箱框输入管理员邮箱；GitHub 与 OIDC 模式留空。

工作流依次执行：

1. 配置格式校验、类型检查、测试、构建和 dry-run。
2. 发现账户；有 `CUSTOM_DOMAIN` 时绑定自定义域名，否则获取 `workers.dev` 子域。多账户 Token 才需额外指定 `CLOUDFLARE_ACCOUNT_ID`。
3. 只配置所选认证方式，按名称或显式 ID 复用 D1；不访问 R2 API、不创建 R2 桶。
4. 沿用旧库唯一资料所有者 ID，新库使用固定管理员 ID。
5. 首次生成加密密钥，后续保留原值；显式配置 `ENCRYPTION_KEYS` 时同步多密钥列表（不删除旧 `ENCRYPTION_KEY`）；显式配置会话/step-up 独立签名密钥 `SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY` 时同步到 Worker（未配置时回退旧派生），`SESSION_IDLE_TIMEOUT_MINUTES` 作为普通变量写入；执行数据库迁移。
6. 通过标准输入同步所需 Secret 并部署，检查当前模式必需的 Secret 是否存在。
7. GitHub 模式实际检查 `/auth/login` 能签发 Cookie 并返回正确的 GitHub 302，以及未登录的 `/api/auth/me` 返回 401；失败则停止，不把上传成功当作登录可用。OIDC 模式校验必需的 `OIDC_*` 配置、固定 `sub`/`issuer` 与 D1 工作区状态（不调用 GitHub 或 Zero Trust API），真实 OIDC 登录仍需浏览器完成一次授权。
8. 在运行摘要给出访问地址；GitHub 模式另给出 OAuth 回调地址，OIDC 模式给出 OIDC 回调地址，随后必须完成一次真实授权。

填写 `CUSTOM_DOMAIN` 后，以 `https://你的自定义域名` 作为唯一正式入口并关闭备用 `workers.dev` 入口。只有留空时，才默认访问 `https://edgessh.<你的 Workers 子域>.workers.dev`。

<ScreenshotPlaceholder title="Deploy 成功记录" description="部署步骤名称可能随版本调整，请以最新运行摘要为准。" filename="05-deploy-success.png" src="/screenshots/05-deploy-success.png" alt="EdgeSSH Deploy 成功记录示例" caption="历史界面示例；当前运行成功后会在摘要给出入口与认证模式。" />

## 4. 登录与验收

- Cloudflare 模式：入口先跳 Access，只允许指定邮箱登录。
- GitHub 模式：首页点击「登录」前往 GitHub；只有 `GH_ADMIN` 对应账号可以进入。
- OIDC 模式：首页点击「登录」前往配置的 OIDC 身份提供商；只有固定 `OIDC_ADMIN_SUB` 对应身份可以进入，其他身份返回 403。
- 登录后检查主机列表，使用真实已授权目标验收 SSH、SFTP 与进程面板。
- CLI 功能（`exec`、`git-ssh`、`forward`、`edgessh-sftp`、CLI 令牌）与网页端口转发按[部署后验收](/deploy/verification)检查。

详见[部署后验收](/deploy/verification)。只看到网页，不代表登录与 SSH 已通过验收。

## 可选：独立预览 Worker 与 Mesh

网页端口转发（HTTP 与同源 WebSocket；上游仅支持 HTTP）的 `isolated` 模式需要独立预览 Worker，普通 `Deploy` 不会创建或更新它：

1. 确认主站和预览入口跨 site：自定义主站可搭配独立的预览自定义域名或默认 `workers.dev` 预览；主站仅使用 `workers.dev` 时，预览必须使用独立自定义域名；同账户两个 `workers.dev` 地址不满足要求。
2. 在 Fork 的 **Settings → Secrets and variables → Actions → Variables** 可选保存 `PREVIEW_DOMAIN`，然后运行 **Actions → 部署预览 Worker → Run workflow**；留空时默认 `<WORKER_NAME>-preview.<账户 workers.dev 子域>.workers.dev`。
3. 该流程会先更新主 Worker 配置（保留已有的 `PREVIEW_ORIGIN`），再部署只绑定 `SSH_SESSIONS`、设置 `PREVIEW_ORIGIN` 的预览 Worker；修改预览实现后需要重新运行，现有预览 Worker 无需重复部署即可在界面切换。未部署时选择 `isolated` 会明确拒绝，不会回退到 `trusted`。

使用 Cloudflare Mesh 自动入网时，另在主 Token 添加 `Connectivity Directory, Accounts: Admin`，并配置独立的 `MESH_API_TOKEN` Secret（Cloudflare One Connector: WARP Edit + Zero Trust Read）与 `CLOUDFLARE_ACCOUNT_ID` Variable；详见 [Cloudflare Mesh 私有节点](https://github.com/lunnlew/EdgeSSH/blob/main/DEPLOYMENT.md#cloudflare-mesh-私有节点可选)。

## 更新与切换

以后推送 `main` 或重跑 Deploy 即可，复用原 Worker、D1 和加密密钥。切换 `AUTH_PROVIDER` 后仍是一位管理员、同一份主机资料，不需要绑定两套账号。

旧版点击 GitHub 登录直接返回“服务暂时不可用”时，先同步含 2026-10-07 Base64 解码修复的最新 main 再运行 Deploy；不要只是重跑旧提交，也不要换密钥或扩大 Access 权限。见[已有用户修复](/deploy/github-oauth#已有用户修复)。

若旧域名还在 Access 网关后面，切换 GitHub 或 OIDC 前先解除该域名的旧保护，避免双重登录；脚本不会擅自删除安全策略。OIDC 与 GitHub 互切时按[通用 OIDC 登录](/deploy/oidc)准备目标模式参数并重新部署即可。完整步骤见[切换登录方式](/deploy/switch-login)。
