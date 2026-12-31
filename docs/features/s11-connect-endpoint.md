# CLI 单次连接与客户端凭据隔离（S11）

此前 CLI `connect`/`exec`/`sftp`/`forward` 串行调用 `GET /api/hosts`、`POST /api/hosts/:id/credentials`（以及每个跳板的 `/jump-credentials`）、`POST /api/session`，再把取回的凭据放进 WebSocket `connect` 报文发回服务端。S4 之后读取 `/credentials` 需要 `credentials` 作用域，但仅需连接的主机账号不应为了正常连接而被授予读取明文凭据的权限，凭据也在客户端内存中多绕了一圈。

S11 将连接改为一次 `POST /api/connect` + 一次 `/api/ssh` WebSocket：服务端校验并审计连接请求并签发绑定票据，Durable Object 按票据账户从 D1 解密保存的主机与跳板机配置后建立 SSH 连接，**凭据不再返回给 CLI**。

## 协议与时序

1. **CLI 请求**：`POST /api/connect`，JSON 请求体仅允许 `host`（主机 UUID 或唯一名称）或 `hostId` 二选一，以及必需的 `mode`（`connect`/`exec`/`sftp`/`forward`）。
2. **Worker 校验**：
   - 令牌动作：`connect` 模式与 `forward` 映射为 `connect` 动作，`exec`/`sftp` 映射为同名动作；主机范围仍按令牌 `hostIds` 过滤（按名称解析时只在允许范围内匹配，同名多台返回 400，未知/越权按既有的 404/403 语义拒绝）。
   - 启用 TOTP/Passkey 时调用 `requireStepUp`（与读取 `/credentials` 同级，令牌单次使用）；CLI 收到 `403 step_up_required` 后沿用 `EDGESSH_STEP_UP_CODE` 自动兑换并重试一次。
   - 服务端通过 `hostSessionContext` 读取/解密保存主机与跳板链，计算目标绑定（主机/端口/用户名与跳板链摘要）。
   - 审计：成功路径写 `host.credentials.read`，存在跳板链时另写 `host.jump_credentials.read`，并按 `AUDIT_SESSION_CREATE` 采样写 `session.create`；事件只含动作、主机 ID 与来源标签，不含任何凭据。
   - 在 Worker 本地使用 S5 会话签名密钥（独立用途域 `session-ticket:v1`）签发无状态票据，载荷携带 `hostId`、`mode`、`binding`、`cliTokenId`、`jti`、`authRevision` 与 `serverResolved: true`（S17 起不再调用 DO `/ticket`，详见 [无状态签名会话票据（S17）](./s17-stateless-session-ticket.md)）。
3. **响应**：`{ sessionId, ticket, expiresAt, mode, host }`。`host` 为 `hostMetadata` 公开元数据（主机名、地址/端口/用户名、认证方式、指纹、主机 CA、跳板链公开指纹与 `hasCredential` 等），**不包含**密码、私钥、口令、证书私密内容或跳板凭据。
4. **CLI 本地指纹与交互**：CLI 继续用本地 `knownHosts`、`--fingerprint`/`--jump-fingerprint` 与响应中的已保存指纹计算目标 `expectedFingerprint` 与逐跳 `jumpFingerprints`，在轻量报文中传给服务端；主机密钥确认（含跳板机 `hop`/`hopIndex`）、键盘交互 MFA、`--agent` 签名往返流程不变。
5. **WebSocket `connect` 轻量报文**：只允许 `hostId`（或仅主机引用 `host`）、`cols`/`rows`/`term`、`mode`/`command`/`stdin`/`maxOutputBytes`/`maxStdinBytes`/`env`/`timeoutMs`/`record`、`expectedFingerprint`/`jumpFingerprints`，以及 `--agent` 的 `authMethod: "agent"` + `agentPublicKey`；携带任何凭据字段一律拒绝。
6. **DO 解析**：`SSHSessionDO` 仅当票据带 `serverResolved` 标记、处于 `waiting` 阶段且报文主机引用与票据 `hostId` 一致时接受轻量报文；按票据绑定的 `account-id` 读取 `hosts.encrypted_payload` 并用环境密钥解密，构造完整 `SSHConnectionConfig`（`--agent` 只覆盖目标主机认证，跳板机仍用保存凭据；密钥链引用继续由 `ConnectionPipeline.resolveKeychain` 按票据账户解析）。解析后的配置再次通过 `assertSessionAuthorized` 校验模式与目标绑定与票据一致（主机在签票后被改动会因绑定不匹配而拒绝）。

## 兼容性

- **旧版 CLI / Web 前端**：携带完整凭据的 `connect` 报文与 `POST /api/session` 行为完全保留，现有权限检查、主机密钥/凭据处理与审计不变；浏览器票据没有 `serverResolved` 标记，不能使用轻量报文。
- **CLI 令牌语义**：`connect`/`exec`/`sftp` 动作即可连接对应模式（不再需要 `credentials`）；`POST /api/hosts/:id/credentials` 与 `/jump-credentials` 仍要求 `credentials`（或 `manage`），迁移 `0028_cli_token_credentials.sql` 继续为旧令牌回填以兼容旧版 CLI 与备份导出。
- **`--timings` / `--agent` / 认证缓存**：`--timings` 阶段调整为 `auth discover`、`connect`、`WS open`、`SSH ready`、`total`；`--agent` 仍只把本机 agent 公钥与签名带到 Worker；S12 认证缓存与 step-up 自动重试继续作用于新的 `/api/connect` 请求。
- **限制**：`/api/connect` 与 `/api/session` 共用 `session` 限流规则（IP + 账号，60 次/分钟）；轻量报文仍受现有 160 KiB WebSocket 首帧大小、主机最多 4 跳跳板链、`MAX_EXEC_*` 与终端尺寸等限制约束。

## 安全边界

- 凭据只在 Worker/DO（信任边界内）解密与使用，不进入 `/api/connect` 响应、CLI 本地配置、日志或审计。
- `/api/connect` 也把 CLI 令牌行 ID 写入签名会话票据载荷（与 S9 相同，不含明文令牌/摘要）；`SSHSessionDO` 在首个 `connect` 帧建立连接前点查令牌撤销、自然过期或退出登录后的 `authRevision`，新连接立即被拒，已建立会话在下一轮 30 秒周期检查关闭（S17 后 `/api/ssh` 可跳过 Worker 重复认证，但该 DO 校验始终保留）。
- 轻量报文通道只对 `/api/connect` 签发的 `serverResolved` 票据开放；该入口在签票前已完成 step-up 与审计，避免浏览器票据绕过 step-up 读取服务端凭据。
- `expectedFingerprint`/`jumpFingerprints` 仍只作为主机密钥校验的期望值；服务端优先使用客户端传入的本地 pin，未提供时回退保存主机指纹，主机证书校验逻辑不变。
- 旧路径的权限、step-up、审计与限流边界保持不变。

## 代码与测试

- Worker/DO：`src/backend/session-ticket.ts`（`resolveConnectSession` 与本地签票）、`src/backend/session-ticket-signing.ts`（S17 签名票据格式/校验）、`src/backend/server-connect.ts`（轻量报文解析与保存主机解密）、`src/backend/durable-object.ts`（`serverResolved` 票据标记、本地验签/一次性消费与轻量路径）、`src/worker.ts`（路由与 `/api/ssh` 签名票据快速路径）、`src/rate-limit.ts`。
- CLI：`cli/lib/operations.mjs`（一次 `/api/connect` + 轻量 `connect`）、`cli/bin.mjs`、`cli/sftp-adapter.mjs`。
- 测试：`tests/connect-endpoint.test.ts`、`tests/session-ticket-stateless.test.ts`、`tests/cli-tokens.test.ts`、`tests/rate-limit.test.ts` 与 `cli/test/cli-jump.test.mjs`、`cli/test/exec-json-stream.test.mjs`、`cli/test/git-ssh.test.mjs`、`cli/test/forward.test.mjs`、`cli/test/forward-profiles.test.mjs`、`cli/test/sftp-adapter.test.mjs`。
- 文档：`docs/usage/agent-cli.md`、`docs/reference/security.md`、`docs/reference/limits.md`、`docs/development/architecture.md`、`docs/reference/threat-model.md`。
