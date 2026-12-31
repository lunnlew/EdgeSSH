# 批量执行历史持久化与网页历史页（C2）

批量执行（M-1）的结果此前只在响应内存中返回、仅写不含输出的审计记录，刷新页面即不可回溯。本能力把每次 `POST /api/batch/exec`（内联命令与参数化 Runbook）的任务摘要与每主机结果落库到 D1，并提供分页查询接口与网页「历史」标签，便于复核执行结果、排查失败原因与审计取证。

## 数据模型

迁移 `0021_batch_jobs.sql` 新增两张表：

- `batch_jobs`：任务摘要一行（jobId、account_id、来源 `command`/`runbook`/`runbookId`/`runbookName`、命令/Runbook 名、主机数、成功/失败/条件跳过计数、超时标记、总耗时、created_at、expires_at）；迁移 `0024_scheduled_once_and_batch_scheduled_job.sql` 增加可空列 `scheduled_job_id` 与索引 `(account_id, scheduled_job_id, created_at DESC)`；S7 起 `command_name` 存 `v2.<kid>.<iv>.<cipher+tag>` 密文信封（既有 TEXT 列容量足够，无需 schema 迁移）；
- `batch_job_hosts`：每主机一行（hostId、主机名、ok、exitCode、durationMs、error、stdout/stderr 截断摘要、truncated 标记、skipped JSON、timedOut）；S7 起 `host_name`、`error`、`stdout`、`stderr`、`skipped` 存密文信封，`host_id`、计数与时间保持明文以支持范围过滤、排序与清理。

`scheduled_job_id` 口径：定时任务运行（包括定时触发与任务上的手动立即执行）写入所属任务 id；手动批量执行 `POST /api/batch/exec` 写入 `NULL`；迁移前的旧行保持 `NULL` 不回填。列表与详情响应统一返回 `scheduledJobId`（字符串或 `null`）。

输出仅保存截断后的摘要：每流（stdout/stderr）最多 32 KiB，合计不超过执行期 64 KiB 默认上限（远低于 256 KiB 硬上限），超出部分以 `…[输出已截断]` 结尾标记，完整输出只在当次响应内存中返回，不写入 D1。步骤明细（含子命令）不落库，历史仅保留主机级聚合结果。截断与单行清洗（去控制字符、命令名 ≤200 字符）在加密前完成，密文解密后保持相同的摘要语义。

## 写入路径

- 结果校验后单次 D1 batch 聚合写入（1 条任务行 + ≤20 条主机行，按 40 条语句分批），失败只记录服务端日志（`batch_history.write_failed`），不破坏已完成的执行结果；批量审计本身由 `recordAuditBatch` 在同一路径上经审计链 `/append-batch` 上链（历史表不参与哈希链）；
- S7 静态加密：写入前用现有 `encryptBytes`（AES-256-GCM，输出 `v2.<kid>.<iv>.<cipher+tag>`，支持 `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` 第一项写密钥、其余旧密钥按 `kid` 解密）分别加密 `batch_jobs.command_name` 与 `batch_job_hosts.host_name`/`error`/`stdout`/`stderr`/`skipped`；AAD 绑定账户、任务、主机与字段用途（`edgessh:v2:<kid>:<accountId>:batch-history:<jobId>:command_name` 或 `...:host:<hostId>:<field>`），防跨账户/跨记录/跨字段重放。加密失败进入既有 catch 仅记 `batch_history.write_failed`，**不回退写明文**；空 `error`/`skipped` 仍为 `NULL`，空 stdout/stderr 也加密为空串密文；
- 危险命令拒绝、step-up 中断与 DO 执行失败路径不落历史。

## 接口

`GET /api/batch/history?limit=&offset=`（默认 limit 20，最大 50；offset 上限 10000）：

- 返回 `{ jobs, total, limit, offset, hasMore, nextOffset, retentionDays }`，按创建时间倒序分页；
- 账号隔离：只返回当前账号的任务；CLI 令牌需要 `read` 动作并按主机范围过滤——包含范围外主机的任务不出现在列表中（不泄露其它主机的元数据）；
- `GET /api/batch/history/<jobId>`：单任务详情 `{ job, hosts }`，跨账号 / 未知 / 过期返回 404，CLI 令牌范围内存在越权主机返回 403（与录制访问语义一致）；
- 响应均 `Cache-Control: no-store`；列表、详情与导出返回的 `commandName`、`name`、`error`、`stdout`、`stderr`、`skipped` 均为服务端透明解密后的明文；现有查询没有按 `command_name` 的 SQL 过滤/搜索（密文列不做字符串比较），因此无需额外解密后过滤；
- 密文损坏或密钥不匹配：单字段降级为空值（`error` 降为 `null`、`skipped` 为 `[]`），对应任务/主机附带 `corrupted: true`，列表与详情仍返回 200，不崩溃整个列表；结构化日志 `batch_history.decrypt_failed` 只含事件/阶段/操作/错误分类，不含命令、主机名或输出；
- 兼容旧行与轮换：无 `v1.`/`v2.` 信封前缀的迁移前明文行原样作为 legacy 返回（旧 `v1.` 密文也可解密）；旧明文行随保留期到期自然淘汰，无需回填。`ENCRYPTION_KEYS` 轮换期间保留旧密钥即可解密旧 `v2.<oldkid>` 密文，移除旧密钥后旧行按损坏处理（空值 + `corrupted`）。

`GET /api/batch/history/export?format=csv`（`format` 缺省为 `csv`，其他值返回 400「导出格式仅支持 csv。」）：

- 需要 `read` 动作，按账号隔离与 CLI 令牌主机范围过滤（与列表相同的任务级可见性），按 `created_at DESC` 最多导出 1000 条，读取路径同样触发有界过期清理；
- 返回 `text/csv; charset=utf-8`，`Content-Disposition: attachment; filename="edgessh-batch-history.csv"`，`Cache-Control: no-store`；
- 列固定为 `jobId,createdAt,source,commandName,scheduledJobId,hostCount,okCount,failedCount,skippedCount,timedOut,durationMs,expiresAt`，`timedOut` 为 `true`/`false`，CRLF 行尾；`commandName` 为解密后的明文；
- 复用审计 CSV 的 RFC 4180 转义与公式注入防护（`src/accounts/audit-csv.ts::csvCell`，以 `= + - @ \t \r \n` 开头的单元格前置单引号）；非 GET 返回 405，仅 `exec` 令牌返回 403；存在无法解密的损坏行时返回 500 `batch_history_decrypt_failed`（不输出密文或部分损坏数据）。

## 网页历史标签

`/batch` 页新增「执行 / 历史」标签（按需加载，不参与首屏预载）：

- 历史列表展示任务名（命令摘要或 Runbook 名）、jobId 短码、来源、执行时间、状态徽标（成功/部分成功/失败/超时）与计数摘要；由定时任务产生的记录带「定时」徽标；支持「加载更多」分页与「导出 CSV」按钮（带凭据同源下载 `GET /api/batch/history/export?format=csv`，失败时显示服务端错误或触发重新登录）；
- 单任务「查看」展开后复用现有结果卡片渲染（`renderHostResult`）展示每主机输出摘要、退出码、耗时、错误与截断/超时标记，可收起、再次展开时重新拉取详情；
- 执行成功后切到历史标签会强制刷新第一页。

## 保留期与清理

- `BATCH_HISTORY_RETENTION_DAYS`（1–365 的整数，默认 30；缺省或非法值回退默认）写入每行 `expires_at`；
- 查询路径按 `expires_at` 过滤，读取列表/详情与写入路径都会触发有界清理（单次最多 50 个任务、按 25 个 id 分批删除任务行与主机行），不引入全量 DELETE，不超 D1 子请求与配额。

## 敏感信息

历史保存命令/Runbook 名称、主机名、错误信息与输出摘要（以及条件跳过步骤名），S7 起这些敏感字段均以 AES-256-GCM `v2` 密文信封存 D1（AAD 绑定账户、任务、主机与字段），**明文不再落 D1**；列表、详情、CSV 导出与 MCP 读取路径均透明解密，损坏字段降级为空值并标记 `corrupted`。迁移前已存在的明文 legacy 行仍可兼容读取，并会在 `BATCH_HISTORY_RETENTION_DAYS`（默认 30 天）保留期到期后自然淘汰；如需立即消除可等待旧行过期或手动清理。历史仍不含凭据、连接配置或环境变量。任务详情沿用账号隔离与 CLI 令牌主机范围校验。

## 实现位置

- 迁移：`migrations/0021_batch_jobs.sql`、`migrations/0024_scheduled_once_and_batch_scheduled_job.sql`（`scheduled_job_id`）；S7 复用既有 TEXT 列保存密文信封，无需新增迁移；
- 后端：`src/accounts/batch-history.ts`（落库与敏感字段加密 / 透明解密与损坏标记 / 分页 / 详情 / CSV 导出 / 定时任务运行统计 / 截断 / 清理），`src/accounts/batch.ts`（来源解析、写入挂载、`/api/batch/history*` 路由含 `/export` 与损坏导出 500），路由注册于 `src/worker.ts`；
- 前端：`frontend/src/features/batch/`（`model.ts` 历史视图模型与 `corrupted` 字段、`view.ts` 标签、损坏徽标与历史渲染、`page.ts` 加载/展开/导出逻辑、`page.css` 样式）；
- 测试：`tests/batch-history-encryption.test.ts`（密文落库断言、列表/详情/导出/CSV 往返、旧明文兼容、`ENCRYPTION_KEYS` 轮换、篡改与日志脱敏、截断保持）、`tests/batch-route.test.ts`（含 CSV 导出回环/转义/公式注入/范围过滤/权限、损坏导出 500 与定时任务运行统计）、`tests/batch-console.test.ts`（单元）与 `tests/browser/batch.spec.ts`（行面）。
