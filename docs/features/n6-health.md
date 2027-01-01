# 主机健康历史（N-6）

可选能力（`HOST_HEALTH_ENABLED`，默认关闭）：由 Workers Cron 低频轮转探测主机 TCP 端口，把采样聚合为在线率、延迟与离线事件的健康历史，在主机编辑对话框查看趋势图表，并可通过 Webhook 发送离线/低在线率提醒。探测复用现有 TCP 端口探测能力，不读取主机凭据、不建立 SSH 会话、不发送用户名或命令。

## 采样

- 启用后 `[triggers] crons = ["*/5 * * * *"]` 每 5 分钟触发一次，按 `(时间槽 × 主机数) % 总数` 确定性轮转选择最多 `HOST_HEALTH_MAX_PROBES`（默认 8，可配 1–20）台主机，保证每台主机以低频、可预测的节奏被采样（200 台主机、默认配置约每 2 小时覆盖一轮），不会逐秒或每次请求探测。
- 探测复用 `src/backend/host-status.ts` 的 `hostProbeTarget`/`probeHostTarget` TCP 连接测试（默认 4 秒预算，`HOST_HEALTH_PROBE_TIMEOUT_MS` 可配 500–10000ms；ProxyJump 只测第一跳入口，Mesh 经 `MESH` 绑定）；单台主机探测失败只记录结构化日志并继续其余主机。
- 采样只包含主机 ID、账号 ID、时间、在线/离线/未知、延迟毫秒与受控探测明细（`target`/`gateway`/`mesh` 或错误类别），不含地址、用户名、密码、私钥或命令。
- 关闭时 Cron 直接返回：不探测主机、不写 D1、不发送 Webhook。

## 聚合与存储

- 采样写入单实例 `HostHealthDO`（SQLite 存储）按主机聚合：状态机推进连续离线计数，离线事件在离线开始时开启、连续离线合并为同一事件、恢复时关闭并累计时长（跨天事件按天分摊），同时维护日聚合增量与延迟直方图（25ms–10s 边界，共 10 桶）；`unknown` 既不重置连续离线计数也不关闭事件。
- 默认每 60 分钟（`HOST_HEALTH_FLUSH_INTERVAL_MINUTES` 可配 5–1440）或待写键达到 400 时，批量合并写入 D1 `host_health_daily`/`host_health_events`/`host_health_state`（`env.DB.batch` 事务）；D1 只保存按天聚合与离线事件，不保存逐次采样。`HostHealthDO` 不可用或失败时回退为同一次 Cron 内直接批量写 D1。
- 在线率与平均/P50/P95 延迟基于延迟直方图与累计计数计算，不保存原始样本。
- 保留期 `HOST_HEALTH_RETENTION_DAYS` 固定夹在 30–90 天（默认 90）；Cron 每 24 小时（通过 `host_health_meta` 节流）分批删除过期日聚合、离线事件与无主机的状态行，每批最多 500 行。

## 历史查询

- `GET /api/host-health/<hostId>?range=24h|7d|30d|90d`（默认 `7d`）：返回摘要（在线率、平均/P50/P95 延迟、离线次数与累计时长、进行中事件数）、按天聚合点、按周聚合点与离线事件列表（开始/结束时间、时长、是否进行中）。
- 授权与其它受保护 API 一致：已登录账号，或具备 `read` 操作且主机范围允许的 CLI 令牌；账号隔离，跨账号或未知主机返回 404（不泄露主机是否存在），非法 range 返回 400，非 GET 返回 405；每次查询最多两条走索引的 D1 SELECT，响应 `Cache-Control: no-store`，只读、不产生 D1 写入。
- 前端在主机编辑对话框内渲染：范围切换（24 小时 / 7 天 / 30 天 / 90 天）、摘要、纯 SVG 趋势图（在线率柱状图与平均/P95 延迟折线，无第三方图表库）与离线事件列表，带请求竞态保护；演示主机附带演示健康数据。

## 阈值提醒

- 默认连续离线 3 次（`HOST_HEALTH_OFFLINE_THRESHOLD`，可配 1–20）触发 `offline` 告警；滚动窗口 12 次采样中至少 6 次有效样本且在线率低于 90%（`HOST_HEALTH_RATE_WINDOW` 2–100、`HOST_HEALTH_RATE_MIN_SAMPLES` 2–窗口、`HOST_HEALTH_ONLINE_RATE_THRESHOLD` 1–100）触发 `degraded` 告警；恢复时分别发送 `recovered`/`degraded_recovered`，降级告警有 30 分钟冷却（`HOST_HEALTH_ALERT_COOLDOWN_MINUTES` 0–1440）。连续离线告警每次离线周期只发一次，恢复后重置。
- 告警经可选 Webhook 发送（`HOST_HEALTH_WEBHOOK_URL/TYPE/TOKEN/CHAT_ID`，未配置时兼容回退 `CRON_WEBHOOK_*`）：仅允许 `https://`，自动识别 generic/飞书/Slack/Discord/Telegram 格式；载荷只含截断主机哈希、告警类型、计数/阈值与中文摘要，不含主机名、地址、账号或凭据。
- 未配置 Webhook 时仅记录告警状态，不阻塞采样。

## 配置与边界

- 启用后计入 Workers Cron/请求、DO 与 D1 配额：Free 套餐下每次 Cron 最多 20 次 TCP 探测与一次 DO 调用，D1 写入按小时批量发生；本功能不新增 DO alarm，不采样终端/SFTP 流量，健康探测不写审计日志。
- 结构化日志只记录事件名（如 `host_health.probe_failed`、`host_health.webhook_failed`）、阶段、错误类别与哈希后的主机标识，不记录账号 ID、主机地址、Webhook 目标或探测结果原文。

## 实现位置

- 后端：`src/health/host-health.ts`（纯领域逻辑）、`host-health-config.ts`、`host-health-cron.ts`、`host-health-do.ts`、`host-health-store.ts`、`host-health-webhook.ts`、`host-health-route.ts`
- 探测复用：`src/backend/host-status.ts`
- 前端：`frontend/src/features/hosts/health-chart.ts`、`health-panel.ts`、`view.ts`、`editor.ts`、`frontend/src/shared/cloud-api.ts`、`frontend/src/shared/demo-hosts.ts`
- 迁移与配置：`migrations/0018b_host_health.sql`、`wrangler.toml`
- 测试：`tests/host-health.test.ts`、`tests/host-health-chart.test.ts`
