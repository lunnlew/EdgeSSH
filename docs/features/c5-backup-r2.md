# 云端加密备份（C5）

单管理员自托管最大的数据风险不是攻击，而是 D1 本身的丢失/损坏/误迁移。CLI `export/import` 与网页「备份 / 恢复」都要求人手动操作且口令只在本地；本能力补上自动化的服务端冗余：按周期把主机库、密钥链、自动化资产（片段/Runbook、转发规则、定时任务）与告警渠道（C7）快照用部署密钥加密后写入 R2，保留 N 份并自动清理旧份，网页可查看、下载并在既有恢复流程中校验/恢复；C1 起另提供服务端一键恢复（`POST /api/backups/:id/restore`），可不经浏览器直接按快照重建当前账户的快照覆盖表。

## 行为

- **定时快照**：Workers Cron Trigger 触发时，`backup` 任务按 `CRON_BACKUP_INTERVAL_MINUTES`（默认 1440，即每日，可配 60 分钟–7 天）在 `cron_state` 中节流。到期后对每个持有任一资产（主机、密钥链、片段、转发规则、定时任务或告警渠道）的账户执行一次快照（单管理员实例通常只有 1 个账户，单轮最多处理 25 个账户）。
- **手动快照**：安全与审计面板「云端加密备份」中的「立即备份」按钮（`POST /api/backups`），不经过 `cron_state` 节流，但同样受能力开关与 R2 绑定约束。
- **快照内容**：服务端复用 `hosts.ts` / `keychain.ts` 的读取路径逐行解密 D1 载荷，组装为与 CLI/网页备份兼容的 `edgessh-backup-data` JSON（主机 ≤200、密钥链 ≤100、跳板链字段白名单）。Q1 起同时读取三类自动化资产并做字段白名单：
  - `snippets`（片段/Runbook 库，≤200）：`id`、`name`、`command`、`runbook`；
  - `forwardRules`（转发规则，≤200）：`name`、`hostId`、`port`、`mode`；
  - `scheduledJobs`（定时任务，≤200）：调度、主机集、加密载荷解密后的命令 / Runbook 引用与参数、并发与超时上限、危险命令确认标记；Runbook 引用额外记录快照时的名称（`runbookName`），供恢复时重解析。
  - `alertChannels`（告警渠道与事件路由，D7，≤20；每账户渠道硬上限 10，快照/恢复放宽到 20 留余量）：`id`（原渠道 UUID）、`name`、`type`（`generic`/`feishu`/`slack`/`discord`/`telegram`）、`url`、`token?`、`chatId?`、`template?`、`extra?`（JSON 对象，按表内存储形态）、`events`（事件数组）、`enabled`、`createdAt`、`updatedAt`（数值毫秒）。收集时逐行解密源行：URL/令牌在快照载荷内为明文，但整体受 v2 信封加密（AAD 绑定账户与 `backup:snapshot:v1`），与 keychain 私钥同等保护；`last_test_at`/`last_result` 不纳入。旧快照（无该段）恢复时保持当前渠道不动。**Web Push 订阅不纳入快照**：`push_subscriptions` 是设备绑定的浏览器推送密钥（endpoint/p256dh/auth），与具体浏览器安装实例绑定，迁移到新设备或新浏览器无法复用，恢复后应在目标设备重新订阅（`VAPID_*` 服务端密钥仍由部署配置管理）。
  - 主机条目额外携带源 `id`，仅用于恢复时重映射转发规则与定时任务的主机引用；口令备份与 CLI 导出不含该字段。C5 起额外携带 `tags`、`hostPublicKey`（主机信任公钥）与 `locationHostId`（放置参考主机 ID）；恢复/导入时 `locationHostId` 只保留指向本快照内主机且非自身的引用，悬挂或自引用一律丢弃，避免恢复后出现悬挂引用。
  - 任一记录解密失败即整体失败并在 `backup_jobs` 记录原因（`backup_decrypt_failed`），不产出静默缺记录的快照；任一类资产超过上限或行数据不完整同样整体失败，不静默截断。
- **加密与存储**：快照用部署密钥派生的 v2 envelope（AES-256-GCM，AAD 绑定账户与 `backup:snapshot:v1`）加密，外层 wrapper `{format:"edgessh-r2-backup", version, accountId, createdAt, payload}` 写入 BACKUPS 桶 `backups/<accountId>/<jobId>.json`；明文上限 32 MiB，超限直接失败不截断。
- **元数据**：每次快照在 `backup_jobs` 记录时间、大小、主机/密钥链计数、触发方式与结果（`migrations/0022_backup_jobs.sql`）；自动化资产三段与告警渠道段不入库，只存在于快照密文内（下载后可核对），手动触发响应额外返回 `snippetCount`/`forwardRuleCount`/`scheduledJobCount`/`alertChannelCount`。R2 写入失败记 `failed` 行；元数据写入失败会回滚删除已上传对象。
- **保留清理**：每次成功快照后保留最近 `CRON_BACKUP_RETENTION`（默认 7，1–100）份成功快照，更旧的行连同 R2 对象一并删除；失败记录保留 7 天便于排障，超期有界清理（每轮 ≤20 行）。
- **一键恢复（C1）**：`POST /api/backups/:id/restore`（body `{ confirm: true, dryRun?: boolean }`）把当前账户的快照覆盖表重建为快照状态。缺 `confirm` 返回 400 并提示破坏性；CLI 令牌需 `manage`；启用 MFA 时要求 step-up（`X-Step-Up-Token`，与下载/导出私钥同级）；接入 S10 账号 + IP 限流规则 `backup-restore`（10 次/分钟）。`dryRun: true` 与只读 `GET /api/backups/:id/preview-restore` 仅返回每表 `{ current, snapshot, toAdd, toUpdate, toDelete }` 摘要，不写库、不写审计、不要求 step-up（仅 `manage` 令牌/会话）。

## 网页入口

「安全与审计」面板新增「云端加密备份」分区：

- 展示开关状态、间隔与保留份数；未启用/未绑定 R2 时明确提示且不显示操作按钮；
- 快照列表：时间、触发方式、结果徽标、主机/密钥链计数、大小与失败原因；
- 「立即备份」手动触发（成功提示包含片段/转发规则/定时任务/告警渠道计数）；成功快照可「下载」。

## 恢复流程

### 客户端导入（不覆盖已有记录）

下载得到 `edgessh-backup-data-*.json` 数据文件后，在首页「备份与恢复」对话框直接导入：该文件无需口令，走与口令备份相同的字段白名单、密钥链引用与跳板链深度校验（`sanitizeBackupData`），随后按以下顺序重建（不覆盖已有记录，不是事务）：

1. 密钥链：逐条新建并记录 `旧 ID → 新 ID`；
2. 主机：重映射 `keychainId`（含跳板链）后新建，记录 `旧主机 ID → 新主机 ID`；快照主机条目的 `tags` 与 `hostPublicKey` 随导入保留，`locationHostId` 在客户端逐台新建主机时无法安全重映射，导入时丢弃（服务端一键恢复会保留指向本快照内主机的有效引用）；
3. 片段 / Runbook：新建并记录 `旧片段 ID → 新片段 ID`；
4. 转发规则：`hostId` 重映射到新主机后新建；
5. 定时任务：`hostIds` 重映射到新主机；Runbook 引用按名称在已恢复片段中重解析（同名多条时优先取快照中 ID 与任务引用一致的那条）；危险命令确认沿用创建时的记录，创建接口仍会重新检测并写审计，启用 MFA（TOTP 或 Passkey）时仍要求 step-up。

第 3–5 步逐项执行：单项失败（例如引用的主机已不在快照中、Runbook 未恢复成功）不会中断整体恢复，失败条目与原因在结果提示中逐项列出。**旧格式快照（没有 `snippets` / `forwardRules` / `scheduledJobs` 三段）导入行为与此前完全一致**：不发起任何额外请求，提示文案不变。快照数据文件中的 `alertChannels` 段仅用于服务端一键恢复，客户端导入（CLI/网页）不重建告警渠道（旧格式文件行为不变）。

### 服务端一键恢复（C1，破坏性替换）

`POST /api/backups/:id/restore` 直接在 Worker 内解密 R2 快照并把**当前账户**的快照覆盖表重建为快照状态，不依赖浏览器、无需先下载再导入。语义如下：

- **恢复范围（只恢复快照覆盖的表）**：`hosts`、`keychain`、`snippets`、`forward_rules`、`scheduled_jobs`、`alert_channels`。`hosts` / `keychain` / `snippets` / `alert_channels` 按快照中的原始 `id` 做增/改/删（保留快照源 ID，确保 `keychainId`、`hostId`、`hostIds`、`runbookId` 引用继续成立；旧格式快照主机缺 `id` 时生成新 ID 作为新增）；`forward_rules` 与 `scheduled_jobs` 在快照中不含稳定 ID，按「全删 + 重建」写入新 UUID，引用仍指向被保留的快照主机/片段 ID。`alert_channels` 按 id upsert：快照有而当前没有 → 新增，两边都有 → 更新，当前有而快照没有 → 删除（与 `hosts`/`keychain`/`snippets` 的既定清理语义一致）；URL/令牌按 `alert-channel:<id>:url` 与 `alert-channel:<id>:token` 上下文用恢复时的当前写密钥重新加密（令牌为 null 写 NULL），保留快照中的 `created_at`/`updated_at`，`last_test_at`/`last_result` 恢复为 NULL。
- **旧格式快照**：缺少 `snippets` / `forwardRules` / `scheduledJobs` / `alertChannels` 任一段（`undefined`）时该表**保持现状、不删除**，摘要中按 `toAdd=toUpdate=toDelete=0` 呈现；显式空数组则按空表恢复（`alertChannels: []` 会清空当前账户的告警渠道）。`hosts` 与 `keychain` 始终覆盖。
- **绝不触碰的表**：`audit_log`（审计日志绝不回滚或删除）、`workspace_state`、`workspace_security`（MFA/Passkey/恢复码等安全设置）、`cli_tokens`、`cli_auth_codes`、`sessions` 相关表、`recordings` / `recording_chunks`、`batch_jobs`、`backup_jobs`、`folder_exports`、`push_subscriptions`（Web Push 订阅不纳入快照）、`cron_state` / `cron_host_status`、`host_health*` 等快照外数据全部保留。当前管理员登录态、CLI 令牌与 MFA 设置保持有效，恢复后按快照内容生效的只有上述六张表。
- **缓存与派生数据（C5 完整性）**：恢复后清除当前账户的 `account_metadata_index`（主机/密钥链加密元数据索引）；同时清空 `hosts` 与 `keychain` 在迁移 0010 遗留的明文元数据列（`name`/`group_name`/`host`/`port`/`username`/`auth_method`/`keychain_id`/`keychain_refs`/`has_certificate`/`location_checked_at`/`metadata_json` 及密钥链对应列），确保索引重建解密恢复后的载荷，不继续展示恢复前残留的名称/地址/密钥引用；整体清空当前账户的 `host_certificates` 证书到期观测（证书轮换后由后续连接/巡检重新观测）；对被删除的主机清理 `cron_host_status` 与 `host_health_state` 当前状态缓存；`snippet_libraries` 标记在恢复片段时确保存在，避免下次列表补回默认片段造成重复。密钥链公钥/指纹由恢复时的私钥重新派生（带口令密钥沿用保存路径的 DO 校验）。主机恢复时 `tags` 与 `hostPublicKey` 随快照还原，`location` 重置为 `null`，`locationHost`/`locationCheckedAt`/`system` 等派生观测不随快照回滚；`locationHostId` 仅保留指向本快照内其他主机且非自身的引用（悬挂/自引用丢弃），DO 会话放置按恢复后的 `sessionPlacement`/GeoIP 重新推导，不会出现悬挂引用。
- **加密与密钥轮换**：快照以 `v2.<kid>` 信封按 `ENCRYPTION_KEYS` 解密（只要旧 `kid` 仍在列表中即可读旧快照），写回 D1 时用当前活跃写密钥重新加密全部凭据载荷；恢复后可移除旧密钥而新数据仍可读。损坏/篡改/截断/密钥不匹配/未来版本（外层或内层 `version` 过新）/跨账户/不存在/非法条目/超过大小上限（信封 48 MiB、明文 32 MiB、各表行数上限）均在写入前明确拒绝；**预检失败不写 D1、不写审计**。
- **原子性与批次**：所有校验与重新加密在写入前完成；写入按外键依赖顺序分表调用 D1 `batch()`（`keychain → hosts → snippets → forward_rules → scheduled_jobs → alert_channels`，告警渠道无外键依赖放在最后避免与其它表互相影响），每表批内原子。跨表失败时已提交的前置表保留、不会自动跨表回滚（与现有恢复语义一致），并记录失败审计；调用方应先用 `dryRun` 核对再执行。
- **定时任务 `once` 调度**：恢复时重新计算下一次触发时间；`once` 任务的 `runAt` 已过执行时刻时以禁用（`enabled=0`、`next_run_at=NULL`）恢复，不会因恢复而立即触发；`interval`/`cron` 按当前时间重新排程。
- **dryRun / preview**：`POST /api/backups/:id/restore` 带 `{ confirm: true, dryRun: true }`，或只读 `GET /api/backups/:id/preview-restore`，返回每张覆盖表的 `{ current, snapshot, toAdd, toUpdate, toDelete }`，不写任何 D1 表、不写审计、不改索引。`dryRun` 仍要求 `confirm: true` 与（启用 MFA 时的）step-up；`GET preview-restore` 仅要求 `manage`。
- **权限、step-up 与限流**：恢复路由（含 `dryRun`）要求 `manage` 级权限（CLI 令牌需 `manage`，浏览器会话同现有备份管理边界）；启用 MFA（TOTP/Passkey）时要求 `X-Step-Up-Token`，令牌单次使用；命中 S10 `backup-restore`（账号 + IP 维度，10 次/分钟）限流返回 429。S20 的 `host-status-batch`（`POST /api/hosts/status`，60 次/分钟）使用独立规则名与计数键，两条规则共存互不覆盖。缺 `confirm: true` 返回 400（`backup_restore_confirmation_required`）并明确提示破坏性。
- **审计（C1 + C5 详情）**：执行成功与**写入阶段失败**都会写 `backup.restore` 审计（目标类型 `backup`、目标 ID 为快照 ID、来源按现有 `web`/`access`/`cli:<名称>` 归类），经 S6 审计哈希链追加，不修改/删除任何既有审计行；预检类失败（参数/权限/decrypt/校验）不写 D1 也不写审计。C5 起迁移 `0031_audit_details.sql` 为 `audit_log` 增加可空 `details` 列：`backup.restore` 的 `details` 为 JSON `{ ok, snapshotId, tables, error? }`（含快照 ID 与各表 `{ current, snapshot, toAdd, toUpdate, toDelete }` 计数；失败时 `ok=false` 并附错误摘要，≤2048 字符）。详情仅在非空时追加到哈希链规范序列末尾参与 HMAC，旧记录与旧归档行保持原 9 字段规范可校验，篡改/删除详情会触发 `hash_mismatch`；`GET /api/audit` 与 JSON 导出在存在时返回 `details`（CSV 列保持不变）。各表变更计数同时随恢复响应 `tables` 返回（dryRun 与执行结果同结构）。

## 接口

- `GET /api/backups`：开关/配置摘要 + 最近快照列表（CLI 令牌需 `read`）；
- `POST /api/backups`：手动触发（CLI 令牌需 `manage`；能力关闭或未绑定桶时 409，不写 D1）；
- `POST /api/backups/:id/download`：解密并返回快照数据文件（CLI 令牌需 `manage`；启用 MFA 时与导出私钥一样要求二次验证）；
- `POST /api/backups/:id/restore`：一键恢复，body `{ confirm: true, dryRun?: boolean }`（CLI 令牌需 `manage`；缺 `confirm` 400；启用 MFA 时要求 step-up；账号+IP 限流 `backup-restore` 10 次/分钟）；
- `GET /api/backups/:id/preview-restore`：等价 `dryRun` 的只读恢复摘要（CLI 令牌需 `manage`；不写库；不要求 step-up）。

`backup.create` / `backup.download` / `backup.restore` 已加入审计动作白名单；定时快照不写审计（`backup_jobs` 本身即记录），手动触发、下载与恢复写审计。

## 安全模型与威胁边界（重要）

服务端自动备份**没有用户口令可用**：快照只能用 `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` 派生的密钥加密，与 D1 行级密文同属一个密钥体系。因此：

- **能防**：D1 被删库、损坏、误迁移或误清空时，可以从 R2 快照恢复数据；
- **不能防**：`ENCRYPTION_KEY` 泄露——能读到该 Secret 的人同样能解开全部 R2 快照。快照的安全性等于 D1 本身，不是端到端加密；
- 快照经 HTTPS 下载到管理员浏览器时已解密，与「主机凭据读取」「私钥导出」处于同一信任边界（管理员本就可读取全部凭据）。Q1 起快照还包含 Runbook 定义、命令与转发/定时配置：这些是运维信息而非凭据，但同样只应交给管理员本人；D7 起告警渠道的 URL 与令牌也以明文进入快照载荷（整体受 v2 信封加密，与 keychain 私钥同等保护），下载文件等同可出站发送的凭据，应同样妥善保管；
- 导入恢复本身就是完全信任文件内容的操作（文件可写入主机凭据、密钥与定时执行的命令）：危险命令确认标记随任务一并恢复，因此只应导入自己生成或确认过来源的快照文件；
- 服务端一键恢复同样是高权限破坏性操作：只接受本账户的 R2 快照（信封 `accountId` 与 `sessions`、AAD 均绑定当前账户），需 `manage` 权限与启用 MFA 时的 step-up，并受账号+IP 限流约束；恢复只覆盖六张快照表、绝不回滚审计日志或登录/令牌/安全设置，成功与写入失败都追加 `backup.restore` 哈希链审计。能修改 R2 `backups/` 对象的人无法伪造通过 AES-256-GCM 认证的密文，但可删除对象（导致恢复返回 404/409）；持有 `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` 者可解密快照并执行恢复，故部署密钥仍需妥善保护；
- 需要更强保证时，请继续使用 CLI/网页的口令加密导出（密钥不出浏览器），把两者视为互补而非替代。

## 开关与配额

- `CRON_BACKUP_ENABLED`：默认 `false`。未启用或未绑定 BACKUPS 桶时，定时与手动备份全部拒绝，**不写 D1、不发任何存储/网络请求**；恢复入口只需要已绑定的 BACKUPS 桶与既有快照（读取失败时返回 404/409，不写 D1）；
- `CRON_BACKUP_INTERVAL_MINUTES`：默认 1440；
- `CRON_BACKUP_RETENTION`：默认 7；
- 备份任务独立于 `CRON_ENABLED`：只开备份时告警巡检（offline/cert/anomaly/cleanup）保持跳过，不为其启用探测/通知链路。
- 恢复上限沿用快照上限（主机 ≤200、密钥链 ≤100、片段/Runbook ≤200、转发规则 ≤200、定时任务 ≤200、告警渠道 ≤20；明文 ≤32 MiB、R2 信封 ≤48 MiB），单次恢复按表分批写入、每表批内原子（最多约 200 条语句/表）；限流 `backup-restore` 10 次/分钟（账号 + IP，独立于 `host-status-batch`）。
- 迁移：`migrations/0031_audit_details.sql` 为 `audit_log` 增加 `details TEXT`（C5）；`0022_backup_jobs.sql` 为备份元数据表（Q1 与 C1 只读现有表，无其他新增迁移）。

## 实现位置

- 快照与恢复核心：`src/backups/snapshot.ts`（收集/加密/解密/保留清理/列表/读取；C1 恢复校验 `validateRestoreData`、计划 `buildRestorePlan`、执行 `applyRestorePlan`、入口 `restoreBackupSnapshot`）
- 路由：`src/backups/route.ts`（`GET/POST /api/backups`、`download`、`restore`、`preview-restore`，注册于 `src/worker.ts`）
- 限流：`src/rate-limit.ts`（`backup-restore` 规则与恢复路径映射，复用 S10 账号+IP 维度）
- 审计：`src/shared/audit-actions.ts` / `frontend/src/features/security/audit-format.ts`（`backup.restore` 动作与标签）
- 定时任务：`src/observability/cron.ts`（`backup` 任务，复用每轮 cron_state 配额模式）
- 定时任务密文上下文：`src/schedule/scheduled-context.ts`（快照只读路径与调度 DO 共用同一 AAD 标识）
- 迁移：`migrations/0022_backup_jobs.sql`（Q1 与 C1 只读现有表）；`migrations/0031_audit_details.sql`（C5 审计详情列）
- 部署：`wrangler.toml`（BACKUPS R2 绑定）、`scripts/cloudflare-r2.ts` / `scripts/deploy.ts`（确保桶存在）
- 前端：`frontend/src/features/security/`（备份分区）、`frontend/src/shared/cloud-api.ts`、`frontend/src/features/hosts/backup/`（数据文件导入、自动化资产重建）
- 测试：`tests/backup-crypto.test.ts`、`tests/backup-restore.test.ts`、`tests/backup-alert-channels.test.ts`（D7 告警渠道快照/校验/恢复/轮换）、`tests/audit-chain.test.ts`（含 details 哈希链校验）、`tests/cron.test.ts`
