# 定时批量执行（C3）

把 N-1 的 Cron 框架与 N-5/M-1 的批量执行内核组合成「用户可编排的定时运维」：网页创建「每 N 分钟 / 每天 / 每周」任务，绑定内联命令或已保存 Runbook 与主机集，到点自动执行；结果复用 C2 的 `batch_jobs` / `batch_job_hosts` 落库（可在批量执行页「历史」标签回溯），每次运行状态写入 `cron_state`，可选复用 N-1 的 Webhook 通知。

## Free 套餐设计与调度链路

Workers Cron Trigger 的 CPU 上限为 10ms，不能在内联执行批量 SSH（fan-out 多主机）。因此本能力采用 **Durable Object alarm 调度**：

1. Cron Trigger（`*/5 * * * *`）触发 `scheduled` handler，只做轻量工作：按 `enabled = 1 AND next_run_at <= now` 读取到期任务（每轮最多 `CRON_SCHEDULED_MAX_DISPATCH` 条，默认 3，1..10），逐条投递到账户维度的 `ScheduledJobsDO`（SQLite 后端，Free 可用；DO 类上限 100，当前 4 个）；
2. DO 把待运行请求写入 DO 存储（按 jobId 去重）并安排 alarm；alarm 执行前用条件 UPDATE 认领任务（推进 `next_run_at`），幂等防止 Cron 重复派发；
3. 实际批量执行在 DO 的 alarm 内完成（DO 每请求 CPU 30s、alarm 墙钟 15min）：解析命令/Runbook 与主机计划，经 `SSH_SESSIONS` DO 的 `/batch-exec` 内部入口执行（复用 N-5 编排内核），聚合审计 + 复用 C2 历史落库，更新 `scheduled_jobs` 最近状态与 `cron_state`（`task = 'scheduled:<jobId>'`，含 `last_status` / `last_summary`）。

alarm 每轮最多执行 1 个运行请求（批量总超时上限 600s < 15min 墙钟），余下请求重新安排 alarm；派发请求失败有限次重试（3 次）后丢弃，等待下一次 Cron 投递。

## 数据模型

迁移 `0023_scheduled_jobs.sql` 新增 `scheduled_jobs` 表：id、account_id、name、command_name（单行命令摘要）、schedule_type（`interval` / `cron`）、interval_minutes（1..10080）、cron_expr（5 字段 UTC 表达式）、enabled、host_ids（创建时已解析为主机 ID 的 JSON 数组）、encrypted_payload、并发/超时/输出上限、dangerous_confirmed、retry_count、last_run_at / last_job_id / last_status / last_error、next_run_at、created_at / updated_at。

- 命令、Runbook 引用与参数经 AES-256-GCM 加密存放（复用 v2 密钥体系，AAD 绑定账户与 `scheduled:<jobId>`），明文列只保存单行命令摘要（与 `batch_jobs.command_name` 同规则）；
- 调度表达式：interval 为「每 N 分钟」，cron 支持 `*`、步进、单值、区间与逗号列表（分 时 日 月 周，UTC，周字段 0-7）；下一次触发点在创建/编辑/启用与每次认领时按 UTC 计算，禁止回填补跑。

## 接口（需 manage 权限，账号隔离）

- `GET /api/scheduled/jobs?limit=&offset=`：分页列表（调度摘要、主机数、启停状态、最近运行状态与 next_run_at）；
- `POST /api/scheduled/jobs`：创建。来源 `command` / `runbookId` 二选一 + 主机选择器（1..20，ID 或名称）+ 调度 + 执行选项；创建时即解析主机并预计算 `next_run_at`；
- `GET /api/scheduled/jobs/<id>`：详情（编辑回填：解密后的来源/参数与主机集，不含凭据）；
- `PUT /api/scheduled/jobs/<id>`：编辑（按新调度重算 `next_run_at`，重置重试计数）；
- `POST /api/scheduled/jobs/<id>/toggle`：启停（停用置空 `next_run_at`；启用时重算）；
- `POST /api/scheduled/jobs/<id>/run`：手动立即执行（force 绕过 due 判定，仍受启用与危险命令门禁约束），同步返回运行摘要；
- `DELETE /api/scheduled/jobs/<id>`：删除并同步清理 `cron_state` 行。

## 危险命令门禁（与手动批量执行的关键差异）

定时场景没有在线用户，不能在执行时二次确认：

- 创建/编辑时检测到危险命令特征（复用 M-1 的 `detectDangerousCommand`）必须显式确认：TOTP/Passkey 启用时走 step-up 验证，否则传 `confirmDangerous: true`；拒绝与确认路径均写 `dangerous_command` 审计（target_type `scheduled`）；
- 确认结果持久化为 `dangerous_confirmed = 1`；
- 运行时重新检测：若存在危险命令且任务未确认，本次运行直接拒绝（`last_status = 'refused'`），写审计与 `cron_state`，不产生批量执行记录，也不重试（等待下一次计划触发）。

## 失败重试与隔离

- 执行失败（SSH_SESSIONS 不可用、来源/主机解析失败、批次失败等）按 120 秒间隔最多重试 2 次（`retry_count`），耗尽后本轮放弃并等待下一次计划触发（重试预算重置）；
- 调度表达式损坏时任务自动停用（`enabled = 0`）并记录失败状态，避免每轮重复失败；
- 主机集内已删除的主机逐台跳过，其余主机继续执行；全部失效按失败处理；
- 单个任务失败不影响其他任务：Cron 派发逐条独立，DO alarm 逐个执行并串行化；
- 任务删除后其孤儿 `cron_state` 行在删除时与下一次运行探测时清理。

## Webhook 通知（可选）

复用 N-1 的 `sendWebhook`（`CRON_WEBHOOK_URL/TYPE/TOKEN/CHAT_ID`，飞书/Slack/Discord/Telegram/generic）：运行失败或拒绝时发送通知，成功仅在 `CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS` 开启时发送。通知只含任务名、成功/失败计数、条件跳过数与耗时，不含主机地址、凭据或命令输出。

## 网页「定时任务」页

`/scheduled` 路由（按需动态加载，不参与首屏预载，不进 precache）：

- 创建/编辑表单：任务名、命令 / Runbook 二选一（Runbook 参数自动展开）、主机多选（搜索/全选/清空）、调度（每 N 分钟 / 每天 / 每周 / 自定义 cron，前端换算为 UTC 表达式）、并发/超时/输出上限与「创建后立即启用」；
- 危险命令特征实时提示 + 显式确认勾选（与批量执行页同一检测实现）；
- 任务列表：启停徽标、最近运行状态（成功/失败/已拒绝/未运行）、下次执行时间、错误摘要；操作含立即执行、启用/停用、编辑、删除；
- 「查看最近结果」跳转 `/batch`（C2 批量执行历史，按 jobId 可回溯每主机输出摘要）。

## 限制与配额

- 触发粒度受 Cron Trigger 频率约束：模板为 `*/5 * * * *`，因此「每 N 分钟」任务的实际最小粒度约 5 分钟（interval 可配 1..10080，但更快的任务会在下一轮 Cron 才被投递）；每轮投递条数受 `CRON_SCHEDULED_MAX_DISPATCH` 配额约束；
- 单次运行的批量约束与手动批量执行一致：1..20 主机、并发 ≤5、总超时 ≤600s、单命令超时 ≤300s、输出 ≤256 KiB；DO alarm 墙钟 15min 内每轮只跑 1 个运行请求；
- 结果落库遵守 C2 保留期（`BATCH_HISTORY_RETENTION_DAYS`，输出每流 ≤32 KiB 截断）；
- 本能力默认关闭（`CRON_SCHEDULED_ENABLED = "false"`）：关闭时 Cron 不读 D1、不投递 DO；`/api/scheduled/*` 仍可用（创建的任务不会被自动执行，直到开启开关）。

## 实现位置

- 迁移：`migrations/0023_scheduled_jobs.sql`；
- 调度计算：`src/schedule/schedule-time.ts`（cron 解析 / next 计算，纯逻辑）；
- 调度 DO：`src/schedule/scheduled-jobs-do.ts`（claim / alarm 执行 / 审计 / C2 落库 / Webhook）；
- Cron 派发：`src/schedule/scheduled-cron.ts`（due 读取 + 投递 + `scheduled_exec` 轮次状态），挂载于 `src/worker.ts` 的 `*/5` 触发器；
- API：`src/schedule/scheduled-routes.ts`（CRUD / 启停 / 手动执行），复用 `src/accounts/batch.ts` 导出的来源解析 / 主机解析 / DO 响应校验；
- 前端：`frontend/src/features/scheduled/`（model / view / page / page.css），路由与壳层接线于 `frontend/src/app/*`；
- 测试：`tests/scheduled-jobs.test.ts`（调度计算、路由校验、DO alarm / 重试 / 配额 / 安全分支）、`tests/cron.test.ts`（派发开关 / 配额 / 失败轮次）、`tests/batch-route.test.ts`（C2 历史复用）。
