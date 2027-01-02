---
title: API 参考
description: EdgeSSH REST、WebSocket 与 Remote MCP 接口参考（由路由清单生成，含认证、CLI 令牌动作、限流与进程日志协议）。
---

# API 参考

本页与 `docs/api/openapi.yaml`（OpenAPI 3.1）由同一份路由清单 `scripts/openapi-routes.mjs` 生成，
`npm run docs:openapi` 重新生成，`npm run test:docs`（含 `scripts/check-openapi.mjs`）校验文档与真实路由源码一致。

- OpenAPI 文件：[docs/api/openapi.yaml](https://github.com/lunnlew/EdgeSSH/blob/main/docs/api/openapi.yaml)（也可在仓库内用 Swagger/Redoc/OpenAPI 工具加载）
- 生成与校验：`npm run docs:openapi` / `npm run docs:openapi:check`

## 认证与安全约定

- **浏览器会话（cookieAuth）**：GitHub 模式使用 HttpOnly/Secure/SameSite=Lax 会话 Cookie（30 天绝对有效期、默认 24 小时空闲超时，滑动刷新通过 `Set-Cookie` 写回）；Cloudflare Access 模式由 Access 网关校验外部身份。
- **CLI 令牌（bearerAuth）**：`Authorization: Bearer edgessh_cli_...`，动作集合 `read` / `connect` / `exec` / `sftp` / `credentials` / `manage`，可限定主机范围；`manage` 仅允许全部主机并覆盖全部动作。令牌管理、登录/退出等仅浏览器会话接口拒绝 CLI 令牌。
- **WebSocket**：`/api/ssh`、`/api/sftp`、`/api/processes` 先通过 `POST /api/session` 或 `POST /api/connect` 获取 60 秒一次性签名票据，再以 `GET` + `Upgrade: websocket` 升级（101）；进程/SFTP 辅助通道使用一次性附着 URL。
- **step-up**：启用 MFA 时，标记 `x-step-up` 的操作需携带 `X-Step-Up-Token`（5 分钟、绑定调用方会话、单次使用）。
- **限流（S10）**：固定窗口计数，按 IP / 账号维度；超限返回 `429`、`Retry-After` 与 `{ "error": "...", "code": "rate_limited" }`。规则名见下表「限流」列（与 `src/rate-limit.ts` 一致）。
- **错误结构**：`{ "error": "中文或英文说明", "code"?: "机器可读错误码" }`；常见状态码 400/401/403/404/405/409/413/415/429/500。
- **审计**：敏感操作写入 `audit_log`（动作白名单见 `src/shared/audit-actions.ts`）；`process.logs` 只记录主机/PID/来源摘要，不记录日志内容。

## 路由总览

### System

健康检查、当前账号与鉴权方式约定

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/__cron` | Cron 触发器入口（仅 POST + x-cron-secret） | 公开 | — | — | — |
| GET | `/api/auth/me` | 当前账号信息 | 浏览器会话 / CLI Bearer | any | — | — |
| GET | `/api/health` | 健康检查 | 公开 | — | — | — |

### Auth

GitHub OAuth / CLI PKCE 登录与退出

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/auth/login/options` | GitHub 登录二次验证选项 | 公开 | — | auth | — |
| POST | `/api/auth/login/verify` | GitHub 登录二次验证 | 公开 | — | auth | — |
| POST | `/api/auth/logout` | 退出登录并作废全部 CLI 令牌 | 仅浏览器会话 | — | — | — |
| DELETE | `/api/auth/session` | 仅退出当前浏览器会话（吊销当前 jti） | 仅浏览器会话 | — | — | — |
| POST | `/api/cli-token` | CLI 授权码 + PKCE 兑换令牌 | 公开 | — | cliAuth | — |
| GET | `/auth/callback` | GitHub OAuth 回调 | 公开 | — | auth | — |
| GET | `/auth/login` | GitHub OAuth 登录入口 | 公开 | — | auth | — |
| GET | `/cli-auth` | CLI 授权确认页 | 公开 | — | cliAuth | — |

### Hosts

加密主机库、凭据读取与批量操作

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/hosts` | 列出当前账户主机 | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/hosts` | 创建主机 | 浏览器会话 / CLI Bearer | manage | hostWrite | 需要 |
| DELETE | `/api/hosts/{id}` | 删除主机 | 浏览器会话 / CLI Bearer | manage | — | 需要 |
| GET | `/api/hosts/{id}` | 获取单个主机 | 浏览器会话 / CLI Bearer | read | — | — |
| PUT | `/api/hosts/{id}` | 更新主机 | 浏览器会话 / CLI Bearer | manage | hostWrite | 需要 |
| POST | `/api/hosts/{id}/credentials` | 读取主机凭据（明文，需 step-up） | 浏览器会话 / CLI Bearer | credentials | hostCredentialRead | 需要 |
| POST | `/api/hosts/{id}/host-key` | 更新主机指纹/主机 CA 公钥 | 浏览器会话 / CLI Bearer | manage | — | 需要 |
| POST | `/api/hosts/{id}/jump-credentials` | 读取跳板机凭据（可选 hop） | 浏览器会话 / CLI Bearer | credentials | hostCredentialRead | 需要 |
| POST | `/api/hosts/{id}/location` | 刷新主机地理位置 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/hosts/{id}/status` | 单主机 TCP 状态探测 | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/hosts/{id}/system` | 保存探测到的系统信息 | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/hosts/bulk` | 批量删除主机 | 浏览器会话 / CLI Bearer | manage | hostWrite | 需要 |
| PATCH | `/api/hosts/bulk` | 批量更新主机 | 浏览器会话 / CLI Bearer | manage | hostWrite | — |
| GET | `/api/hosts/export` | 导出主机备份数据 | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/hosts/import` | 导入主机 | 浏览器会话 / CLI Bearer | manage | hostWrite | — |
| POST | `/api/hosts/status` | 批量 TCP 状态探测 | 浏览器会话 / CLI Bearer | read | hostStatusBatch | — |

### Sessions

SSH/SFTP/进程 WebSocket 与会话票据

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/connect` | 服务端解析主机凭据并签发票据（S11） | 浏览器会话 / CLI Bearer | — | session | 需要 |
| GET | `/api/processes` | 附着进程监控 WebSocket 通道 | 浏览器会话 / CLI Bearer | manage | wsUpgrade | — |
| POST | `/api/session` | 签发一次性会话票据（传统凭据路径） | 浏览器会话 / CLI Bearer | — | session | 需要 |
| GET | `/api/sftp` | 附着 SFTP WebSocket 辅助通道 | 浏览器会话 / CLI Bearer | sftp | wsUpgrade | — |
| GET | `/api/sftp-download` | SFTP 浏览器原生下载流 | 浏览器会话 / CLI Bearer | sftp | wsUpgrade | — |
| GET | `/api/ssh` | 建立 SSH WebSocket 会话 | 浏览器会话 / CLI Bearer | connect | wsUpgrade | — |

### Snippets

片段与 Runbook

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/runbooks` | 列出 Runbook | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/runbooks` | 创建 Runbook | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/runbooks/{id}` | 删除 Runbook | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/runbooks/{id}` | 获取 Runbook | 浏览器会话 / CLI Bearer | read | — | — |
| PUT | `/api/runbooks/{id}` | 更新 Runbook | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/snippets` | 列出片段 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/snippets` | 创建片段 | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/snippets/{id}` | 删除片段 | 浏览器会话 / CLI Bearer | manage | — | — |
| PUT | `/api/snippets/{id}` | 更新片段 | 浏览器会话 / CLI Bearer | manage | — | — |

### Keychain

SSH 密钥链（私钥导出需 step-up 与审计）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/keychain` | 列出密钥链元数据 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/keychain` | 创建密钥链条目 | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/keychain/{id}` | 删除密钥链条目 | 浏览器会话 / CLI Bearer | manage | — | 需要 |
| PUT | `/api/keychain/{id}` | 更新密钥链条目 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/keychain/{id}/private-key` | 导出私钥（敏感，需 step-up） | 浏览器会话 / CLI Bearer | manage | — | 需要 |
| GET | `/api/keychain/diagnostics` | 密钥链体检 | 浏览器会话 / CLI Bearer | manage | — | 需要 |
| POST | `/api/keychain/generate` | 本地生成密钥对（不落库） | 浏览器会话 / CLI Bearer | manage | — | — |

### Recordings

会话录制列表、回放与 asciicast 导出（统一 D1 存储，R2 路径已停用）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/recording/{id}` | 读取录制元数据与事件 | 浏览器会话 / CLI Bearer | read | — | — |
| GET | `/api/recording/{id}/export` | 导出 asciicast v2（.cast） | 浏览器会话 / CLI Bearer | read | — | 需要 |
| GET | `/api/recordings` | 列出会话录制 | 浏览器会话 / CLI Bearer | read | — | — |

### Backups

云端加密备份与一键恢复（C5/C1，已停用：仅返回不可用状态与明确 409）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/backups` | 备份配置摘要与快照列表（云端备份已停用：固定返回 enabled=false 与空列表） | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/backups` | 手动触发云端快照（已停用：固定 409 backup_not_configured） | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/backups/{id}/download` | 解密下载快照（已停用：固定 409 backup_not_configured） | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/backups/{id}/preview-restore` | 预览恢复计划（已停用：固定 409 backup_not_configured） | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/backups/{id}/restore` | 一键恢复快照（已停用：固定 409 backup_not_configured） | 浏览器会话 / CLI Bearer | manage | — | — |

### Audit

审计日志与哈希链校验（R2 自动归档已停用）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/audit` | 查询审计日志 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/audit/archives` | 列出审计归档清单（已停用：固定返回 enabled=false 与空清单） | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/audit/archives/{id}/download` | 解密下载审计归档 JSONL（已停用：固定 410） | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/audit/export` | 导出审计日志（json/csv） | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/audit/verify` | 校验审计哈希链（仅 D1 现存行与 DO 锚点；R2 归档已停用） | 浏览器会话 / CLI Bearer | manage | — | — |

### Forward Rules

端口转发规则与导入

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/forward-rules` | 列出转发规则 | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/forward-rules` | 创建转发规则 | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/forward-rules/{id}` | 删除转发规则 | 浏览器会话 / CLI Bearer | manage | — | — |
| PUT | `/api/forward-rules/{id}` | 更新转发规则 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/forward-rules/import` | 批量导入转发规则 | 浏览器会话 / CLI Bearer | manage | — | — |

### Host Health

主机健康历史

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/host-health/{hostId}` | 查询主机健康历史 | 浏览器会话 / CLI Bearer | read | — | — |

### Forwarding

HTTP/WebSocket 端口转发会话与代理入口

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/_forward/{session}/{path}` | Trusted 转发代理入口（HTTP/WebSocket） | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/forwarding` | 停止端口转发 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/forwarding` | 查询转发状态/预览能力 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/forwarding` | 启动 HTTP/WebSocket 端口转发 | 浏览器会话 / CLI Bearer | manage | — | — |

### Scheduled Jobs

定时批量任务

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/scheduled/jobs` | 列出定时任务 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/scheduled/jobs` | 创建定时任务 | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/scheduled/jobs/{id}` | 删除定时任务 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/scheduled/jobs/{id}` | 获取定时任务详情 | 浏览器会话 / CLI Bearer | manage | — | — |
| PUT | `/api/scheduled/jobs/{id}` | 更新定时任务 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/scheduled/jobs/{id}/run` | 立即执行定时任务 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/scheduled/jobs/{id}/toggle` | 启用/停用定时任务 | 浏览器会话 / CLI Bearer | manage | — | — |

### Batch

批量执行与历史记录

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/batch/exec` | 批量执行命令或 Runbook | 浏览器会话 / CLI Bearer | exec | batchExec | — |
| GET | `/api/batch/history` | 批量执行历史 | 浏览器会话 / CLI Bearer | read | — | — |
| GET | `/api/batch/history/{id}` | 批量执行详情 | 浏览器会话 / CLI Bearer | read | — | — |
| GET | `/api/batch/history/export` | 导出批量历史 CSV | 浏览器会话 / CLI Bearer | read | — | — |

### Security

TOTP/Passkey/恢复码、step-up 与 Web Push 订阅

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/security/otp` | 查询二次验证状态 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/security/otp/disable` | 停用 TOTP | 浏览器会话 / CLI Bearer | manage | securityVerify | — |
| POST | `/api/security/otp/enable` | 启用 TOTP | 浏览器会话 / CLI Bearer | manage | securityVerify | 需要 |
| POST | `/api/security/otp/setup` | 生成 TOTP 绑定密钥 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/security/passkeys` | 列出 Passkey | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/security/passkeys` | 注册 Passkey | 浏览器会话 / CLI Bearer | manage | securityVerify | 需要 |
| DELETE | `/api/security/passkeys/{id}` | 删除 Passkey | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/security/passkeys/options` | 生成 Passkey 注册选项 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/security/push` | Web Push 配置与订阅摘要 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/security/push/subscriptions` | 登记 Web Push 订阅 | 浏览器会话 / CLI Bearer | manage | pushSubscribe | — |
| DELETE | `/api/security/push/subscriptions/{id}` | 删除 Web Push 订阅 | 浏览器会话 / CLI Bearer | manage | pushSubscribe | — |
| GET | `/api/security/recovery-codes` | 查询恢复码状态 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/security/recovery-codes/generate` | 重新生成恢复码 | 浏览器会话 / CLI Bearer | manage | securityVerify | — |
| POST | `/api/security/step-up` | 兑换单次 step-up 令牌 | 浏览器会话 / CLI Bearer | any | securityVerify | — |
| POST | `/api/security/step-up/passkey/options` | 生成 step-up Passkey 验证选项 | 浏览器会话 / CLI Bearer | any | securityVerify | — |

### CLI Tokens

CLI 令牌管理（仅浏览器会话）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/cli-tokens` | 列出 CLI 令牌 | 仅浏览器会话 | — | — | — |
| POST | `/api/cli-tokens` | 创建 CLI 令牌（完整令牌仅返回一次） | 仅浏览器会话 | — | — | — |
| DELETE | `/api/cli-tokens/{id}` | 撤销 CLI 令牌 | 仅浏览器会话 | — | — | — |

### Folder Exports

大目录后台导出（B2，已停用：创建/重试/下载返回 409）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/folder-exports` | 列出后台导出任务 | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/folder-exports` | 创建大目录后台导出任务（已停用：固定 409） | 浏览器会话 / CLI Bearer | sftp | — | — |
| GET | `/api/folder-exports/{id}` | 查询导出任务状态 | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/folder-exports/{id}/cancel` | 取消导出任务（仅更新 D1 状态，不访问 R2） | 浏览器会话 / CLI Bearer | sftp | — | — |
| GET | `/api/folder-exports/{id}/download` | 下载导出 ZIP（已停用：固定 409） | 浏览器会话 / CLI Bearer | sftp | — | — |
| POST | `/api/folder-exports/{id}/retry` | 重试导出任务（已停用：固定 409） | 浏览器会话 / CLI Bearer | sftp | — | — |

### Ops

只读运维状态汇总（存储水位仅 D1，R2 已停用）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/ops/status` | 只读运维状态汇总 | 浏览器会话 / CLI Bearer | read | — | — |

### Mesh

Cloudflare Mesh 节点管理

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/mesh/config` | 查询 Mesh 是否启用 | 浏览器会话 / CLI Bearer | manage | — | — |
| POST | `/api/mesh/nodes` | 创建 Mesh 节点 | 浏览器会话 / CLI Bearer | manage | — | — |
| DELETE | `/api/mesh/nodes/{id}` | 删除 Mesh 节点 | 浏览器会话 / CLI Bearer | manage | — | — |
| GET | `/api/mesh/nodes/{id}` | 查询 Mesh 节点状态 | 浏览器会话 / CLI Bearer | manage | — | — |

### Alert Channels

账户级告警渠道配置与事件路由（C7）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/alert-channels` | 列出告警渠道（URL/令牌仅返回掩码） | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/alert-channels` | 创建告警渠道 | 浏览器会话 / CLI Bearer | manage | alertChannelWrite | 需要 |
| DELETE | `/api/alert-channels/{id}` | 删除告警渠道 | 浏览器会话 / CLI Bearer | manage | alertChannelWrite | 需要 |
| GET | `/api/alert-channels/{id}` | 查询告警渠道 | 浏览器会话 / CLI Bearer | read | — | — |
| PATCH | `/api/alert-channels/{id}` | 部分更新告警渠道（URL/令牌留空保持原值） | 浏览器会话 / CLI Bearer | manage | alertChannelWrite | 需要 |
| PUT | `/api/alert-channels/{id}` | 更新告警渠道（URL/令牌留空保持原值） | 浏览器会话 / CLI Bearer | manage | alertChannelWrite | 需要 |
| POST | `/api/alert-channels/{id}/test` | 发送测试告警（不返回 URL/令牌/响应体） | 浏览器会话 / CLI Bearer | manage | alertChannelTest | 需要 |
| GET | `/api/alert-routes` | 查询告警事件路由 | 浏览器会话 / CLI Bearer | read | — | — |
| PUT | `/api/alert-routes` | 重写告警事件路由 | 浏览器会话 / CLI Bearer | manage | alertChannelWrite | — |

### Event Subscriptions

账户级审计事件 Webhook 订阅、HMAC 签名与出箱投递（D2）

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/event-subscriptions` | 列出事件订阅（URL 仅返回掩码，不返回签名密钥） | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/event-subscriptions` | 创建事件订阅（签名密钥仅此响应返回一次） | 浏览器会话 / CLI Bearer | manage | eventSubscriptionWrite | 需要 |
| DELETE | `/api/event-subscriptions/{id}` | 删除事件订阅 | 浏览器会话 / CLI Bearer | manage | eventSubscriptionWrite | 需要 |
| GET | `/api/event-subscriptions/{id}` | 查询事件订阅（不返回签名密钥） | 浏览器会话 / CLI Bearer | read | — | — |
| PATCH | `/api/event-subscriptions/{id}` | 部分更新事件订阅（URL 留空保持原值，密钥不变） | 浏览器会话 / CLI Bearer | manage | eventSubscriptionWrite | 需要 |
| PUT | `/api/event-subscriptions/{id}` | 更新事件订阅（URL 留空保持原值，密钥不变） | 浏览器会话 / CLI Bearer | manage | eventSubscriptionWrite | 需要 |
| GET | `/api/event-subscriptions/{id}/deliveries` | 查询该订阅相关的最近出箱/投递状态（最多 50 条） | 浏览器会话 / CLI Bearer | read | — | — |
| POST | `/api/event-subscriptions/{id}/rotate-secret` | 轮换事件订阅签名密钥（新密钥仅此响应返回一次） | 浏览器会话 / CLI Bearer | manage | eventSubscriptionWrite | 需要 |
| POST | `/api/event-subscriptions/{id}/test` | 发送签名测试事件（不返回 URL/密钥/响应体） | 浏览器会话 / CLI Bearer | manage | eventSubscriptionTest | 需要 |

### MCP

Remote MCP Streamable HTTP 与 RFC 9728 发现

| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728 受保护资源元数据 | 公开 | — | — | — |
| GET | `/.well-known/oauth-protected-resource/mcp` | 路径限定 RFC 9728 资源元数据 | 公开 | — | — | — |
| POST | `/mcp` | Remote MCP Streamable HTTP（JSON-RPC 2.0） | CLI Bearer | read | mcp | — |

## 进程日志跟随协议（C10，`/api/processes` WebSocket）

在已附着的进程监控 WebSocket 上发送 `process_logs` 请求，服务端在同一 SSH 连接上打开独立 exec 通道运行受限命令并流式推送；`process_logs_stop` 或断开时关闭通道终止远端命令。

### 请求字段（`process_logs`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `requestId` | string | 1–64 个安全字符，服务端按此匹配响应 |
| `pid` | integer | 1..2147483647；journal 使用 `journalctl _PID=<pid>`，不拼接任意用户输入 |
| `lines` | integer? | 默认 200，上限 2000 |
| `follow` | boolean? | 默认 false；true 时使用 `journalctl -f` / `tail -F` |
| `source` | enum? | `auto`（默认，journal 优先，缺失时回退到允许的日志文件）/`journal`/`file` |
| `path` | string? | `source=file` 必填；仅允许 `/var/log/` 下的普通字符路径，拒绝 `..`、控制字符与 shell 元字符；远端以 `readlink -f` 二次确认解析结果仍在 `/var/log/` 内 |

### 服务端消息

| 消息 | 字段 | 说明 |
| --- | --- | --- |
| `process_logs_start` | `requestId`, `pid`, `source`, `target`, `follow` | 远端命令已启动 |
| `process_logs_chunk` | `requestId`, `data`, `truncated?` | UTF-8 安全切分的日志分块（≤4096 字符）；`truncated=true` 表示触发速率/总量截断 |
| `process_logs_end` | `requestId`, `reason` | `complete` / `stopped` / `closed` / `limit` |
| `process_logs_error` | `requestId`, `code`, `message` | `invalid_request` / `path_not_allowed` / `tool_missing` / `not_found` / `permission_denied` / `limit` / `timeout` / `internal` |

### 安全与资源限制

- 仅沿用已有会话权限：`/api/processes` 附着要求浏览器会话或 `manage` CLI 令牌；日志请求不额外读取进程环境变量、凭据或命令行秘密，不落库明文日志。
- 每条日志流的远端命令由严格白名单参数构造（无 shell 拼接任意用户输入）；`source=auto/file` 的路径在远端再做符号链接逃逸检查。
- 上限：默认 200 行、最多 2000 行；每块 ≤4096 字符；每流 64 KiB/s 速率上限、总输出 1 MiB、最长 10 分钟；最多 4 条并发日志流。超限发送 `process_logs_end`（`limit`）或带 `truncated` 的分块并终止远端命令。
- 审计：每次成功打开日志流写入 `process.logs`（目标摘要含 host/pid/source/target，不含日志内容）。

## Remote MCP 传输

- `POST /mcp`：JSON-RPC 2.0，按 `Accept` 协商 `application/json` 或单条 `text/event-stream` SSE 事件；无状态、不维护 `Mcp-Session-Id`；`GET`/`DELETE` 返回 405。
- 认证：`Authorization: Bearer` CLI 令牌；限流 `mcp`（IP 120 次/分钟 + 账号 60 次/分钟）。
- 发现：`GET /.well-known/oauth-protected-resource` 与 `/mcp` 变体（RFC 9728，公开、`authorization_servers: []`）；401 响应带 `WWW-Authenticate: Bearer ... resource_metadata="..."`。

## 相关文档

- [Agent CLI](/usage/agent-cli)
- [Remote MCP](/usage/mcp)
- [架构与安全边界](/reference/security)
- [支持范围与限制](/reference/limits)
