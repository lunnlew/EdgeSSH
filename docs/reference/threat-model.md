# 威胁模型与安全基线

## 1. 目的与范围

本文档描述 EdgeSSH 的安全态势、已实施的控制措施、已接受的残余风险、运维安全 runbook 与事件处置清单。范围涵盖 Cloudflare Workers、Durable Object、D1 数据库、Web 前端、CLI、供应链与部署基础设施。

## 2. 资产清单

| 资产 | 存储位置 | 保护措施 | CIA 影响 |
| --- | --- | --- | --- |
| **管理员凭据**（Access 邮箱、GitHub 管理员身份、OIDC `sub` 与 `issuer`） | D1 `workspace_state`（明文写入，受管理员 ID 固定），GitHub OAuth 与 OIDC 流程 | - Access：JWT RS256 + Team Domain/Issuer/Audience/Aexp 校验，管理员邮箱固定写入；- GitHub：PKCE S256，随机 state，管理员数字 ID 校验；- OIDC：Authorization Code + PKCE S256、随机 state/nonce、`client_secret_post`、id_token 经 JWKS 校验签名/`iss`/`aud`/`exp`/`iat`，固定校验 `workspace_state.oidc_admin_sub` 与 `oidc_issuer`；`jti` Cookie（绝对 30 天 + 默认 24 小时空闲超时，HttpOnly Secure SameSite=Lax，活跃使用节流滑动刷新，JWT header 带 `kid`） | **机密性** 高；**完整性** 中；**可用性** 高 |
| **主机凭据**（密码、私钥、口令、跳板链） | D1 `hosts`/`keychain`，AES-256-GCM，`v2.<kid>.<iv>.<cipher+tag>` 密文，AAD `edgessh:v2:<kid>:<accountId>:<hostId>` | - 每条记录绑定固定管理员 ID；- 旧库沿用唯一原所有者；- 新写入使用随机 96-bit IV；- 支持多密钥 ENCRYPTION_KEYS，第一项为写密钥，其余仅解密；- 兼容解密历史 `v1.<iv>.<cipher+tag>` 密文 | **机密性** 高；**完整性** 高；**可用性** 中 |
| **终端输入输出**（SSH/SFTP 会话字节） | Durable Object 内存，仅在活跃会话期间存在 | - 写入 D1 前会先从内存清零凭据；- 不落盘、不写入审计；- 会话关闭即释放 | **机密性** 高；**完整性** 高；**可用性** 中 |
| **会话 Cookie**（GitHub/OIDC 模式） | 浏览器 HttpOnly Secure SameSite=Lax Cookie，载荷含唯一 `jti` 与最近活动 `iat` | - 服务端仅保存被吊销的 `jti`、账号、到期与吊销时间于 D1 `revoked_sessions`；- 点查合并进 `workspace_state` 查询，无缓存，下次请求立即生效；- 优先级签名密钥 `SESSION_SIGNING_KEYS`/`SESSION_SIGNING_KEY` 签发并带 `kid`，按 `kid` 验签，旧无 `kid` 令牌回退 `ENCRYPTION_KEY` 派生；- 绝对 30 天 + 默认 24 小时空闲超时，活跃请求按 10 分钟节流重签并 `Set-Cookie`，不延长绝对到期 | **机密性** 高；**完整性** 高；**可用性** 高 |
| **CLI 令牌**（GitHub/OIDC 模式） | D1 `cli_tokens`：仅存 SHA-256 base64url 摘要、令牌 ID、账号、名称、操作列表、可选主机 ID、`authRevision`、`createdAt`、`expiresAt`、`last_used_at` | - 每请求入口做一次 D1 校验，不在 WebSocket 每帧查库；- 验证成功时仅在 `last_used_at` 为空或超过 60 秒节流窗口条件 UPDATE；- 撤销直接删除 D1 行立即生效；- 签发的会话票据仅绑定令牌行 id（`x-cli-token-id`，不含明文/摘要），DO 在连接建立与 30 秒 alarm 周期点查令牌行、过期时间与 `authRevision`，撤销/过期/退出登录后约 30–60 秒内以 `4401` 关闭已建立会话（D1 故障 fail-closed） | **机密性** 高；**完整性** 高；**可用性** 高 |
| **告警渠道凭据**（C7 Webhook URL / 令牌，以及模板与事件路由） | D1 `alert_channels`：`url_encrypted`/`token_encrypted` 为 AES-256-GCM `v2.<kid>.<iv>.<cipher+tag>` 密文（AAD 绑定账户与 `alert-channel:<id>:url` 或 `alert-channel:<id>:token`）；`chat_id` 为非凭据的 Telegram 目标会话标识（明文，用于编辑回显）；`events`/`template`/`extra` 为明文配置 | - URL/令牌加密存储并支持 `ENCRYPTION_KEYS` 按 `kid` 轮换；接口只返回掩码 `maskedUrl`/`urlHost`/`hasToken`，不回传完整 URL/令牌，日志/审计/错误响应不出现敏感值；- 仅 `https://`、类型白名单、Telegram 需 `chat_id`、每账户最多 10 个且字段长度受控；- 读需 `read`、写/测试/路由需 `manage`，启用 MFA 时写操作与测试需单次 step-up；S10 限流 `alert-channel-write`/`alert-channel-test`（账号+IP）；- 审计走既有哈希链（仅渠道 ID 与来源）；- D7 起告警渠道随 R2 快照整体加密备份（`alertChannels` 段，URL/令牌在加密载荷内为明文、与 keychain 私钥同等保护），恢复按 `alert-channel:<id>:url\|token` 用当前写密钥重新加密；Web Push 订阅不纳入快照 | **机密性** 高；**完整性** 高；**可用性** 中 |
| **事件 Webhook 订阅凭据**（D2 外发 URL 与 HMAC 签名密钥） | D1 `event_subscriptions`：`url_encrypted`/`secret_encrypted` 为 AES-256-GCM `v2.<kid>.<iv>.<cipher+tag>` 密文（AAD 绑定账户与 `event-subscription:<id>:url` 或 `event-subscription:<id>:secret`，与 `alert-channel:<id>:url\|token` 并列）；`events`/`enabled`/`last_status` 为明文配置与受控状态；出箱表 `event_outbox`（迁移 0034）只保存审计记录本身字段（`event_id`/`action`/`target_type`/`target_id`/`source`/`details`/`created_at`/`attempts`/`next_attempt_at`/`status`/`last_error`/`delivered_at`），不含 URL、签名密钥或请求体 | - URL/密钥加密存储并支持 `ENCRYPTION_KEYS` 按 `kid` 轮换；接口只返回掩码 `maskedUrl`（各路径段遮蔽）与 `hasSecret`，不回传完整 URL/密钥；签名密钥 32 字节随机 base64url 仅在创建与 `rotate-secret` 响应返回一次明文；日志/审计/错误响应不含 URL/密钥/响应体；- 仅 `https://`、无 userinfo、拒绝 localhost/.local/.internal 与私网/保留 IP 字面量（`isPrivateAddress`，校验时不做 DNS 解析）；每账户最多 10 个订阅、事件 ≤64、URL ≤2048；- 审计写入成功后仅在存在启用订阅时入箱（`INSERT ... SELECT ... WHERE EXISTS`），入箱失败只记受控日志，不影响审计链与主操作；- 投递由 `*/5` Cron 的 `runEventOutbox()` 排空（最多 20 条/轮、3 次尝试、1/5 分钟退避、5 秒超时），签名 `sha256=HMAC-SHA256(secret, "<timestamp>.<rawBody>")`；- 读需 `read`、写/轮换/测试需 `manage`，启用 MFA 时写操作与测试需单次 step-up；S10 限流 `event-subscription-write`/`event-subscription-test`（账号+IP）；审计动作 `event_subscription.*` 走既有哈希链 | **机密性** 高；**完整性** 高；**可用性** 中 |
| **主机元数据**（地址、指纹、跳板链） | D1 `account_metadata_index`：每账户一行，AES-256-GCM（`v2.<kid>.<iv>.<cipher+tag>`），AAD `edgessh:v2:<kid>:<accountId>:metadata-index:v1`；迁移 `0016`，回填后 `hosts`/`keychain` 旧明文元数据列置 NULL（保留列结构便于回滚） | - 列表/搜索/过滤/引用扫描只解密这一份索引，不逐条解密凭据载荷；- 索引含公开元数据白名单与 host→keychain 引用，不含密码/私钥/口令/跳板机凭据；- 访问需管理员身份校验；- Worker 入口单读 D1，不缓存 | **机密性** 高；**完整性** 高；**可用性** 高 |
| **大目录后台导出 ZIP**（B2 / S3） | D1 `folder_exports` 元数据 + `BACKUPS` R2 桶 `exports/<accountId>/<taskId>.zip` 密文对象 | - 新导出（`encryption = 'v1'`）对象为 64 B 魔数/版本头 + 固定 1 MiB 分块 AES-256-GCM 密文；每块 nonce 含 4 B 随机 salt + 块序号，AAD 绑定格式版本、账户、任务、分块参数与块序号；- 每任务随机 32 B 文件密钥，用现有 `v2` 信封（`ENCRYPTION_KEY[S]`）包装后仅存 D1 `encryption_key`，R2 对象/API/审计/日志不出现密钥；- 下载校验头部与密文总长并仅解密 Range 覆盖块，篡改/截断明确失败；- 迁移前旧行默认 `encryption='none'` 为遗留明文 ZIP，仍兼容下载并按原保留期清理 | **机密性** 高；**完整性** 高；**可用性** 中 |
| **云端备份快照**（C5 / C1 / D7） | `BACKUPS` R2 桶 `backups/<accountId>/<jobId>.json` + D1 `backup_jobs` 元数据 | - 快照用 `ENCRYPTION_KEYS` 当前写密钥 `v2` AES-256-GCM（AAD 绑定账户与 `backup:snapshot:v1`）整体加密，R2/列表/审计/日志不出现明文凭据；- 读取/恢复校验外层账号归属、格式与版本（显式拒绝未来版本）、GCM 认证、32 MiB 明文与 48 MiB 信封上限及逐表行数上限；- 一键恢复仅覆盖 `hosts`/`keychain`/`snippets`/`forward_rules`/`scheduled_jobs`/`alert_channels` 的当前账户行，绝不回滚 `audit_log`/登录会话/令牌/安全设置；主机 `tags`/`hostPublicKey` 还原、`locationHostId` 仅保留快照内有效引用，0010 明文元数据列与 `account_metadata_index`/`host_certificates`/被删主机状态缓存清理，无悬挂派生数据；预检失败不写 D1 也不写审计；- 写入按 `keychain → hosts → snippets → forward_rules → scheduled_jobs → alert_channels` 分表 `DB.batch()`（每表批内原子；跨表失败不自动回滚并写失败审计）；- 成功与写入失败追加 `backup.restore` 哈希链审计（迁移 0031 `details` 含快照 ID、结果与各表计数，详情参与 HMAC）；- 轮换期间旧 `kid` 保留在 `ENCRYPTION_KEYS` 即可读旧快照，恢复写回时用新写密钥重加密（告警渠道 URL/令牌按 `alert-channel:<id>:url\|token` 重新加密）；- D7 `alertChannels` 段含渠道 URL/令牌明文（仅存在于整体加密载荷内，与 keychain 私钥同等保护），旧快照缺失该段时保持当前渠道不动；`push_subscriptions` 不纳入快照 | **机密性** 高（等同 D1）；**完整性** 高；**可用性** 中 |
| **审计日志**（敏感操作记录） | D1 `audit_log`：id/account_id/action/target_type/target_id/source/created_at + 链字段 `seq`/`prev_hash`/`hash`/`key_id`（迁移 0020）+ 可选 `details`（迁移 0031，C5）；超出保留窗口的行加密归档到 R2（`audit/<accountId>/<archiveId>.json`，迁移 0030 清单 `audit_archives`） | - 单条与批量（批量执行/危险命令/定时批量）写入均进入每账户 HMAC-SHA256 哈希链，由 `AUDIT_CHAIN` DO 单写者串行分配 `seq` 与链头；- `details` 仅保存受控摘要（如恢复各表计数，≤2048 字符），仅非空时追加到规范序列末尾参与 HMAC，旧记录保持原 9 字段规范可校验，篡改/删除详情触发 `hash_mismatch`；- 触发器按保留上限条件裁剪；- 归档先加密写入 R2、写清单成功后再删除 D1 行，任何一步失败都不删 D1 行（无 R2 绑定时安全降级不删行）；- 归档密文使用现有 v2 信封（AES-256-GCM + `ENCRYPTION_KEYS` 轮换，AAD 绑定账户与归档 ID），JSONL 保留原链字段；- `source` 仅保存类别（web/access/cli:<令牌名>/cli），不记录 Cookie/令牌/IP；- 支持动作/时间过滤、分页与 JSON/CSV 导出；- `GET /api/audit/verify` 校验断链/篡改/链头与跨归档锚点衔接，对 legacy 行与归档缺失/篡改/断链明确告警；- `GET /api/audit/archives` 与 `GET /api/audit/archives/:id/download` 按账户隔离，下载写 `audit.archive.download` 审计 | **机密性** 中；**完整性** 高；**可用性** 高 |
| **批量执行历史**（命令/Runbook 名、主机名、错误与输出摘要） | D1 `batch_jobs`/`batch_job_hosts`：敏感列 `command_name`、`host_name`、`error`、`stdout`、`stderr`、`skipped` 为 AES-256-GCM `v2.<kid>.<iv>.<cipher+tag>` 密文，AAD `edgessh:v2:<kid>:<accountId>:batch-history:<jobId>[:host:<hostId>:<field>]` | - 写入 D1 前加密敏感字段，明文命令/主机名/输出不落库；截断（每流 ≤32 KiB）与清洗在加密前完成；- 列表/详情/CSV/MCP 读取路径透明解密，支持 `ENCRYPTION_KEYS` 按 `kid` 轮换与 v1 旧密文；- 密文损坏/密钥不匹配按字段降级空值并标记 `corrupted`，不崩溃列表，列表/详情 200、CSV 导出明确 500 `batch_history_decrypt_failed`；- 日志仅记录受控元数据，不含明文；- 迁移前无信封前缀的旧行兼容明文读取，随 `BATCH_HISTORY_RETENTION_DAYS`（默认 30 天）自然淘汰 | **机密性** 高；**完整性** 高；**可用性** 中 |
| **ENCRYPTION_KEY**（资料加密密钥） | GitHub Actions Secret / Cloudflare Workers Secret | - 32 字节 Base64 或 ENCRYPTION_KEYS 列表（kid:key）第一项为写密钥；- 已有 Worker 密钥不会被覆盖；- 需运维妥善备份，失陷即密文恢复困难 | **机密性** 极高；**完整性** 极高；**可用性** 中 |
| **会话/step-up 签名密钥**（S5，可选） | GitHub Actions Secret / Cloudflare Workers Secret：`SESSION_SIGNING_KEYS`（第一项签发、其余验签）或 `SESSION_SIGNING_KEY` | - 与 `ENCRYPTION_KEY` 分离，可独立轮换；- JWT header 带 `kid`，按 `kid` 选密钥，未知 `kid` 拒绝；- 旧无 `kid` 令牌按 `ENCRYPTION_KEY` 派生回退；- 未配置时沿用旧派生，删除或更换 `ENCRYPTION_KEY` 会使依赖旧派生的会话失效 | **机密性** 极高；**完整性** 极高；**可用性** 中 |
| **无状态会话票据**（S17） | 客户端 URL 查询参数 `ticket`，Worker 用 S5 签名密钥按独立用途域 `session-ticket:v1` 本地签发（HS256 + `kid`）；DO 本地验签，storage 只保存 `tid` 已用标记与烧槽位标记（带票据过期时间，由 alarm 清理） | - 60 秒短 TTL、唯一 `tid` 一次性消费（DO storage 已用标记，重复消费拒绝；格式错误/无效票据同样烧掉该 DO 槽位）；- 绑定 DO 会话 id、账户、客户端 IP 哈希（不存明文 IP）、可选主机/模式/目标绑定/`serverResolved`/`jti`/`cliTokenId`/`authRevision`；- 篡改、错误密钥/用途域、未知/缺失 `kid`、IP 不一致、过期/错误账户均拒绝；- `/api/ssh` 跳过 Worker 完整认证后，DO 连接建立仍按 `jti`/`cliTokenId`/`authRevision` 点查吊销、过期与全量退出 | **机密性** 高；**完整性** 极高；**可用性** 高 |

## 3. 信任边界

```
客户端浏览器
  │
  ├── Cloudflare Access / GitHub OAuth / 通用 OIDC（三选一，由 Worker 验证身份）
  ▼
Cloudflare Worker（Node.js + Cloudflare SDK）
  ├─ jose JWT RS256 校验 / GitHub PKCE S256 校验 / OIDC 授权码 + PKCE + id_token JWKS 校验
  ├─ API：按固定管理员 ID 读写 D1（workspace_state/hosts/keychain）
  ├─ D1：读写 AES-256-GCM 密文
  └─ 一次性会话票据 → Durable Object
        ▼
Durable Object（隔离每 SSH 会话）
  ├─ SSH 传输、认证与终端通道
  ├─ SFTP 辅助通道（控制协议与原始 SFTP 子系统桥）
  ├─ 本地转发桥（direct-tcpip 模式）
  └─ 进程与系统信息通道
        ▼
公网 SSH 服务器 / Mesh 地址（100.96.0.0/12）
  │
  内网 SSH 目标
```

**信任边界说明**：

- **浏览器**：可被视为受信任的客户端，但仍可能受 XSS 影响；所有敏感操作均经 Worker 身份校验，浏览器 Cookie/令牌由 Worker 校验后使用。
- **Cloudflare Worker**：代码与 Secret（`ENCRYPTION_KEY`、`SESSION_SIGNING_*`、`ACCESS_*`、`GH_*`、`OIDC_*`）在同一账户下受信任；任何能读取 Worker Secret 者均可解密所有存储密文或伪造会话/step-up 令牌。
- **Durable Object**：每个 SSH 会话隔离，但单管理员模型意味着所有会话共享同一管理员权限。
- **D1 数据库**：存储加密密文与元数据；D1 管理面有写入权限的任何人（包括运维）可读写表数据。
- **Cloudflare Access / GitHub OAuth / OIDC Provider**：外部身份提供商；EdgeSSH 不信任 Access Cookie、GitHub access token 或 OIDC access token，仅验证 JWT 签名、issuer/audience/exp 与管理员固定值（OIDC 使用发现文档、远程 JWKS 与固定 `issuer`+`sub`，`client_secret` 仅用于服务端 token 交换）。
- **本地 CLI**：信任本机环境（`SSH_AUTH_SOCK`、`ENCRYPTION_KEY`、用户口令），私钥始终留在本地；`--agent` 使用本机 SSH agent 公钥，私钥不离开本机。
- **本地 CLI daemon（S18）**：同一用户的常驻进程，只在内存持有到 Worker 边缘的传输层连接池（keep-alive/TLS 会话/DNS 缓存），不落盘凭据或令牌；通过本机 IPC（Unix 0700 目录 + 0600 socket / Windows 命名管道）与 0600 随机 token 鉴权，WS 中继只监听 `127.0.0.1` 并要求同一 token；上游认证头仅随请求在内存中透传，不写日志。
- **SSH 远端主机**：被连接的目标服务器；其 `AllowTcpForwarding`、`PermitOpen` 与文件系统权限决定转发与文件操作范围，不受 EdgeSSH Worker 直接控制。

## 4. 攻击面与已实施控制

| 攻击向量 | 已实施控制 | 代码/测试证据 |
| --- | --- | --- |
| **身份冒充 / 未授权访问** | Cloudflare Access JWT RS256 校验（签名、issuer、audience、exp、admin email）；GitHub OAuth PKCE S256 + random state + 管理员数字 ID 校验；OIDC 授权码 + PKCE S256 + 随机 state/nonce + JWKS 校验 id_token（签名、`iss`、`aud`、`exp`、`iat`、必需 `sub`）并固定校验 `oidc_admin_sub`/`oidc_issuer`，发现文档与端点强制 HTTPS；`jti` Cookie 合并进 `revoked_sessions`/`workspace_state` 查询 | `src/accounts/auth.ts`、`src/accounts/github-auth.ts`、`src/accounts/oidc-auth.ts`、`src/accounts/web-session.ts`、`src/accounts/access-token.ts`；`tests/auth.test.ts`、`tests/oauth.test.ts`、`tests/oidc.test.ts` |
| **会话劫持 / 重放** | `jti` Cookie 为唯一标识；`DELETE /api/auth/session` 单设备吊销；`revoked_sessions` 点查合并；旧版无 `jti` Cookie 受 `authRevision` 约束，需重新登录；会话绝对 30 天且默认 24 小时空闲超时，活跃请求节流滑动刷新并保持原绝对到期；优先独立签名密钥 + `kid` 按版本验签，旧无 `kid` 令牌回退 `ENCRYPTION_KEY` 派生，移除旧 `kid` 即失效；会话票据（S17）为 60 秒签名票据，绑定账户/DO 会话/IP 哈希/绑定范围，DO storage 记 `tid` 一次性使用并拒绝重放/格式错误票据，IP 不一致/未知 `kid`/错误用途域拒绝；`/api/ssh` 本地验签跳过重复认证时 DO 仍立即校验 `jti`/`cliTokenId`/`authRevision` 吊销与过期 | `src/accounts/sessions.ts`、`src/accounts/github-auth.ts`、`src/accounts/crypto.ts`、`src/backend/session-ticket-signing.ts`、`src/backend/durable-object.ts`；`tests/session-revocation.test.ts`、`tests/session-signing.test.ts`、`tests/cli-session.test.ts`、`tests/session-ticket-stateless.test.ts` |
| **令牌滥用 / 摘要泄露** | CLI 令牌仅在 D1 中存 SHA-256 摘要；每次请求入口做一次 D1 校验，60秒节流窗口条件更新 `last_used_at`；撤销即行删除；网页创建/撤销写入审计（仅令牌 ID，不含明文/摘要）；已建立会话绑定令牌行 id，通过 30 秒 DO alarm 检查撤销/过期/`authRevision` 并以 `4401` 终止 | `src/accounts/cli-tokens.ts`、`src/accounts/cli-session.ts`、`src/backend/session-ticket.ts`、`src/backend/session-revocation.ts`、`src/backend/durable-object.ts`；`tests/cli-tokens.test.ts`、`tests/cli-session.test.ts`、`tests/cli-token-session-revocation.test.ts` |
| **凭据泄露** | 主机凭据 AES-256-GCM 加密；Worker 只在认证后从内存清零；`v2 kid` 版本化防止错误密钥使用；私钥口令与私钥一起加密 | `src/accounts/crypto.ts`、`src/accounts/key-generation.ts`；`tests/encryption.test.ts`、`tests/encryption-versioning.test.ts` |
| **云备份快照恢复滥用 / 破坏性回滚** | 恢复路由要求 `manage` 级权限（CLI 令牌需 `manage`），启用 MFA 时调用 `requireStepUp()`（`X-Step-Up-Token` 单次使用）；缺 `confirm: true` 返回 400 并提示破坏性；接入 S10 `backup-restore` 账号 + IP 限流（10 次/分钟，与 S20 `host-status-batch` 独立计数）；快照信封与 AAD 绑定账户，跨账户/不存在统一 404，篡改/截断/错误密钥/未来版本/非法条目/超限在写入前拒绝且不写 D1；仅恢复快照覆盖六表且只影响当前账户，`audit_log`/会话/令牌/安全设置绝不回滚或删除；主机 `locationHostId` 悬挂/自引用丢弃，明文元数据列与 `account_metadata_index`/`host_certificates`/被删主机状态缓存清理；告警渠道 URL/令牌按 `alert-channel:<id>:url\|token` 重新加密、非法字段整体拒绝；既有审计行保持不变，成功与写入失败追加 `backup.restore` 链式审计（`details` 含快照 ID、结果与各表计数）；`dryRun`/`preview-restore` 可在不写库的情况下先核对各表增删改计数 | `src/backups/snapshot.ts`、`src/backups/route.ts`、`src/rate-limit.ts`、`src/accounts/audit-chain.ts`；`tests/backup-restore.test.ts`、`tests/backup-crypto.test.ts`、`tests/backup-alert-channels.test.ts`、`tests/audit-chain.test.ts` |
| **R2 导出对象泄露 / 篡改 / 截断** | 新大目录后台导出不再把明文 ZIP 写入 R2：上传前流式按 1 MiB 分块 AES-256-GCM 加密（随机 per-export 文件密钥经 `v2` 信封包装存 D1，AAD 绑定账户/任务/块号/版本），固定分块使 Range 下载只解密覆盖块；下载前校验头部、密文总长与密钥，块 GCM 校验失败或截断明确报错不输出损坏数据；旧明文行仅按 `encryption='none'` 兼容读取并随保留期清理 | `src/exports/folder-export-crypto.ts`、`src/backend/folder-export-runner.ts`、`src/exports/folder-export.ts`；`tests/folder-export.test.ts` |
| **批量历史敏感信息泄露 / 篡改** | 新写入的 `batch_jobs.command_name` 与 `batch_job_hosts.host_name`/`error`/`stdout`/`stderr`/`skipped` 先按 C2 截断清洗再用现有 AES-256-GCM `v2` 信封加密（`ENCRYPTION_KEY[S]`，AAD 绑定账户/任务/主机/字段），明文不再落 D1；列表/详情/CSV/MCP 读取透明解密；损坏或密钥不匹配时字段降级为空值并标记 `corrupted`，列表不崩溃、CSV 导出返回 500 `batch_history_decrypt_failed`，日志不含命令/输出；无 `v1.`/`v2.` 信封前缀的迁移前明文行按 legacy 原样兼容并随保留期淘汰 | `src/accounts/batch-history.ts`、`src/accounts/batch.ts`、`docs/features/c2-batch-history.md`；`tests/batch-history-encryption.test.ts`、`tests/batch-route.test.ts` |
| **告警渠道滥用 / 凭据泄露 / 出站放大** | 渠道 URL/令牌以 `v2` 信封加密（AAD 绑定账户与字段），接口只回传掩码 URL 与 `hasToken`；创建/更新/每次发送前强制 `https://`、类型白名单与 Telegram `chat_id`；读写区分 CLI `read`/`manage`，写操作与测试发送在启用 MFA 时要求单次 step-up；S10 `alert-channel-write`（120 次/分钟）与 `alert-channel-test`（20 次/分钟）按账号+IP 限流；单渠道发送失败只记录 `alert_channel.send_failed` 受控日志（不含 URL/令牌/通知内容/响应体）且不影响其它渠道、Cron/健康采样或定时任务；未命中启用 UI 渠道时回退既有环境变量路径 | `src/notifications/alert-channels.ts`、`src/health/host-health-webhook.ts`、`src/observability/cron.ts`、`src/schedule/scheduled-jobs-do.ts`、`src/rate-limit.ts`、`migrations/0032_alert_channels.sql`；`tests/alert-channels.test.ts`、`tests/scheduled-jobs.test.ts`、`tests/alert-channels-ui.test.ts` |
| **事件 Webhook 订阅滥用 / 审计数据外发 / 出站放大** | 订阅 URL 与签名密钥以 `v2` 信封加密（AAD 绑定账户与 `event-subscription:<id>:url\|secret`），接口只回传掩码 URL 与 `hasSecret`，密钥明文仅在创建/`rotate-secret` 返回一次；创建/更新/每次投递前强制 `https://`、无 userinfo、拒绝 localhost/.local/.internal 与私网/保留 IP 字面量（校验时不做 DNS 解析）；出箱 `event_outbox` 只含审计记录本身字段（不含 URL/密钥/请求体），由 `*/5` Cron 排空（不新增 DO 绑定、不在请求路径同步发网络请求）；每轮最多 20 条、每条 3 次尝试（1/5 分钟退避，3 次后 `failed`）、5 秒超时；失败只记录受控状态码/错误码（`ok:<status>`、`http:<status>`、`error:timeout`/`error:network`/`error:decrypt_failed`）与 `event_outbox.*` 结构化日志，不含 URL/密钥/响应体/审计 `details`；读写区分 CLI `read`/`manage`，写操作与测试发送在启用 MFA 时要求单次 step-up；S10 `event-subscription-write`（120 次/分钟）与 `event-subscription-test`（20 次/分钟）按账号+IP 限流；审计 `event_subscription.create/update/delete/secret_rotate/test` 走既有哈希链（仅订阅 ID 与来源） | `src/notifications/event-webhooks.ts`、`src/accounts/audit.ts`、`src/worker.ts`、`src/rate-limit.ts`、`migrations/0034_event_subscriptions.sql`；`tests/event-webhooks.test.ts`、`tests/openapi.test.ts`、`tests/audit-format.test.ts` |
| **SSRF / 非法目标拨号 / DNS 重绑定** | `assertPublicTarget()` 经 DoH 解析并拒绝私网/回环/链路本地及超量地址；解析结果仅在有界 isolate 内存缓存 60 秒/128 条，且只缓存全部通过公网校验的地址集合（失败/部分失败/含私网不缓存），命中后仍复核并只连接已校验 IP；多地址建连对已校验地址错峰竞速（默认 250ms，受 `CONNECT_TIMEOUT_MS` 约束，胜出关闭其余 socket，取消清理全部在途 socket），不绕过校验；`MESH.connect()` 仅在 Workers VPC 绑定时放行 IPv4 字面量；ProxyJump 首跳公网、后续私网/IP/.local/localhost；CLI 本机转发目标由远端 SSH 服务器决定，不直接拨号 | `src/backend/security.ts`、`src/backend/connection-pipeline.ts`、`src/http-security.ts`、`src/rate-limit.ts`、`src/preview-worker.ts`；`tests/egress-dns-race.test.ts`、`tests/proxy-jump.test.ts`、`tests/host-status.test.ts`、`tests/forwarding-*.test.ts`、`tests/rate-limit.test.ts` |
| **跨站 / 转发劫持** | Origin/Sec-Fetch-Site 校验，Trusted 模式显示风险确认；Isolated 模式需跨 site（自定义域名或 workers.dev + 主站不跨 site）且启动票据 60 秒一次性；HttpOnly Secure SameSite=Strict 授权 Cookie；转发拒绝 CONNECT/Service Worker/非 WS Upgrade | `src/preview-worker.ts`、`src/backend/forward-bridge.ts`；`tests/forwarding-websocket.test.ts`、`tests/forwarding-http.test.ts` |
| **XSS / 内联样式与响应头加固（D3）** | 主 Worker 统一安全响应头：HSTS `max-age=31536000; includeSubDomains`；HTML CSP `default-src 'self'; script-src 'self'; style-src 'self'`（无 `unsafe-inline`）等；前端不使用内联 `style="..."`，主机 OS 图标颜色改由受控 `data-os` + CSSOM `style.background` 设置；非 HTML 响应不附加 CSP；Trusted 转发返回目标站自己的 CSP，隔离预览 Worker 使用独立 CSP | `src/http-security.ts`、`frontend/src/features/hosts/os-icons.ts`、`frontend/src/features/hosts/list.ts`；`tests/security-headers.test.ts` |
| **D1 故障 / 限流失效** | 固定窗口计数（`src/rate-limit.ts`）；D1 不可用时 fail-open（带外限流不应让整体工作台不可用）；错误记录但不阻断鉴权 | `src/rate-limit.ts` line 126 “D1 不可用或限流状态异常时 fail-open”；`tests/rate-limit.test.ts` |
| **审计被篡改 / 删除** | 每账户 HMAC-SHA256 哈希链（`seq`/`prev_hash`/`hash`/`key_id`，`ENCRYPTION_KEY` 经 HKDF 派生链密钥）：`AuditChainDO` 单写者串行化单条 `/append` 与原子批量 `/append-batch`（批量执行/危险命令/定时批量均上链，无 D1 直写旁路）；D1 `AFTER INSERT` 触发器同步 `audit_chain_heads`；超出保留窗口的行由归档任务先加密写入 R2、写 `audit_archives` 清单成功后再删除 D1 行（任何一步失败都不删 D1 行，无 R2 绑定时安全降级）；归档对象与清单锚点（首行前驱/首行/末行哈希）使链可跨 D1 与归档衔接，`GET /api/audit/verify` 校验序号连续、前驱哈希、逐条 HMAC（含非空 `details`）、链头与跨归档锚点，归档缺失/篡改/断链以 `archive_missing`/`archive_tampered`/`archive_chain_broken` 报告，legacy（`seq IS NULL`）行会使 `valid=false` 且 `reason` 报告 `legacy_rows:<n>`；`AuditChainDO` 另提供只读 `GET /head?accountId=<id>` 返回 DO 存储链头锚点（`source: 'storage'`，存储为空时回退 D1 `audit_chain_heads` 返回 `d1`/`genesis`），绑定 `AUDIT_CHAIN` 时 `verifyAuditChain` 将 D1 链头与锚点交叉校验：D1 回滚/截断或改写链头 hash 报告 `{ id: 'anchor', reason: 'anchor_mismatch' }`，D1 链头领先锚点（绕过 DO 追加）报告 `{ id: 'anchor', reason: 'anchor_ahead' }`，DO 不可达或尚未锚定标为 `anchor.source='unavailable'/'d1'/'genesis'` 且 `matches=true` 不误报；`source` 只保存类别，`details` 只保存受控摘要，不保存 Cookie/令牌/IP/凭据；写入路径不附加 DELETE 子查询，仅触发器按保留上限条件裁剪 | `src/accounts/audit-chain.ts`、`src/accounts/audit-archive.ts`、`src/backend/audit-chain-do.ts`、`src/accounts/audit.ts`、`migrations/0020_audit_chain_and_recordings.sql`、`migrations/0030_audit_archives.sql`、`migrations/0031_audit_details.sql`；`tests/audit-chain.test.ts`（含批量/并发混写/legacy/details 篡改）、`tests/audit-archive.test.ts`（含归档原子性/篡改/断链/隔离/降级）、`tests/batch-route.test.ts`、`tests/scheduled-jobs.test.ts`、`tests/audit.test.ts` |
| **供应链 / 依赖风险** | `package-lock.json` 锁定版本；Dependabot（npm + github-actions）每周扫描更新；CodeQL（javascript-typescript）安全查询；CI 门禁 `npm audit --omit=dev --audit-level=high` | `.github/dependabot.yml`、`.github/workflows/codeql.yml`、`.github/workflows/audit.yml`、`package.json#audit:ci` |
| **Worker 结构化日志** | 默认关闭 Observability（`OBSERVABILITY_ENABLED`）；开启时仅输出脱敏元数据（事件、阶段、错误分类、主机标识哈希、协商算法、耗时、关闭码），不包含密码/私钥/令牌/命令/文件路径/主机地址/Cookie | `src/observability`、配置 `OBSERVABILITY_ENABLED` 环境变量；`docs/deploy/logs-billing.md` |
| **本地 daemon 滥用 / 跨用户访问 / 令牌泄露** | 每用户按需拉起常驻 daemon（`EDGESSH_NO_DAEMON=1` / `--no-daemon` 可关闭，测试默认关闭）；IPC 仅本机：Unix 域套接字（运行时目录 0700、socket/token/port 文件 0600）或 Windows 命名管道 `\\.\pipe\edgessh-<hash>`（按用户名 + 配置路径 hash 派生，token/port 文件位于用户目录 0600，依赖用户目录 ACL）；每个连接/WS 升级以 0600 随机 token 头鉴权（缺失或错误返回 401 / 拒绝升级，SHA-256 摘要 timing-safe 比较）；WS 中继仅监听 `127.0.0.1` 并要求同一 token；daemon 不落盘明文凭据/令牌，上游 Cookie/Authorization/step-up 头仅随请求在内存中保留并在请求结束丢弃，日志不打印 token/凭据；客户端遇到 daemon 不可用、IPC 报错、启动超时或版本/配置指纹不匹配自动回退直连；空闲超时退出，退出/崩溃时清理 socket 与 token 文件，Unix 崩溃残留 socket 下次启动清理 | `cli/lib/daemon.mjs`、`cli/lib/daemon-client.mjs`、`cli/lib/client.mjs`；`cli/test/daemon.test.mjs`、`cli/test/daemon-e2e.test.mjs` |

## 4.1 供应链与持续安全扫描

| 控制 | 说明 |
| --- | --- |
| `npm audit`（CI 门禁） | 生产依赖（`--omit=dev`）以 `--audit-level=high` 强制检查，根目录 `npm run audit:ci`、CLI `npm run audit:ci:cli`；失败即中断 CI，不放过生产依赖高危/严重告警。开发依赖（vite、wrangler、vitepress、smol-toml 等）残留的告警不阻塞 CI，由每周 `audit.yml` 非阻塞任务与 `npm audit` 人工跟进。 |
| 每周 `audit.yml` | 定时完整 `npm audit --audit-level=high`（根目录 + cli），`continue-on-error: true`，结果写入日志与 step summary，需人工跟进，不使 CI 变红。 |
| Dependabot（`dependabot.yml`） | npm（根目录 + cli）与 github-actions 每周一检查，`@cloudflare/workers-types` 忽略大版本更新（保留 minor/patch），分组 `@cloudflare/*`，PR 标签 `dependencies`/`npm`/`github-actions`。 |
| CodeQL（`codeql.yml`） | `javascript-typescript`，`security-and-quality` 查询，on push main / pull_request / 每周 schedule；`security-events: write` 权限上传 SARIF 到 GitHub Security 面板；未启用 `fail-on`，结果仅供面板展示与人工跟进（如需门禁可后续追加）。 |
| 官方 Action 版本 | 所有 workflow 固定 GitHub Actions 官方 Action 提交 SHA（`actions/checkout@11d5960...`、`actions/setup-node@49933e...`、`actions/cache@005785...`、`actions/configure-pages@983d77...`、`actions/upload-pages-artifact@56afc...`、`actions/deploy-pages@d6db90...`、`github/codeql-action@faf3e3...`），不引入不可信第三方 Action。 |
| 供应链风险与残余 | 生产依赖经 `--omit=dev --audit-level=high` 全绿；开发依赖（vite、wrangler、vitepress、smol-toml、esbuild、semver 等）为开发/构建期告警，不进入生产运行时，需在依赖升级时跟进。生产依赖 `dompurify` 已升级至 3.5.2、CLI `ws` 已升级至 8.23.4 以修复生产高危。 |

## 5. 已接受的残余风险

| 风险描述 | S 项 | 缓解/后续计划 |
| --- | --- | --- |
| 单管理员模型无 RBAC/多租户；账号级登录失败锁定仅覆盖二次验证（Passkey/TOTP/恢复码），上游 GitHub/Access 登录失败锁定仍依赖其自身策略 | — | 已接受；短期内无计划引入多租户。WebAuthn/Passkey 已作为可选二次因子实现（自实现 CBOR/COSE 与 WebCrypto 验签，不验证 attestation 签名，注册采用 `none` 策略） |
| Free plan 10ms CPU 限制下带口令私钥（bcrypt）不可用；文档建议无口令私钥或 Workers Paid；`ENCRYPTION_KEY` 自动生成/备份责任在运维 | S-1 | 文档已写「设计取舍与迁移方向」；合并后可微调部署指南 |
| 已建立 SSH/SFTP/WS 连接在单设备吊销、CLI 令牌撤销/过期或全量退出后需等下一次 30 秒周期检查（约 30–60 秒）才断开 | S-3 / S-9 | 已由 DO alarm 吊销检查（`4401` + `session_revoked`）缓解；延迟有界，新请求与新连接仍立即被拒绝 |
| 限流在 D1 故障时 fail-open、固定窗口约 2× 突发（并行任务 S-2 在优化写放大） | S-2 | 记录于此；S-2 并行优化中 |
| 隔离预览的多个目标共享同一 origin（互不隔离）；Trusted 模式需用户确认风险 | — | 用户手册已明确风险提示 |
| 旧无 jti Cookie 最长 30 天内不可单设备吊销 | — | 已接受；`/api/auth/logout` 仍全量吊销并作废全部 CLI 令牌；S5 空闲超时（默认 24 小时）与独立签名密钥轮换可缩短旧凭据窗口 |
| 迁移前历史审计行（legacy，`seq`/`hash` 为空）无法回填上链、不可校验；持有 D1 管理面与链密钥仍可伪造整链 | S6 | 校验对 legacy 行明确失败/告警（`valid=false` + `reason: legacy_rows:<n>`）直至其被保留窗口裁剪；新写入（单条、批量执行、危险命令、定时批量）全部上链。链密钥来自 `ENCRYPTION_KEY`，D1 管理面+密钥同时失陷属已接受残余风险 |
| 审计链头锚定边界：`AuditChainDO` 的只读 `GET /head` 锚点仅在 DO 存储已写入（至少经 DO 成功追加一次）且 DO 可达时可发现 D1 侧回滚/截断/改写链头/绕过 DO 追加；升级后首次校验或 DO 存储为空（`anchor.source='d1'/'genesis'`）及 DO 不可达/超时/非 2xx（`anchor.source='unavailable'`）时不判篡改，仅依赖 D1 行与 `audit_chain_heads` 自洽 | D4 | 已接受：拥有 D1 写权限但无 DO 存储/Worker 权限者无法同时改写 DO 锚点，D1 回滚/截断/改写链头报 `anchor_mismatch`、D1 链头领先锚点（绕过 DO 追加）报 `anchor_ahead`；下一次经 DO 成功追加后即写入锚点；建议将 D1 管理面与 DO 存储/Worker 权限分离；若攻击者同时失陷 Cloudflare 账户/DO 存储或链密钥仍可伪造整链 |
| 基础设施元数据（主机地址/用户名/端口/证书/指纹/跳板链）明文列 | — | **已解决**（S-1 加密元数据索引）：迁移 `0016` 后元数据合并为每账户 AES-256-GCM 加密索引，旧明文列回填后置 NULL（保留列结构便于回滚），见「资产清单」主机元数据行 |
| 无第三方渗透测试/正式审计；无自动依赖/代码安全扫描 | — | **本任务补齐一部分**：Dependabot/CodeQL 工作流将在 PR 中上线 |
| CLI 令牌治理：每账号最多 50 个有效令牌，manage 只能配全部主机；`manage` 令牌创建时顺带清理过期与旧 revision 行 | — | 已接受；无短期扩大上限计划。只读查询（含 `GET /api/forward-rules` 与 MCP 只读工具）要求 `read`，写操作仍要求 `manage`；转发规则载荷仅 `name`/`hostId`/`port`/`mode` 元数据，不含凭据 |
| 启用 TOTP 或 Passkey 后修改主机连接目标、认证方式、凭据、证书、指纹、主机 CA 或跳板机链需 `X-Step-Up-Token`；`X-Step-Up-Token` 为 5 分钟短期 HMAC JWT，网页只存页面内存、CLI 只存当前进程内存 | — | 已接受；机制已设计防重放（lastUsedStep、WebAuthn signCount 递增与 challenge 单次消费） |
| Cloudflare Free plan 对 Durable Object 单次请求 10ms 配额；带口令私钥 bcrypt KDF 约 0.2–0.4 秒 CPU，超出 Free 限制；PKCS#8 PBKDF2 2048 次约 0.7–1.2ms，100000 次约 25ms | — | 建议 Workers Paid 或改用无口令私钥；实测优化文档见 `/development/crypto-cpu` |
| ProxyJump 最多 4 跳：第一跳必须是公网主机，后续跳板机与最终目标必须是私网 IP 字面量或 `.internal`/`.local`/`.localhost` 后缀域名（不能是 Mesh 地址或公网地址）；链路中不得重复 `host:port`；任一跳故障或取消会清理整条链路 | — | 已接受；链路安全建议逐跳 `PermitOpen` 收敛 |
| 迁移前创建的旧大目录后台导出行（`folder_exports.encryption='none'`）在其保留期内仍为 R2 中的明文 ZIP | S3 | 新导出强制写入分块 AEAD 密文；旧行只在迁移前存在并受既有保留期（默认 24 小时，最长 168 小时）与过期清理删除；如需立即消除可在升级前等待旧导出过期或清理 `exports/` 下旧对象 |
| 大目录后台导出加密与 D1 行级密文同属服务端密钥保护：持有 `ENCRYPTION_KEY` / Worker Secret 者可解密未过期导出，不等同端到端加密；若在导出保留期内轮换并移除旧密钥，旧导出将无法下载 | S3 | 已接受；与云端备份快照（C5）同一信任模型，密钥轮换期间在 `ENCRYPTION_KEYS` 保留旧密钥直至导出过期 |
| 迁移前批量执行历史旧行（明文命令/Runbook 名、主机名、错误与输出摘要）在保留期内仍为明文 | S7 | 新写入全部加密并透明解密；旧行按无 `v1.`/`v2.` 信封前缀兼容读取并随 `BATCH_HISTORY_RETENTION_DAYS`（默认 30 天）保留期清理自然淘汰；如需立即消除可在升级前等待旧行过期或手动清理旧行 |
| 批量历史加密与 D1 行级密文同属服务端密钥保护：持有 `ENCRYPTION_KEY` / Worker Secret 者可解密未过期历史；若在保留期内轮换并移除旧密钥，旧密文将无法解密（读取返回空值 + `corrupted: true`） | S7 | 已接受；与 S3/C5 同一信任模型，密钥轮换期间在 `ENCRYPTION_KEYS` 保留旧密钥直至历史保留期结束 |
| 云端备份快照一键恢复（C1/C5/D7）会把六张覆盖表回滚到所选快照状态（破坏性）；跨表写入为按表 `DB.batch()`，表间失败不自动回滚（已提交的前置表保留） | C1 / C5 / D7 | 预检失败不写 D1；每表批内原子；提供 `dryRun`/`preview-restore` 先核对各表增删改计数；写入阶段失败会追加 `backup.restore` 失败审计（`details` 记录 `ok=false` 与错误摘要）；恢复范围严格限定在快照覆盖表，审计日志、会话、令牌与安全设置绝不回滚；0010 明文元数据列与 `account_metadata_index`/`host_certificates`/被删主机状态缓存清理，悬挂 `locationHostId` 丢弃；告警渠道按源 id 增改删（多余渠道删除），旧快照缺 `alertChannels` 段时保持当前渠道不动。若需回滚到另一份快照，可重新执行恢复 |
| 云端备份快照与 D1 同属服务端密钥保护：持有 `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` 者可解密并恢复快照（D7 起快照载荷内含告警渠道 URL/令牌明文，与 keychain 私钥同等保护）；轮换时若从 `ENCRYPTION_KEYS` 移除旧 kid，旧快照将无法读取/恢复 | C5 / C1 / D7 | 已接受；轮换期间在 `ENCRYPTION_KEYS` 保留旧密钥（第一项为新写密钥），确认旧快照处理完毕后再移除；恢复时写回 D1 的密文自动用当前写密钥重新加密（含告警渠道 URL/令牌按 `alert-channel:<id>:url\|token` 重新加密），测试见 `tests/backup-restore.test.ts`、`tests/backup-alert-channels.test.ts`（`ENCRYPTION_KEYS` 轮换） |
| 本地 daemon 与 CLI 同用户进程可读取 daemon token 并复用其连接池/中继；daemon 内存中暂存当前请求的上游认证头，但不落盘、不写日志 | S18 | 已接受；与现有 CLI 本地信任模型一致（同用户进程本就可读取 CLI 配置、S12 Access token 缓存与 `EDGESSH_TOKEN`）；daemon 按用户隔离且空闲退出，不跨用户暴露；跨命令复用 SSH 会话未实现 |
| 告警渠道 URL/令牌不可通过接口读回（只回传掩码与 `hasToken`），遗失后只能覆写或删除重建；渠道为出站任意 `https://` 目标，具备 `manage` + step-up 权限的账户管理员可将其指向任意公网 HTTPS 端点（与既有 `CRON_WEBHOOK_URL` 同级能力，仅限 `https://`、无 URL 内嵌凭据、有长度/数量/限流与受控日志） | C7 | 已接受；掩码不泄露路径/查询参数，编辑留空保持原值；出站请求不计入用户可控内网目标（Cloudflare Workers 网络边界），且测试发送独立限流 20 次/分钟 |
| 事件 Webhook 订阅 URL 与签名密钥不可通过接口读回（只回传掩码与 `hasSecret`）；订阅为出站任意公网 `https://` 目标，出站请求由 Worker 在 `*/5` Cron 内发起，URL 由账户管理员配置（具备 `manage` + step-up 权限者可将其指向任意公网 HTTPS 端点）；HMAC 签名密钥仅在服务端以 v2 信封加密存储，明文只在创建/轮换响应返回一次；审计事件（含 `details` 摘要）会外发给管理员配置的第三方端点，接收端需按敏感数据保护并校验签名时间窗/去重 | D2 | 已接受；校验强制 `https://`、无 userinfo、拒绝 localhost/.local/.internal 与私网/保留 IP 字面量（校验时不做 DNS 解析；实际出站经 Cloudflare Workers 网络边界，不拨号用户内网）；出箱不存 URL/密钥/请求体，失败重试有界（3 次、1/5 分钟退避、5 秒超时、每轮 20 条、每账户 pending ≤500 丢弃最旧并记日志）；测试发送独立限流 20 次/分钟；`details` 本身仅含受控摘要（≤2048 字符），不保存凭据/命令/Cookie/令牌/IP |
| Cron 巡检是部署级汇总（仅计数与不可逆 hostHash），路由到某账户 UI 渠道时可看到该部署级聚合计数而非仅本账户数据 | C7 | 已接受；载荷不含主机名/IP/账号/凭据，且只有账户管理员能配置渠道；需要账号隔离的离线/恢复告警使用按账户分组的 `host_offline`/`host_recovered` 与定时批量事件 |
| OIDC 模式信任边界：身份真实性依赖外部 OIDC Provider 的客户端配置、HTTPS 端点与 id_token 签名；发现文档/JWKS 缓存在 isolate 内约 1 小时，IdP 故障或端点在隔离期间变更会影响登录；`client_secret` 保存在 Worker Secret 与 Actions Secret 中 | D1 | Worker 强制发现文档 `issuer` 与配置完全一致、授权/token/JWKS 端点均为 HTTPS、仅接受非对称签名算法，校验随机 `state`/`nonce`、PKCE、`iss`/`aud`/`exp`/`iat`/`sub`，并固定校验管理员 `sub`+`issuer`；token endpoint 错误只返回通用 502/401，不泄露 secret/授权码/上游错误体；`client_secret` 不写入 D1、Cookie、日志或浏览器。管理员需保护 IdP 客户端与 `OIDC_CLIENT_SECRET`、使用专属 OIDC 客户端并把回调地址限制到正式入口。发现文档/JWKS 获取失败按 fail-closed 拒绝登录（不跳过签名校验），IdP 不可用期间无法登录属可接受可用性风险 |
| CSP inline style / HSTS 无 `includeSubDomains`（D3 已收紧） | D3 | **已解决**：HTML CSP 的 `style-src` 去掉 `'unsafe-inline'`，唯一内联 `style="..."`（主机 OS 图标颜色）改为受控 `data-os` + CSSOM `style.background`；HSTS 增加 `includeSubDomains`。新的注意点：`includeSubDomains` 要求自定义域名下所有子域均支持 HTTPS（未启用 HTTPS 的子域将无法通过 HTTP 访问），部署前需核对其余子域；主站仅使用 `workers.dev` 时 HSTS 不跨注册域生效 |

## 6. 运维安全 runbook

### 6.1 ENCRYPTION_KEY 备份与多密钥轮换

- **备份**：请将 `ENCRYPTION_KEY`（32 字节 Base64）与 `ENCRYPTION_KEYS`（如有配置的多密钥）妥善保管，建议分开保存（口令与密钥分离）。可通过 `npm run rotate:encryption -- --dry-run` 校验现有密钥配置与密文兼容性。
- **轮换**：见 `DEPLOYMENT.md#密钥生命周期与旧版升级` 与 `runtime-secrets.md#多密钥与轮换`。步骤摘要：
  1. 确认当前 `ENCRYPTION_KEYS` 列表（第一项为写密钥，其余仅解密）。
  2. 生成新写密钥：`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`。
  3. 更新 GitHub Actions Secret / Cloudflare Workers Secret `ENCRYPTION_KEYS` 为 `newkid:newkey,oldkid:oldkey`（保留旧写密钥兼容历史密文）。
  4. 运行 `npm run rotate:encryption`（或 `npm run rotate:encryption -- --batch-size 50`）进行全库重加密，将旧密文轮换为新 `v2.<newkid>...` 格式。
  5. 如需回滚：保留旧密钥入 `ENCRYPTION_KEYS`，运行再次轮换恢复旧写密钥；旧密文仍可通过旧 `kid` 解密。
- **云端备份快照（C5/C1/D7）**：快照密文头带 `kid`，只要旧密钥仍列在 `ENCRYPTION_KEYS`（仅解密项），旧快照即可继续下载与一键恢复；恢复写回 D1 的行密文（含告警渠道 URL/令牌）用当前写密钥（列表第一项）重新加密，因此完成恢复并确认无需再读旧快照后可从列表移除旧密钥。
- **文档链接**：`DEPLOYMENT.md#加密密钥版本与轮换`、`runtime-secrets.md#多密钥与轮换`、`scripts/rotate-encryption-key.ts`（源码实现）。

### 6.2 会话/step-up 签名密钥轮换（S5）

- **默认与分离**：未配置独立签名密钥时，会话 Cookie、step-up JWT 与会话票据（S17）仍从 `ENCRYPTION_KEY`（或 `ENCRYPTION_KEYS` 第一项）经 HKDF 按用途（`github-oauth-cookie` / `step-up-token` / `session-ticket:v1`）派生；配置 `SESSION_SIGNING_KEYS` 或 `SESSION_SIGNING_KEY` 后签名密钥与资料加密密钥解耦。
- **轮换**：生成新 32 字节 Base64 密钥 → Actions Secret 设为 `SESSION_SIGNING_KEYS=newkid:NEW_KEY,oldkid:OLD_KEY`（旧密钥保留原 `kid`）并运行 **Deploy** → 新令牌/票据用 `newkid`、旧会话/未过期 step-up 与 60 秒内旧票据继续验签 → 等待旧会话自然到期（绝对 30 天或空闲超时）或执行 `/api/auth/logout` → 移除旧密钥再部署。移除旧 `kid` 后对应令牌与票据立即拒绝；无 `kid` 旧令牌依赖 `ENCRYPTION_KEY` 派生兼容，需通过绝对到期、空闲超时或全量退出使其失效；会话票据始终要求 `kid` 且不回落无 `kid` 路径。
- **空闲超时**：`SESSION_IDLE_TIMEOUT_MINUTES`（Variable，5–43200，默认 24 小时）控制浏览器会话空闲拒绝；活跃使用按 10 分钟（或空闲窗口一半）节流重签 Cookie，保持原 30 天 `exp`；CLI Bearer 与 Cloudflare Access 不受影响。
- **文档链接**：`DEPLOYMENT.md`「会话 / step-up 签名密钥轮换（S5）」、[Worker 运行时 Secret](/deploy/runtime-secrets)、`tests/session-signing.test.ts`、`tests/session-ticket-stateless.test.ts`。

### 6.3 ENCRYPTION_KEY 丢失的处理

- 若 `ENCRYPTION_KEY` 丢失，**现有密文无法恢复**（所有旧密钥均丢失后密文不可解密）。
- 若有 **备份文件**（CLI `export` 或网页端备份），可通过备份口令在本地解密并恢复主机/凭据。
- 若 R2 中仍有云端备份快照，可先恢复旧的 `ENCRYPTION_KEY`/`ENCRYPTION_KEYS`（密文把旧密钥作为解密项）后通过 `POST /api/backups/:id/restore` 一键恢复；丢失全部密钥后快照与 D1 一样无法解密。
- 若无备份：仅能通过 **重新录入** 所有主机凭据与私钥，或从 Git 历史中恢复旧 `ENCRYPTION_KEY`（若曾提交过而未被 Git 清理）。
- 建议：定期将 `ENCRYPTION_KEY` 与 `ENCRYPTION_KEYS` 保存至企业密钥管理系统或物理保管（如密码管理器 + 纸质备份），**绝不建议仅依赖单一运维人员的记忆**。

### 6.4 会话吊销与 step-up 配置

- **GitHub / OIDC 模式**：
  - 单设备吊销：`DELETE /api/auth/session`（浏览器「安全与审计 → 当前会话 → 退出此设备」）仅吊销当前浏览器会话，D1 `revoked_sessions` 仅保存 `jti`、账号、到期与吊销时间；下一次 Worker 请求立即生效。
  - 全量吊销：`/api/auth/logout` 提升 `authRevision`，作废该账号**全部**浏览器会话与 CLI 令牌（由 `auth.logout` 审计覆盖）。
  - CLI 令牌撤销/过期：`DELETE /api/cli-tokens/:id` 直接删除 D1 行，或通过网页「安全与审计 → CLI 令牌」撤销；新请求与新连接立即被拒绝（S17 `/api/ssh` 携带票据跳过 Worker 重复认证时，DO 在首个 `connect` 帧建立前按票据 `cliTokenId` 立即校验撤销/过期/`authRevision`，同样立即拒绝），已建立的 SSH/SFTP/进程/转发/exec 会话在下一轮 30 秒 DO 检查（约 30–60 秒内）以 `4401` + `session_revoked` 断开。令牌自然过期或 `/api/auth/logout` 提升 `authRevision` 同样终止活动会话；D1 故障时安全优先断开活跃连接。
- **Cloudflare Access 模式**：不支持单独退出此设备；退出登录 `/api/auth/logout` 仍提升 `authRevision` 作废全部浏览器会话与 CLI 令牌。
- **TOTP/Passkey 步骤**：启用 TOTP 或注册 Passkey 后，涉及服务端解析连接（`POST /api/connect`，含主机/跳板机凭据解密与票据签发）、读取主机凭据、导出私钥、删除主机/密钥、修改连接目标/凭据/信任配置时要求 `X-Step-Up-Token`（5 分钟 HMAC JWT，优先由独立会话签名密钥 `SESSION_SIGNING_KEYS`/`SESSION_SIGNING_KEY` 经 HKDF 按 `step-up-token` 用途派生、未配置时回退 `ENCRYPTION_KEY`，issuer `edgessh`，audience `edgessh:step-up:<accountId>`，header 带 `kid`）；可通过 TOTP、Passkey 或一次性恢复码完成验证，网页只存页面内存、CLI 只存当前进程内存。注册 Passkey 后 GitHub/OIDC 网页登录需额外完成 Passkey/TOTP/恢复码二次验证；无 Passkey 时回退普通登录。**TOTP 注册/重设要求 step-up**：账号已启用任一 MFA 因子（例如仅 Passkey）时，`POST /api/security/otp/enable` 必须先通过有效 step-up，防止被盗会话加装攻击者自己的 TOTP 并绕过原有因子；完全没有 MFA 的账号保留首次注册免 step-up 以支持自举，已有 TOTP 仍返回 409 要求先关闭；`disableOtp` 继续校验当前 TOTP 验证码，关闭后若仍有 Passkey 则重新启用仍需 step-up。批量执行与定时任务创建/编辑中的危险命令同样按 MFA 状态门禁：只要启用 TOTP 或 Passkey 任一因子就必须通过 `requireStepUp`，仅完全未启用 MFA 时才允许 `confirmDangerous: true` 路径，关闭仅使用 TOTP 判断跳过 step-up 的缺口。

### 6.5 审计导出与保留

- **查询**：`GET /api/audit?action=host.create&from=2026-01-01T00:00:00.000Z&to=2026-12-31T23:59:59.999Z&limit=50&offset=0`
- **导出**：`GET /api/audit/export?format=json|csv`，复用相同过滤条件，导出保留窗口内全部匹配记录（不分页）。
  - JSON 响应：`{ exportedAt, retentionLimit, count, entries }` 其中 `entries` 含 `id/action/targetType/targetId/source`（旧记录 `source` 为 `null`）。
  - CSV 响应：`text/csv; charset=utf-8`，列为 `id,createdAt,action,targetType,targetId,source`；RFC 4180 双引号转义、`= + - @` 开头单元格前置单引号防公式注入。
- **保留上限**：默认每账号 200 条（`AUDIT_LIMIT` 环境变量配置 50–1000，非法值部署时拒绝，运行时回退 200）。数据库硬上限 1000。单条审计写入仍为单条 `INSERT`，批量审计 `recordAuditBatch` 在单次 D1 batch 中写入多条带链 `INSERT`；由条件触发器按保留上限裁剪，应用层不附带 DELETE。

### 6.6 Free/Paid 计划安全与 CPU 取舍

| 项目 | Free | Paid |
| --- | --- | --- |
| `bcrypt` 私钥 KDF（OpenSSH 新格式） | ❌ 超出 10ms/请求配额，不可用 | ✅ 可用 |
| `PBKDF2` 迭代次数 | 2048 次约 0.7–1.2ms；100000 次约 25ms | 同上，但配额宽松 |
| AES-256-GCM 写入/读取 | ✅ 在 10ms 以内 | ✅ 无限制 |
| 结构化日志持久化 | ❌ 默认关闭；开启后计入 Workers Logpush 费用 | ✅ 计入观测预算 |
| Durable Object 单次请求时长系数 | 1×（免费配额已包含） | 较宽松配额 |

**建议**：
- 若需要加密私钥带口令（bcrypt OpenSSH 新格式），请部署在 **Workers Paid** 计划或使用 **无口令私钥**（Ed25519/RSA 明文格式，仍由 `ENCRYPTION_KEY + AES-256-GCM` 存储 D1）。
- 若必须在 Free 计划运行，请使用 **无口令私钥** 或 **PKCS#8 非 bcrypt 格式**（PBKDF2 迭代 2048 次在配额内）。

### 6.7 部署检查清单（逐项可勾选）

- [ ] `AUTH_PROVIDER` 已在 GitHub Actions Variables 中设置（`cloudflare`、`github` 或 `oidc`）。
- [ ] `CLOUDFLARE_API_TOKEN` 已在 GitHub Secrets 中配置，具备 D1 编辑权限。
- [ ] `CUSTOM_DOMAIN`（如有）已在 Variables 中配置，推荐 `ssh.example.com`；使用 `workers.dev` 时留空。
- [ ] `ADMIN_EMAIL` 已在 Variables 中配置（Cloudflare 模式必填），GitHub 模式可留空或配置 `GH_ADMIN`/`GH_ADMIN_ID`，OIDC 模式可留空或配置 `OIDC_ISSUER`/`OIDC_CLIENT_ID`/`OIDC_ADMIN_SUB` 与 Secret `OIDC_CLIENT_SECRET`。
- [ ] `ENCRYPTION_KEY`（32 字节 Base64）已在 Secrets 中配置；首次部署会自动生成并写入。
- [ ] 可选：`SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY` 与 `SESSION_IDLE_TIMEOUT_MINUTES` 已按需配置（未配置时沿用旧派生与默认 24 小时空闲超时）。
- [ ] `AUDIT_LIMIT`（可选）已配置为 50–1000 的整数，默认 200。
- [ ] `MESH_API_TOKEN`（仅启用 Mesh 时）已在 Secrets 中配置，权限 `Cloudflare One Connector: WARP Edit & Zero Trust Read`。
- [ ] Zero Trust Access 应用 / GitHub OAuth App / OIDC 客户端已创建，并把回调（`/auth/callback`）指向正式入口。
- [ ] D1 数据库已迁移（`npx wrangler d1 migrations apply`，见 `DEPLOYMENT.md`）。
- [ ] Workers `OBSERVABILITY_ENABLED`（如需排障）已按需开启，部署后关闭。
- [ ] 预览 Worker（如需 isolated 端口转发）已通过 Actions「部署预览 Worker」部署，且主站与预览跨 site（自定义域名或独立 workers.dev）。
- [ ] Cloudflare Access IdP 已添加管理员邮箱对应的 Team Domain，或 GitHub OAuth App 已设置正确的 Client ID/Secret，或 OIDC 客户端已设置正确 Client ID/Secret、HTTPS Issuer 与固定管理员 `sub`。
- [ ] 已通过 `npm run typecheck && npm run lint && npm run test:docs` 通过。
- [ ] PR 已提交，CI 全绿后再进行后续操作。

## 7. 安全响应/事件处置清单

### 7.1 撤销密钥 / Cookie / 加密密钥

| 事件 | 操作步骤 | 负责人 |
| --- | --- | --- |
| **检测到可疑会话** | 1. 登录管理员控制台 →「安全与审计 → 当前会话 → 退出此设备」或 `DELETE /api/auth/session`（单设备）<br>2. 若范围扩大，执行 `/api/auth/logout` 提升 `authRevision`，作废全部会话与 CLI 令牌 | 管理员 / 运维 |
| **检测到 CLI 令牌被滥用** | 1. `DELETE /api/cli-tokens/:id` 删除指定令牌（已建立的活动会话会在约 30–60 秒内由 DO 周期检查自动断开）<br>2. 若全量吊销，执行 `/api/auth/logout` 提升 `authRevision` | 管理员 |
| **ENCRYPTION_KEY 可能泄露** | 1. 立即轮换 `ENCRYPTION_KEYS`（保留旧写密钥兼容历史密文）<br>2. 运行 `npm run rotate:encryption` 重加密所有密文<br>3. 若旧密钥已被滥用，需人工确认哪些主机密文可能被解密，并重新录入受信任的主机 | 运维 |
| **会话/step-up 签名密钥可能泄露** | 1. 生成新密钥并更新 `SESSION_SIGNING_KEYS=newkid:NEW,oldkid:OLD` 部署过渡<br>2. 执行 `/api/auth/logout` 作废旧会话与 CLI 令牌，或等待旧会话空闲/绝对到期<br>3. 移除旧密钥重新部署，并检查审计日志中的异常登录/敏感操作 | 管理员 / 运维 |
| **GitHub OAuth / OIDC Client Secret 或 Access 应用被泄露** | 1. 在 GitHub/OIDC 控制台生成新的 Client Secret / 重新创建 Access 应用<br>2. 更新 GitHub Actions Secret `GH_CLIENT_SECRET` 或 `OIDC_CLIENT_SECRET` / Cloudflare Workers Secret `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`<br>3. 如有需要，轮换 `ENCRYPTION_KEY` 以防密文被旧 Secret 解密，并执行 `/api/auth/logout`/提升 `authRevision` 作废旧会话 | 运维 |

### 7.2 轮换

| 项目 | 频率 | 操作 |
| --- | --- | --- |
| `ENCRYPTION_KEYS` 轮换 | 根据风险评估，建议每 90 天或密钥变动时 | `npm run rotate:encryption -- --dry-run` 校验后正式运行 |
| `SESSION_SIGNING_KEYS` 轮换 | 根据风险评估，建议每 90 天或检测到泄露时 | 新密钥在前、旧密钥保留原 `kid` 在后 → 部署过渡 → 旧会话到期/全量退出后移除旧密钥 |
| GitHub OAuth / OIDC Client Secret | 每年一次或检测到泄露时 | 更新 GitHub Actions Secret（`GH_CLIENT_SECRET` 或 `OIDC_CLIENT_SECRET`） |
| Cloudflare Access 应用 | 每年一次或检测到泄露时 | 重新创建应用，更新 Team Domain / Audience |

### 7.3 审计核查步骤

1. 登录管理员控制台 →「安全与审计 → 敏感操作审计」。
2. 设置 `from`/`to` 时间范围与 `action` 动作过滤。
3. 确认 `source` 类别（web/access/cli:<令牌名>/cli）是否符合预期。
4. 点击「导出」→ JSON/CSV，核对记录条数与 `retentionLimit` 是否符合 `AUDIT_LIMIT` 配置。
5. 若记录异常（来源未知、大量相同动作），检查是否为自动化脚本或权限范围外操作。
6. 导出记录保存至本地或 SIEM，用于取证与合规审计。

## 8. 参考

- [EdgeSSH 安全政策 (SECURITY.md)](https://github.com/lunnlew/EdgeSSH/blob/main/SECURITY.md) — 仓库根部安全概览。
- [威胁模型与安全基线](/reference/threat-model) — 本文档。
- [部署后验收](/deploy/verification) — 可勾选的部署核对项。
- [密钥生命周期与轮换](/deploy/runtime-secrets#多密钥与轮换) — ENCRYPTION_KEY 管理。
- [Cloudflare Access 文档](https://developers.cloudflare.com/access/) — 外部身份提供商配置。
- [GitHub OAuth 指南](/deploy/github-oauth) — OAuth App 创建与配置。
- [通用 OIDC 登录](/deploy/oidc) — OIDC Provider 准备、固定 `sub` 与回退说明。
- [GitHub Security Advisories 报告流程](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing/privately-reporting-a-security-vulnerability) — 漏洞私密报告入口。
- [npm audit 文档](https://docs.npmjs.com/cli/audit) — 依赖安全审计工具。
