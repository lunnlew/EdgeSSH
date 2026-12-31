# 云端加密备份（C5）

单管理员自托管最大的数据风险不是攻击，而是 D1 本身的丢失/损坏/误迁移。CLI `export/import` 与网页「备份 / 恢复」都要求人手动操作且口令只在本地；本能力补上自动化的服务端冗余：按周期把主机库、密钥链与自动化资产（片段/Runbook、转发规则、定时任务）快照用部署密钥加密后写入 R2，保留 N 份并自动清理旧份，网页可查看、下载并在既有恢复流程中校验/恢复。

## 行为

- **定时快照**：Workers Cron Trigger 触发时，`backup` 任务按 `CRON_BACKUP_INTERVAL_MINUTES`（默认 1440，即每日，可配 60 分钟–7 天）在 `cron_state` 中节流。到期后对每个持有任一资产（主机、密钥链、片段、转发规则或定时任务）的账户执行一次快照（单管理员实例通常只有 1 个账户，单轮最多处理 25 个账户）。
- **手动快照**：安全与审计面板「云端加密备份」中的「立即备份」按钮（`POST /api/backups`），不经过 `cron_state` 节流，但同样受能力开关与 R2 绑定约束。
- **快照内容**：服务端复用 `hosts.ts` / `keychain.ts` 的读取路径逐行解密 D1 载荷，组装为与 CLI/网页备份兼容的 `edgessh-backup-data` JSON（主机 ≤200、密钥链 ≤100、跳板链字段白名单）。Q1 起同时读取三类自动化资产并做字段白名单：
  - `snippets`（片段/Runbook 库，≤200）：`id`、`name`、`command`、`runbook`；
  - `forwardRules`（转发规则，≤200）：`name`、`hostId`、`port`、`mode`；
  - `scheduledJobs`（定时任务，≤200）：调度、主机集、加密载荷解密后的命令 / Runbook 引用与参数、并发与超时上限、危险命令确认标记；Runbook 引用额外记录快照时的名称（`runbookName`），供恢复时重解析。
  - 主机条目额外携带源 `id`，仅用于恢复时重映射转发规则与定时任务的主机引用；口令备份与 CLI 导出不含该字段。
  - 任一记录解密失败即整体失败并在 `backup_jobs` 记录原因（`backup_decrypt_failed`），不产出静默缺记录的快照；任一类资产超过上限或行数据不完整同样整体失败，不静默截断。
- **加密与存储**：快照用部署密钥派生的 v2 envelope（AES-256-GCM，AAD 绑定账户与 `backup:snapshot:v1`）加密，外层 wrapper `{format:"edgessh-r2-backup", version, accountId, createdAt, payload}` 写入 BACKUPS 桶 `backups/<accountId>/<jobId>.json`；明文上限 32 MiB，超限直接失败不截断。
- **元数据**：每次快照在 `backup_jobs` 记录时间、大小、主机/密钥链计数、触发方式与结果（`migrations/0022_backup_jobs.sql`）；自动化资产三段不入库，只存在于快照密文内（下载后可核对）。R2 写入失败记 `failed` 行；元数据写入失败会回滚删除已上传对象。
- **保留清理**：每次成功快照后保留最近 `CRON_BACKUP_RETENTION`（默认 7，1–100）份成功快照，更旧的行连同 R2 对象一并删除；失败记录保留 7 天便于排障，超期有界清理（每轮 ≤20 行）。

## 网页入口

「安全与审计」面板新增「云端加密备份」分区：

- 展示开关状态、间隔与保留份数；未启用/未绑定 R2 时明确提示且不显示操作按钮；
- 快照列表：时间、触发方式、结果徽标、主机/密钥链计数、大小与失败原因；
- 「立即备份」手动触发（成功提示包含片段/转发规则/定时任务计数）；成功快照可「下载」。

## 恢复流程

下载得到 `edgessh-backup-data-*.json` 数据文件后，在首页「备份与恢复」对话框直接导入：该文件无需口令，走与口令备份相同的字段白名单、密钥链引用与跳板链深度校验（`sanitizeBackupData`），随后按以下顺序重建（不覆盖已有记录，不是事务）：

1. 密钥链：逐条新建并记录 `旧 ID → 新 ID`；
2. 主机：重映射 `keychainId`（含跳板链）后新建，记录 `旧主机 ID → 新主机 ID`；
3. 片段 / Runbook：新建并记录 `旧片段 ID → 新片段 ID`；
4. 转发规则：`hostId` 重映射到新主机后新建；
5. 定时任务：`hostIds` 重映射到新主机；Runbook 引用按名称在已恢复片段中重解析（同名多条时优先取快照中 ID 与任务引用一致的那条）；危险命令确认沿用创建时的记录，创建接口仍会重新检测并写审计，启用 MFA（TOTP 或 Passkey）时仍要求 step-up。

第 3–5 步逐项执行：单项失败（例如引用的主机已不在快照中、Runbook 未恢复成功）不会中断整体恢复，失败条目与原因在结果提示中逐项列出。**旧格式快照（没有 `snippets` / `forwardRules` / `scheduledJobs` 三段）导入行为与此前完全一致**：不发起任何额外请求，提示文案不变。

## 接口

- `GET /api/backups`：开关/配置摘要 + 最近快照列表（CLI 令牌需 `read`）；
- `POST /api/backups`：手动触发（CLI 令牌需 `manage`；能力关闭或未绑定桶时 409，不写 D1）；
- `POST /api/backups/:id/download`：解密并返回快照数据文件（CLI 令牌需 `manage`；启用 MFA 时与导出私钥一样要求二次验证）。

`backup.create` / `backup.download` 已加入审计动作白名单；定时快照不写审计（`backup_jobs` 本身即记录），手动触发与下载写审计。

## 安全模型与威胁边界（重要）

服务端自动备份**没有用户口令可用**：快照只能用 `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` 派生的密钥加密，与 D1 行级密文同属一个密钥体系。因此：

- **能防**：D1 被删库、损坏、误迁移或误清空时，可以从 R2 快照恢复数据；
- **不能防**：`ENCRYPTION_KEY` 泄露——能读到该 Secret 的人同样能解开全部 R2 快照。快照的安全性等于 D1 本身，不是端到端加密；
- 快照经 HTTPS 下载到管理员浏览器时已解密，与「主机凭据读取」「私钥导出」处于同一信任边界（管理员本就可读取全部凭据）。Q1 起快照还包含 Runbook 定义、命令与转发/定时配置：这些是运维信息而非凭据，但同样只应交给管理员本人；
- 导入恢复本身就是完全信任文件内容的操作（文件可写入主机凭据、密钥与定时执行的命令）：危险命令确认标记随任务一并恢复，因此只应导入自己生成或确认过来源的快照文件；
- 需要更强保证时，请继续使用 CLI/网页的口令加密导出（密钥不出浏览器），把两者视为互补而非替代。

## 开关与配额

- `CRON_BACKUP_ENABLED`：默认 `false`。未启用或未绑定 BACKUPS 桶时，定时与手动备份全部拒绝，**不写 D1、不发任何存储/网络请求**；
- `CRON_BACKUP_INTERVAL_MINUTES`：默认 1440；
- `CRON_BACKUP_RETENTION`：默认 7；
- 备份任务独立于 `CRON_ENABLED`：只开备份时告警巡检（offline/cert/anomaly/cleanup）保持跳过，不为其启用探测/通知链路。

## 实现位置

- 快照核心：`src/backups/snapshot.ts`（收集/加密/解密/保留清理/列表/读取）
- 路由：`src/backups/route.ts`（注册于 `src/worker.ts`）
- 定时任务：`src/observability/cron.ts`（`backup` 任务，复用每轮 cron_state 配额模式）
- 定时任务密文上下文：`src/schedule/scheduled-context.ts`（快照只读路径与调度 DO 共用同一 AAD 标识）
- 迁移：`migrations/0022_backup_jobs.sql`（Q1 只读现有表，无新增迁移）
- 部署：`wrangler.toml`（BACKUPS R2 绑定）、`scripts/cloudflare-r2.ts` / `scripts/deploy.ts`（确保桶存在）
- 前端：`frontend/src/features/security/`（备份分区）、`frontend/src/shared/cloud-api.ts`、`frontend/src/features/hosts/backup/`（数据文件导入、自动化资产重建）
- 测试：`tests/backup-crypto.test.ts`、`tests/cron.test.ts`
