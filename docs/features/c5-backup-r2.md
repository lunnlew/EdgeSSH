# 云端加密备份（C5，已停用）

::: warning 功能已停用
云端自动加密备份（C5）、一键恢复（C1）以及 D7 快照 `alertChannels` 段均依赖 R2 存储桶保存快照对象。本次部署去 R2 后，这些功能已整体停用，部署不需要 R2 权限或 `BACKUPS` 桶。
:::

## 当前行为

- **部署配置**：`wrangler.toml` 不再声明 `r2_buckets` 绑定；部署脚本不调用任何 R2 API，也不查找或创建桶；旧变量 `CRON_BACKUP_ENABLED`、`CRON_BACKUP_INTERVAL_MINUTES`、`CRON_BACKUP_RETENTION` 不再生效。
- **定时任务**：Cron 的 `backup` 任务始终跳过，不写 `backup_jobs`、不写 `cron_state`、不发任何存储请求。
- **API**：
  - `GET /api/backups` 返回 `{ enabled: false, configured: false, intervalMinutes, retention, backups: [] }`（只读配置摘要，不返回历史快照）；
  - `POST /api/backups`、`POST /api/backups/:id/download`、`POST /api/backups/:id/restore` 与 `GET /api/backups/:id/preview-restore` 均在任何 D1/存储访问前返回 **409**，错误码 `backup_disabled`，并明确提示功能已停用。
- **网页界面**：「安全 / 审计」面板不再展示云端加密备份分区、立即备份按钮或快照下载入口，避免死按钮或无效报错。
- **快照恢复与告警渠道**：`POST /api/backups/:id/restore` 不再可用；D7 曾把告警渠道与事件路由放入云端快照 `alertChannels` 段，该路径随云端备份一并停用（告警渠道自身的增删改查、事件路由与发送能力不受影响）。
- **保留的辅助能力**：`src/backups/snapshot.ts` 中不依赖 R2 的快照格式解析、校验与恢复计划构建函数保留供离线校验/兼容性测试使用，不会读取或写入任何存储，也不暴露为运行期入口。

## 不依赖 R2 的备份方式

如需备份主机库、密钥链与自动化资产，请使用以下既有本地加解密流程（密钥不离开浏览器或本机）：

- **网页「备份 / 恢复」**：在浏览器内使用备份口令加密导出或导入恢复 `edgessh-backup` / `edgessh-backup-data` 文件；支持主机、密钥链、片段/Runbook、转发规则与定时任务。
- **CLI `edgessh export` / `edgessh import`**：使用本地口令文件或环境变量加密导出/校验/恢复，支持 `--dry-run`。

两种方式均使用 scrypt + AES-256-GCM，不依赖部署密钥或任何 R2 存储；请将备份文件与口令分开妥善保管。
