# 审计日志自动归档与跨归档哈希链（C2 完整性）

## 背景

此前审计日志（D1 `audit_log`）只保留每账号最近 `AUDIT_LIMIT` 条（默认 200，范围 50–1000，数据库硬上限 1000），超出部分被 `audit_log_trim` 触发器或读取时的保留窗口同步直接裁剪，历史审计不可追溯；S6 建立的每账户 HMAC-SHA256 哈希链校验也只覆盖 D1 现存行。本能力在绑定 R2 桶时把超出保留窗口的审计行自动加密归档，并让校验跨 D1 与归档衔接，任何归档失败都不会删除 D1 行。

## 行为

- **归档存储**：迁移 `0030_audit_archives.sql` 新增 `audit_archives` 清单表（`id`/`account_id`/`object_key`/`bucket`/`format_version`/`from_seq`/`to_seq`/`prev_hash`/`first_hash`/`last_hash`/`row_count`/`size_bytes`/`kid`/`created_at`/`pruned_at`）。归档对象写入现有 R2 桶：优先 `BACKUPS`，未绑定时回退 `RECORDINGS`，对象键 `audit/<accountId>/<archiveId>.json`，每账户独立前缀与清单；两者都未绑定时优雅降级为不归档并记录 `audit.archive_skipped` 结构化日志，不影响审计写入主路径，也不删除 D1 行。
- **加密与密钥**：归档对象为 JSON wrapper `{ format:"edgessh-audit-archive", version:1, accountId, archiveId, createdAt, kid, payload }`；`payload` 使用现有 `v2` 信封（AES-256-GCM，`ENCRYPTION_KEY`/`ENCRYPTION_KEYS`，AAD `edgessh:v2:<kid>:<accountId>:audit:archive:v1:<archiveId>`），支持密钥轮换：旧归档按密文头 `kid` 与 `ENCRYPTION_KEYS` 保留的旧密钥解密/校验。`payload` 解密后为 JSONL，每行保留原 `id`/`accountId`/`action`/`targetType`/`targetId`/`createdAt`/`source`/`seq`/`prevHash`/`hash`/`keyId`，不破坏链字段；R2 对象中不出现明文审计动作或目标内容。
- **触发与原子性**：每小时 Cron（`runCron()`，启用巡检或绑定 R2 桶时运行；不改变既有 cron 任务列表/状态键）对 D1 行数超过保留窗口的账户执行归档，单批行数由 `AUDIT_ARCHIVE_BATCH_SIZE` 控制（默认 300，1–500）。每批顺序为：按 `created_at ASC, rowid ASC` 读取最旧超出批次 → 校验批次内 `seq`/`prev_hash` 连续（批次损坏则中止且不删行）→ 加密 → `R2.put` → `INSERT audit_archives` 清单 → 按 id 删除 D1 已归档行（含同批 legacy 行）。R2 put 失败不写清单、不删 D1 行；清单写失败会回滚删除已上传对象、不删 D1 行；清单成功但 D1 删除失败时下一轮先按清单范围清理残留 D1 行再继续。**任何一步失败都不删除 D1 行，下轮重试**。`AUDIT_LIMIT=1000`（等于硬上限）时保留目标下移一批余量（先归档再删除），避免硬上限触发器直接丢弃未归档行。
- **与写入触发器/裁剪的交互**：迁移 `0030` 将 `audit_log_trim` 触发器改为仅在硬上限 1000 兜底；绑定可用 R2 桶时，`syncAuditRetention()`（列出/导出审计）与清理任务不再提前删除未归档的 `audit_log` 行，保留窗口内的读取仍由 `queryAudit` 的 `LIMIT retentionLimit` 控制；未绑定 R2 时保持原有 `AUDIT_LIMIT` 裁剪语义（无 R2 绑定时安全管理仍按原样有界）。写入路径仍只有单条 `INSERT` 或批量 `INSERT`，不附加应用层 `DELETE`。
- **保留期**：D1 保留最近 `AUDIT_LIMIT`（或 `AUDIT_LIMIT=1000` 时 `N-batch` 余量）行；R2 归档按 `AUDIT_ARCHIVE_RETENTION_DAYS`（默认 365，1–3650）与 `AUDIT_ARCHIVE_RETENTION_COUNT`（默认 1000，1–10000）清理。清理顺序为先 `bucket.delete(object_key)` 删除对象，成功后再 `UPDATE audit_archives SET pruned_at = ?` 仅标记清单（不删除清单，保留锚点供连续性报告）；每轮每账户最多清理 50 份，失败下轮重试。
- **跨归档哈希链校验**：`verifyAuditChain()` 校验 D1 现存行后，按 `from_seq` 升序读取 `audit_archives` 清单，逐份从 R2 拉取、解密并核对行数、`from_seq`/`to_seq`、`prev_hash`（首行前驱哈希）/`first_hash`/`last_hash` 锚点、逐条 HMAC（按 `key_id` 选择密钥），再核对归档之间（后份 `prev_hash` 必须等于前份 `last_hash`，且 `from_seq = 前份 to_seq + 1`）以及归档↔D1（D1 最早行 `prev_hash` 必须等于最后一份归档 `last_hash`）的衔接。返回结果在既有字段外新增 `archived`（清单记录归档行总数，含已清理对象）、`archivedVerified`（实际拉取解密并逐条校验通过的行数）、`archiveCount`、`archivePruned`、`archiveStartSeq`、`archiveEndSeq`、`archiveComplete`（无归档错误、无已清理对象且最早已知序号覆盖到 1）、`archives`（每份 `{ id, bucket, fromSeq, toSeq, rowCount, bytes, kid, createdAt, pruned, verified, reason }`）与 `archiveErrors`（`archive_missing`/`archive_unavailable`/`archive_tampered`/`archive_chain_broken`）。归档对象被删除/缺失、密钥不匹配、密文被篡改、跨归档或归档与 D1 断链都会使 `valid=false`、`needsAttention=true`，`reason` 追加 `archive_missing:<n>` 等并以 CLI 退出码 4 报告；按保留期清理的归档计为 `archivePruned`、`archives[].reason="pruned"` 且 `archiveComplete=false`（不当成篡改）。S6 的 legacy 行检测/报告语义保持不变（`legacy_rows:<n>`）。
- **清单与下载接口**：`GET /api/audit/archives` 返回 `{ enabled, archives }`（按账户隔离，不含对象键与密文）；`GET /api/audit/archives/:id/download` 解密下载 JSONL（`application/x-ndjson; charset=utf-8`、`Cache-Control: no-store`、附件文件名 `edgessh-audit-archive-<id>.jsonl`，下载明文上限 16 MiB），成功写 `audit.archive.download` 审计（`target_type='audit_archive'`、目标 ID 与来源）。两个接口沿用既有审计路由鉴权：浏览器会话或 `manage` CLI 令牌（`read` 令牌 403、匿名 401）；跨账户查询/下载返回 404；已按保留期清理的归档下载返回 410。

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AUDIT_LIMIT` | `200` | D1 保留窗口（50–1000）；超出部分归档。`1000` 时保留目标下移一批余量以保留归档转圜空间 |
| `AUDIT_ARCHIVE_BATCH_SIZE` | `300` | 单批归档行数（1–500） |
| `AUDIT_ARCHIVE_RETENTION_DAYS` | `365` | R2 归档按天数保留（1–3650） |
| `AUDIT_ARCHIVE_RETENTION_COUNT` | `1000` | R2 归档按份数保留（1–10000） |

## 实现位置

- 归档核心：`src/accounts/audit-archive.ts`（桶选择/配置/加密解密/归档循环/保留清理/清单读取）
- 链校验：`src/accounts/audit-chain.ts`（`verifyAuditChain()` 跨归档校验）
- 接口：`src/accounts/audit.ts`（`/api/audit/archives`、`/api/audit/archives/:id/download`）与 `src/worker.ts`
- 定时任务：`src/observability/cron.ts`（`runCron()` 内调用 `runAuditArchiveTask()`，`summary.auditArchive`；归档绑定 R2 时跳过清理任务对 `audit_log` 的删除）
- 迁移：`migrations/0030_audit_archives.sql`
- CLI：`cli/bin.mjs`（`audit verify` 输出归档错误原因并以 4 退出）
- 测试：`tests/audit-archive.test.ts`（归档触发/原子性/加密轮换/隔离/权限/跨归档校验/篡改缺失断链/legacy/cron 集成/无 R2 降级）与既有 `tests/audit-chain.test.ts`、`tests/audit.test.ts`
