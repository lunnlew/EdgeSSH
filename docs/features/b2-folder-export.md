# 大目录异步打包导出（B2，已停用）

::: warning 功能已停用
大目录后台打包导出依赖 R2 `BACKUPS` 桶保存加密 ZIP 对象。本次部署去 R2 后该能力已整体停用，不再需要 R2 权限或 `BACKUPS` 桶。
:::

## 当前行为

- **网页入口**：文件管理器已移除「后台打包」按钮与后台导出任务队列，页面不出现死按钮；页脚仅保留同步目录下载的 64 MiB 上限说明。
- **API**：
  - `POST /api/folder-exports`（创建）、`POST /api/folder-exports/:id/retry`（重试）与 `GET /api/folder-exports/:id/download`（下载）在鉴权后立即返回 **409**，错误码 `folder_export_disabled`，不访问 D1 或 R2；
  - 只读列表与单条状态查询保留用于历史任务元数据与 MCP 只读工具，按原有 `read` 权限、主机范围与账户隔离规则过滤；
  - 后台执行器 `runFolderExportTask` 不再建立 SSH/SFTP 连接或写入对象，仅将既有 `pending`/`running` 任务标记为 `failed`（错误信息注明功能已停用）；
  - 过期清理只更新/删除 D1 `folder_exports` 行，不访问任何 R2 对象。
- **保留的同步能力**：文件管理器与 CLI 的同步目录下载（`/api/sftp-download?kind=folder` 与 `edgessh get -r`）保持原行为，目录 ZIP 下载合计上限 64 MiB，超过上限时请改用 `tar` 等工具通过 CLI 流式传输或分段下载。
- **旧环境变量**：`FOLDER_EXPORT_*` 变量不再影响运行期行为，可从部署配置中移除。

## 历史实现

停用前的实现曾将不压缩 ZIP 经 SFTP 流式写出，在写入 R2 前做 1 MiB 分块 AES-256-GCM 加密，并在 `folder_exports` 记录元数据与加密密钥包装。相关 `folder-export-crypto.ts` 辅助函数与 D1 表结构保留用于兼容历史行，但不再有可达的导出/下载入口。
