# 事件 Webhook 订阅（D2）

此前告警渠道（C7）只能按主机健康/定时任务等**告警事件**通知，外部 SIEM/自动化无法实时订阅审计与安全事件（审计日志的 R2 自动归档已随部署去 R2 停用，不提供实时外发）。本能力新增账户级「事件 Webhook 订阅」：每条审计事件写入成功后按订阅过滤并入箱，由既有 `*/5` Cron 排空，以 HMAC-SHA256 签名的 HTTPS Webhook 投递。不新增 Durable Object 绑定，不在请求路径同步发起网络请求。

## 数据模型与加密

迁移 `migrations/0034_event_subscriptions.sql` 创建两张表（本任务独占编号 0034）：

### `event_subscriptions`

| 列 | 说明 |
| --- | --- |
| `id` / `account_id` | 订阅 UUID 与所属账户（所有读写按 `account_id` 隔离，跨账户统一 404） |
| `name` / `enabled` | 名称（1–80 可见字符）、启用状态（`enabled=0` 不参与投递，也不再触发入箱） |
| `url_encrypted` | Webhook URL 的 v2 密文信封（`v2.<kid>.<iv>.<ciphertext>`），AAD `edgessh:v2:<kid>:<accountId>:event-subscription:<id>:url` |
| `secret_encrypted` | 签名密钥的 v2 密文信封，AAD `edgessh:v2:<kid>:<accountId>:event-subscription:<id>:secret` |
| `events` | JSON 数组：元素为 `AUDIT_ACTIONS` 中的动作名，或 `'*'` 表示全部；最多 64 项；省略时创建默认 `['*']` |
| `created_at` / `updated_at` / `last_delivery_at` / `last_status` | 生命周期与最近投递状态（受控值如 `ok:200`、`http:500`、`error:timeout`，不含 URL/密钥） |

- URL/secret 与 `alert-channel:<id>:url|token` 并列使用现有 AES-256-GCM v2 信封与 `ENCRYPTION_KEYS` 按 `kid` 轮换：旧密文按 `kid` 解密，新写入用当前写密钥；`ENCRYPTION_KEYS` 移除旧密钥后对应订阅无法解密，列表降级显示 `****`，投递记 `error:decrypt_failed`。
- **敏感值不回显**：列表与详情只返回 `maskedUrl`（保留 `scheme + host`，路径各段全部遮蔽为 `****`，丢弃查询参数与片段）与 `hasSecret: true`；签名密钥由服务端用 `crypto.getRandomValues` 生成 32 字节随机数（base64url，43 字符），**明文仅在创建响应与 `rotate-secret` 响应中返回一次**，之后只返回 `hasSecret`。更新时 URL 留空（或省略）保持原值，`secret` 不随更新改变，只能通过 `rotate-secret` 轮换。
- 每账户最多 10 个订阅，上限在写入 SQL 中原子校验（`INSERT ... WHERE (SELECT COUNT(*) ...) < 10`，超出返回 409）；名称、URL、事件数组均在应用层校验。

### `event_outbox`

| 列 | 说明 |
| --- | --- |
| `id` / `account_id` / `event_id` | 出箱行 UUID、账户与关联的审计记录 `audit_log.id`；`UNIQUE(account_id, event_id)` 防重复入箱 |
| `action` / `target_type` / `target_id` / `source` / `details` / `created_at` | 审计记录本身的字段（**不含任何凭据/URL/secret**），`details` 为审计摘要（≤2048 字符） |
| `attempts` / `next_attempt_at` / `status` / `last_error` / `delivered_at` | 投递状态机：`status` 取 `pending` / `delivered` / `failed`；`attempts` 为已尝试次数；`next_attempt_at` 为下次可投递时间（毫秒） |

索引：`(account_id, created_at)`、`(account_id, enabled)`、`(status, next_attempt_at)`、`(account_id, created_at)`。

## 入箱与排空

- **入箱**（`src/accounts/audit.ts`）：`recordAudit` / `recordAuditBatch` 在审计写入成功后尽力把记录插入 `event_outbox`。单条 SQL 为 `INSERT OR IGNORE ... SELECT ... WHERE EXISTS (SELECT 1 FROM event_subscriptions WHERE account_id = ? AND enabled = 1)`——无启用订阅时不产生多余写入；批量走一次 `DB.batch`。任何入箱失败只记录受控日志 `event_outbox.enqueue_failed`（旧库缺少 0034 表时静默跳过），绝不影响审计链与主操作；出箱行不含 URL/secret/请求体。
- **排空**（`src/notifications/event-webhooks.ts` 的 `runEventOutbox`）：由 `src/worker.ts` 的 `*/5 * * * *` Cron 分支在主机健康采样与定时任务派发之后调用，**即使 `CRON_ENABLED=false` 也排空出箱**；调用失败用 try/catch + `logObservabilityEvent('event_outbox.drain_failed')` 隔离，不影响其它 Cron 任务。不新增 DO 绑定、不在请求路径同步发网络请求。
- 每轮先按保留策略清理，再取 `status='pending' AND next_attempt_at <= now` 最多 20 条：对匹配的启用订阅逐个投递（`'*'` 或动作名命中）；同一事件多个订阅各自投递；**全部订阅成功**才标 `delivered`，任一失败则 `attempts+1` 并写入 `next_attempt_at`，达到 3 次标 `failed`。无匹配启用订阅的行直接关闭（`delivered`、不发起请求）。
- 返回汇总计数（`due`/`delivered`/`retried`/`failed`/`skipped`/`deliveries`/`expired`/`purged`/`dropped`），不含敏感内容，供测试与日志使用。
- 订阅管理动作（`event_subscription.*`）本身也走 `recordAudit`，因此在存在启用订阅时同样会入箱并可能被投递（例如创建 `'*'` 订阅后，其 `event_subscription.create` 审计会进入出箱）；`POST .../test` 的直接发送路径不写出箱投递行。

### 重试与保留策略

| 策略 | 取值 |
| --- | --- |
| 每轮排空上限 | 最多 20 条到期 `pending` 行 |
| 单条尝试上限 | 3 次；第 1 次失败后 1 分钟、第 2 次失败后 5 分钟重排，第 3 次失败标 `failed`（跨 Cron 轮次，不阻塞其它行） |
| 已投递保留 | `delivered` 行保留 **1 天**（`COALESCE(delivered_at, created_at) <= now - 24h` 清理） |
| 过期 pending | `pending` 超过 **7 天**标 `failed`（`last_error = 'expired'`） |
| 每账户 pending 上限 | **500** 条，超限丢弃最旧并记录 `event_outbox.dropped`（`errorCode: pending_limit`） |
| 单次投递超时 | 5 秒（`AbortSignal.timeout(5000)`，`EVENT_DELIVERY_TIMEOUT_MS = 5000`） |

## 签名与请求格式

每次投递为 `POST <url>`，请求头：

| 头 | 值 |
| --- | --- |
| `Content-Type` | `application/json` |
| `User-Agent` | `EdgeSSH-EventWebhook/1.0` |
| `X-EdgeSSH-Event` | 事件动作名（如 `host.create`） |
| `X-EdgeSSH-Delivery` | 出箱行 ID（同一事件多个订阅共享同一 `deliveryId`） |
| `X-EdgeSSH-Timestamp` | Unix 秒（`Math.floor(now / 1000)`） |
| `X-EdgeSSH-Signature` | `sha256=<hex(HMAC-SHA256(secret, "<timestamp>.<rawBody>"))>` |

请求体为 JSON：

```json
{
  "type": "audit.event",
  "version": 1,
  "deliveryId": "<event_outbox.id>",
  "subscriptionId": "<event_subscriptions.id>",
  "event": {
    "id": "<audit_log.id>",
    "action": "host.create",
    "targetType": "host",
    "targetId": "<id 或 null>",
    "createdAt": 1800000000000,
    "source": "web",
    "details": "{\"count\":1}"
  }
}
```

字段缺省时显式置 `null`（`targetId`、`source`、`details` 可为 `null`）。`type` 固定为 `audit.event`，`version` 固定为 `1`。测试发送（`POST /api/event-subscriptions/:id/test`）使用同一结构与签名，事件 `action` 为 `event_subscription.test`、`targetType` 为 `event_subscription`、`targetId` 为订阅 ID，`deliveryId` 为随机 UUID（不写出箱）。

签名使用 WebCrypto：`crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' })`，消息为 `${timestamp}.${rawBody}`（`rawBody` 即请求体原始字符串，先签名后发送）。

### 校验示例（Node.js）

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyEdgeSshWebhook(req, rawBody, secret) {
  const timestamp = Number(req.headers['x-edgessh-timestamp']);
  const signature = String(req.headers['x-edgessh-signature'] || '');
  if (!Number.isInteger(timestamp) || !signature.startsWith('sha256=')) return false;
  // 建议同时校验时间窗（如 5 分钟），拒绝重放。
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

### 失败与日志

- 仅校验 HTTP `response.ok`；失败只记录 HTTP 状态码（`http:<status>` / `last_error: http_<status>`）或受控错误码（`error:timeout`、`error:network`、`error:decrypt_failed`），不读取/记录响应体、URL 或密钥。
- 出箱 `last_error` 为受控值；订阅 `last_status` 为 `ok:<status>`、`http:<status>` 或 `error:<code>`；每个订阅在每次尝试后回写 `last_delivery_at`/`last_status`。
- 结构化日志事件：`event_outbox.enqueue_failed`（入箱失败）、`event_outbox.delivery_failed`（投递失败，含 `errorCode`/`mode`）、`event_outbox.dropped`（超 pending 上限）、`event_outbox.cleanup_failed`、`event_outbox.drained`（汇总，不含内容）；均不包含 URL、密钥、审计 `details` 或响应体。

## REST API

路由注册在 `src/worker.ts`（前缀 `/api/event-subscriptions`），实现位于 `src/notifications/event-webhooks.ts`：

- `GET /api/event-subscriptions`（CLI `read` 令牌）：列表 `{ subscriptions: [{ id, name, maskedUrl, hasSecret, events, enabled, createdAt, updatedAt, lastDeliveryAt, lastStatus }], actions: [...AUDIT_ACTIONS], limit: 10 }`；
- `POST /api/event-subscriptions`（`manage` + step-up）：创建，201 `{ subscription, secret }`（`secret` 仅此一次），写 `event_subscription.create`；
- `GET /api/event-subscriptions/:id`（`read`）：单条（不返回 secret）；
- `PUT`/`PATCH /api/event-subscriptions/:id`（`manage` + step-up）：更新 `name`/`url`/`events`/`enabled`（`url` 留空保持原值；`secret` 不随更新改变），写 `event_subscription.update`；
- `DELETE /api/event-subscriptions/:id`（`manage` + step-up）：删除，写 `event_subscription.delete`；
- `POST /api/event-subscriptions/:id/rotate-secret`（`manage` + step-up）：生成新密钥并返回一次明文 `{ subscription, secret }`，写 `event_subscription.secret_rotate`；
- `POST /api/event-subscriptions/:id/test`（`manage` + step-up）：立即直接发送一条签名测试事件（不走出箱，5 秒超时，单次尝试），返回 `{ sent, status?, type }`，不含 URL/密钥/响应体；更新订阅 `last_delivery_at`/`last_status`，写 `event_subscription.test`；
- `GET /api/event-subscriptions/:id/deliveries?limit=N`（`read`）：该订阅相关的最近出箱/投递状态（`id`、`eventId`、`action`、`status`、`attempts`、`lastError`、`createdAt`、`deliveredAt`），按订阅 `events` 过滤（`'*'` 为账户全部出箱），默认 20、最多 50，非法 `limit` 返回 400；跨账户 404。

限流（`src/rate-limit.ts`，账号 + IP 双维度）：`event-subscription-write`（120 次/分钟）覆盖创建/更新/删除/轮换密钥；`event-subscription-test`（20 次/分钟）独立覆盖测试发送（优先于写规则匹配），在解密/step-up/出站请求之前检查。审计动作已加入 `src/shared/audit-actions.ts` 的 `AUDIT_ACTIONS`（并同步前端 `audit-format.ts` 的清单、标签与目标类型），走既有哈希链，只记录动作、订阅 ID 与来源，不含 URL/密钥。

## SSRF 与安全限制

- **仅 `https://`**：拒绝 `http://`、含用户名/密码（userinfo）、空 host、含空白或控制字符的地址；错误信息不含完整 URL。
- **拒绝内网/本机目标**：`localhost`、`.localhost`、`.local`、`.internal` 后缀，以及 IP 字面量且 `isPrivateAddress` 为真（回环、私网 10/8、172.16/12、192.168/16、CGNAT、链路本地、IPv6 `::1`/ULA/链路本地、保留网段等，复用 `src/backend/security.ts`）。校验时不做 DNS 解析；实际出站由 Cloudflare Workers 网络发起，管理员配置的 URL 可指向任意公网 HTTPS 端点。
- **密钥只在服务端加密存储**：明文签名密钥仅在创建/`rotate-secret` 响应中出现一次，不落盘、不进日志/审计/出箱表；验签方只需保存同一密钥。签名包含时间戳，接收端应校验时间窗防重放，并自行处理重复 `deliveryId` 的幂等。
- **出箱仅存审计字段**：`event_outbox` 不包含 URL、secret 或请求体；日志只记录受控错误码/状态码。
- 审计 `details` 会随事件外发：`details` 本身只保存受控摘要（如恢复各表计数，≤2048 字符），仍建议接收端按敏感数据妥善保护。
- **测试发送**独立限流 20 次/分钟，仍要求 `manage` + step-up，且响应不回显 URL/密钥/响应体。

## 限制

- 订阅仅作为**出站** HTTP 通知目标，不接收回调；不提供任意事件类型，只订阅 `AUDIT_ACTIONS` 中的动作或 `'*'`。
- 投递为尽力而为（at-least-once）：同一 `deliveryId` 在失败重试时可能重复到达，接收端应按 `X-EdgeSSH-Delivery` 去重。
- 单轮最多 20 条、5 秒超时与 3 次尝试受 Cloudflare Workers Cron CPU/时长预算约束；高流量账户可能排队，单账户 pending 上限 500 条。
- 密钥轮换后旧密钥立即失效，接收端需同步更新验签密钥；`ENCRYPTION_KEYS` 轮换期间需保留旧 `kid` 以解密历史订阅行。

## 实现位置与测试

- 迁移：`migrations/0034_event_subscriptions.sql`
- 后端：`src/notifications/event-webhooks.ts`、`src/accounts/audit.ts`（入箱）、`src/worker.ts`（路由与 `*/5` 排空）、`src/rate-limit.ts`、`src/shared/audit-actions.ts`
- 前端：`frontend/src/features/security/audit-format.ts`（审计动作清单/标签/目标类型同步）
- 文档：`docs/features/d2-event-webhooks.md`、`docs/reference/threat-model.md`、`docs/reference/limits.md`、`docs/api/openapi.yaml` / `docs/api/index.md`（由 `npm run docs:openapi` 生成）
- 测试：`tests/event-webhooks.test.ts`（CRUD/掩码/加密/轮换/上限/跨账户/URL 校验/入箱与失败隔离/签名与请求头/事件过滤/多订阅/账户隔离/重试退避/超时与网络错误/出箱 20 条上限与保留清理/Worker `*/5` 排空/test 与 deliveries/权限与 step-up/限流 429）、`tests/openapi.test.ts`、`tests/audit-format.test.ts`
