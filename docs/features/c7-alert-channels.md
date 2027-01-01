# 告警渠道 UI 配置与事件路由（C7）

此前告警渠道只能通过 Worker 环境变量 / Secret 配置（`HOST_HEALTH_WEBHOOK_*`、`CRON_WEBHOOK_*`、`VAPID_*`），无法在界面中启停、按事件路由或测试发送。本能力新增账户级「告警渠道」：在运维状态中心（`/ops`）配置 Webhook / 飞书 / Slack / Discord / Telegram 渠道，按事件类型路由，并保持未配置 UI 渠道时的既有环境变量行为完全兼容。

## 数据模型与加密

迁移 `migrations/0032_alert_channels.sql` 创建 `alert_channels` 表：

| 列 | 说明 |
| --- | --- |
| `id` / `account_id` | 渠道 UUID 与所属账户（所有读写按 `account_id` 隔离，跨账户统一 404） |
| `name` / `type` / `enabled` | 名称（1–80 可见字符）、类型白名单 `generic`/`feishu`/`slack`/`discord`/`telegram`、启用状态 |
| `url_encrypted` | Webhook URL 的 v2 密文信封（`v2.<kid>.<iv>.<ciphertext>`），AAD `edgessh:v2:<kid>:<accountId>:alert-channel:<id>:url` |
| `token_encrypted` | 可选令牌的 v2 密文信封，AAD 绑定 `alert-channel:<id>:token` |
| `chat_id` | Telegram 目标会话（非凭据，明文保存并回显以便编辑；不会写入日志/审计） |
| `template` / `extra` | 可选消息模板（≤2000 字符，支持 `{{title}}`/`{{body}}`/`{{time}}`/`{{counts}}`）与 JSON 扩展对象（≤2000 字符） |
| `events` | JSON 数组，保存该渠道订阅的事件类型（路由） |
| `created_at` / `updated_at` / `last_test_at` / `last_result` | 生命周期与最近测试结果（受控值如 `ok`、`http_503`、`network`） |

- 加密复用既有 AES-256-GCM v2 信封与 `ENCRYPTION_KEYS` 轮换：旧密文按 `kid` 解密，新增/更新使用当前写密钥；`ENCRYPTION_KEYS` 移除旧密钥后对应渠道无法解密，列表降级显示 `****`，发送前跳过并记录 `alert_channel.send_failed`（`errorKind: crypto`, `errorCode: decrypt_failed`）。
- 每账户最多 10 个渠道，上限在写入 SQL 中原子校验（`INSERT ... WHERE (SELECT COUNT(*) ...) < 10`，超出返回 409）。名称、URL、令牌、chat_id、模板、扩展字段均在应用层校验：URL 仅允许 `https://`、不含用户名/密码与空白，令牌不含控制字符，Telegram 必须带合法 `chat_id`。
- **敏感值不回显**：REST 响应与界面只返回 `maskedUrl`（如 `https://hooks.slack.com/services/****`）、`urlHost` 与 `hasToken`，不返回完整 URL 或令牌；掩码不回传可能含密钥的路径片段（Telegram bot token 路径整体遮蔽）。编辑时 URL / 令牌留空表示保持原值（后端未收到字段或收到空字符串即沿用旧密文）。这是有意的安全取舍：用户无法通过接口读出原 URL/令牌，只能覆写或重建渠道。

## 快照与恢复（D7）

云端 R2 快照（C5）的可选段 `alertChannels` 覆盖告警渠道与事件路由，避免 D1 丢失/损坏/误迁移后渠道配置与路由全部丢失：

- **快照内容**：每条渠道保存 `id`（原渠道 UUID）、`name`、`type`、`url`、`token?`、`chatId?`、`template?`、`extra?`、`events`、`enabled`、`createdAt`、`updatedAt`；不保存 `last_test_at`/`last_result`。URL/令牌在快照载荷内为明文，但整个快照由 v2 信封（AES-256-GCM，AAD 绑定账户与 `backup:snapshot:v1`）加密，与 keychain 私钥同等保护；R2 对象/列表/审计/日志不出现明文。上限 `MAX_BACKUP_SNAPSHOT_ALERT_CHANNELS = 20`（渠道硬上限 10 留余量）。
- **收集失败语义**：任一渠道 URL/令牌密文无法解密时整份快照失败（`backup_decrypt_failed`），源行字段不合法或超过上限同样整体失败（`backup_invalid_source`），不产出缺渠道的快照。
- **恢复语义**：仅服务端一键恢复（`POST /api/backups/:id/restore`，含 `dryRun`/`preview-restore`）覆盖 `alert_channels`，按源 `id` 增/改/删（当前有而快照没有的渠道会删除，与 `hosts`/`keychain`/`snippets` 一致）；URL/令牌按 `alert-channel:<id>:url` / `alert-channel:<id>:token` 上下文用恢复时的当前写密钥重新加密写回（令牌为 null 写 NULL），保留 `created_at`/`updated_at`，`last_test_at`/`last_result` 置 NULL。恢复只影响当前账户；预检校验非法 type/url（含 http、userinfo）/events/extra/超上限等按 `backup_invalid_data` 拒绝整个快照。
- **向后兼容**：缺少 `alertChannels` 段的旧快照恢复时保持当前告警渠道不动（摘要计数为 0）；显式空数组则清空当前账户渠道。客户端（CLI/网页）导入快照数据文件不重建告警渠道。
- **不纳入快照**：Web Push 订阅（`push_subscriptions`）是设备绑定的浏览器推送密钥（endpoint/p256hd/auth），无法跨设备复用，不随快照备份；恢复后应在目标浏览器重新订阅。`VAPID_*` 服务端密钥由部署 Secret 管理。

## REST API

路由注册在 `src/worker.ts`，实现位于 `src/notifications/alert-channels.ts`：

- `GET /api/alert-channels`：列表（掩码字段 + `events`/`types`/`limit`），CLI 令牌需 `read`；
- `POST /api/alert-channels`：创建，`manage` + step-up（启用 MFA 时）；写 `alert_channel.create` 审计；
- `GET /api/alert-channels/:id`；`PUT`/`PATCH /api/alert-channels/:id`：更新（支持部分字段；URL/令牌留空保持），`manage` + step-up，写 `alert_channel.update`；
- `DELETE /api/alert-channels/:id`：删除，`manage` + step-up，写 `alert_channel.delete`；
- `POST /api/alert-channels/:id/test`：测试发送，`manage` + step-up；仅 https、类型白名单、Telegram 需 chat_id；复用 5 秒超时与有限重试；更新 `last_test_at`/`last_result`，写 `alert_channel.test` 审计，响应不含 URL/令牌/响应体/通知内容；
- `GET /api/alert-routes`：返回 `{ events, routes }`，其中 `routes[event]` 为订阅该事件的渠道 ID 列表（包含禁用渠道，便于界面编辑）；
- `PUT /api/alert-routes`：请求体 `{ routes: Record<event, channelId[]> }`，原子重写各渠道 `events`；未知事件返回 400，非本账户渠道返回 404，写 `alert_routes.update` 审计（`manage`，不涉及密钥故不要求 step-up）。

所有写入与测试发送按账号 + IP 双维度限流：`alert-channel-write`（120 次/分钟）覆盖渠道写操作与路由更新，`alert-channel-test`（20 次/分钟）独立覆盖测试发送，在解密/step-up/出站请求之前检查。审计动作加入 `AUDIT_ACTIONS` 白名单，走既有哈希链（S6），只记录动作、渠道 ID 与来源标签，不含 URL/令牌。也可通过 Remote MCP `alert_channels` 工具只读查询渠道列表/单条与事件路由（仅掩码 URL 与 `hasToken`，需要 `read` 令牌）。

## 事件路由与发送语义

事件类型常量（`ALERT_EVENT_TYPES`，前后端共用）：

| 事件 | 产生路径 |
| --- | --- |
| `host_offline` | 主机健康告警 `offline`；Cron 巡检汇总存在离线/新增离线主机 |
| `host_recovered` | 主机健康告警 `recovered` |
| `host_health_degraded` | 主机健康告警 `degraded` / `degraded_recovered` |
| `cert_expiring` | Cron 巡检汇总存在临期证书（用户证书或主机证书） |
| `cert_expired` | Cron 巡检汇总存在过期证书（用户证书或主机证书） |
| `cron_alert` | Cron 巡检汇总存在限流/登录异常；也用于测试消息 |
| `scheduled_batch_failed` | 定时批量任务失败或危险命令被拒绝 |
| `scheduled_batch_success` | 定时批量任务成功/跳过/主机缺失（显式路由即发送） |

发送路径接入：

- **主机健康**（`src/health/host-health-webhook.ts`）：告警按「账户 × 事件」分组；若该账户存在启用且订阅该事件的渠道，则构造该事件的 `buildHostHealthNotification` 并逐条发送（复用既有 payload 与 hostHash 隐私口径）；未命中任何启用渠道的告警继续走既有 `HOST_HEALTH_WEBHOOK_*` → `CRON_WEBHOOK_*` 环境变量发送。同一轮中命中 UI 渠道的告警不会重复发往环境变量 URL。
- **Cron 巡检**（`src/observability/cron.ts`）：从汇总推导触发事件（离线、证书临期/过期、异常），若任一启用渠道订阅了触发事件则发送到这些渠道并跳过 `CRON_WEBHOOK_URL`，否则完全回退既有环境变量 Webhook；Email 与 Web Push 分支保持不变。Cron 巡检是部署级汇总（仅计数与不可逆主机哈希，无主机名/IP），因此路由到 UI 渠道的也是该部署级摘要；如需账号隔离的离线/恢复告警，使用按账户分组的 `host_offline`/`host_recovered` 与定时批量事件。
- **定时批量**（`src/schedule/scheduled-jobs-do.ts`）：按任务所属账户与运行状态选择 `scheduled_batch_failed`（失败/拒绝）或 `scheduled_batch_success`（成功）。命中启用 UI 渠道时发往渠道并跳过环境变量 Webhook；成功事件在显式路由时发送（不受 `CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS` 限制）。未命中时保持既有行为（失败必发、成功需该开关；Web Push 逻辑不变）。
- **逐条隔离与日志脱敏**：渠道逐条发送，单渠道解密/网络/HTTP 失败只记录 `alert_channel.send_failed`（事件、阶段、`errorKind`、`errorCode`、`operation`、`mode`），不影响其它渠道，也不阻塞 Cron/健康采样/定时任务运行；日志不含 URL、令牌、通知内容或响应体。发送前再次校验 `https://`、类型白名单与 Telegram chat_id。
- **向后兼容**：未配置任何启用 UI 渠道（或旧库尚未应用迁移 / D1 暂时不可用）时，`sendHostHealthWebhook`、`sendWebhook` 与定时任务通知的既有 payload、重试、超时、日志与跳过语义完全不变。

## 前端 UI

- 运维状态中心 `/ops` 新增「告警渠道」面板：面板实现位于 `frontend/public/alert-channels-panel.js`（独立 ES 模块），由 `/ops` 页面按需创建 `<script type="module" src="/alert-channels-panel.js?v=1">` 原生加载并挂载到 `#ops-alert-channels`；`frontend/src/features/alert-channels/api.ts` 仅封装 7 个 API 回调并注入面板，复用现有 `cloud-api` 的认证、step-up 与 demo 拦截。这样告警渠道代码不进入入口或 `/ops` 懒加载 chunk，也不改变冻结的 bundle 预算（`totalJs`/`totalCss` 与各命名 chunk 均不超限）。
- 功能覆盖：列表（掩码 URL、类型、启停状态、路由事件、最近测试结果）、新建/编辑表单（https URL、类型、Telegram chat_id、令牌、模板、事件勾选、启用开关）、启停、删除与测试发送；事件路由区按事件勾选渠道并单独保存。
- 编辑表单不回显敏感字段：URL/令牌输入框留空并显示「当前：<掩码>（留空保持不变）」占位；保存时留空字段从请求体省略。表单与路由校验在面板内按服务端同一规则先行提示，服务端错误原样展示，成功/失败状态通过 `role=status` 提示。
- 文案全部提供中英文（`data-zh`/`data-en` 与 `data-ph-zh`/`data-ph-en` 属性和运行时 `L(zh, en)`），并通过 `MutationObserver` 监听 `<html lang>` 在语言切换时即时更新静态与动态文案；沿用运维页样式（复用 `ops-*`/`home-button` 类）与 `?demo` 内存演示数据（`frontend/src/shared/demo-hosts.ts`，仅开发模式生效）。
- 修改 `frontend/public/alert-channels-panel.js` 后请同步更新 `/ops` 页面动态导入的 `?v=` 版本参数以避免浏览器缓存旧脚本。

## 限制

- 渠道仅作为**出站** HTTP 通知目标，不接收回调；频道/机器人侧的入站配置不在范围内。
- 模板只支持 `{{title}}`/`{{body}}`/`{{time}}`/`{{counts}}` 四个占位符，渲染后按平台截断（Discord 2000、Telegram 4096、整体 4000 字符）。
- Cron 巡检摘要为部署级聚合（无账号拆分），见上文安全口径。

## 实现位置与测试

- 迁移：`migrations/0032_alert_channels.sql`
- 后端：`src/notifications/alert-channels.ts`、`src/health/host-health-webhook.ts`、`src/observability/cron.ts`、`src/schedule/scheduled-jobs-do.ts`、`src/rate-limit.ts`、`src/worker.ts`、`src/shared/audit-actions.ts`、`src/backups/snapshot.ts`（D7 快照 `alertChannels` 段与恢复）
- 前端：`frontend/public/alert-channels-panel.js`（纯校验/路由/文案导出 + DOM 面板）、`frontend/src/features/alert-channels/api.ts`、`frontend/src/features/ops/{page,view,page.css}`、`frontend/src/app/rail-icons.ts`（首页侧栏图标独立懒加载 chunk，避免动态导入整个 lucide 包）、`frontend/src/shared/demo-hosts.ts`
- 测试：`tests/alert-channels.test.ts`（CRUD/掩码/加密/轮换/校验/上限/跨账户/路由/发送/失败隔离/回退/权限/step-up/限流/审计）、`tests/alert-channels-ui.test.ts`（前端表单校验、编辑留空语义、路由模型、双语文案与模板）、`tests/scheduled-jobs.test.ts`（定时批量事件路由与回退）、`tests/backup-alert-channels.test.ts`（D7 快照收集/校验/一键恢复/旧快照兼容/密钥轮换）
- CLI 只读入口（D5）：`edgessh alert-channels list|show <id>|routes [--json]` 复用 `GET /api/alert-channels`、`GET /api/alert-channels/:id` 与 `GET /api/alert-routes`（`read` 令牌），只输出 `maskedUrl`/`hasToken` 等白名单字段，不提供创建/修改/删除/测试或路由写入。
