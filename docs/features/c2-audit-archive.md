# 审计日志自动归档与跨归档哈希链（C2，已停用）

::: warning 功能已停用
审计日志 R2 自动归档依赖 R2 `BACKUPS`/`RECORDINGS` 桶保存加密归档对象。本次部署去 R2 后该能力已整体停用，部署不需要 R2 权限或任何 R2 桶。
:::

## 当前行为

- **定时任务**：`runAuditArchiveTask()` 与单账户归档入口直接返回 `skipped: "r2_disabled"`，不读取或写入 D1、不访问 R2，也不会删除任何 `audit_log` 行；`pruneAuditArchives()` 恒返回 0。
- **D1 保留窗口**：恢复既有 `AUDIT_LIMIT` 裁剪语义——每账号默认保留最近 200 条（可配 50–1000，数据库硬上限 1000），列出/导出审计时同步保留窗口并按窗口裁剪；`CRON_AUDIT_MAX_AGE_DAYS`（默认 90 天）清理任务继续删除超龄审计行。审计写入路径始终为单条/批量 `INSERT`，不附加应用层 `DELETE`。
- **哈希链校验**：`verifyAuditChain()` 与 `GET /api/audit/verify` 只校验 D1 现存带链记录（序号连续性、`prev_hash` 衔接、逐条 HMAC、链头与 `AUDIT_CHAIN` DO 锚点交叉校验），保留 legacy 行 `legacy_rows:<n>` 报告与 `trimmed` 语义；不再读取历史归档清单，也不会因 R2 不可用把链误报为篡改。
- **归档接口**：
  - `GET /api/audit/archives` 固定返回 `{ enabled: false, archives: [] }`；
  - `GET /api/audit/archives/:id/download` 返回 **410**，错误码 `audit_archive_disabled`，明确说明归档功能已停用、历史归档对象不可访问。
- **旧配置**：`AUDIT_ARCHIVE_BATCH_SIZE`、`AUDIT_ARCHIVE_RETENTION_DAYS`、`AUDIT_ARCHIVE_RETENTION_COUNT` 不再生效，可从部署配置中移除；`audit_archives` 清单表与归档格式加解密辅助函数保留用于兼容历史数据与离线校验测试，但运行期不再写入对象或清理对象。

## 相关文档

- 审计日志、哈希链与导出：见[支持范围与限制](/reference/limits)与[安全模型](/reference/security)。
- 需要长期留存审计数据时，可使用 `GET /api/audit/export?format=json|csv` 或 `edgessh audit export` 定期导出到自管存储（由部署者自行负责加密与保留）。
