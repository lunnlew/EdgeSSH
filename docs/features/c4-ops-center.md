# 运维状态中心（C-4）

主机健康历史（N-6）此前只在主机编辑弹窗里逐台查看，cron 巡检（N-1）结果只进 `cron_state` 与 Webhook。本能力新增一页只读「运维状态中心」，把 N-1 / N-6 的巡检结果集中可视化：全主机在线率概览、离线事件列表、证书临期汇总与四个巡检任务的最近运行状态。

## 页面

新增 `/ops` 路由（侧栏「运维状态」入口），按需动态加载，不参与首页空闲预加载：

- **健康总览**：每台主机的 7 天在线率（复用 N-6 `host_health_daily` 按天聚合）、采样数、离线事件/离线时长与健康状态机最近状态；
- **离线事件**：账号内最近 7 天离线事件列表（主机名、起止时间、时长、采样数、探测原因）；
- **证书临期**：账号内证书检查计数（检查主机、临期、过期、无效）与临期/过期主机名单；下方「主机证书到期」区展示 KEX 观测到的主机证书（检查/临期/过期计数与有界列表：主机名、状态、到期时间、剩余天数、密钥类型、观测时间）。主机证书观测存于 `host_certificates`（迁移 0026），每账号每主机一行，仅在 KEX 校验通过后采集、按 TTL 节流写入，证书轮换后新到期时间自动覆盖；无主机证书的普通连接不产生记录；
- **巡检任务**：offline / cert / anomaly / cleanup 四个任务的最近运行时间与状态（正常 / 失败 / 未运行），offline 任务附账号内当前离线主机数与最近探测时间，cert 任务附账号内临期/过期计数；
- **存储水位（B3）**：当前账号的 D1 估算用量与 R2 两桶（`RECORDINGS` 会话录制 / `BACKUPS` 云端备份）对象数与字节数合计、Free 套餐配额占比（D1 5 GiB / R2 10 GiB，按 80% 阈值标黄提示），并标注估算/至少语义与缓存时间；
- **定时任务**：定时任务派发轮次（`scheduled_exec`）与账号内各定时任务的最近状态（正常 / 失败 / 已拒绝 / 已跳过 / 已删除 / 未运行）与最近运行时间（优先取 `cron_state` 的 `scheduled:<jobId>`，缺失时回退 `scheduled_jobs.last_*`）；CLI 令牌只看到主机全部在令牌范围内的任务。

## 接口

`GET /api/ops/status`（只读，仅 GET；CLI 令牌需 `read` 动作并按 `hostIds` 收窄结果）：

- 主机/健康/离线/证书数据全部按 `account_id` 过滤，跨账号数据不出现；
- 四个任务的 `last_run_at` / `last_status` 取自 `cron_state`（全局运行元数据）；各任务计数由账号内数据重新计算，**不转发** `cron_state.last_summary`，避免跨账号聚合计数泄漏；
- 响应新增 `scheduledTasks` 数组（`{ task, jobId, name, lastRunAt, lastStatus }`）：`scheduled_exec` 派发轮次 `jobId` 为 `null`；各定时任务行 `task = 'scheduled:<jobId>'`，只查询本账号 `scheduled_jobs` 且不读取 `last_summary`/命令内容，跨账号不泄漏；带主机范围的 CLI 令牌仅保留 `host_ids` 非空且全部在范围内的任务；
- 证书检查复用 N-1 cert 任务的 `inspectCertificate` 语义与 `CRON_CERT_WARNING_DAYS`（默认 14 天），只扫描当前账号主机与跳板机证书；主机证书区读取同一账号 `host_certificates` 行（最多 100 条，按主机范围过滤并仅展示当前账号主机），复用同一临期窗口语义；
- 响应新增 `storage` 段（B3，字段见下），只读有界查询并带 60 秒进程内短缓存（`OPS_STORAGE_CACHE_MS`，按账号缓存，多实例不要求强一致；缓存命中时 `cached: true` 且 `measuredAt` 保持上次采集时间）：
  - `d1`：`{ approximate: true, truncated, rows, estimatedBytes, quotaBytes, ratio, warning }`。D1 无按账号容量接口且物理库为全部署共享，为避免跨账号泄漏，按**当前账号**关键表（主机、密钥链、片段、转发规则、加密元数据索引、审计、录制元数据与分片、批量/定时/备份任务、健康与证书观测、推送订阅等）逐表 `SQL ... WHERE account_id = ? LIMIT 1000` 有界计数，再按每行保守字节数估算（非 SQLite 物理页大小）；任一张表达到 1000 行上限时 `truncated: true`，行数与字节数为下界（页面显示 `≥`）；
  - `r2`：`{ objects, bytes, truncated, quotaBytes, ratio, warning, buckets: [{ bucket, configured, objects, bytes, truncated, unavailable }] }`。`RECORDINGS` 只列举 `recordings/<当前账号>/` 前缀，`BACKUPS` 只列举 `backups/<当前账号>/` 前缀；每桶最多 `OPS_STORAGE_R2_MAX_PAGES`（4）页 × `OPS_STORAGE_R2_PAGE_SIZE`（500）个对象，达到上限时 `truncated: true`（页面显示 `至少`/`≥`，统计为下界）；未绑定桶 `configured: false` 计 0，单个桶 list 失败仅标记 `unavailable: true` 不阻塞其他数据；
  - `warningRatio: 0.8`，D1/R2 用量达到配额 80% 时对应 `warning: true`；页面顶部计数与配额占比格标黄提示；
  - 仅返回计数与字节数，不返回任何对象键名/前缀细节；D1/R2 均为账号级统计，CLI 令牌 `hostIds` 主机范围不缩小存储水位（仍限当前账号）。
- 不写 D1、不触发探测、不调用 Durable Object。

## 敏感信息

页面与接口均不暴露 Webhook URL / 令牌、加密密钥或任何环境变量值；离线事件 `detail` 复用探测结果的安全失败原因（连接超时 / 连接被拒绝等），不含主机地址或凭据。主机证书观测只保存主机/CA 公钥指纹、证书类型、序列号、有效期与观测时间，不保存主机名、地址、principal、key ID 或证书原文，与 S-1 加密元数据索引口径一致；主机删除时同步清理，cleanup 任务按孤儿行兜底回收。存储水位只返回当前账号的计数与字节数，不返回 R2 对象键名、D1 行内容或其他账号的用量。

## 开关提示

`HOST_HEALTH_ENABLED` / `CRON_ENABLED` 未开启时，页面顶部明确提示对应巡检未开启，历史数据仍按已落库内容展示。

连接延迟观测（S19）不改变本页接口与数据：`/api/ops/status` 等 `/api/*` 响应同样附带 `Server-Timing`（`auth`/`d1`/`handler`/`total`），DO `ready` 帧附带 `timings`（`dnsMs`/`tcpMs`/`kexMs`/`authMs`/`channelMs`/`totalMs`）；诊断连接慢在哪一层时无需开启额外开关或新增写入，详见 [支持范围与限制](../reference/limits.md)。

## 实现位置

- 后端汇总接口：`src/ops/ops-status.ts`（路由注册于 `src/worker.ts`），存储水位口径与短缓存见 `loadOpsStorage` / `OPS_STORAGE_*` 常量
- 主机证书观测落库与查询：`src/accounts/host-certificates.ts`（迁移 `migrations/0026_host_certificates.sql`），KEX 校验返回值见 `src/ssh/host-certificate-verify.ts`
- 前端页面：`frontend/src/features/ops/`（`page.ts` / `view.ts` / `page.css`），路由与导航：`frontend/src/app/routes.ts`、`shell.ts`、`navigation.ts`、`main.ts`、`frontend/src/features/home/`
- 测试：`tests/ops-status.test.ts`（单元）、`tests/browser/ops.spec.ts`（桌面 + 移动视口）
