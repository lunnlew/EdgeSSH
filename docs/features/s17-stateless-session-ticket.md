# 无状态签名会话票据（S17）

此前每次连接先由 Worker 调 DO `/ticket` 生成并持久化一次性随机票据（跨机房时多一次 Worker→DO 往返），客户端打开 `/api/ssh` 时 Worker 再做一次完整账号/CLI 令牌认证，DO 再读回存储的绑定字段。S17 将票据改为 Worker 本地签名的无状态凭证，把一次性语义收敛到 DO 的 `tid` 已用标记，并在 `/api/ssh` 使用票据跳过重复认证。

## 票据格式与签名

- 通过 `src/backend/session-ticket-signing.ts` 的 `signSessionTicket` / `verifySessionTicket` 实现：HS256 JWT 风格 compact token，payload 含 `ver: 1`、`tid`（唯一票据 id）、`did`（DO 会话 id）、`accountId`、`iph`（归一化客户端 IP 的 SHA-256 哈希，不存明文 IP）、可选 `hostId`、`mode`、`binding`（主机/端口/用户名与跳板链目标绑定）、`jti`（浏览器会话吊销）、`cliTokenId`（CLI 令牌撤销/过期）、`serverResolved`（仅 `/api/connect` 签发）、`rev`（workspace `authRevision`）、`iat`/`exp`（60 秒短 TTL）；issuer `edgessh`、audience `edgessh:session-ticket:v1`。
- 签名密钥复用 S5 的 `SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY`（未配置时回退 `ENCRYPTION_KEY`），经 HKDF 按独立用途域 `session-ticket:v1` 派生，与 Cookie（`github-oauth-cookie`）、step-up（`step-up-token`）不复用派生串；header 携带 `kid`。验签按 `kid` 选择密钥，未知/缺失 `kid` 拒绝且不回落旧无 `kid` 派生路径；`SESSION_SIGNING_KEYS` 轮换时旧密钥留在验签列表即可继续验证 60 秒内的旧票据，移除后旧 `kid` 立即拒绝。更换资料加密密钥不影响独立签名密钥签发的票据。
- 校验同时检查：格式版本、issuer/audience/用途域、签名、过期/短 TTL 上限、DO 会话 id、账户头一致、IP 哈希、`hostId`/`mode`/`binding` 合法性与成对关系、`serverResolved` 依赖字段、`jti`/`cliTokenId`/`rev` 合法性。
- `createSessionTicket` 仍调用 `env.SSH_SESSIONS.get(id, { locationHint })` 以保留首次 `get()` 的 DO 放置提示，但不再 `fetch` DO `/ticket`；旧 DO `/ticket` 内部入口与 `session-ticket` 密文存储已移除。

## 一次性消费与清理

- `SSHSessionDO` 在 `/connect` 本地验签后，于 storage 事务中检查/写入 `session-ticket-used`（`tid -> 票据过期时间`）并绑定 `account-id`；同一 `tid` 第二次消费一律拒绝（DO 串行事务保证并发安全）。
- 任一格式错误/无效票据同样一次性拒绝：烧掉该 DO 的 `session-ticket-burned` 槽位（与旧存储票据被消费语义一致），随后该 DO 上的有效票据也被拒。
- 已用标记、烧槽位标记与 `account-id` 由既有 `ticket-expiry` / `idle-cleanup` / `revoke-check` alarm 清理；alarm 同时裁剪已过期的 `tid` 标记，避免标记随时间无限增长。
- 票据 TTL 仍为 60 秒（`expiresAt` 为毫秒），过期票据自然被验签拒绝。

## 去除的往返与安全等价性

- **去除**：`/api/session` 与 `/api/connect` 不再产生签票 Worker→DO `/ticket` 请求；`/api/ssh` 在 GitHub 模式携带有效签名票据时由 Worker 本地验签得到 `accountId` 并跳过重复的完整账号/CLI 令牌加载（省一次 D1 认证查询）；无效/会话 id 不一致/过期票据回退原有完整认证与错误语义，Cloudflare Access 模式继续完整校验 Access JWT。
- **未放松的约束**：票据一次性、绑定 IP、60 秒短有效期、不可伪造；`jti`/`cliTokenId`/`mode`/`binding`/`serverResolved` 语义保留；签发入口仍执行令牌动作、主机范围、step-up 与审计。跳过 Worker 重复认证后，`SSHSessionDO` 在首个 `connect` 帧建立连接前仍点查：`cliTokenId` 对应的令牌撤销/过期/`authRevision`（S9）、`jti` 对应的 `revoked_sessions` 与 `authRevision`（含旧版无 `jti` Cookie 的 `rev` 比对），D1 故障 fail-closed；已建立连接仍由 30 秒 alarm 检查关闭。仅由 `/api/connect` 签发的 `serverResolved` 票据可使用轻量 `connect` 报文（S11 断言保持）。
- **可观测**：Server-Timing 阶段保持 `auth`/`d1`/`handler`/`total`，不再产生签票 DO 子请求；`/api/ssh` 跳过认证时 `d1` 不再包含账号认证查询。

## 代码与测试

- 代码：`src/backend/session-ticket-signing.ts`、`src/backend/session-ticket.ts`、`src/backend/durable-object.ts`、`src/backend/session-revocation.ts`、`src/worker.ts`、`src/accounts/auth.ts`。
- 测试：`tests/session-ticket-stateless.test.ts`（往返、过期、篡改/伪造/错误密钥/错误用途域/未知 kid、IP 不一致、重放、字段传递、密钥轮换、无 DO fetch、DO 一次性与 alarm 清理、S9 撤销即拒、Worker 跳过认证）、`tests/session-placement.test.ts`、`tests/connect-endpoint.test.ts`、`tests/cli-tokens.test.ts`、`tests/cli-token-session-revocation.test.ts`、`tests/session-signing.test.ts` 等。
- 文档：`docs/development/architecture.md`、`docs/reference/security.md`、`docs/reference/threat-model.md`、`docs/features/s11-connect-endpoint.md`。
