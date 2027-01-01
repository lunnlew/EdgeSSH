# 架构与安全边界

EdgeSSH 让个人管理员通过浏览器访问 SSH，但它不会把 Worker 变成“不可信中转”。理解信任边界，是决定是否保存生产凭据的前提。

## 请求路径

```text
Cloudflare Access / GitHub OAuth / 通用 OIDC（三选一）
  │ 验证外部身份
  ▼
Worker
  ├─ 校验 Access JWT / GitHub 签名 Cookie / CLI 令牌摘要
  ├─ API：按固定管理员 ID 读取同一份资料
  ├─ Remote MCP（/mcp）：CLI 令牌 + 主机范围授权，复用一次性 DO 会话
  ├─ D1：读取或写入 AES-256-GCM 密文
  └─ 一次性会话票据
        ▼
Durable Object
  ├─ SSH 传输、认证与终端通道
  ├─ SFTP 辅助通道（控制协议与原始 SFTP 子系统桥）
  ├─ 转发桥（forward 模式 direct-tcpip 与反向 forwarded-tcpip）
  └─ 进程与系统信息通道
        ▼
公网 SSH 服务器 / Mesh 地址（100.96.0.0/12）
        │（ProxyJump 时先经公网跳板机链）
        ▼
内网 SSH 目标（仅 direct-tcpip 通道参数）
```

## 身份边界

Cloudflare 模式不信任单独的邮箱请求头。Worker 使用 `jose` 验证 `Cf-Access-Jwt-Assertion`，并检查：

- RS256 签名。
- Issuer 是否属于配置的 Team Domain。
- Audience 是否匹配当前 Access 应用。
- 有效期。
- 用户 `sub` 与邮箱存在。
- 邮箱必须等于部署时固定的管理员邮箱（`workspace_state.access_admin_email`，由部署脚本从 `ADMIN_EMAIL` 或现有 Access 策略解析写入；未固定时拒绝服务）。即使之后在控制台放宽 Access 策略，其他身份也会被 Worker 拒绝，更换固定邮箱会提升 `authRevision` 与 `accessNotBefore` 使旧令牌失效。

主机 API、会话票据和各类 WebSocket 附着都要求有效身份。

GitHub 模式使用随机 state 与 PKCE S256，向 GitHub 核验当前用户，匹配部署时解析的管理员数字 ID，再签发 Secure/HttpOnly/SameSite=Lax Cookie（绝对有效期 30 天，载荷包含唯一 `jti` 与活动时间 `iat`；空闲超过默认 24 小时拒绝）。会话校验签名、issuer、audience、有效期、空闲时间与管理员 ID；不信任 Access Cookie，也不保存 GitHub access token。Cloudflare 模式不接受 GitHub 会话。

CLI（GitHub 模式）使用不透明令牌 `edgessh_cli_<43 位 base64url>`（32 字节随机数），D1 `cli_tokens` 仅保存其 SHA-256 base64url 摘要、令牌 ID、账号、名称、操作列表、可选主机 ID 列表、`authRevision`、创建与到期时间（毫秒）以及最后使用时间（`last_used_at`，Unix 毫秒），不保存完整令牌；网页创建/撤销令牌分别写入 `cli_token.create`/`cli_token.revoke` 审计（仅令牌 ID，不含明文或摘要）。`POST /api/cli-token` 仍只接受 PKCE 兑换：`GET /cli-auth` 仅允许随机 `state`、S256 `challenge` 与 `127.0.0.1` / `localhost` 回环回调，回环地址只收到 60 秒有效的一次性授权码而非长效令牌；授权码哈希记入 D1 `cli_auth_codes` 防止重复兑换，CLI 用本地 verifier 兑换后获得默认令牌（名称「CLI 登录」、30 天有效、全部主机与操作，自动包含 `credentials`，可用 `--name` 命名），完整令牌只返回一次。`GET /api/cli-token` 不再签发令牌。

浏览器会话可在「安全与审计 → CLI 令牌」或 `GET/POST /api/cli-tokens`、`DELETE /api/cli-tokens/:id` 查看、创建、撤销令牌；这些管理接口和 `/api/auth/logout` 拒绝 CLI bearer 令牌（403），Cloudflare Access 模式直接返回 404。令牌名称限 1–80 字符，操作集合为 `read`/`connect`/`exec`/`sftp`/`credentials`/`manage`（本地转发使用 `connect`；非 `read` 操作自动包含 `read`；`manage` 仅允许配全部主机并覆盖所有操作），可选主机范围为非空且不重复的主机 UUID（最多 200 台），有效期独立设置为 1–365 天，每账号最多 50 个有效令牌（仅在创建时清理过期与旧 revision 行，无后台任务或 cron）。读取主机与跳板机明文凭据的 `POST /api/hosts/:id/credentials` 与 `/api/hosts/:id/jump-credentials` 明确要求 `credentials`（或 `manage`）操作并继续受 token 主机范围、`requireStepUp` 与审计约束；仅含 `connect`/`exec`/`sftp` 的令牌不能再导出凭据。新版 CLI 连接改用 `POST /api/connect`：Worker 校验令牌动作（`connect`/`forward` 需 `connect`、`exec` 需 `exec`、`sftp` 需 `sftp`）、主机范围与模式，按读取凭据同级要求在启用 MFA 时执行 `requireStepUp`，写入 `host.credentials.read`（存在跳板链时另写 `host.jump_credentials.read`）与 `session.create` 审计，服务端解析主机/跳板目标并签发带 `serverResolved`、模式与目标绑定（`x-session-binding`）的一次性会话票据；响应只含公开主机元数据（`hostMetadata`），绝不返回密码、私钥、口令或跳板凭据。因此仅含 `connect`/`exec`/`sftp` 的令牌即可连接对应模式且无需 `credentials` 作用域，显式凭据接口与备份导出仍需 `credentials`。`SSHSessionDO` 仅在票据带 `serverResolved` 标记、主机绑定匹配且处于 `waiting` 阶段时接受轻量 `connect` 报文（仅含 `hostId`/主机引用与 cols/rows/term/mode/command/env/expectedFingerprint/jumpFingerprints/`--agent` 公钥等客户端选项），按票据账户从 D1 解密保存的主机/跳板凭据并再次断言模式与目标绑定；轻量报文不得携带任何凭据字段，`--agent` 仅覆盖目标主机认证，跳板机仍用保存凭据。旧版携带完整凭据的 `connect` 报文与 `/api/session` 路径保留以兼容旧 CLI 与 Web 前端，权限、step-up 与审计边界不变。迁移 `0028_cli_token_credentials.sql` 为升级前已存在且含 `connect`/`exec`/`sftp` 之一的令牌回填 `credentials` 以保持旧版连接行为不变；升级后新创建的令牌必须显式勾选，浏览器登录创建的默认全动作令牌始终包含 `credentials`。每个 Worker 请求入口最多做一次只读 D1 校验，不在 WebSocket 每帧查库；验证成功时仅在 `last_used_at` 为空或已超过 60 秒节流窗口才追加一次条件 UPDATE（多 isolate 并发也不会高频写入，写入失败不影响鉴权）；撤销直接删除 D1 行立即生效（新请求与新连接立即被拒绝，已建立的 SSH/SFTP/进程/转发/exec 会话在下一轮 30 秒 DO 检查内终止，见下节会话吊销机制），网页退出提升 `authRevision` 同时作废该账号全部 CLI 令牌（由 `auth.logout` 审计覆盖，不再单独记录）。非 `manage` 令牌按操作和主机范围限制 `/api/hosts`（列表 SQL 分块过滤且只解密允许主机）、`/api/ssh`、`/api/sftp`、`/api/sftp-download` 等路由。`POST /api/session` 对 CLI 令牌强制传入 `hostId` 与 `mode`（`connect`/`exec`/`sftp`/`forward`），Worker 校验操作与主机范围后把目标绑定（主机/端口/用户名与跳板机链摘要）和模式随票据发给 Durable Object，首个 `connect` 帧再断言模式与目标一致，防止用其他主机的票据绕过范围；浏览器登录与 Cloudflare Access 会话不受此绑定限制。`POST /api/connect` 对 CLI 令牌要求 `host`/`hostId` 与 `mode`，`host` 可为主机 UUID 或唯一名称（只在令牌主机范围内匹配，同名多台返回 400），同样校验动作与主机范围并写入相同的模式/目标绑定与 `serverResolved` 标记；轻量 `connect` 报文也按该绑定重新断言，票据一次性使用且与账户隔离。CLI 本地转发使用绑定的 `forward` 模式会话（`connect` 操作），后续 `forward_open`/控制帧与二进制帧只在该会话内复用，不再查询 D1。`forward` 桥只做内存转发，不写 D1、审计或创建后台任务/定时器。原生 SFTP 适配器（CLI 0.27.0+ 的 `edgessh-sftp`）复用已绑定的 `sftp` 模式会话与 `/api/sftp` 附件令牌，不新增请求模式、D1 表或令牌操作，仍需所选主机的 `sftp` 权限；后续 `sftp_raw_*` 控制帧与原始二进制帧只在该会话内透传，不再次查询 D1。

Cloudflare Access 模式继续使用 `cloudflared` 与 Access 令牌，不创建 CLI 令牌。浏览器 GitHub/OIDC 会话 Cookie 携带唯一 `jti`；服务端仅在 D1 `revoked_sessions` 保存被单独吊销的 `jti`、账号、到期与吊销时间（Unix 秒），不保存会话内容。网页「安全与审计 → 当前会话 → 退出此设备」或 `DELETE /api/auth/session` 仅吊销当前浏览器的会话并清除本机 Cookie（写入 `auth.session_revoke` 审计），不提升 `authRevision`，其他设备与 CLI 令牌不受影响；该接口要求已认证并经过既有同源/Origin 校验，CLI bearer 令牌与 Cloudflare Access 模式会被拒绝。校验浏览器会话时，`revoked_sessions` 的 `jti` 主键点查合并进原有 `workspace_state` 查询，每请求仍只有一次 D1 SELECT、不缓存吊销状态，因此下一次 Worker 请求立即生效。

会话 `jti` 还会贯穿到 SSH/SFTP/进程/转发会话：`POST /api/session` 与 `POST /api/connect` 把 `jti` 写入无状态签名票据载荷（S17；此前为 DO `/ticket` 元数据），首个 `connect` 帧建立连接时点查一次 `revoked_sessions`（低频，每连接一次而非每消息），已吊销则发送 `connection_failed`（`retryable: false`）并以 `4001` 关闭连接，不暴露吊销细节；SFTP/进程等辅助通道附着入口（`/api/sftp`、`/api/sftp-download`、`/api/processes`）同样先点查一次，已吊销返回 401。对**已建立**的 WebSocket 连接，`SSHSessionDO` 在绑定 jti 且存在活跃连接时通过 `alarm` 每 30 秒向 D1 点查一次该 jti；吊销延迟上界 = 30 秒间隔 + 一次 D1 往返（≈30–60 秒）。一旦发现已吊销：主动以 `4401` + `session_revoked` 关闭全部相关 WebSocket（主通道、SFTP/进程辅助通道与端口转发），终止上游 SSH 会话/通道并调用既有 `cleanup`，之后新票据请求与辅助通道附着入口也被拒绝。无活跃连接时不安排检查（不空转）；连接关闭后仍无活跃连接时切回闲置清理。D1 不可用时安全优先选择 **fail-closed**：已建立的连接在下一次检查即被断开，新连接建立与辅助通道附着被拒绝，并记录不含敏感字段的结构化日志。该机制不与 1 小时转发 TTL、30 分钟空闲或 keepalive 定时器冲突，也不增加每消息查询。旧版不含 `jti` 的 Cookie 继续受 `authRevision` 约束，但不受单会话吊销约束，需重新登录或退出登录。CLI bearer 令牌同样绑定到会话：`POST /api/session` 与 `POST /api/connect` 只把令牌行 id 写入无状态签名票据载荷（S17；此前经 `x-cli-token-id` 头写入 DO 元数据）、连接状态与 `MainAttachment`（不传明文令牌或摘要）；首个 `connect` 帧建立连接以及重连/直连消息路径在绑定 `cliTokenId` 时点查 `cli_tokens`（令牌行仍属于该账号、`expires_at > now`、`auth_revision` 等于当前 `workspace_state.auth_revision` 且为 GitHub 模式），SFTP/进程等辅助通道附着入口（`/api/sftp`、`/api/sftp-download`、`/api/processes`）同样先点查一次。`DELETE /api/cli-tokens/:id`、令牌自然过期或 `/api/auth/logout` 提升 `authRevision` 后，新连接建立与辅助通道附着立即被拒绝（`retryable: false`，`4001`/401），已建立连接由同一 30 秒 `alarm` 周期在下一次检查时以 `4401` + `session_revoked` 关闭并清理上游 SSH 会话/通道，延迟上界同样为 30 秒间隔 + 一次 D1 往返（≈30–60 秒）；D1 不可用时安全优先 **fail-closed**（断开活跃连接、拒绝新连接与附着，并记录不含敏感字段的结构化日志）。旧凭证/旧票据（不含 `cliTokenId`）、旧版无 `jti` Cookie 与 Access 会话保持兼容，不额外查询也不受此绑定影响；退出登录 `/api/auth/logout` 仍提升 `authRevision` 作废全部浏览器会话与 CLI 令牌。过期吊销记录不再命中，并在下次吊销或 GitHub 登录时顺带清理；启用可选定时任务（默认关闭）时也会由清理任务有界删除，见「定时任务入口与 Webhook 安全」。

### 会话签名密钥与空闲超时（S5）

- **独立签名密钥与 `kid`**：浏览器会话 Cookie（含 OAuth flow、登录 MFA 待验证 Cookie）、step-up JWT 与会话票据（S17）的签名优先使用 `SESSION_SIGNING_KEYS` 第一项（或单独 `SESSION_SIGNING_KEY`），经 HKDF 按 `github-oauth-cookie` / `step-up-token` / `session-ticket:v1` 用途隔离派生 HMAC 密钥；JWT header 携带 `kid`（显式配置或密钥内容 SHA-256 前 8 字节派生）。验签按 `kid` 精确选择密钥，显式 `kid` 未知时直接拒绝且不回落旧密钥。未配置独立签名密钥时回退旧行为（从 `ENCRYPTION_KEY` 或 `ENCRYPTION_KEYS` 第一项派生）；无 `kid` 的旧会话/step-up 令牌始终按 `ENCRYPTION_KEY` 派生密钥回退验签，保障升级与轮换过渡期兼容；会话票据始终要求 `kid`，不回落无 `kid` 路径。移除 `SESSION_SIGNING_KEYS` 中的旧密钥后，该 `kid` 签发的会话、未过期 step-up 令牌与 60 秒内未过期票据立即失效；旧无 `kid` 令牌则在其绝对到期、空闲超时或 `authRevision` 提升后失效。
- **轮换与分离收益**：签名密钥与资料加密密钥生命周期解耦，更换 `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` 不再强制现有独立签名会话失效；轮换 `SESSION_SIGNING_KEYS` 时将旧密钥保留为验签项即可不强制全员重新登录。需要让旧 `kid` 立即失效时从列表移除并重新部署，或执行全量退出提升 `authRevision`。
- **会话空闲超时与滑动刷新**：会话绝对有效期仍为 30 天；新增默认 24 小时空闲超时（`SESSION_IDLE_TIMEOUT_MINUTES`，5–43200 分钟，非法值部署时拒绝、运行时回退 24 小时；常量集中在 `src/accounts/sessions.ts`）。认证时按 JWT `iat` 与当前时间比较，超过空闲窗口返回 401；活跃请求达到节流阈值（默认 10 分钟，空闲窗口更短时自动收敛为 `idle/2`）时重签同一 Cookie 并在响应追加 `Set-Cookie`（`Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=<剩余绝对有效期>`），刷新 `iat` 但不延长原 30 天 `exp`。刷新 Cookie 仅由 Worker 统一响应出口附加（不改变现有响应 body、CORS、缓存头与 `Server-Timing`，WebSocket 101 不附加），不会出现在 `/api/auth/me` JSON 响应中。CLI Bearer 令牌与 Cloudflare Access 模式不适用该空闲超时，也不触发会话 Cookie 刷新。

### 无状态签名会话票据（S17）

- **格式与签名**：`POST /api/session` 与 `POST /api/connect` 不再调用 DO `/ticket`，而是由 Worker 使用 S5 会话签名密钥经独立 HKDF 用途域 `session-ticket:v1` 派生的 HS256 密钥本地签发短时票据（JWT 风格 compact token，`ver: 1`，issuer `edgessh`，audience `edgessh:session-ticket:v1`，header 带 `kid`，60 秒 TTL）。载荷包含 DO 会话 id（`did`）、账户（`accountId`）、客户端 IP 的 SHA-256 哈希（`iph`，按 `clientAddress`/`CF-Connecting-IP` 归一化规则计算，不存明文 IP）、可选 `hostId`/`mode`/`binding` 目标绑定/`jti`/`cliTokenId`/`serverResolved`、workspace `authRevision`（`rev`）、唯一票据 id（`tid`）、`iat`/`exp`；`serverResolved: true` 必须同时具备 `hostId`/`mode`/`binding`，只能由 `/api/connect` 签发。格式版本、用途域与 `kid` 均参与校验：篡改、伪造、错误密钥/用途域、未知或缺失 `kid`、过期、IP 不一致、DO 会话 id/账户不匹配与非法声明全部拒绝（不回落旧无 `kid` 派生路径）。
- **一次性语义**：`SSHSessionDO` 在 `/connect` 本地验签后，于 storage 事务中检查/写入 `tid` 已用标记（带票据过期时间）并绑定 `account-id`；同一票据第二次消费一律拒绝（即使并发也由 DO 单线程事务串行化）。任一格式错误/无效票据也会一次性烧掉该 DO 的票据槽位（与旧存储票据被消费语义一致）；槽位与已用标记由现有 `ticket-expiry`/`idle-cleanup`/`revoke-check` alarm 清理，过期的 `tid` 标记在 alarm 中被裁剪，不无限增长。旧 DO `/ticket` 内部路径与 `session-ticket` 密文存储已移除。
- **去除的往返与安全等价性**：签票由一次跨机房 Worker→DO `/ticket` 往返变为本地 HMAC 签名（仍保留 `env.SSH_SESSIONS.get(id, { locationHint })` 首次放置提示）；`/api/ssh` 在 GitHub 模式携带有效签名票据时可直接验签得到账户，跳过重复的完整账号/CLI 令牌 D1 认证查询（Cloudflare Access 模式仍走完整 Access JWT 校验）。为避免削弱 S9/S4：票据绑定 `mode`/`binding`/`hostId` 且签发入口已完成令牌动作、主机范围与 step-up/审计；DO 在首个 `connect` 帧建立连接前仍按票据的 `cliTokenId` 点查令牌撤销/过期/`authRevision`、按 `jti` 合并点查 `revoked_sessions` 与 `authRevision`（旧版无 `jti` Cookie 也比对 `rev`），CLI 令牌撤销/过期、单设备吊销与全量退出后的新连接仍立即被拒（D1 故障 fail-closed），已建立连接仍由 30 秒 alarm 检查关闭。票据本身受 60 秒短 TTL、IP 绑定与一次性消费保护；浏览器 Cookie 流与 CLI `/api/connect` 流均使用同一签名票据机制。

### 进程日志跟随（C10）

进程面板的日志读取/跟随复用 `/api/processes` 附着 WebSocket，不新增 HTTP 路由或独立认证路径：

- **权限**：附着入口与其他辅助通道一样校验浏览器会话或 `manage` CLI 令牌（`assertCliTokenAction(cliToken, 'manage')`），并受会话 `jti` 吊销与 CLI 令牌撤销/过期/`authRevision` 检查约束；附着入口沿用 S10 `ws-upgrade` IP + 账号 60 次/分钟限流。运行期间每条日志流最多 4 条并发，受 10 分钟、1 MiB 总输出与 64 KiB/s 速率上限约束。
- **命令与路径限制**：不把任意用户输入拼接到 shell；`pid` 为校验后的安全整数，journal 固定使用 `journalctl -n <lines> --no-pager -o short-iso _PID=<pid> [-f]`，不接受任意 unit 名。`source=file` 的 `path` 仅允许 `/var/log/` 下的普通字符路径（拒绝 `..`/`.`/空段、控制字符、引号与 shell 元字符），远端命令再用 `readlink -f` 确认解析结果仍位于 `/var/log/` 且为普通文件，防止符号链接逃逸；`tail`/`journalctl`/`readlink` 缺失或权限不足返回受控错误码（`tool_missing`/`permission_denied`/`path_not_allowed`/`not_found`），不把原始 stderr 回传给前端审计。
- **最小暴露**：不读取进程环境变量、命令行秘密或凭据；日志内容只经 WebSocket 分块转发（UTF-8 安全切分），不写入 D1/R2、不写结构化日志或审计内容。停止、达到上限或监控 WebSocket 断开时关闭对应 SSH exec 通道终止远端命令。
- **审计**：每次成功打开日志流写入 `process.logs`（`targetType=process_logs`，`targetId` 仅含 `host:<hostId 或 ->;pid:<pid>;<target>` 摘要并截断到 128 字符）；审计写入失败不影响日志流本身。
- **前端**：日志抽屉仅展示服务端推送的分块，暂停期间在前端缓冲、继续时合并，前端另有 256K 字符缓冲上限与错误码中英文映射；演示模式不建立 SSH 会话，不包含实时日志。

## 数据加密

每条主机记录绑定固定管理员 ID。旧库沿用唯一原所有者，新库使用 `admin`；切换登录来源不重写资料或密文。Worker 使用 AES-256-GCM 加密完整主机资料，包括地址、密码或私钥、服务器指纹和位置。

- 每次加密使用随机 96-bit IV。
- 新写入密文为 `v2.<kid>.<base64 IV>.<base64 ciphertext + tag>`，AAD 为 `edgessh:v2:<kid>:<accountId>:<hostId>`；`kid` 由密钥 SHA-256 前 8 字节派生（或显式配置），用于按版本选择解密密钥。
- 兼容解密历史 `v1.<base64 IV>.<base64 ciphertext + tag>` 密文（AAD 为 `edgessh:v1:<accountId>:<hostId>`）。
- 支持多密钥 `ENCRYPTION_KEYS`（第一项写密钥、其余仅解密）与重加密轮换；步骤见部署文档。未知 `kid` 或 AAD/密文不匹配时解密失败。
- 列表响应不返回连接凭据。

### 加密元数据索引（S-1）

主机/密钥链的**列表展示元数据**（主机名、地址、端口、用户名、认证方式、密钥引用 ID、指纹、主机 CA 公钥、SSH 用户证书公钥行、名称/分组/标签/收藏、位置与系统信息摘要）不再写入 `hosts`/`keychain` 的明文列（迁移 `0010`），而是合并为一份**每账户加密 JSON 索引**，存入 `account_metadata_index`（每账户一行）：

- 密文复用 `v2.<kid>.<iv>.<ciphertext>` 格式与 `ENCRYPTION_KEYS` 密钥体系；AAD 为 `edgessh:v2:<kid>:<accountId>:metadata-index:v1`，绑定账户（防跨账户重放）、固定用途（防与主机 UUID / `keychain:<id>` / `snippet:<id>` 等密文互换）与内容格式版本（`v1`）。行级乐观并发版本 `version` 不进入 AAD，由 SQL `WHERE version = ?` 保证不覆盖并发写入。
- 索引内容为公开元数据白名单（不含密码/私钥/口令/跳板机凭据）与删除引用扫描所需的 host→keychain 引用关系（含跳板机链）。
- **读取路径**（`GET /api/hosts`、`GET /api/keychain`、CLI 令牌 hostIds 范围过滤、密钥链删除引用扫描）只解密这一份索引（一次 AES-GCM），不逐条解密凭据载荷、也不读明文元数据列。基准（Node 24 / WebCrypto，`npm run bench:crypto`）：200 台主机 + 100 把密钥的索引约 122 KB 明文 / 124 KB 密文，单次解密中位约 **0.26 ms**（Free 10 ms CPU 预算的 3%）；对照逐条解密 200 个主机载荷约 **6.9 ms**，索引路径约快 27 倍。
- **写入路径**（主机/密钥链 CRUD、location/system/host-key 更新）在凭据写回成功后同步索引（乐观并发 `WHERE version = ?`，冲突重读重算，最多 4 次；失败不回滚凭据一致性，下次读取按行 `updated_at` 自愈）。
- **迁移与回填**：迁移 `0016` 创建索引表；代码惰性回填——索引缺失或某行过期时，优先用现有公开元数据（迁移前的旧行回退解密载荷一次）构建索引并写入；回填成功后**把旧明文元数据列置 NULL**（保留列结构以便回滚旧版本，不立即 `DROP COLUMN`）。索引损坏或无法解密时从仍可解密的行数据重建（自愈），单行解密失败只跳过该行不影响列表。
- **密钥轮换**：`scripts/rekey.ts` 的 `ENCRYPTED_TABLES` 已包含 `account_metadata_index`，`npm run rotate:encryption` 会一并把索引重加密为新写密钥。
- **威胁模型改善**：D1 泄露或备份外泄不再暴露部署拓扑（主机地址、用户名、端口、证书/指纹）。索引密文无密钥不可读（换密钥解密失败）；明文元数据列保持清空。

所有旧密钥均丢失后，现有密文无法恢复。直接替换 `ENCRYPTION_KEY` 不会自动重加密数据，应按轮换流程保留旧密钥并使用 `npm run rotate:encryption`。

### 大目录后台导出加密（B2 / S3）

大目录后台导出（`folder_exports` / `BACKUPS` 桶 `exports/` 前缀）的 ZIP 对象不再以明文写入 R2，而是由后台执行器在上传前流式分块加密：

- **密钥与信封**：每个导出任务生成随机 32 字节文件密钥，使用现有 `encryptBytes`（`v2.<kid>.<iv>.<ciphertext>`，支持 `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` 多密钥）包装，AAD 绑定账户与用途 `folder-export:key:v1:<taskId>`；包装后的密文仅存 D1 `folder_exports.encryption_key`（迁移 `0029_folder_export_encryption.sql`），`encryption` 标记格式（新导出 `v1`，迁移前旧行默认 `none`）。R2 对象、任务 API、审计、结构化日志与错误信息均不包含文件密钥或包装密钥；缺少加密配置或包装失败时任务失败，不回退明文上传。
- **对象格式**：64 字节头部含魔数 `EDGEXPRT`、版本 `1`、算法 `1`（AES-256-GCM）、固定 1 MiB 分块明文长度、uint64 明文总长与 4 字节随机 salt；其后每块为明文块 + 16 字节 GCM tag（除最后一块外明文块固定 1 MiB）。每块独立 AES-256-GCM，nonce = `salt`（4 B）|| 块序号（uint64 大端），AAD 为 `JSON.stringify(["edgessh:folder-export:v1", accountId, taskId, chunkSize, plaintextSize, chunkIndex])`，绑定格式版本、账户、任务、头部参数与块号。密文总长精确为 `64 + 明文长度 + ceil(明文长度 / 1 MiB) * 16`，上传流使用固定长度并在内存中只保留单块缓冲（约 1 MiB），不整包缓存。
- **下载与 Range**：`size_bytes`、配额、进度、`Content-Length` 与 `Content-Range` 均按明文 ZIP 字节计，`encrypted_size_bytes` 单独记录密文总长。下载加密对象前先校验头部、R2 对象总长（`head`）与 D1 元数据一致并解开包装密钥（故障返回 500 `folder_export_corrupted` / `folder_export_decrypt_failed`）；固定分块使明文 Range 可直接映射到密文块，只读取并解密覆盖 `[start, end]` 的块后按首尾切片返回 200/206，保持断点续传语义。每块读取时校验 GCM tag、AAD、块号与长度，篡改或截断以明确错误中止下载流，不静默输出损坏数据。
- **兼容**：迁移前创建的旧行 `encryption = 'none'` 仍按原明文直读路径（含 Range）下载，并按既有保留期与路由入口有界清理删除；新导出一律为密文。与云端备份快照（C5）同一信任模型：持有 `ENCRYPTION_KEY` / Worker Secret 者可解密未过期导出，不等同端到端加密。

## 不是端到端加密

Worker 是 SSH 客户端，需要在内存中处理明文连接凭据。以下主体属于信任边界：

- 可以修改 Worker 代码并部署的人。
- 可以读取或修改 Worker Secret 的人。
- 可以修改 GitHub Actions 部署凭据的人。
- Cloudflare 账户本身。

因此，EdgeSSH 适合部署在个人或明确受控的账户中，不应把未知第三方部署当作凭据保险箱。

## 目标地址限制

直连模式下 Worker 会经 Cloudflare DoH 解析目标主机并拒绝私人、回环、链路本地等非公网地址，降低 SSRF 和 DNS 重绑定风险。地理定位服务只接收服务器公网 IP，不接收 SSH 用户名、密码、私钥或命令。

解析结果会在每个 isolate/DO 内存中短时缓存（默认 TTL 60 秒、最多 128 个 hostname，键含解析 mode 与 hostname，不写 D1/KV）；仅缓存去重后全部通过公网校验的地址集合，解析失败、部分失败、含私网/保留地址或超过 16 个地址的结果不缓存。缓存只减少重复连接的 DoH 往返，不扩大可连接目标：命中缓存时仍只使用缓存中已校验的地址并重新执行公网校验，短 TTL 用于限制 DNS rebinding 窗口。多地址建连采用 Happy Eyeballs 风格错峰竞速（默认 250 毫秒启动下一个已校验地址，失败立即启动下一路；整体仍受 `CONNECT_TIMEOUT_MS` 约束，胜出后关闭其余 socket），所有参与竞速的地址在发起连接前均已通过 `assertPublicTarget()` 校验，竞速不会连接未校验地址或绕过 SSRF 校验。

本部署对默认的公网目标校验提供以下受控例外或适配边界，均不会放宽任意公网 SSRF：

- **Cloudflare Mesh + Workers VPC**：`isMeshAddress()` 仅接受 `100.96.0.0/12` 的 IPv4 字面量，不做 DNS 解析，也不接受 IPv6 或域名；Mesh IP 永不发送到地理定位服务，位置来自 Mesh 节点连接的公网出口 IP（`origin_ip`）。
- **公网跳板机链（ProxyJump，最多 4 跳）**：Worker 只经 `assertPublicTarget()` 拨号第一跳公网主机；后续跳板机与最终目标都必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 后缀域名，拒绝公网地址与 Mesh 地址，仅作为上一跳已认证会话上的 `direct-tcpip` 通道参数逐级发送。链中 `host:port` 不得重复，每跳与目标各自独立进行 SSH KEX、认证、主机指纹/主机证书校验（1 起始 `hopIndex`），各跳信任状态互不污染，任一跳失败或取消会清理整条链。建议在每跳跳板机用 `AllowTcpForwarding yes` + `PermitOpen` 限定可达的下一跳或目标。
- **CLI 本地转发与反向隧道（`forward`，CLI 0.26.0+；`--remote` 反向隧道为 0.28.0+，`ssh -R` 等价）**：本地转发（`--local`/`--socks`）下 CLI 只监听本机回环地址（`127.0.0.1`/`::1`/`localhost`），每个本地 TCP 连接作为参数映射为当前已认证 SSH 会话上的 `direct-tcpip` 通道；Worker 不直接拨号转发目标，目标主机名/端口经长度、空白/控制字符与 1..65535 校验后由远端 SSH 服务器解析并连接，因此受远端 SSH 的 `AllowTcpForwarding`/`PermitOpen` 与网络权限约束，不受 Worker 侧公网 SSRF 地址校验限制，但也不新增 Worker 出站 TCP socket。反向隧道（`--remote`）由远端 SSH 服务器经 `tcpip-forward` 监听，绑定受远端 sshd `AllowTcpForwarding`/`PermitListen`/`GatewayPorts` 约束（绑定失败即报错，不绕过远端策略）；连入的 `forwarded-tcpip` 通道由 Durable Object 通知 CLI 桥回本机目标，该目标只允许回环或内网地址（`localhost`、`127.0.0.0/8`、`::1`、`10/8`、`172.16/12`、`192.168/16`、`fc00::/7`），CLI 与 DO 双侧校验，防止隧道被用于访问任意外网。SOCKS5 仅支持无认证 CONNECT（IPv4/域名/IPv6），BIND/UDP ASSOCIATE 以 `0x07` 拒绝，不支持 UDP 或非回环监听。Durable Object 内的 `ForwardBridge` 每会话限制 24 个在途通道（本地与反向合计）、单帧 64 KiB、双向各 256 KiB 流控窗口；EOF/关闭按通道清理本地 socket 与 SSH 通道，不落盘、不写审计、不创建后台任务，SSH/CLI 结束时全部通道与远端监听随会话关闭。
- **CLI 原生 SFTP 适配（`edgessh-sftp`，CLI 0.27.0+）**：作为 OpenSSH `sftp -S` / 9+ SFTP 模式 `scp -S` 的 `-S` 程序，仅接受 `-s` 与 `sftp` 子系统并过滤 OpenSSH 传入的无害传输选项，拒绝 `-i`、旧式 scp 协议（`scp -O`）、exec 与未知参数；目标主机优先取 `EDGESSH_HOST`，否则取 OpenSSH 目标主机名去掉 `user@` 并可匹配的唯一已保存主机，OpenSSH 目标里的用户名/端口/`-o` 不参与拨号或认证，凭据、指纹/主机 CA、ProxyJump/Mesh 仍沿用所选主机。它在现有 `/api/sftp` 附件 WebSocket 的 SFTP 子系统通道上受控透传原始字节：Worker 只校验帧长/信用与累计输出确认、维护 SSH 本地窗口并解析远端 `exit-status`/`exit-signal`，不解析 SFTP 操作或路径、不做 D1 每帧查询、不写审计、不落盘、不创建后台任务；文件访问范围、权限和远端策略完全由所选主机的 SSH 账号与 OpenSSH 客户端决定。单次硬时限 600 秒，不重试/不续传，超时或断开即关闭通道与会话；受限 CLI 令牌仍要求 `sftp` 操作并允许所选主机。该例外不绕过 Worker 侧公网 SSRF 地址校验（SSH 目标仍按既有规则拨号），也不适用于更广的原生 `ssh`/`rsync`/旧式 scp 协议。
- **Web Push 出站（S8，防 SSRF）**：`push_subscriptions` 的订阅 endpoint 在创建接口（`POST /api/security/push/subscriptions`）与每次发送（`deliverPush`）前各校验一次，非法端点返回 400 `invalid_push_endpoint` 与明确中文错误，发送时则按 `invalid_endpoint` 跳过且不抛出未捕获异常。校验要求 `https:`、默认 443 端口（拒绝显式非默认端口）、无用户信息与片段、无空白/控制字符、长度 ≤4096；主机名先经既有 `isPrivateAddress()` 拒绝私有、回环、链路本地、云元数据等保留地址（含 IPv4/IPv6 字面量、`localhost`、`.internal` 等），再限定为已知浏览器推送服务白名单：FCM `fcm.googleapis.com`（兼容旧版 `android.googleapis.com`）、Apple `*.push.apple.com`（`web.push.apple.com`）、Mozilla `*.push.services.mozilla.com`（`updates.push.services.mozilla.com`）与 Windows WNS `*.notify.windows.com`。出站请求固定 `redirect: 'manual'`，遇到 3xx 不跟随并记录 `cron.webpush_failed`（`errorCode: redirect_blocked`）后跳过。这里选择静态主机名白名单 + 地址字面量校验，而不在每次发送时调用 DoH 解析目标主机：白名单域名均由推送服务商控制、不存在攻击者可控 DNS，静态白名单已阻止 Worker 被用于探测任意内网或第三方服务，同时避免额外的 DoH 子请求配额与解析故障影响既有 Cron/定时任务推送路径。

加密私钥（OpenSSH 新格式 bcrypt KDF + AES-CTR/CBC，或 PKCS#8 PBES2/PBKDF2 + AES-CBC）的口令与私钥一并经 AES-256-GCM 加密存 D1，认证后从内存清零；可选 OpenSSH 用户证书随主机或密钥链凭据保存，使用时会先校验证书内嵌公钥与私钥匹配；网页端不支持旧式 OpenSSL 加密 PEM 与 SSH Agent；CLI 可通过 `--agent` 使用本机 SSH Agent，私钥不离开本机。

主机证书验证仅在 KEX/Rekey 时执行一次：主机记录或跳板机可选保存 CA 公钥（公钥随主机资料加密存储），配置后客户端优先协商主机证书算法，并校验 CA 签名、有效期、主机名 principal（支持 `*` / `?` 通配）、critical options（拒绝任何未支持的 critical option）与 reserved 字段；RSA CA 仅接受 `rsa-sha2-256` / `rsa-sha2-512`，明确拒绝 `ssh-rsa` SHA-1 证书签名。证书首次出现且通过 CA 验证时无需固定指纹即信任；若已有固定指纹，仍以证书内嵌的普通主机公钥计算指纹并强制匹配，证书续期轮换而不更换主机密钥时不会触发指纹变化。验证不增加会话时长或长期后台通道。

keyboard-interactive / MFA 的提示与用户输入只在当前会话的 Durable Object 内存中处理，不写入 D1 或事件日志；网关下发与回传的控制帧会校验提示 ID、数量、类型与长度。单次提示 5 分钟无响应或会话关闭即中止，最多 16 轮；已保存密码仅在无附加上下文的单密码提示中自动复用一次，partial success 后的后续因素必须由用户输入。

目录递归传输同样按受控路径处理：远端目录名拒绝控制字符、路径分隔符、反斜杠与 `.`/`..` 段，递归遍历只处理服务器列表返回的目录与普通文件，跳过符号链接与特殊文件；下载到本地时逐段校验并核对绝对路径仍位于目标根目录内。网页目录下载由服务端流式生成无压缩 ZIP，ZIP 条目名拒绝绝对路径、`..`、控制字符和反斜杠，避免目录穿越；`/api/sftp-download` 仅接受已登录账号的同源 GET，必须携带属于该账号会话的 SFTP 附着令牌，响应设置 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 与 `Content-Disposition: attachment`，不把文件内容暴露给页面脚本。`sftp_mkdirp` 拒绝 `..` 段，并逐级 `lstat` 确认已存在的路径组件是目录而非符号链接或普通文件；不会跟随符号链接写入目标树之外。

SFTP 权限修改同样走受控的远端 SFTP 通道：`sftp_chmod` 仅接受整数权限位 0..07777；网页权限对话框只允许 3–4 位八进制权限位修改文件/目录（不提供符号链接 chmod），是否允许修改及是否跟随符号链接由远端服务器语义和 SSH 账号权限决定；网页递归上传、下载和删除不跟随符号链接，避免通过链接写入目标目录之外。所有 SFTP 响应仍经过 JSON 编码与路径校验，不把远端返回值直接插入 HTML。

- **SFTP 属主修改（chown）与审计**：`sftp_chown` 要求已登录账号的 SFTP 辅助通道（浏览器会话或具备 `sftp` 动作的 CLI 令牌），参数只接受路径与可选数字 `uid`/`gid`（0–4294967295 的整数，至少一个），经 SFTP v3 `SETSTAT` 的 `UID_GID` 属性提交；缺省一方由服务端 `lstat` 当前值补齐，不解析用户名/组名、不执行远端 shell 命令。修改属主属于敏感操作：服务端拒绝修改符号链接本身或经由软链祖先的路径，把远端权限不足（status 3）、服务器不支持（status 8）与路径不存在（status 2）分别映射为 `chown_permission_denied`/`chown_unsupported`/`chown_not_found`（保留原始 SFTP 状态码），绝不静默成功；成功后写入 `sftp.chown` 审计，目标标识仅含主机、uid、gid 与路径（截断至 128 字符，不含凭据或文件内容）。审计由 Durable Object 通过 `waitUntil` 异步写入，写入失败不影响主操作。CLI `edgessh chown` 复用同一 `sftp` 控制消息与令牌动作门控。
- **远端 ZIP 解压安全边界**：`sftp_extract` 同样要求已登录账号的 SFTP 辅助通道（CLI 令牌需 `sftp` 动作），只接受远端普通文件作为压缩包与绝对目标目录，不新增 Worker 路由或外部依赖。解析器（`zip-extract.ts`）只读取中央目录与局部头，拒绝绝对路径、`C:` 盘符、`..`/`.`/空路径段、反斜杠、控制字符、超长条目名与超深路径，拒绝符号链接条目（Unix mode `S_IFLNK`）、加密条目、ZIP64、多卷、未知压缩方式、重名条目与目录携带数据；条目数（≤2000）、单条目/总解压/压缩包大小（各 64 MiB）、目录深度（≤64）与压缩比（≤100:1）超限即失败，防止 zip bomb 耗尽 Worker 内存与 CPU。写入阶段逐级确认父目录与目标目录是真实目录（`lstat`，拒绝符号链接祖先/符号链接目标），目标已存在任何同名文件/目录/链接时在写入前整体拒绝，不覆盖既有内容；每个文件先写入目标目录内的隐藏临时文件 `.cf-webssh-extract-*`，校验声明大小与 CRC32 后以 SFTP v3 `RENAME` 原子落位，任一条目失败会清理本次写入的临时文件、已落位文件与新建目录。解压成功后写入 `sftp.extract` 审计（仅主机、条目数、压缩包路径与目标目录，截断至 128 字符），失败返回受控错误码（`extract_*`）且不写成功审计。
- **mtime 保留的边界**：上传/下载/解压的 mtime 保留均为尽力而为：`SETSTAT` 不支持或本地文件系统拒绝设置时间时只记录不含路径的受控结构化日志 `sftp.mtime_preserve_failed`，不会把失败伪装成传输成功，也不阻断主流程。浏览器原生下载响应仅附带 `Last-Modified` 头，网页脚本无法修改浏览器保存文件的磁盘 mtime；CLI `get` 使用本地 `utimes` 设置，`--no-preserve-mtime` 可关闭。

CLI 单文件传输的权限与类型边界：`sftp_upload_start` 的 `permissions` 只接受整数普通权限位 `0..0777`；`put` 新建远端文件使用源普通权限位由远端 umask 裁剪，覆盖已有普通文件保留目标权限，覆盖前用 `lstat` 拒绝符号链接、目录与特殊文件作为目标，避免顺着链接写到目标路径之外；非覆盖写仍先确认目标不存在且在落位前复查。`get` 只读取远端普通文件（远端符号链接源按 SFTP STAT/OPEN 语义跟随到目标），下载响应仅回传掩码后的普通权限位 `0..0777`；CLI 新建本地文件按远端权限位与本机 umask 裁剪，覆盖已有普通文件保留本地权限，`--force` 遇到本地目标符号链接会替换链接本身而不跟随到链接目标（类似 rsync，避免写入任意链接指向路径）；本地目标为目录或特殊文件时明确拒绝。权限设置失败会报错而不静默降级，旧服务端未返回权限时 `get` 新建本地文件保持 0600。

单文件下载与上传同样有界：服务端单文件和 CLI `get` 均限制 2 GiB，网页目录 ZIP 打包下载单独限制合计 64 MiB；下载使用最多 8 块（每块 64 KiB）的有界预读窗口并按序发送，不按文件体积预分配内存。同一 SFTP 会话同一时间只允许一个下载/在线文本读取任务，单次下载最长 24 小时；超时、取消、读失败或流关闭都会释放远端文件句柄并向客户端返回明确错误。CLI 下载按已收字节偏移续传并校验远端大小/mtime，重试默认 3 次且硬上限 10 次（总时限内），认证、权限、冲突与超限错误不重试，持续失败的退避可由 `--timeout` 信号中断。

CLI `exec` 标准输入与输出同样受有界流控约束：只有显式 `--stdin`/`--stdin-file` 才接受二进制输入帧（单帧 64 KiB、默认累计 16 MiB、`--max-stdin` 最高 64 MiB、服务端队列 1 MiB），输入只转发给当前 exec 通道，不落盘、不写入日志，并在 EOF 或会话关闭时清理。输出经带 stdout/stderr 标签的原始二进制帧返回，客户端每确认 512 KiB 才补充 SSH 本地窗口，累计受 `--max-output`/`maxOutputBytes` 约束（默认 1 MiB/16 MiB，绝对上限 64 MiB），超限或断开即中止。`--env` 值只在当前会话内存转发给 SSH 服务器，不写入 D1、日志或审计，会话关闭时清除；`exec` 命令与输出也不做审计记录。

CLI `git-ssh`（0.24.0+）复用同一条有界 `exec` 通道提供 `GIT_SSH_COMMAND`/`core.sshCommand` 适配器，不新增 Worker、Durable Object、PTY、常驻代理或后台连接。连接前只接受单行 `git-upload-pack`/`git-receive-pack` 命令（UTF-8 ≤4096 字节、不含 NUL/换行），拒绝任意其它命令、选项注入或自定义 pack 程序；若 Git 的自动变体探测传入 `-G`，会在连接前失败并由 Git 回落到 simple。stdin/stdout/stderr 以原始二进制流透传且仍受服务端 64 KiB 帧、客户端 512 KiB 流控确认与输入与 stdout+stderr 合计输出各最高 64 MiB（`git-ssh` 默认即 64 MiB，可用 `--max-output`/`--max-stdin` 调低）约束；默认与最长会话 600 秒，不自动重试、不续传，CLI 自身错误只写 stderr 并以 usage/auth/remote 退出码区分，避免污染 Git 协议 stdout。`--host` 指定 EdgeSSH 主机；未指定时仅取 Git 远端主机名去掉 `user@`，Git URL 内的 host/user/port 不参与拨号、认证、凭据或跳板机选择，实际连接沿用所选主机的凭据、指纹/主机 CA、ProxyJump/Mesh 与 `--agent` 规则；不使用 `--json`、`--stdin`/`--stdin-file`、`--env`、`--retries` 或 `--force`，也不支持 Git LFS 的 SSH 鉴权通道和 `git-upload-archive`；不记录 Git 命令、路径或 pack 内容审计。
CLI 非交互命令不会把认证提示或进度混入标准输出，也不会等待终端输入：遇到 keyboard-interactive/MFA 或 agent 签名失败时以 `auth` 类别明确失败并只写 stderr；只有 `login` 的浏览器/令牌流程与交互式 `connect` 需要用户交互。CLI 自身错误使用固定类别退出码（`usage` 2 / `auth` 3 / `remote` 4 / `transfer` 5），`--json` 错误仅在 stderr 输出单行 `{"error":"...","kind":"..."}`，stdout 只保留命令结果或文件字节。

二次验证（可选 TOTP）在后端强制校验，而不是仅依赖前端提示：启用后，服务端解析连接的 `POST /api/connect`（与读取主机/跳板机凭据同级）、主机凭据读取、跳板机逐跳凭据读取、密钥链私钥导出、删除主机与删除密钥链接口，以及主机更新中对地址、端口、用户名、认证方式、凭据/口令、证书、指纹、主机 CA 或跳板机链的变更都要求 `X-Step-Up-Token` 短期令牌（只改名称/分组等展示字段不受影响）。令牌由会话/step-up 签名密钥（优先 `SESSION_SIGNING_KEYS`/`SESSION_SIGNING_KEY`，未配置时回退 `ENCRYPTION_KEY`）经 HKDF 按 `step-up-token` 用途派生密钥签发（issuer `edgessh`、audience `edgessh:step-up:<accountId>`、5 分钟过期、随机 `jti`，JWT header 带 `kid`；旧无 `kid` 令牌按 `ENCRYPTION_KEY` 派生密钥回退兼容）；**绑定当前调用方会话**：令牌签发与校验都会比对会话 `sid`（GitHub 浏览器会话取 Cookie JWT 的 `jti`；无 `jti` 的旧 Cookie / CLI bearer 令牌 / Cloudflare Access 模式双方均为空，兼容既有路径），`sid` 不一致或缺失绑定即拒绝，防止把令牌用于其他设备。令牌同时**单次使用**：敏感操作校验通过后把令牌 `jti` 记入 D1 `step_up_uses`（主键、账号、过期时间），同一令牌第二次使用返回 403 `step_up_reused`（D1 不可用时安全优先返回 503 `step_up_store_unavailable`，fail-closed）；过期行在每次签发令牌时顺带清理；启用可选定时任务（默认关闭）时也会由清理任务有界删除，见「定时任务入口与 Webhook 安全」。每敏感操作一次 D1 写入仍属低频。TOTP 密钥与失败/锁定状态以 AES-256-GCM 加密保存到 D1 `workspace_security`。**TOTP 注册/替换同样受 step-up 保护**：账号已启用任一 MFA 因子（如已注册 Passkey）时，`POST /api/security/otp/enable` 需携带有效的 `X-Step-Up-Token`（可用现有 TOTP、Passkey 或恢复码换取），防止被盗会话在原有因子之外加装攻击者的 TOTP；只有完全没有 MFA 因子的账号保留首次注册免 step-up（否则无法自举）。已有 TOTP 时仍返回 409 并提示先关闭；`POST /api/security/otp/disable` 继续校验当前 TOTP 验证码，关闭后若仍有 Passkey 等因子，再次注册 TOTP 仍需新的 step-up。验证码错误 5 次锁定 5 分钟，锁定期间返回 429；TOTP 校验允许前后 1 个 30 秒时间窗，每个时间步的验证码只能成功使用一次（`lastUsedStep` 防重放，重放不累计失败次数）。管理审计日志仅追加动作类型、目标类型/ID、来源类别（`web`、`access`、`cli:<令牌名称>` 或 `cli`，旧记录为空）与时间，不保存凭据、请求体、命令、Cookie、令牌、IP 或 User-Agent；日志写入失败不影响已授权操作，避免因审计存储故障阻断管理。`POST /api/connect` 在成功解析凭据后按等价可追溯口径记录 `host.credentials.read`（含跳板链时另记 `host.jump_credentials.read`）以及受采样控制的 `session.create`，只记录动作、主机 ID 与来源标签，不记录凭据；审计查询、筛选、导出与保留窗口详见下文「审计日志」。网页端 5 分钟令牌只存当前页面内存，收到 401 或退出登录即清除；CLI 只通过 `EDGESSH_STEP_UP_CODE` 读取当前验证码，令牌只在进程内存使用，不写入配置或输出。

Passkey（WebAuthn）与一次性恢复码作为可选增强叠加在上述二次验证之上，不强制启用：

- **Passkey 注册与校验**：注册/登录/step-up 均由服务端签发一次性 challenge（随机 32 字节，D1 `webauthn_challenges` 保存，TTL 5 分钟，校验时原子删除），并校验 `clientDataJSON` 的 `type`、`challenge` 与 `origin`（`APP_ORIGIN`）、`authenticatorData` 的 `rpIdHash`、UP/UV 标志、签名与 `signCount`。验签使用标准 WebCrypto：ES256（P-256，DER 转 raw）、RS256 与 EdDSA（Ed25519）；仅接受 `-7`/`-257`/`-8` 算法。服务端仅保存 credentialId、公钥、算法、签名计数器、名称、传输方式与创建/最后使用时间（迁移 `0018c_webauthn_credentials.sql`），不保存私钥。注册使用 `none` 证明策略，接受任意 attestation 格式但不验证 attestation 签名（与多数自托管场景一致，避免引入重量级依赖）。`signCount` 双方均非 0 时必须严格递增（旧计数器相同则拒绝重放），均支持同步 passkey 的 0 计数器。公钥算法与 CBOR/COSE 解析为自实现，未新增第三方依赖以控制 Workers Free 包体与 CPU 预算。
- **Passkey 作为登录二次因子**：账号注册任意 Passkey 后，GitHub/OIDC 回调不再直接签发正式会话，而是签发 5 分钟短期待验证 Cookie（`__Host-edgessh-login`，仅含账号与 `sessionJti`）并跳转 `/?login=mfa`；前端随后调用 `POST /api/auth/login/options` 获取可用方式与 Passkey challenge，通过 `POST /api/auth/login/verify` 校验 Passkey 断言、TOTP 或恢复码后才签发正式会话并清除待验证 Cookie。未注册 Passkey 的账号保持原有 GitHub 登录流程；移除最后一个 Passkey 后自动回退普通登录（若仍有 TOTP 则保留 TOTP step-up）。登录二次验证仅影响网页 GitHub 会话，CLI 令牌不受影响。
- **一次性恢复码**：账号可生成 10 个恢复码（每个 10 字节随机数经 Base32 编码为 16 字符，显示为 `XXXX-XXXX-XXXX-XXXX`），仅以域分离 SHA-256 哈希保存到 D1 `recovery_codes`（迁移 `0019_recovery_codes.sql`），明文只在生成时显示一次。每个恢复码只能成功使用一次（原子 `used_at` 更新），可用于登录二次验证与 step-up；重新生成会作废旧码。生成恢复码需要已启用二次验证并通过 `X-Step-Up-Token`；Passkey/TOTP 全部不可用时可用恢复码恢复访问。恢复码耗尽后仍可通过 TOTP/Passkey 验证并重新生成；关闭最后一个主因子时会清理全部恢复码。
- **失败限制与审计**：Passkey 断言失败、TOTP 错误与恢复码错误共用 `workspace_security` 的失败计数，连续 5 次锁定 5 分钟（返回 429）；锁定期间无法创建登录/step-up challenge。Passkey 注册/移除、恢复码生成/使用与登录二次验证均写入审计日志（不记录恢复码、challenge 或断言内容）。Passkey 与恢复码均不参与 Cloudflare Access 模式或 CLI 令牌登录。

CLI 加密备份（`export/import`）在本地处理敏感数据：导出时从受认证的既有 API 获取主机/跳板凭据与密钥链私钥，立即在 CLI 本机以强口令派生密钥（`scrypt N=32768,r=8,p=1`、16 字节盐）并用 `AES-256-GCM`（随机 12 字节 IV、认证 tag、AAD `edgessh-backup:v1`）加密，只有密文写入备份文件（POSIX 0600、临时文件原子 rename）；口令仅来自 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file`，不进入 argv、配置、日志、备份文件或网络请求。导入时严格校验 envelope 版本/KDF 参数/密文认证/字段白名单/大小限制/密钥链引用，防止原型污染式字段或缺失 keychain 引用；只通过既有 `/api/keychain` 与 `/api/hosts` 写入，服务端重新校验并用 D1 密钥重新加密；`--dry-run` 不写任何资源。备份文件等同全部主机与密钥链秘密的离线副本，必须使用强口令、与口令分开保管并限制文件权限；弱口令可被离线暴力破解，导入非事务、失败可能部分创建。不会导出 CLI 登录令牌/cookie 或 Durable Object 数据，也不改变单管理员信任边界。

云端加密备份与一键恢复（C5 / C1）：快照用 `ENCRYPTION_KEYS` 当前写密钥以 `v2` AES-256-GCM（AAD 绑定账户与 `backup:snapshot:v1`）整体加密写入 R2 `BACKUPS` 桶，`backup_jobs` 只保存时间/大小/计数/结果，不保存凭据明文。`POST /api/backups/:id/restore` 是破坏性恢复：body 必须显式 `{ confirm: true }`（缺失返回 400 并提示破坏性；请求体 ≤4 KiB 且拒绝未知字段），要求 `manage` 级权限（CLI 令牌需 `manage`），启用 MFA 时要求 `X-Step-Up-Token`（与下载/导出私钥同级、单次使用），并受账号+IP 限流 `backup-restore` 约束；`GET /api/backups/:id/preview-restore` 与 `dryRun: true` 只返回每表 `{ current, snapshot, toAdd, toUpdate, toDelete }`，不写库、不写审计。恢复前先按 `(id, account_id)` 读取当前账户快照（跨账户/不存在统一 404），校验信封/内层格式与版本（显式拒绝未来版本）、账户归属、AES-256-GCM 认证、信封 ≤48 MiB / 明文 ≤32 MiB 与五表行数上限，并对每条记录做结构校验；篡改、截断、错误密钥、非法条目、超限等预检失败**不写 D1、不写审计**。写入仅覆盖快照覆盖的五张表（`hosts`/`keychain`/`snippets`/`forward_rules`/`scheduled_jobs`）的当前账户行：`hosts`/`keychain`/`snippets` 按快照源 ID 增改删，`forward_rules`/`scheduled_jobs` 全删重建并保留快照主机/片段引用；`audit_log`、`workspace_state`、`workspace_security`（MFA/Passkey/恢复码）、`cli_tokens`、会话、录制、批量/备份/导出任务、cron 状态等快照外表绝不回滚或删除，当前登录态与 CLI 令牌保持有效；密钥链公钥/指纹重新派生，恢复后的凭据行用当前活跃写密钥重新加密（旧快照只需旧 `kid` 仍在 `ENCRYPTION_KEYS` 即可解密）。主机恢复时还原 `tags` 与 `hostPublicKey`，`locationHostId` 只保留指向快照内其他主机且非自身的引用（悬挂/自引用丢弃，`location` 重置为 `null`，会话放置按 `sessionPlacement`/GeoIP 重新推导）。写入按 `keychain → hosts → snippets → forward_rules → scheduled_jobs` 分表调用 D1 `batch()`（每表批内原子，跨表失败保留已提交前置表），清空 `hosts`/`keychain` 的 0010 遗留明文元数据列并清除 `account_metadata_index` 派生索引、当前账户 `host_certificates` 观测及被删主机的 `cron_host_status`/`host_health_state` 状态缓存；写入成功或写入阶段失败记录 `backup.restore` 审计（目标 `backup:<快照ID>`、来源按现有分类，经 S6 哈希链追加，不修改/删除既有审计行；迁移 0031 的 `details` 记录 `{ ok, snapshotId, tables, error? }` 含快照 ID 与各表计数，失败时 `ok=false` 并附错误摘要，详情参与 HMAC 链校验）；恢复后各表变更计数同时随响应 `tables` 返回。完整语义与上限见 [云端加密备份](/features/c5-backup-r2) 与 [支持范围与限制](/reference/limits)。
CLI SSH Agent 认证（`--agent`）只把本机 agent 中的公钥 blob 与签名结果带到 Worker，私钥始终留在用户本机 SSH agent 中，不写入 CLI 配置、D1 或 Worker 内存；Worker 仅发送待签名的 SSH 认证请求数据，CLI 会校验该数据必须是针对当前用户名、所选公钥、`ssh-connection` 和所选算法构造的 `publickey` 认证请求，且只能使用已选择的本机 key 签名（RSA 仅允许 `rsa-sha2-256`/`rsa-sha2-512`，拒绝旧 `ssh-rsa` SHA-1）。CLI 不读取目标主机存储的密码/私钥凭据，也不把这些凭据发送给 Worker；ProxyJump 目标主机可用 agent，跳板机各 hop 仍使用其已保存的独立凭据（agent 不用于跳板机 hop），目标凭据与跳板机凭据仍是不同信任边界。agent 签名请求限时 60 秒、数据/签名大小有上限。信任边界仍是用户自己的 EdgeSSH Worker 能够请求该 key 为当前主机的 SSH 用户公钥认证请求签名，因此只应对可信站点使用 `--agent`；本机 agent 的解锁、key 权限与用户确认由用户的 SSH agent 管理。

PWA 离线外壳的信任边界与在线页面不同：Service Worker（`frontend/public/sw.js`、`pwa-sw-policy.js`）只处理同源 GET 静态请求，缓存没有 Cookie / 凭据的回退外壳与内容哈希静态资源；它从不拦截或缓存 `/api/*`、`/auth/*`、`/cli-auth`、`/_forward/*` 与 SSH/SFTP/进程 WebSocket，也不缓存带 `Authorization`、`Range`、`Set-Cookie` 的请求。Service Worker 与策略模块自身不进入缓存，更新由浏览器校验脚本内容；manifest 与图标是公开静态文件，离线提示横幅与安装提示不携带任何服务端数据。缓存位于浏览器 Cache Storage，可在清除站点数据或卸载 PWA 时移除，不增加 Worker / D1 / Durable Object 的存储或定时任务。

## 请求限流存储

受保护入口（会话票据 `/api/session` 与 CLI 服务端解析连接 `/api/connect` 共用 `session` 规则，60 次/分钟，IP + 账号维度；CLI 授权兑换、WebSocket 升级、安全验证等）在鉴权/解密/Durable Object 调用之前按 IP 与账号双维度固定窗口限流；只有 `CF-Connecting-IP` 被视为可信来源 IP（Worker 不会回退信任 `X-Forwarded-For` 或其它请求头）。判定超限返回 `429 + Retry-After`，不执行后续昂贵操作。

- **Remote MCP（`/mcp`）**：IP 维度（`mcp`，120 次/分钟）在令牌校验与 JSON-RPC 处理之前检查，保护 D1 令牌校验与 DO 调用；鉴权后的账号维度（`mcp-token`，60 次/分钟）按单管理员工作区账号计数，不存明文令牌，在请求体读取与工具派发之前检查。超限按 HTTP/MCP 约定返回 `429 + Retry-After`（JSON-RPC error，`-32000`）。`runbook` 工具仍额外复用 `batch-exec` 规则（20 次/分钟，IP + 账号）。
- **主机凭据读取**（`POST /api/hosts/:id/credentials`、`/jump-credentials`）：账号 + IP 双维度（`host-credential-read`，600 次/分钟），在解密、step-up 与审计之前检查；额度放行全量备份导出（最多 200 台主机 × 2 次读取/跳板逐跳），避免误伤正常使用。
- **主机写操作**（`POST/PUT/PATCH/DELETE /api/hosts*`，含创建、更新、删除、批量与导入）：账号 + IP 双维度（`host-write`，600 次/分钟），在 D1 写/加密之前检查；额度放行备份恢复的顺序逐台创建（最多 200 台），避免误伤正常使用。
- **云端快照恢复**（`POST /api/backups/:id/restore` 含 `dryRun`、`GET /api/backups/:id/preview-restore`）：账号 + IP 双维度（`backup-restore`，10 次/分钟），在读取 R2、解密、step-up 与 D1 写之前检查；恢复本身为一次性批量写入，额度同时覆盖预览与失败重试。S20 的 `host-status-batch`（`POST /api/hosts/status`，60 次/分钟）使用独立规则名与计数键，两条规则共存互不覆盖。
- **告警渠道写入与测试发送（C7）**：`POST/PUT/PATCH/DELETE /api/alert-channels*` 与 `PUT /api/alert-routes` 使用账号 + IP 双维度 `alert-channel-write`（120 次/分钟）；`POST /api/alert-channels/:id/test` 使用独立 `alert-channel-test`（20 次/分钟），在解密、step-up 与出站请求之前检查，避免把测试入口用作外部请求放大器。
- **混合计数（内存 + D1）**：每个 isolate 在内存中为每个 key/窗口维护一个桶 `{ shared, local }`——`shared` 是最近一次观察到的 D1 共享计数（窗口内只作单调下界），`local` 是本 isolate 已放行但尚未聚合写入 D1 的精确增量。判定使用 `shared + local`，因此单 isolate 内计数精确、阈值行为与旧实现一致。
- **写放大收敛**：旧实现每个受保护请求执行一次原子 UPSERT（写放大 1/请求，Free 计划 D1 写配额约 10 万/日很快被单账号高频使用耗尽）。现在每个 key/窗口首次访问做一次 `SELECT`（廉价读配额，Free 约 500 万/日），之后每累计 `F = 8` 次请求才做一次增量 UPSERT（`count = count + delta`，窗口变化时重置为 delta）。实际写放大 ≈ 1/F，100 次请求约 12 次 D1 写而非 100 次。
- **最坏超额上界**：跨 isolate 共享同一 D1 时，各 isolate 尚未 flush 的增量最多 `F - 1`，因此最坏超额 ≤ (并发 isolate 数) × (F - 1)。即限流仍是"宽松上界"而非全局精确计数；如需更紧，可下调 `RATE_LIMIT_FLUSH_EVERY`（测试可注入，1 时退化为每请求写）。
- **fail-open**：D1 读或写异常时记录结构化错误日志（`rate-limit.check_failed`，`errorCode: fail_open`）并放行当前请求，带外限流不阻断认证/解密/Durable Object 调用。init 读失败时不保留内存桶（下次请求重试），flush 失败时丢弃未落盘增量，故障期间不累积不可持久化的状态。
- **内存有界**：每个 isolate 内存桶上限 `RATE_LIMIT_MAX_BUCKETS = 4096`，超过时先驱逐已过期窗口的桶，仍满则驱逐最旧，避免无界增长与内存泄漏；`expires_at` 由 SQL 与内存窗口共同推进。
- **安全决策不依赖未完成写入**：可选 `ctx.waitUntil` 异步 flush 不改变判定——放行/拒绝只依据已确认的 `shared + local`，未完成的异步写不影响本次决策。

## 主机健康历史

主机健康历史默认关闭（`HOST_HEALTH_ENABLED`，默认 `false`）。启用后由 Cron 每 5 分钟轮转探测少量主机、`HostHealthDO` 聚合、批量写入 D1；它复用现有 TCP 端口探测能力（`src/backend/host-status.ts` 的 `hostProbeTarget`/`probeHostTarget`），不读取主机凭据、不建立 SSH 会话、不发送用户名或命令。

- **数据最小化**：D1 `host_health_daily`/`host_health_events`/`host_health_state` 与 DO 存储只保存主机 ID、账号 ID、时间、状态、延迟累计/直方图、离线事件时间与时长、受控探测明细（`target`/`gateway`/`mesh` 或错误类别）以及连续离线/告警状态，不保存每次探测的原始记录、主机地址、用户名、密码、私钥或终端/SFTP 内容。日聚合按天保存，查询返回的也是聚合结果与离线事件，不返回原始采样。
- **查询授权与隔离**：`GET /api/host-health/<hostId>?range=24h|7d|30d|90d` 与其它受保护 API 一样先验证登录身份；CLI 令牌需要 `read` 操作且主机范围允许，否则按 404 处理，避免泄露主机是否存在。查询始终带账号条件 `account_id = ?`，跨账号、未知主机返回 404；非法 `range` 返回 400，非 GET 返回 405。历史数据只通过该接口读取，响应设置 `Cache-Control: no-store`，只读不产生 D1 写入。
- **提醒与 Webhook**：阈值告警（连续离线 N 次、滚动窗口在线率低于阈值、恢复、降级与降级恢复）在 DO 聚合后判定，经可选 Webhook 通知。若当前账户配置了启用且订阅对应事件（`host_offline`/`host_recovered`/`host_health_degraded`）的 UI 渠道（C7），告警按账户与事件发往匹配渠道并跳过环境变量发送；未命中时回退既有环境变量路径。Webhook 地址必须为 `https://`，拒绝非 HTTPS URL；环境变量优先 `HOST_HEALTH_WEBHOOK_*`，兼容回退 `CRON_WEBHOOK_*`（`URL`/`TYPE`/`TOKEN`/`CHAT_ID`/`RETRIES`/`RETRY_DELAY_MS`），`TOKEN` 等敏感值应通过 Wrangler Secret / 控制台 Secret 配置，不写入仓库。通知载荷只包含截断 `hostHash`（`SHA-256(accountId:hostId)` 的截断哈希）、告警类型、连续离线次数/在线率/阈值与汇总数量，以及中文摘要；**不包含**主机名、地址、端口、账号、主机 ID 原文、凭据或探测明细。Webhook 请求带 5 秒超时、最多重试 5 次（默认 2 次、退避 250ms），失败日志 `host_health.webhook_failed` / `alert_channel.send_failed` 只记录事件、阶段、错误类别与重试次数，不记录 URL、令牌或响应体；未配置 Webhook 或 URL 非法时跳过发送并继续采样。告警去重状态保存在 DO/D1 状态行（连续离线告警每次离线周期只发一次，恢复后重置；降级告警有冷却时间），不新增 DO alarm 或独立队列。
- **保留与清理**：保留期由 `HOST_HEALTH_RETENTION_DAYS` 配置并强制夹在 30–90 天（默认 90）。Cron 每 24 小时通过 `host_health_meta` 节流执行一次分批清理，删除过期日聚合、过期离线事件以及已不存在主机的状态行，每批最多 500 行；清理失败只记录 `host_health.cleanup_failed` 并保留数据，不阻塞探测与查询。
- **日志边界**：结构化日志只记录事件名（如 `host_health.probe_failed`、`host_health.do_failed`、`host_health.store_failed`、`host_health.cron_failed`）、阶段、错误类别与哈希后的主机标识，不记录账号 ID、主机地址、Webhook 目标或探测结果原文。健康探测不写审计日志，也不记录每请求或每帧数据。

## 审计日志

管理员安全面板（「安全与审计 → 敏感操作审计」）按需读取当前账号的审计记录；后端只在登录/退出、会话创建、主机与密钥链增删改、凭据/私钥读取、OAuth 令牌创建与撤销、二次验证启停、CLI 登录以及 Remote MCP 工具调用等敏感操作成功后写入一条 `audit_log`。

- **来源标识**：迁移 `0015_audit_source.sql` 为 `audit_log` 增加可空 `source` 列。GitHub/OIDC 模式下浏览器 Cookie 会话记为 `web`，CLI bearer 令牌记为 `cli:<令牌名称>`；Cloudflare Access 模式记为 `access`（该模式下无法区分网页与经 Access 的 CLI）；CLI 授权码兑换登录记为 `cli`。旧记录或无法判定时为 `NULL`。来源只保存上述类别标签，不保存 Cookie、令牌明文/摘要或 IP；`recordAudit` 写入前会去除控制字符并截断至 128 字符。
- **保留窗口可配置**：每账号默认保留最近 200 条，可通过部署环境变量 / GitHub Actions Variable `AUDIT_LIMIT` 配置为 50–1000 的整数（缺省或非法值回退 200）。为避免 T-13 的写放大回退，单条审计写入仍只执行单条 `INSERT`，批量审计（`recordAuditBatch`）在单次 D1 batch 中写入多条带链 `INSERT`；两者都不在应用层附带 `DELETE`。迁移 0015 新增 `audit_retention` 表并把 `audit_log_trim` 触发器阈值改为读取该表（未同步前以硬上限 1000 兜底）；仅在列出或导出审计（低频读路径）时同步一次保留上限并顺带裁剪当前超出部分，此后新插入由触发器在超过同步上限时条件裁剪。因此任何账号在数据库中最多保留 1000 条，首次读取后按 `AUDIT_LIMIT` 自动维持窗口，写入路径不附加 `DELETE` 子查询。**绑定可用 R2 归档桶时**，读取路径不再提前裁剪未归档行：迁移 0030 把触发器阈值固定为硬上限 1000，超出保留窗口的行由定时归档任务先加密写入 R2、写清单成功后删除，任何一步失败都不删除 D1 行；未绑定 R2 时保持原有裁剪语义（优雅降级），不影响审计写入主路径。
- **自动归档到 R2（C2 完整性）**：`AUDIT_ARCHIVE_BATCH_SIZE`（默认 300，1–500）控制单批归档行数；绑定 `BACKUPS` 桶时归档到 `BACKUPS`，未绑定时回退 `RECORDINGS`，两者都未绑定时归档任务安全跳过（记录 `audit.archive_skipped` 日志）且不删除 D1 行。归档对象键 `audit/<accountId>/<archiveId>.json`，内容为 JSON wrapper `{ format:"edgessh-audit-archive", version:1, accountId, archiveId, createdAt, kid, payload }`；`payload` 为现有 v2 信封（AES-256-GCM，AAD `edgessh:v2:<kid>:<accountId>:audit:archive:v1:<archiveId>`）加密的 JSONL 审计行，保留原 `seq`/`prev_hash`/`hash`/`key_id`，不破坏链字段；`kid` 记录写入密钥，轮换后旧归档仍按 `kid` 校验。清单 `audit_archives`（迁移 0030）记录 `from_seq`/`to_seq`、锚点（首行前驱哈希 `prev_hash`、首行 `first_hash`、末行 `last_hash`）、`row_count`、`bytes`、`kid` 与 `created_at`；每账户独立前缀与清单，跨账户隔离。归档时机：定时巡检（`CRON_ENABLED`）每轮对 D1 行数超过保留窗口的账户，按最旧顺序分批「读取 → 加密 → R2 写入 → 清单写入 → 删除 D1 行」；`AUDIT_LIMIT=1000`（等于硬上限）时保留目标下移一批余量，先归档再删除，避免触发器在硬上限处丢弃未归档行。保留期：`AUDIT_ARCHIVE_RETENTION_DAYS`（默认 365，1–3650）与 `AUDIT_ARCHIVE_RETENTION_COUNT`（默认 1000，1–10000）任一超限即先删除 R2 对象，成功后仅标记清单 `pruned_at`（保留哈希锚点，用于报告跨归档连续性；对象已清理的归档无法逐条校验，`archiveComplete=false`）。
- **跨归档哈希链校验**：`GET /api/audit/verify`（浏览器会话或 `manage` CLI 令牌）在既有 D1 现存行校验基础上，若最早 D1 行之前存在归档清单，则按 `from_seq` 升序逐份从 R2 拉取、解密并核对：行数/序号范围、锚点哈希（`prev_hash`/`first_hash`/`last_hash`）、逐条 HMAC（按 `key_id` 选密钥），并核对归档之间（后份 `prev_hash` 必须等于前份 `last_hash`）与归档↔D1（D1 最早行 `prev_hash` 必须等于最后一份归档 `last_hash`）的哈希衔接。返回在既有字段基础上新增 `archived`/`archivedVerified`/`archiveCount`/`archivePruned`/`archiveStartSeq`/`archiveEndSeq`/`archiveComplete`/`archives`（每份 `{ id, bucket, fromSeq, toSeq, rowCount, bytes, kid, createdAt, pruned, verified, reason }`）与 `archiveErrors`（`archive_missing`/`archive_unavailable`/`archive_tampered`/`archive_chain_broken`）。归档对象被删除/密钥缺失/密文被篡改/跨归档或归档与 D1 断链时 `valid=false`、`reason` 含 `archive_missing:<n>` 等并按 CLI 退出码 4 报告；按保留期清理的归档计入 `archivePruned`、`archives[].reason="pruned"` 且 `archiveComplete=false`，但不计为篡改。`archived` 为清单记录的归档行总数（含已清理对象），`archivedVerified` 为实际拉取解密逐条校验通过的归档行数。
- **归档清单与下载接口**：`GET /api/audit/archives` 返回 `{ enabled, archives }`（`enabled` 表示当前是否绑定可用 R2 归档桶；清单按账户过滤，不含对象键与密文）；`GET /api/audit/archives/:id/download` 解密并流式返回 JSONL 审计行（`application/x-ndjson`，带 `Cache-Control: no-store` 与附件文件名），成功写 `audit.archive.download` 审计（目标类型 `audit_archive`、目标 ID 与来源，不记录内容），下载/列表鉴权与既有审计路由一致（浏览器会话或 `manage` CLI 令牌），强制账户隔离（跨账户 404），对象已按保留期清理返回 410，对象缺失/解密失败返回 4xx/5xx。
- **`session.create` 可配置/采样**：会话创建通常是最高频的敏感审计动作，可通过部署环境变量 / GitHub Actions Variable `AUDIT_SESSION_CREATE` 控制，缺省 `on` 保持逐条记录：
  - `on`（或 `1`，或未设置/非法值）：每个会话创建记录一条 `session.create` 审计（现有行为）。
  - `off`：完全不记录 `session.create`。仅关闭该动作，登录/退出、令牌创建与撤销、主机与密钥链增删改、凭据/私钥读取、会话吊销、二次验证启停等其它安全敏感动作仍逐条记录。
  - 整数 `N ≥ 2`：每 `N` 次会话创建记录 1 条（模块内按账号聚合的循环计数器，`1` 等价于 `on`），用于高频使用场景下按 `1/N` 收敛 D1 审计写放大。
  - 该配置只影响 `session.create`，不改变 `recordAudit` 的单条 `INSERT` 语义；其余动作与保留窗口裁剪不受影响。
- **查询参数**（`GET /api/audit`，默认行为向后兼容，仍返回最近记录与 `limit` 保留窗口字段）：
  - `action`：按动作过滤，可重复（`action=host.create&action=host.delete`）或逗号分隔；值必须在动作白名单内，非法值返回 400。
  - `from` / `to`：时间范围，**闭区间**（`from <= createdAt <= to`）。支持带时区的 ISO 8601 时间戳（如 `2026-01-01T00:00:00.000Z`）或 Unix 秒（如 `1767225600`）；格式非法或 `from > to` 返回 400。
  - `limit`：页大小，1–200 的整数，默认 200；`offset`：非负整数偏移，默认 0。只读取保留窗口内的记录。
  - 响应包含 `entries`（每条含 `id`/`action`/`targetType`/`targetId`/`createdAt`/`source`，旧记录 `source` 为 `null`；C5 起带结构化摘要的记录额外含可选 `details`，旧记录不返回该字段）、`limit`（当前保留窗口上限）、`pageSize`、`offset`、`total`（窗口内匹配总数）、`hasMore` 与 `nextOffset`（无更多时为 `null`）。
- **导出**（`GET /api/audit/export?format=json|csv`，缺省 `json`）：复用与列表相同的 `action`/`from`/`to` 过滤条件，导出保留窗口内全部匹配记录（不分页）。鉴权与列表一致（浏览器会话或 `manage` CLI 令牌），不新增敏感字段。响应带 `Content-Disposition: attachment`、`Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`；`json` 返回 `{ exportedAt, retentionLimit, count, entries }`，`csv` 返回 `text/csv; charset=utf-8`，列为 `id,createdAt,action,targetType,targetId,source`。CSV 按 RFC 4180 用双引号包裹含逗号、引号或换行的单元格并转义引号；对以 `=`、`+`、`-`、`@`（以及制表符/换行）开头的单元格前置单引号，降低电子表格公式注入风险。
- **批量执行与危险命令审计**：`POST /api/batch/exec` 成功后通过 `recordAuditBatch` 写入 `batch.exec`（目标 `batch:<jobId>`）以及每台主机的 `batch.exec.host_ok` / `batch.exec.host_failed`（目标 `host:<hostId>`）；检测到危险命令时写入 `dangerous_command`，无论被拒绝还是经 step-up / 显式确认后放行都会记录。批量条目与单条审计共用同一账号哈希链：配置 `AUDIT_CHAIN` 时调用 DO 的 `/append-batch`，一次分配连续 `seq` 并串联计算 `prev_hash`/`hash`，由 DO 串行化后在单次 D1 batch 中原子写入（超过 40 条时按 40 条分段连续追加）；未绑定 DO 的测试/兼容路径使用按账号串行化的 isolate 回退链，在单次 D1 batch（不可用时回退逐条）中写入带链记录。批量写入失败只记录 `audit.write_failed` 服务端日志，不破坏主操作，也不再退回无 `seq`/`hash` 的 D1 直写路径。审计只含动作、目标与来源标签，不含命令内容或每主机输出。
- **云端快照恢复审计**：`POST /api/backups/:id/restore` 在写入成功或写入阶段失败时追加一条 `backup.restore` 审计（`target_type=backup`、`target_id=<快照 ID>`、来源按现有 `web`/`access`/`cli:<名称>` 分类），与其它审计共用同一账号 HMAC-SHA256 哈希链；迁移 `0031_audit_details.sql` 增加可空 `details` 列，恢复审计的 `details` 为 JSON `{ ok, snapshotId, tables, error? }`（含快照 ID 与各表 `{ current, snapshot, toAdd, toUpdate, toDelete }` 计数，失败时 `ok=false` 并附 ≤200 字符错误摘要，总长 ≤2048 字符）；预检类失败（缺 `confirm`、权限/step-up、跨账户/不存在、解密/篡改/版本/非法数据、超限）不写 D1 也不写审计。恢复只覆盖五张快照表，**绝不回滚或删除 `audit_log`**，既有审计行的 `seq`/`prev_hash`/`hash` 保持不变，新记录接续链尾；各表计数同时随恢复响应 `tables` 返回。
- **隐私边界**：审计记录仍不包含凭据、私钥、命令内容、请求体、Cookie、令牌或 IP；导出内容等同于安全面板可读信息。审计写入失败只记录不含秘密的服务端错误，不阻断主操作，读取/导出也不新增后台任务。
- **防篡改哈希链（N-4）**：迁移 `0020_audit_chain_and_recordings.sql` 为 `audit_log` 增加可空 `seq`、`prev_hash`、`hash`、`key_id` 列，并新增每账户一行 `audit_chain_heads` 与 `AFTER INSERT` 触发器 `audit_log_chain_head`。每条新审计记录（含单条与批量）在写入时带上当前账户单调递增的 `seq`、上一条的 `prev_hash` 与 `hash = HMAC-SHA256(key, canonical(record))`；`canonical` 为固定字段顺序的 JSON 数组 `[seq,id,accountId,action,targetType,targetId,createdAt,source,prevHash]`，C5 起记录带非空 `details` 时在数组末尾追加 `details`（旧记录/旧归档行无详情时保持原 9 字段规范，哈希不变；篡改或删除详情会触发 `hash_mismatch`），链首前驱为 64 个 `0`（`GENESIS_HASH`）。HMAC 密钥由当前加密密钥经 HKDF（`audit-chain:v1`）派生，`key_id` 记录写入时的密钥 ID，轮换后旧记录仍可用保留的旧密钥校验；未知密钥 ID 会报告为篡改。写入前经每账户单写者 Durable Object `AUDIT_CHAIN`（`AuditChainDO`）串行化序号与链头（DO storage 保存链头，缺失时从 D1 链头/最后一条记录恢复）：单条调用 `/append` 执行一条 `INSERT`，批量调用 `/append-batch` 一次为整批记录分配连续 `seq` 并串联哈希后在单次 D1 batch 中原子写入，均不逐请求重算整条链；无 DO 绑定的测试/兼容路径使用 isolate 内按账户串行化的回退链头。D1 触发器在每次插入时更新 `audit_chain_heads`，因此链头与链尾始终对应。`AuditChainDO` 另提供只读 `GET /head?accountId=<id>`（经同一串行队列读取）：DO 存储命中返回 `{ accountId, seq, hash, keyId, source: 'storage' }`，存储为空时回退 D1 `audit_chain_heads`（`source: 'd1'`）或返回 `seq=0/GENESIS_HASH`（`source: 'genesis'`），不新增写接口也不改动 append 行为。`recordAuditBatch`（批量执行、定时批量、危险命令）与 `recordAudit` 共用同一队列与同一账号链，新写入不再存在未上链的旁路。
- **校验**：`GET /api/audit/verify` 校验当前账户全部带链记录，要求浏览器会话或 `manage` CLI 令牌（`read` 令牌返回 403、匿名返回 401）。返回 `{ valid, needsAttention, reason, checked, chained, legacy, trimmed, startSeq, endSeq, head, tampered, archived, archivedVerified, archiveCount, archivePruned, archiveStartSeq, archiveEndSeq, archiveComplete, archives, archiveErrors, anchor? }`；`tampered` 列出 `invalid_seq`、`sequence_gap`、`prev_hash_mismatch`、`missing_prev_hash`、`missing_hash`、`unknown_key`、`hash_mismatch`、`missing_head`、`head_mismatch`、`missing_chain_rows` 等记录。绑定 `AUDIT_CHAIN` 时结果额外包含 `anchor: { bound, source: 'storage'|'d1'|'genesis'|'unavailable', seq, hash, matches }`：`verifyAuditChain` 以 5 秒超时请求 DO 的 `/head` 锚点并与 D1 链头（无行视为 seq 0/`GENESIS_HASH`）交叉校验，`source='storage'` 时 seq 与 hash 均一致才 `matches=true`；D1 链头 hash 不同或 seq 小于锚点（D1 被回滚/截断）追加 `{ id: 'anchor', seq: <锚点 seq>, reason: 'anchor_mismatch' }`，D1 链头 seq 大于锚点（绕过 DO 追加）追加 `{ id: 'anchor', seq: <D1 seq>, reason: 'anchor_ahead' }`，并使 `valid=false`；DO 不可达/超时/非 2xx/响应异常为 `source='unavailable', matches=true`（不计篡改，原 `valid` 语义不变），DO 存储尚未写入锚点为 `source='d1'/'genesis', matches=true`（下一次经 DO 追加后即锚定）；未绑定 `AUDIT_CHAIN` 时结果不出现 `anchor` 字段。迁移前的旧审计行 `seq` 为空，计入 `legacy` 且不参与链校验；它们无法追溯回填到链上，因此**不再被默默视为完全有效**：只要存在 legacy 行，`valid` 即为 `false`、`needsAttention` 为 `true`，`reason` 标记 `legacy_rows:<n>`（同时存在篡改时如 `tampered:<m>;legacy_rows:<n>`）。保留窗口裁剪后链首 `seq` 可能大于 1，此时 `trimmed: true`，校验从窗口内首条记录开始；若删除窗口中间或末尾记录、改写任意字段或链头，校验会失败并在 `reason` 中报告 `tampered:<m>`。绑定 R2 归档时校验会继续跨归档衔接（见上节「跨归档哈希链校验」），归档缺失/篡改/断链以 `archive_*` 原因报告。影响：升级前的历史 legacy 行在保留窗口（默认最近 200 条）被新记录裁剪掉之前会持续使校验返回失败/告警；新写入（单条、批量执行、危险命令、定时批量）全部上链，不会新增 legacy 行。CLI `edgessh audit verify` 调用该接口：默认输出人类可读摘要（含 `Anchor:` 锚定状态行，如 `DO storage seq=N matches`、`MISMATCH`、`unavailable (DO unreachable)`、`not anchored yet (genesis)` 或 `not bound`），`--json` 原样输出服务端结果（含 `anchor`）；`valid=false` 或 `needsAttention=true` 时向 stderr 输出错误与原因（如 `legacy_rows:2`、`archive_missing:1`）并以退出码 4 结束；`--record`、`--agent` 等不适用参数会被拒绝。安全面板的审计说明也提示了哈希链校验与 legacy 行的影响。

## 会话录制与回放（N-4）

会话录制是**按会话显式开启的旁路输出录制**，默认不录制任何会话。只有客户端在 `connect` 消息中显式发送 `record: true`（网页连接面板勾选「录制会话」，或 CLI `connect`/`exec` 加 `--record`）且部署未设置 `RECORDING_ENABLED=off/0/false` 时才创建录制器；仅支持终端与 `exec` 模式，`forward`/`sftp`/跳板机等模式拒绝 `record` 字段。

- **只录输出、不录输入**：录制器只接收终端输出（`t`）、`exec` stdout（`o`）与 stderr（`e`），按相对开始时间的毫秒偏移保存事件；不记录键盘输入、keyboard-interactive/MFA 提示与回答、exec 命令与 stdin/环境变量、SFTP 内容或连接凭据。终端/输出在进入录制前先经过尽力脱敏：PEM 私钥块（含截断未闭合）、`Authorization` 头与 Bearer token、URL 内嵌 `user:password@`、`password/passwd/pwd,pass,secret/token/api_key/access_key/private_key/client_secret/auth_token/session_token/totp/otp` 的 `key=value`/`key: value`、常见平台 token 前缀（`edgessh_cli_`、`gh*_`、`github_pat_`、`glpat-`、`sk-`、`AKIA...`）与 JWT 会被替换为 `[REDACTED]`，命中次数记录在 `redacted_count` 供回放页提示；脱敏是尽力而为，不能保证识别任意自定义格式的秘密，因此不要把录制内容当作安全边界。
- **增量加密与存储**：输出文本按 UTF-8 切成不超过 4 KiB 的事件，在内存中按约 8 KiB 批量组成分片（单次大输出也会在 flush 内继续分批），每个分片使用现有 AES-256-GCM `v2` 密文格式与 `ENCRYPTION_KEYS` 密钥体系加密，AAD 为 `edgessh:v2:<kid>:<accountId>:recording:<recordingId>:<chunkIndex>`（绑定账户、录制 ID 与分片序号，防跨账户/跨分片重放）。优先写入 R2 绑定 `RECORDINGS`（键 `recordings/<accountId>/<recordingId>/<chunkIndex>.enc`，位于免费套餐额度内）；未绑定 R2 时退回 D1 `recording_chunks`，并受更小的 `RECORDING_D1_MAX_BYTES` 上限约束。元数据仅在会话关闭 `finalize` 时向 D1 `recordings` 写一行，不逐请求写 D1；加密/写入按队列串行以保持分片顺序，录制失败不影响 SSH 会话。
- **大小与配额**：`RECORDING_MAX_BYTES` 为单会话上限（默认 1 MiB，硬上限 5 MiB；D1 回退默认再限 256 KiB），`RECORDING_QUOTA_BYTES` 为每账户未过期录制总量上限（默认 16 MiB，硬上限 64 MiB，0 表示禁用新录制），`RECORDING_D1_MAX_BYTES` 控制 D1 回退单会话上限。超限时停止追加、状态记为 `truncated`，保留已写入内容；存储/加密失败记为 `failed`。配额在首次写入时读取一次当前账户元数据总量并在本会话内累计。
- **保留与清理**：`RECORDING_RETENTION_DAYS` 默认 7 天（1–30 天），到期时间在 `finalize` 时写入 `expires_at`。无 Cron 或后台任务：在列出/读取录制时惰性清理当前账户已过期记录（删除 R2 对象、D1 分片与元数据行），单条清理失败不影响其余记录，下次读取重试。
- **回放 API 与授权**：`GET /api/recordings` 列出当前账户未过期录制（最多 100 条，含模式、状态、大小、分片数、起止时间、到期时间、脱敏次数与截断标记），`GET /api/recording/<id>` 解密并返回按时间戳排序的事件（`{ recording, events, truncated }`）。两者要求已登录浏览器会话或 CLI 令牌 `read` 操作，并强制账户隔离；跨账户、过期或非法 ID 返回 404，CLI 令牌限定主机范围时按录制的 `hostId` 过滤（越权返回 403）。网页「录制回放」页（`/recordings`）列出录制并复用 xterm 终端按事件时间戳回放，支持播放/暂停/重播与 1×/2×/4× 倍速，并显示截断/脱敏提示。录制列表与回放接口不返回任何凭据或输入内容。
- **导出 asciicast v2（B4）**：`GET /api/recording/<id>/export` 复用回放接口的账户隔离与 CLI `read`/主机范围授权（跨账户、过期、非法 ID 返回 404，越权主机返回 403；ID 白名单 `[A-Za-z0-9_-]{1,64}` 防止路径注入），启用 MFA 时额外要求 `X-Step-Up-Token`（与导出私钥、下载云端备份同级，未验证返回 403 `step_up_required`，令牌仍单次使用），成功导出写 `recording.export` 审计（目标类型 `recording`、目标 ID 与来源，不记录内容）。响应逐分片解密并流式转换为 asciicast v2：header 固定 `version:2`、80×24、开始时间戳与通用 `title`（不写主机/账号/会话 ID/环境变量），事件为 `[time,"o",data]`，时间相对录制开始按秒保留毫秒精度并保证非递减，终端/stdout/stderr 统一映射为 `"o"`（录制不含输入，不产生 `"i"`；v2 无单独结束/resize 事件），数据经 `JSON.stringify` 单行转义；空事件仅输出 header。响应带 `Cache-Control: no-store`、`Content-Type: application/x-asciicast; charset=utf-8` 与白名单生成的安全文件名 `edgessh-recording-<id>.cast`（`Content-Disposition: attachment`），不缓存、不新增 Cron/DO/依赖。网页回放页提供「导出 .cast」按钮并在 `step_up_required` 时复用既有二次验证对话框；CLI 提供 `edgessh record export <id> -o <file.cast>`（`EDGESSH_STEP_UP_CODE` 支持 MFA step-up）。导出的 `.cast` 与回放内容相同（仅已脱敏输出），离开服务端后仍需按敏感运维资料保管。

## Remote MCP

Worker 在独立命名空间 `/mcp` 提供无状态 Remote MCP（Streamable HTTP，JSON-RPC 2.0），不依赖浏览器 Cookie，也不改动现有 `/api/*` 路由。端点只接受 `POST`（`GET`/`DELETE` 等其他方法返回 405 + `Allow: POST`：无状态服务不提供主动推送 SSE 流、不维护会话），`Content-Type` 仅接受 `application/json` 或 `application/jsonrpc`（否则 415），请求体流式限制 8 MiB（413）。`POST /mcp` 按 `Accept` 协商：含 `text/event-stream`（且 q 不低于 JSON）返回单条 `event: message` + `data: {...}` SSE 事件后结束，含 `application/json`/`application/jsonrpc` 或未指定/通配时返回 JSON，两者都不支持返回 406；支持 `initialize`、`ping`、`tools/list`、`tools/call` 与 JSON-RPC 通知（返回 202 空响应，与 `Accept` 无关）；不提供持久化 MCP 会话、服务端主动推送或 `Mcp-Session-Id`。`MCP-Protocol-Version` 请求头支持 `2025-06-18`/`2025-03-26`/`2024-11-05`，合法值回显、未知/空值返回 400；省略时兼容旧客户端。

- **发现元数据**：`GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-protected-resource/mcp`（RFC 9728）是公开只读端点，无需账号认证，套用安全响应头与 `Cache-Control: no-store`，仅返回 `resource`（`<origin>/mcp`，origin 优先 `APP_ORIGIN`、缺省回退请求 origin）、`resource_name`、`resource_documentation`、`bearer_methods_supported: ["header"]`、`scopes_supported`（实际 CLI 令牌操作名）与 `authorization_servers: []`；EdgeSSH 不提供 MCP OAuth 授权服务器、动态客户端注册或授权/令牌端点，不编造不存在的 OAuth 端点。
- **鉴权**：请求头 `Authorization: Bearer <CLI 令牌>`（兼容 `X-MCP-Authorization`），仅 GitHub 或 OIDC 登录模式可用。缺少令牌、格式错误、过期、已撤销、`authRevision` 不匹配或非 GitHub/OIDC 模式均返回 401，并带 `WWW-Authenticate: Bearer realm="edgessh-mcp", resource_metadata="<origin>/.well-known/oauth-protected-resource"`（仅当 origin 可用时）。校验复用现有 `cli_tokens` 摘要与 `workspace_state.authRevision`，每个 MCP 请求入口 2 次 D1 读（工作区状态 + 令牌行），`last_used_at` 沿用 60 秒节流写；不在工具执行或 DO 会话中逐帧查询 D1（票据式 SSH/SFTP/转发会话每 30 秒的周期检查见「身份边界」会话吊销说明）。
- **授权**：`tools/call` 先校验 JSON 参数，再按令牌操作与主机范围授权；动作不足或主机不在令牌 `hostIds` 范围时返回 403（范围外主机统一 403，不泄露主机是否存在），全部主机令牌访问不存在的主机返回 404。动作映射：`exec`/`runbook` → `exec`；`ls`/`read`/`get`/`put` → `sftp`；`forward` → `connect`；`hosts`/`health`/`recordings`/`audit`/`history`/`scheduled`/`ops`/`backups`/`snippets`/`keychain`/`alert_channels`/`folder_exports`/`forward_rules` → `read`；`scheduled_run`/`session` → `manage`（`manage` 仅允许全部主机令牌）。
- **工具边界**：连接配置始终由服务端从加密主机资料组装，客户端只能传 `hostId`，不能指定目标地址、端口、凭据或跳板机。`exec` 复用一次性 DO `exec` 会话：命令、stdin、env 经参数校验，输出上限 2 MiB、stdin 上限 512 KiB、默认 60 秒/最长 600 秒；`ls`/`read`/`get`/`put` 复用一次性 DO `sftp` 会话：单文件上限 4 MiB（`read` 文本沿用 2 MiB），默认 120 秒/最长 600 秒；未受信任的主机密钥一律拒绝。`hosts` 只返回公开元数据并按令牌范围过滤，`probe=true` 最多探测前 10 台。`forward` 无状态地保存一条 `forward_rules` 规则（不保持活隧道，规则可在网页转发页使用）。`snippets` 只读查询当前账户片段（不初始化默认库、不写 D1），列表返回摘要，按 `id` 读取时 `command`/`runbook` 各截断到 16 KiB 字节并显式标记；`keychain` 只读密钥链元数据（优先只读元数据索引，缺失/过期时仅解密对应密钥行提取公开字段，永不返回私钥/口令），公钥/证书分别截断到 4 KiB/8 KiB；两者均不提供任何写入、导出或删除能力。`alert_channels` 只读告警渠道列表/单条/事件路由（仅掩码 URL/`hasToken`，永不返回完整 URL 或令牌明文）；`folder_exports` 只读后台导出任务元数据/进度（按令牌主机范围过滤，不返回下载内容）；`forward_rules` 只读转发规则白名单元数据（`id`/`name`/`hostId`/`port`/`mode`/`updatedAt`，按令牌主机范围过滤，不含凭据）；三者均账户隔离且不提供写操作。`session` 只读当前令牌元数据、最近审计与 `session.create` 记录（最多 50 条）。
- **会话与 Free 套餐**：Remote MCP 无状态，每次 `exec`/SFTP 调用按需创建一个一次性 Durable Object 会话并复用现有 `ConnectionPipeline`、`SSHSession` 与 SFTP 控制器，调用结束即清理；SSE 响应只输出单条 JSON-RPC 事件后结束，不保持长连接；每次工具调用按需读取目标主机密文 1 次（`hosts` 只解密账户级加密元数据索引，`snippets`/`keychain` 的回退路径只读单行并跳过不可解密条目，`session` 单条 SELECT，`alert_channels`/`folder_exports`/`forward_rules` 复用既有只读路由；`folder_exports` 列表沿用路由的过期任务有界清理），不落盘、不新增后台任务、cron 或持久化 MCP 会话。
- **审计**：每次通过参数校验的 `tools/call`（包括随后因动作或主机范围被拒绝的调用）写入一条 `mcp.tool.call` 审计，`target_type=mcp`、`target_id=<工具名>`，来源复用 `requestAuditSource` 记为 `cli:<令牌名称>`；不记录命令、stdin、文件路径/内容、凭据、令牌或请求体。审计写入失败不阻断工具调用结果。

## 告警渠道与事件路由（C7）

告警渠道把 Webhook / 飞书 / Slack / Discord / Telegram 的目标配置从环境变量下沉到账户级 UI 管理（D1 `alert_channels`，迁移 `0032`），并按事件类型路由；未命中启用 UI 渠道时完全回退既有环境变量配置。

- **凭据加密存储**：渠道 URL 与可选令牌分别用现有 `v2` 信封（AES-256-GCM + `ENCRYPTION_KEYS` 按 `kid` 轮换）加密后写入 `url_encrypted`/`token_encrypted`，AAD 绑定 `account_id` 与 `alert-channel:<id>:url|token`，防止跨账户/跨字段密文替换；D1、审计与日志均无明文 URL/令牌。`chat_id` 是 Telegram 目标会话标识而非凭据，明文保存并随列表返回以便编辑，但不写入日志或审计。旧库未迁移或 D1 不可用时按未配置 UI 渠道处理并安全回退环境变量。
- **敏感值不回显**：`GET /api/alert-channels` 只返回 `maskedUrl`（如 `https://hooks.slack.com/services/****`，Telegram/任意域名隐藏全部路径与查询参数）、`urlHost` 与 `hasToken`；完整 URL/令牌不通过任何接口、错误响应或界面回传。编辑时 URL/令牌留空（或请求体省略）保持原密文，显式覆写时重新用当前写密钥加密；`clearToken: true` 清空令牌。这是有意的取舍：遗失的 URL/令牌只能覆写或删除重建。
- **出站限制**：创建/更新与每次发送前均校验 URL 为 `https:`、无用户名/密码、无空白；渠道类型限定 `generic`/`feishu`/`slack`/`discord`/`telegram`；Telegram 必须带合法 `chat_id`；每账户最多 10 个渠道，名称/URL/令牌/模板/扩展字段有长度与控制字符校验，模板仅支持 `{{title}}`/`{{body}}`/`{{time}}`/`{{counts}}`。发送沿用 5 秒超时、`CRON_WEBHOOK_RETRIES`（默认 2）与 `CRON_WEBHOOK_RETRY_DELAY_MS` 退避；令牌仅对 `generic` 以 `Authorization: Bearer` 发送。失败日志 `alert_channel.send_failed` 只记录事件、阶段、`errorKind`/`errorCode`/`operation`/`mode`，不含 URL、令牌、通知内容或响应体；单渠道失败不影响其它渠道、Cron 巡检、健康采样或定时任务运行。
- **权限、step-up 与审计**：读接口需浏览器会话或 CLI `read` 令牌；创建/更新/删除/测试与路由更新需 `manage` 令牌；所有渠道写操作与测试发送在启用 MFA 时要求 `X-Step-Up-Token`（单次使用）。审计动作 `alert_channel.create`/`alert_channel.update`/`alert_channel.delete`/`alert_channel.test`/`alert_routes.update` 走既有哈希链，仅记录动作、渠道 ID 与来源标签，不含 URL/令牌。
- **事件路由与回退**：`host_offline`/`host_recovered`/`host_health_degraded` 来自主机健康告警（按账户 × 事件分组，仅发送该事件的告警集合）；`cert_expiring`/`cert_expired`/`cron_alert` 来自 Cron 巡检汇总；`scheduled_batch_failed`/`scheduled_batch_success` 来自定时批量任务（按任务所属账户）。仅启用且订阅该事件的渠道参与发送，禁用渠道保留路由但不发送；未命中任何启用 UI 渠道时回退 `HOST_HEALTH_WEBHOOK_*`、`CRON_WEBHOOK_*` 既有行为，payload、重试、超时与日志脱敏不变。Cron 巡检是部署级聚合（只含计数与不可逆 hostHash，无主机名/IP/账号），路由到 UI 渠道的为该部署级摘要；账号隔离的离线/恢复告警使用按账户分组的 `host_offline`/`host_recovered` 与定时批量事件。Web Push（S8 端点限制）与 `email` 分支保持原有机制与测试不变。

## 定时任务入口与 Webhook 安全

- **触发来源校验**：标准 Workers Cron Trigger 通过 Worker 的 `scheduled` handler 调用（不是 HTTP 请求），并校验 `event.cron` 存在；手动/内部触发只接受 `POST /__cron?cron=<name>`，必须同时提供非空 `cron` 查询参数与 `x-cron-secret` 请求头，请求头与 Worker Secret `CRON_SECRET` 做常量时间比较。未配置 `CRON_SECRET` 时该路由始终返回 403（不会因缺少配置而开放）；缺少 `cron` 参数返回 400，非 POST 返回 405。该路由在 Cookie/CLI 鉴权与静态资源之前单独处理，响应带 `Cache-Control: no-store` 与安全头，不附加 CORS 头，不落到普通页面或 API 路由。
- **默认关闭**：`CRON_ENABLED` 缺省或非真值时 `runCron` 直接返回 `{ enabled: false, skipped: true }`，不访问 D1、不探测主机、不发送通知；`wrangler.toml` 模板默认 `"false"`。
- **数据最小化**：定时任务只读取主机公开元数据（优先复用 S-1 每账户加密元数据索引，一次 AES-GCM；索引缺失/过期时回退旧明文列或单条解密），不读取或输出密码、私钥、passphrase 或跳板机凭据；证书检查复用 `parseSSHCertificate`/`inspectCertificate` 解析，不改变连接/认证时的校验。通知载荷与 `cron_state.last_summary` 只包含计数与主机 ID 的 16 位 SHA-256 不可逆哈希（`hostHash`），不包含主机名、IP、端口、限流键或账号；限流异常只按规则聚合，不输出 IP/账号键值。
- **Webhook 出站**：`CRON_WEBHOOK_URL` 仅允许 `https:`，缺失/非 https/Telegram 缺少 `CRON_WEBHOOK_CHAT_ID` 时跳过并记录受控错误码；`CRON_WEBHOOK_URL`、`CRON_WEBHOOK_TOKEN`、`CRON_SECRET` 应作为 Worker Secret 配置，不写入仓库变量、日志或错误响应。POST 带 5 秒超时，失败最多重试 `CRON_WEBHOOK_RETRIES`（默认 2）次后静默放弃，仅记录 `cron.webhook_failed` 结构化日志（不含 URL、响应体或通知内容）；`send_email` 失败同样只记录 `cron.email_failed`。配置了命中触发事件的启用 UI 告警渠道时改由渠道发送（见「告警渠道与事件路由（C7）」），否则完全保持此环境变量行为。
- **D1 写入隔离**：定时任务只在 Cron 触发且任务到期时写入 `cron_state`（每任务一行 upsert）、主机状态批量 upsert 与有界清理删除（每类每轮 `LIMIT 500`），不增加普通请求路径的 D1 写入；任务状态/摘要写入失败只记录 `cron.state_write_failed`，不影响已完成的巡检结果与通知。

## 实现边界

协议握手、认证状态机与数据包分帧位于 `src/ssh/client.ts`；会话编排、SFTP 与进程面板分别位于 `src/backend/session.ts`、`src/backend/sftp-controller.ts` 与 `src/backend/process-controller.ts`。各层通过注入的主机回调通信，跨层主机字段统一来自 `src/shared/host-contracts.ts`，SFTP/进程控制消息契约位于 `src/shared/protocol.ts`。模块职责、算法支持矩阵、禁止降级规则与加固测试见[模块边界与协议约定](/development/architecture)。

## 网页 HTTP / WebSocket 端口转发

网页「端口转发」只在 Durable Object 内存中保存转发授权，不写 D1 或审计、不创建后台任务；同一 DO 同时只允许一个有效授权。授权最长 1 小时，管理页断开或刷新后保留 8 分钟，超时、点击停止、SSH 断线或 DO 重启即失效。

- **Trusted**：代理入口位于主 Worker 的 `/_forward/<session>/`，与 EdgeSSH 管理界面同源。**同源不是沙箱**，恶意页面脚本仍可能借浏览器会话调用主站 API；主站 Cookie 不会转发给远端，但不阻止同源脚本主动发请求。界面会显示风险警告并要求用户确认，仅用于自己信任的网页；连接期间禁用模式切换，需先停止再切换。
- **Isolated**：代理入口由独立预览 Worker 提供，必须与主站跨 site：自定义主站可搭配独立的预览域名或默认 `workers.dev` 预览；主站仅使用 `workers.dev` 时，预览必须使用独立自定义域名；同账户的两个 `workers.dev` 地址不满足跨 site 要求。主站提交一次性启动票据到 URL fragment，60 秒内仅可兑换一次，兑换后的转发授权 Cookie 为 HttpOnly、Secure、SameSite=Strict、Path=/，最长 1 小时。预览 Worker 只绑定 `SSH_SESSIONS`，不绑定 D1、加密密钥或主站 API，因此减少被代理页面直接调用管理 API 的风险；但同一预览 origin 内同时打开的不同目标站点不相互隔离，切换前应关闭旧预览窗口。未部署预览 Worker 时明确拒绝 isolated，不会回退到 trusted。
- 转发入口校验 Origin/Sec-Fetch-Site 等跨站条件，拒绝 CONNECT、Service Worker 与非 WebSocket 的 Upgrade；请求 Host 被强制为 `127.0.0.1:<port>` 并过滤敏感头。支持 HTTP/SSE、相对资源、表单、目标 Cookie、重定向、HTTP Basic 鉴权与同源 WebSocket：
  - **WebSocket 握手与跨站防护**：仅接受 `GET`、`Upgrade: websocket`、`Connection: Upgrade`、`Sec-WebSocket-Version: 13` 与合法 16 字节 `Sec-WebSocket-Key`；浏览器 WebSocket 握手必须携带与当前预览 origin 完全一致的 `Origin`，且拒绝 `Sec-Fetch-Site: cross-site`，防止跨站 WebSocket 劫持（CSWSH）。缺少或不匹配 Origin 的升级请求返回 403，错误版本返回 426，非法握手/路径返回 400。
  - **上游头与响应校验**：升级请求复用 HTTP 转发的 Host/Cookie/Origin/Referer 重写与敏感头过滤（主站 Cookie 不转发，只保留目标 Cookie），Worker 为上游生成新的随机 `Sec-WebSocket-Key` 并校验上游 `101`、`Upgrade`/`Connection` 与 `Sec-WebSocket-Accept`；上游返回任何 WebSocket 扩展即拒绝，`Sec-WebSocket-Protocol` 只能在浏览器请求列表内选择。转发帧由 Worker 自行解析/编码（客户端帧必须掩码、校验控制帧/分片/UTF-8/关闭码），WebSocket 不设空闲超时但受 1 小时授权上限约束，授权停止或 SSH 断开时活动连接以 1001 关闭；单条消息上限 4 MiB、待写队列上限 8 MiB，超限以 1009 关闭。
  - **CSP 与页面边界**：`101 Switching Protocols` 响应本身不附加 CSP，但同一预览下后续 HTTP 页面继续应用原有 CSP 叠加与资源重写；WebSocket 不能用于绕过页面同源策略。
  - 普通 HTTP 上游仅 `127.0.0.1`，上传 16 MiB、CSS 重写 2 MiB、最多 24 个并发通道、普通 HTTP 通道闲置 60 秒。HTTPS 上游不支持：SSH `direct-tcpip` 只是透明字节流，Workers 运行时没有可在任意 `DuplexStream` 上发起 TLS 客户端握手的 API（`cloudflare:sockets` 的 `startTls` 仅适用于 `connect()` 创建的 socket，无法用于 DO 内的 SSH 通道），因此不做明文降级或跳过证书校验；需要访问远端 TLS 服务时请转发其本地 HTTP 端口，或使用 CLI `edgessh forward` 建立本地隧道。Service Worker、写死的 `localhost` 与固定 OAuth callback 不支持，也不承诺任意网站透明代理。

## 批量多主机执行（runbook）

`POST /api/batch/exec` 允许已登录网页会话或具有 `exec` 操作的 CLI 令牌在最多 20 台主机上执行同一命令或参数化 runbook：

- **授权与范围**：入口先校验 `exec` 操作；CLI 令牌只能选择其 `hostIds` 范围内的主机，范围外主机按不存在处理。主机选择器与 runbook 解析均基于当前账号的加密元数据索引，不接受任意连接目标或凭据。请求体大小上限 160 KiB，字段白名单固定，未知字段直接返回 400。
- **危险命令二次确认**：Worker 在每个主机完成参数替换后扫描危险命令（`rm -rf`、`dd`、`shutdown`/`reboot`/`poweroff`/`halt`、`mkfs`/`mke2fs`/`wipefs`/`shred`、`>`/`>>`/`&>` 文件重定向，排除 `>&` 与 `/dev/null`）。命中时默认拒绝：启用任意 MFA 因子（TOTP 或 Passkey）的账号必须通过现有 step-up 验证（复用 `requireStepUp` 与 5 分钟会话绑定令牌，支持 TOTP、Passkey 与恢复码，校验失败写 `dangerous_command` 审计）；未启用任何 MFA 时必须显式 `confirmDangerous: true`，否则返回 403 `dangerous_command_confirmation_required` 并写审计。只有未被条件跳过的步骤参与检测。
- **执行边界**：Worker 只向**一个**新建 Durable Object 发送内部 `/batch-exec` 请求（带 `x-account-id`，DO 拒绝账户不匹配的请求）；DO 使用有界全局信号量（1..5，默认 4）并发建立独立的 SSH 无头会话（复用现有认证、主机指纹/CA、ProxyJump、SSH Agent 与 `exec` 通道），每条命令受单命令超时与整批总超时约束。主机凭据仅在 Worker→DO 内部 binding 传输，不写入 D1、响应或审计。结果仅保存在 DO 内存中，每主机输出默认 64 KiB、最高 256 KiB，超出按 UTF-8 截断并标记 `truncated`；不按主机新建 DO，不在 DO 内重新加密，也不为每主机写 D1。
- **限流**：该入口纳入受保护限流（每 IP 与账号双维度，20 次/分钟，内存+D1 混合计数）。
- **审计来源**：沿用 `requestAuditSource`（`cli:<令牌名>` / `web` / `access`），记录批次与每主机结果以及危险命令事件。
- **批量历史静态加密（S7）**：结果落库前对 `batch_jobs.command_name` 与 `batch_job_hosts.host_name`/`error`/`stdout`/`stderr`/`skipped` 用现有 AES-256-GCM `v2.<kid>.<iv>.<cipher+tag>` 加密（`ENCRYPTION_KEY`/`ENCRYPTION_KEYS`，AAD `edgessh:v2:<kid>:<accountId>:batch-history:<jobId>...` 绑定账户/任务/主机/字段），每流 32 KiB 截断与清洗在加密前完成，明文不落入 D1；列表、详情、CSV 导出与 MCP 读取路径透明解密，现有查询不按 `command_name` 做 SQL 过滤或搜索。密文篡改或密钥不匹配时单字段降级为空值（`error` 为 `null`、`skipped` 为 `[]`）并标记 `corrupted: true`，列表/详情仍返回 200，CSV 导出返回 500 `batch_history_decrypt_failed`；结构化日志 `batch_history.decrypt_failed` 只含受控元数据，不含命令、主机名或输出。`ENCRYPTION_KEYS` 按 `kid` 支持旧密文解密（含 `v1` 旧格式），迁移前无 `v1.`/`v2.` 信封前缀的明文行按 legacy 原样兼容并随保留期（默认 30 天）自然淘汰。

## 会话边界

每个 SSH 会话由 Durable Object 隔离。浏览器使用一次性票据建立主 WebSocket，辅助通道使用附着令牌，并校验同源请求。交互终端连续 30 分钟无输入、无输出且无 resize 时自动断开，心跳 `ping` 不算活动；`exec`/SFTP/CLI `forward`/`edgessh-sftp` 与跳板机内部转发会话不受此限制，各自按操作时限结束。

## 安全响应头与内联样式（D3）

- **统一安全响应头**：主 Worker 的 `secureResponse` 为所有响应设置 `Strict-Transport-Security: max-age=31536000; includeSubDomains`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin`、`Permissions-Policy: camera=(), microphone=(), geolocation=()`。HTML 响应额外附加 CSP：`default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`，已去掉 `style-src` 的 `'unsafe-inline'`。JSON/文件下载等非 HTML 响应不附加 CSP，安全头与缓存/下载头保持原有行为。
- **范围边界**：Trusted 转发路径（`/_forward/`）仍返回目标网站自己的 CSP（仅叠加 `worker-src 'none'; frame-ancestors 'none'; object-src 'none'`），不套用主应用 CSP；隔离预览 Worker 使用独立 CSP（`default-src 'none'`、nonce 脚本），不受主应用收紧影响。
- **无内联 style 属性**：前端源码与 `frontend/public` 脚本不再输出内联 `style="..."` 属性或 `setAttribute('style', ...)`。主机 OS 图标颜色由 `systemIcon` 输出受控的 `data-os="#RRGGBB"`（颜色来自固定调色板/品牌色并做十六进制校验），挂载后经 CSSOM 写入 `style.background`（`.style.*`、`style.setProperty`、`cssText` 均属于 CSSOM，不受 `style-src` 限制）。`frontend/public/sw.js` 的离线兜底页由 Service Worker 在本地合成响应、不带主应用 CSP 头，其 `<style>` 元素不受影响。
- **`includeSubDomains` 部署注意**：HSTS 会要求当前域名及其所有子域在有效期内（最长 1 年）仅使用 HTTPS。使用自定义域名（如 `ssh.example.com`）时，`example.com` 及其他所有子域都必须支持 HTTPS，否则这些子域将无法再通过 HTTP 访问；若仅主站经 Cloudflare 代理、其他子域未启用 HTTPS，请先补齐证书或改用独立域名。`workers.dev` 为公共后缀，HSTS 不跨注册域生效。确需回滚时需将 HSTS 改为 `max-age=0` 清除并等待浏览器缓存过期。

## 操作建议

- Access 策略或 GitHub 管理员配置只允许明确管理员身份。
- SSH 使用低权限专用账号或密钥。
- 定期撤销不再使用的 Cloudflare Token。
- 不在日志、截图、Issue 中泄露凭据或 Access 信息。
- 结构化日志按白名单只输出受控元数据（事件、阶段、错误分类、主机标识哈希、协商算法、耗时、关闭码等），不包含密码/私钥/令牌/命令/文件路径/主机地址/Cookie，且只在显式开启 `OBSERVABILITY_ENABLED` 时持久化到 Workers Logs；排障结束后应关闭并清理不再需要的日志。
- 真实操作前核对服务器指纹。
- 安全响应与漏洞报告流程见仓库根 [SECURITY.md](https://github.com/lunnlew/EdgeSSH/blob/main/SECURITY.md)；资产、信任边界、残余风险与运维 runbook 见[威胁模型与安全基线](/reference/threat-model)。
- 依赖安全：`npm run audit:ci`（生产依赖，--audit-level=high）作为 CI 门禁，`npm run audit:ci:cli` 针对 CLI 包；每周定时完整审计与 Dependabot/CodeQL 持续扫描，见 `.github/dependabot.yml` 与 `.github/workflows/codeql.yml`。
