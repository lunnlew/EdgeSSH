# 配置项

唯一用户配置入口：GitHub **设置（Settings）→ 机密和变量（Secrets and variables）→ Actions**。先确定 `CUSTOM_DOMAIN`，再根据 `AUTH_PROVIDER` 只填一组认证参数。

## 必填与按模式必填

| 名称 | GitHub 类型 | 用途 |
| --- | --- | --- |
| `AUTH_PROVIDER` | Variable | `cloudflare`、`github` 或 `oidc`，默认 `cloudflare` |
| `CLOUDFLARE_API_TOKEN` | Secret | 三种模式都需要的云资源部署凭据 |
| `CUSTOM_DOMAIN` | Variable，兼容 Secret | 三种模式都推荐填写，如 `ssh.example.com`；使用 `workers.dev` 时留空 |
| `ADMIN_EMAIL` | Variable，兼容 Secret | Cloudflare 模式管理员邮箱；Run workflow 输入优先；部署时固定写入 D1 并用于更新受管 Access 策略，未设置时从现有明确邮箱策略解析（无法唯一确定则停止部署） |
| `GH_CLIENT_ID` | Variable | 仅 GitHub 模式，OAuth App 的 Client ID |
| `GH_CLIENT_SECRET` | Secret | 仅 GitHub 模式，同一 OAuth App 的 Client Secret |
| `GH_ADMIN` | Variable | 仅 GitHub 模式，唯一管理员的个人 GitHub 用户名 |
| `OIDC_ISSUER` | Variable | 仅 OIDC 模式，Issuer 的 HTTPS URL；不能带 query、fragment、凭据或空白 |
| `OIDC_CLIENT_ID` | Variable | 仅 OIDC 模式，OIDC 客户端 ID（≤256 字符，不能含控制字符） |
| `OIDC_CLIENT_SECRET` | Secret | 仅 OIDC 模式，同一客户端的 Client Secret |
| `OIDC_ADMIN_SUB` | Variable | 仅 OIDC 模式，唯一管理员的固定 OIDC `sub`（≤512 字符，不能含控制字符；不是用户名或邮箱） |

## 可选部署配置

| 名称 | 类型 | 默认与说明 |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Variable，兼容 Secret | 自动发现唯一账户；多账户 Token 才需指定 |
| `WORKER_NAME` | Variable | `edgessh` |
| `D1_DATABASE_NAME` | Variable | `<Worker 名>-accounts` |
| `D1_DATABASE_ID` | Variable | 指定已有 D1；不存在时停止，不另建空库替代 |
| `ACCESS_IDP_IDS` | Variable | 仅 Cloudflare 模式新建应用：逗号分隔的已有 IdP UUID |
| `GH_ADMIN_ID` | Variable | 仅 GitHub 模式显式更换管理员时填写数字用户 ID；普通重部署留空 |
| `MESH_API_TOKEN` | Secret | 仅启用 Mesh 节点自动入网时填写；权限仅需 Cloudflare One Connector: WARP Edit 与 Zero Trust Read，不能复用主部署 Token |
| `AUDIT_LIMIT` | Variable | 可选，每账号保留的审计记录条数，50–1000 的整数，缺省 200；非法值部署时拒绝（直接编辑 `wrangler.toml` 时运行时回退 200）。数据库硬上限 1000；单条审计写入仍为单条 INSERT，批量审计（`recordAuditBatch`）在单次 D1 batch 中写入多条带链记录 |
| `AUDIT_SESSION_CREATE` | Variable | 可选，`session.create` 审计开关/采样：`on`（缺省，逐条记录）、`off`（不记录该动作）或整数 `N ≥ 2`（每 N 条记录 1 条；`1` 等价于 `on`）；非法值部署时拒绝（直接编辑 `wrangler.toml` 时运行时回退 `on`）。只影响 `session.create`，其它安全敏感审计动作不受影响 |
| `AUDIT_ARCHIVE_BATCH_SIZE` | Variable | **已停用**：R2 审计归档不再运行，配置保留仅为兼容旧环境变量，不产生任何效果 |
| `AUDIT_ARCHIVE_RETENTION_DAYS` | Variable | **已停用**：R2 审计归档按天数保留配置，旧环境变量不再生效 |
| `AUDIT_ARCHIVE_RETENTION_COUNT` | Variable | **已停用**：R2 审计归档按份数保留配置，旧环境变量不再生效 |
| `PREVIEW_DOMAIN` | Variable | 仅 `部署预览 Worker` 使用；留空默认 `<WORKER_NAME>-preview.<账户 workers.dev 子域>.workers.dev`，需与主站跨 site；普通 `Deploy` 不创建预览 Worker |
| `DEPLOY_PREVIEW_WORKER` | 复用的 workflow 内部输入 | 仅 `部署预览 Worker` 传入，不要手动保存为 Actions Variable |
| `ENCRYPTION_KEY` | Secret，仅高级恢复/首次自备 | 32 字节 Base64；已有 Worker 密钥不会被覆盖 |
| `ENCRYPTION_KEYS` | Secret，仅轮换/多密钥 | `kid:base64key` 逗号分隔或 JSON 数组，第一项为写密钥、其余仅解密；配置后协同 `npm run rotate:encryption` 轮换；详见「加密密钥版本与轮换」 |
| `SESSION_SIGNING_KEY` | Secret，可选（单签名密钥） | 32 字节 Base64，与资料加密密钥分离；独立用于浏览器会话 Cookie、step-up JWT 与无状态会话票据（S17）签名，JWT header 带派生 `kid`；仅在未配置 `SESSION_SIGNING_KEYS` 时生效；未配置任何会话签名密钥时回退 `ENCRYPTION_KEY` 派生 |
| `SESSION_SIGNING_KEYS` | Secret，可选（轮换/多签名密钥） | `kid:base64key` 逗号分隔或 JSON 数组（最多 8 把）；**第一项为当前签发密钥，其余仅验签**；显式配置时同步到 Worker，留空/删除则保留 Worker 现有值；轮换后旧密钥留在列表即可继续验证旧会话，移除后对应 `kid` 令牌立即失效 |
| `SESSION_IDLE_TIMEOUT_MINUTES` | Variable | 可选，浏览器会话空闲超时分钟数，5–43200 的整数，默认 `1440`（24 小时）；绝对有效期上限固定 30 天（活跃请求只滑动刷新活动时间，不延长绝对到期）；非法值部署时拒绝、运行时回退 24 小时；CLI Bearer 令牌与 Cloudflare Access 模式不受影响 |
| `FOLDER_EXPORT_MAX_BYTES` | Variable | **已停用**：大目录后台打包导出不再运行，旧环境变量不再生效；同步目录 ZIP 下载保持 64 MiB 上限 |
| `FOLDER_EXPORT_MAX_FILES` | Variable | **已停用**：大目录后台打包导出不再运行，旧环境变量不再生效 |
| `FOLDER_EXPORT_QUOTA_BYTES` | Variable | **已停用**：大目录后台打包导出不再运行，旧环境变量不再生效 |
| `FOLDER_EXPORT_CONCURRENCY` | Variable | **已停用**：大目录后台打包导出不再运行，旧环境变量不再生效 |
| `FOLDER_EXPORT_RETENTION_HOURS` | Variable | **已停用**：大目录后台打包导出不再运行，旧环境变量不再生效 |

R2 相关的 `CRON_BACKUP_ENABLED`、`CRON_BACKUP_INTERVAL_MINUTES`、`CRON_BACKUP_RETENTION` 旧变量同样不再生效。部署不再声明 `r2_buckets` 绑定，也不需要 R2 权限；云端加密备份（C5/C1/D7 快照告警渠道段）、R2 审计归档、大目录后台导出与录制 R2 存储路径均已停用，详见 [R2 相关功能已停用](/deploy/api-token#r2-相关功能已停用)。

## 自动生成的 Worker 配置

- 共同 Secret：`ENCRYPTION_KEY`（首次生成并保留）；可选多密钥 `ENCRYPTION_KEYS`（仅 Actions 显式设置时同步）；可选会话/step-up 独立签名密钥 `SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY`（仅 Actions 显式设置时同步，未配置时回退从 `ENCRYPTION_KEY` 派生）。
- Cloudflare 模式 Secret：`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`。
- GitHub 模式 Secret：从 Actions 同步 `GH_CLIENT_SECRET`。
- OIDC 模式 Secret：从 Actions 同步 `OIDC_CLIENT_SECRET`（部署脚本不调用 GitHub API 或 Zero Trust API）。
- 可选 Secret：配置 `MESH_API_TOKEN` 时同步到主 Worker，用于 Mesh 节点自动入网。
- 普通变量：`AUTH_PROVIDER`、`APP_ORIGIN`、解析得到的 `CLOUDFLARE_ACCOUNT_ID`、可选的 `AUDIT_LIMIT`、可选的 `AUDIT_SESSION_CREATE`、可选的 `SESSION_IDLE_TIMEOUT_MINUTES`（默认 `1440`）；GitHub 模式还有 `GH_CLIENT_ID`、解析得到的 `GH_ADMIN_ID`；OIDC 模式还有 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_ADMIN_SUB`（部署时固定写入 D1 `workspace_state.oidc_admin_sub`/`oidc_issuer`）。部署过独立预览 Worker 后，主 Worker 还会保留 `PREVIEW_ORIGIN`（常规发布不会自动删除）。Remote MCP 的 RFC 9728 发现元数据与 401 `resource_metadata` 复用 `APP_ORIGIN`（未配置时回退请求 origin），无需额外配置；Remote MCP 支持 GitHub 与 OIDC 模式。
- 独立预览 Worker：只绑定 `SSH_SESSIONS` Durable Object 并设置 `PREVIEW_ORIGIN`，不绑定 D1、`ASSETS`、`MESH` 或主站接口；每次运行 `部署预览 Worker` 会更新主站配置与预览 Worker。

这些自动配置无需再去 Worker 控制台维护一遍。运行时 Secret 不写源码、普通变量或临时配置。旧模式的 Secret 可能保留，但运行时不读取另一种模式的认证凭据。

资料归属保存在 D1 `workspace_state`，不再通过 `ADMIN_ACCOUNT_ID` 变量配置；它是资料所有者，不是认证开关，只在外部身份验证成功后使用。切换登录方式不改变它。迁移 `0033` 重建该表以允许 `auth_provider='oidc'` 并新增 `oidc_admin_sub`/`oidc_issuer`，既有行与其它表不受影响；OIDC 模式固定校验管理员 `sub` 与 `issuer`，详见[通用 OIDC 登录](/deploy/oidc)。

## 绑定与本地开发

`DB` 是 D1 binding，`SSH_SESSIONS` 是 Durable Object binding，`ASSETS` 是静态资源 binding，`MESH` 是可选 Workers VPC binding；不要创建同名普通变量。部署模板不再声明任何 R2 桶绑定（不存在 `RECORDINGS` / `BACKUPS` 绑定），也不再需要 R2 权限；录制统一写入 D1 `recording_chunks`。

`CONNECT_TIMEOUT_MS` 默认 `10000`，范围 2000–30000 毫秒。可选 `CONNECT_STAGGER_MS` 控制多地址 Happy Eyeballs 错峰竞速延迟（默认 `250`，范围 0–2000 毫秒；首地址失败时立即启动下一地址，不受此延迟等待）。出站公网解析缓存固定为每 isolate/DO 内存 TTL 60 秒、最多 128 个 hostname，不提供环境变量开关且不写 D1/KV。本地将 `.env.example` 复制为 `.dev.vars`，仅填所选模式参数，不提供匿名绕过。

## 会话签名密钥轮换与空闲超时

- **签名密钥与数据密钥分离**：浏览器会话 Cookie、step-up JWT 与无状态会话票据（S17）优先使用 `SESSION_SIGNING_KEYS` 第一项（或单独 `SESSION_SIGNING_KEY`）经 HKDF 按用途（`github-oauth-cookie` / `step-up-token` / `session-ticket:v1`）派生的密钥，并在 JWT header 写入 `kid`；验签按 `kid` 选择密钥。更换 `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` 只影响资料密文，不再强制已有会话失效。
- **旧令牌兼容**：未配置上述签名密钥时行为与旧版一致（从 `ENCRYPTION_KEY` 或 `ENCRYPTION_KEYS` 第一项派生）；无 `kid` 的旧 Cookie / step-up 令牌始终按 `ENCRYPTION_KEY` 派生密钥回退验签，`kid` 为旧派生值的令牌也兼容。显式 `kid` 未知时直接拒绝，不回退旧密钥。
- **轮换步骤**：
  1. 生成新的 32 字节 Base64 密钥并安全备份（`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`）。
  2. 在 Actions Secrets 配置 `SESSION_SIGNING_KEYS=newkid:NEW_KEY,oldkid:OLD_KEY`（新密钥在前，旧密钥保留原 `kid` 与密钥内容），运行 **Deploy**。新签发令牌与 60 秒会话票据使用新 `kid`，旧会话/未过期 step-up 令牌/短时旧票据仍可验证，已登录用户无需重新登录。
  3. 等待旧会话自然到期（绝对上限 30 天，或超过空闲超时后失效），或在维护窗口执行 `/api/auth/logout` 强制全员重新登录。
  4. 将 `SESSION_SIGNING_KEYS` 改为只剩新密钥并重新 **Deploy**；旧 `kid` 令牌立即被拒绝。若不再使用单密钥 Secret `SESSION_SIGNING_KEY`，可在 Cloudflare 控制台或 `wrangler secret delete SESSION_SIGNING_KEY` 删除（`SESSION_SIGNING_KEYS` 非空时运行时会忽略单密钥）。
- **空闲超时**：会话绝对有效期固定 30 天；超过 `SESSION_IDLE_TIMEOUT_MINUTES`（默认 24 小时）没有认证请求即拒绝（401）。活跃请求达到刷新阈值（默认 10 分钟，空闲窗口更短时自动收敛为窗口的一半）时，响应会通过 `Set-Cookie` 重签同一 Cookie（`Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=<剩余绝对有效期>`），刷新 `iat` 并缩短 `Max-Age`，不延长原绝对到期。Cookie 与 step-up 令牌的旧无 `kid` 兼容、轮换细节见 `docs/deploy/runtime-secrets.md` 与根目录 `DEPLOYMENT.md`。
