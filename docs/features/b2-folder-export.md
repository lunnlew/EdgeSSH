# 大目录异步打包导出（B2）

同步目录下载（`/api/sftp-download` 的 `kind=folder`）继续保留 64 MiB 合计上限与原有行为；超过该上限或耗时较长的目录可通过「后台打包」转为异步任务：Worker 创建 D1 任务并派发到 `SSHSessionDO` 的后台执行器，经 SFTP 递归扫描目录、流式生成不压缩（store 模式）ZIP，在写入 R2 `BACKUPS` 桶的 `exports/` 前缀前按固定分块进行 AES-256-GCM 流式加密（S3），网页可查询进度、取消、重试并下载就绪 ZIP（下载时流式解密，支持 Range 断点续传）。

## 行为

- **任务状态**：`pending`（已创建、等待执行）→ `running`（扫描并写入 R2）→ `ready`（可下载）/ `failed`（失败并保留错误原因）；`pending`/`running` 可被取消为 `cancelled`；`ready` 到期后转为 `expired`。失败、已取消、已过期任务可重试，重置为 `pending` 并重新派发。
- **存储位置**：任务元数据在 D1 `folder_exports`（迁移 `0027_folder_exports.sql`，加密列由迁移 `0029_folder_export_encryption.sql` 增加）；ZIP 对象键为 `exports/<accountId>/<taskId>.zip`，位于现有 `BACKUPS` R2 桶，与 `backups/` 快照前缀及 `RECORDINGS` 桶互不干扰；未绑定 `BACKUPS` 时创建/下载/重试返回 409 `folder_export_not_configured`，不会创建任务。新任务的对象内容为加密信封（`Content-Type: application/octet-stream`），`folder_exports.encryption` 记录格式（新导出为 `v1`，迁移前旧行默认 `none`）。
- **流式分块加密（S3）**：
  - 每个导出任务生成随机 32 字节文件密钥；用现有 `encryptBytes`（`v2.<kid>.<iv>.<ciphertext>` 信封，支持 `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` 多密钥与轮换）包装，AAD 绑定账户与用途 `folder-export:key:v1:<taskId>`，包装后的密文存入 D1 `folder_exports.encryption_key`。R2 对象、任务 API、审计与错误信息均不包含文件密钥或包装密钥；缺少加密密钥配置或包装失败时任务失败，不降级为明文上传。
  - 对象头部固定 64 字节：魔数 `EDGEXPRT`（8 B）+ 格式版本 `1`（1 B）+ 算法 `1`（AES-256-GCM，1 B）+ 保留位 + 分块明文大小（uint32，固定 **1 MiB**）+ 明文总长（uint64）+ 4 字节随机 salt；其后按块存放密文，每块 = 明文块 + 16 字节 GCM tag，除最后一块外每块明文长度固定为 1 MiB。
  - 每块独立 AES-256-GCM，nonce = `salt`（4 B）|| 块序号（uint64 大端）；AAD 为 JSON 数组 `["edgessh:folder-export:v1", accountId, taskId, chunkSize, plaintextSize, chunkIndex]`，绑定格式版本、账户、导出任务、头部参数与块序号，防止跨任务/跨块重放和头部参数篡改。
  - 密文总长度可精确计算：`64 + 明文长度 + ceil(明文长度 / 1 MiB) * 16`；运行时支持时以该长度包装 `FixedLengthStream` 上传，内存中只保留一个分块缓冲（约 1 MiB），不整包缓存。
- **大小语义与兼容**：`size_bytes` 继续记录明文 ZIP 大小（进度、配额、下载 `Content-Length` 与 `Content-Range` 均按明文 ZIP 字节计算），`encrypted_size_bytes` 记录 R2 密文对象总长（比明文多 64 B 头部与每块 16 B tag，约占 0.002%）；`processed_bytes` 仍按明文字节计。迁移前创建的旧导出行为 `encryption = 'none'`，下载按旧路径直接读取明文 ZIP（含 Range），过期清理逻辑不变；新导出一律写入 `encryption = 'v1'`。
- **下载解密与 Range**：
  - 加密对象下载先读取并校验 64 字节头部、R2 对象总长（`head` 可用时）与 D1 `encrypted_size_bytes`/`size_bytes` 一致性，再解开 D1 中包装的文件密钥；头部/元数据损坏或对象截断在响应前返回 500 `folder_export_corrupted`，密钥不匹配返回 500 `folder_export_decrypt_failed`。
  - 固定 1 MiB 块大小使明文偏移可直接映射到密文块（块 `i` 密文偏移 = `64 + i * (1 MiB + 16)`）：下载时按请求明文 Range 计算覆盖块范围，只从 R2 读取这些块的密文，逐块校验并解密，首尾块按请求切片返回 200/206 与原有 `Content-Range`/`Content-Length`/`ETag`/`Accept-Ranges` 语义。
  - 完整性：每块读取时校验 GCM tag、AAD、块序号与块长度；任意块被篡改或密文被截断时下载流以明确错误中止（如 `导出数据块 #N 校验失败：数据可能被篡改或已损坏。`），不会静默输出损坏数据。未覆盖篡改块的小范围 Range 请求不受其他块损坏影响。
- **流式与内存有界**：扫描阶段只保留目录树元数据（相对路径、大小、mtime），文件正文按 64 KiB 分块边读边写入 `ReadableStream`，经分块加密后通过 `FixedLengthStream`（运行时支持时）交给 R2 `put`，不在内存聚合整个 ZIP；ZIP 采用 store 模式与数据描述符，CRC32 与中央目录在流结束时写出，单文件与总大小受任务上限约束（ZIP 硬上限 4 GiB - 1 MiB）。
- **上限**：默认单任务最大 1 GiB、最多 10,000 个文件/目录项、深度 64 层，跳过符号链接与特殊文件；环境变量可调：
  - `FOLDER_EXPORT_MAX_BYTES`：单任务 ZIP 合计上限，默认 `1073741824`（1 GiB），硬上限 `4293918720`（4 GiB - 1 MiB）；
  - `FOLDER_EXPORT_MAX_FILES`：单任务条目上限（文件与目录合计），默认 `10000`，硬上限 `50000`；
  - `FOLDER_EXPORT_QUOTA_BYTES`：每账户配额，默认 `2147483648`（2 GiB），硬上限 `10737418240`（10 GiB），`0` 表示禁用；进行中的任务按预留 `max_bytes` 计入，已就绪任务按实际 `size_bytes` 计入；
  - `FOLDER_EXPORT_CONCURRENCY`：每账户同时进行中（`pending`/`running`）任务数，默认 `1`，硬上限 `4`；
  - `FOLDER_EXPORT_RETENTION_HOURS`：就绪 ZIP 保留小时数，默认 `24`，范围 1–168。
- **超限与限流错误**：并发已满返回 429 `folder_export_concurrency_limit`；配额不足或配额为 0 返回 429 `folder_export_quota_exceeded`；目录超过任务上限时任务进入 `failed` 并保留具体原因（如 `The folder exceeds the 1 GiB export limit...`），不产生半成品对象。
- **取消与失败清理**：取消路由把状态改为 `cancelled` 并删除已写入的 R2 对象；执行器在流式写入期间定期查询任务状态，发现取消后停止读取并清理对象；任何失败（连接断开、SFTP 读取错误、上限超限、大小校验不一致、加密配置不可用、派发失败）都会删除 R2 对象并把任务标记为 `failed`（派发失败返回 502 `folder_export_dispatch_failed`，任务记录为 `failed` 可重试）。仅成功就绪时写入 `encryption`/`encryption_key`/`encrypted_size_bytes`；重试会清空这些列并删除旧密文对象。
- **过期与清理**：不新增 Cron Trigger。每个路由入口按当前账户执行有界清理（每次最多 200 条）：`ready` 过期删除 R2 对象并转为 `expired`（保留 1 天便于看到原因）；`pending`/`running` 超过 24 小时最长存活时间转为 `failed`（`导出任务超时。`）；其余终态过期后删除任务行与残留对象。
- **路由与鉴权**（注册于 `src/worker.ts`，实现于 `src/exports/folder-export.ts`）：
  - `POST /api/folder-exports`（创建）：`hostId` + `path` 两个字段；CLI 令牌需 `sftp` 动作并按主机范围校验；启用 MFA 时要求 step-up；返回 202 与任务 JSON；写 `folder_export.create` 审计。
  - `GET /api/folder-exports[?hostId=...]`：列出当前账户未过期任务（最多 100 条）；CLI 令牌需 `read` 动作并按主机范围过滤。
  - `GET /api/folder-exports/<id>`：查询状态与进度（`processedBytes`/`processedFiles`/`sizeBytes`/`fileCount` 等）；需 `read`，跨账户或非法 ID 返回 404，越权主机返回 403。也可通过 Remote MCP `folder_exports` 工具只读查询任务列表/单条元数据与进度（按令牌主机范围过滤，不返回下载内容，需要 `read` 令牌）。
  - `GET /api/folder-exports/<id>/download`：下载就绪 ZIP（解密后为明文 ZIP）；需 `sftp`，启用 MFA 时要求 step-up，写 `folder_export.download` 审计；支持 `Range`（含 `bytes=start-`、`bytes=start-end`、`bytes=-suffix`，返回 206 与 `Content-Range`，无效范围返回 416），响应带明文 `Content-Length`、`ETag`、`Accept-Ranges: bytes`、`Content-Type: application/zip`、安全 `Content-Disposition` 与 `Cache-Control: no-store`；未就绪返回 409 `folder_export_not_ready`，已过期返回 410 `folder_export_expired`，对象缺失返回 404 `folder_export_missing`，加密对象头部/总长损坏或密钥不匹配分别返回 500 `folder_export_corrupted` / `folder_export_decrypt_failed`，块级篡改或截断使下载流以明确错误中止。
  - `POST /api/folder-exports/<id>/cancel`：取消 `pending`/`running` 任务（重复取消幂等）；需 `sftp`，写 `folder_export.cancel` 审计。
  - `POST /api/folder-exports/<id>/retry`：重试 `failed`/`cancelled`/`expired` 任务；需 `sftp`、MFA step-up 与容量校验，重新派发并写 `folder_export.retry` 审计。
  - 所有 JSON 响应与下载响应均为 `Cache-Control: no-store`；跨账户、非法任务 ID 与不存在的任务返回 404。
- **审计**：`folder_export.create` / `folder_export.download` / `folder_export.cancel` / `folder_export.retry` 已加入 `src/shared/audit-actions.ts` 与前端 `audit-format.ts` 白名单；记录目标类型 `folder_export` 与任务 ID，不记录目录内容或文件列表。
- **无新增 DO 类/Cron**：Worker 复用现有 `SSH_SESSIONS` binding 创建一次性 `SSHSessionDO`，通过内部入口 `POST /folder-export` 派发；DO 校验账户归属与 `pending` 状态后，在 `state.waitUntil` 中执行 `runFolderExportTask`，立即返回 202。

## 网页入口

文件管理器工具栏新增「后台打包」按钮（`#file-export`），仅在已连接已保存主机且恰好选中一个目录时可用：

- 点击后调用 `POST /api/folder-exports` 创建任务；临时连接（未保存主机）或非单一目录选中时按钮禁用并给出提示；
- 状态栏下方显示后台导出任务列表（`.file-export-queue`），每 1.5 秒轮询进度：排队中 / 打包中（百分比、已完成文件数与字节数）/ 已就绪（大小与有效期）/ 失败原因 / 已取消 / 已过期；
- 就绪任务提供「下载」（启用 MFA 时自动弹出既有二次验证对话框并携带单次令牌重试；支持 File System Access API 流式写盘，否则回退 Blob 下载）、进行中任务提供「取消」、失败/已取消/已过期任务提供「重试」；
- 小目录仍使用原有同步「下载」按钮与 `/api/sftp-download`，行为与 64 MiB 上限不变；页脚提示「单文件 ≤ 2 GiB · 目录 ZIP ≤ 64 MiB（更大目录用「后台打包」）」。

## 实现位置

- Worker 路由/任务/配额/清理/下载解密：`src/exports/folder-export.ts`
- 流式分块加密格式与加解密流：`src/exports/folder-export-crypto.ts`
- 后台执行器：`src/backend/folder-export-runner.ts`（在 `src/backend/durable-object.ts` 的 `handleFolderExport` 中经 `state.waitUntil` 启动）
- SFTP 扫描与 ZIP 流：`src/backend/sftp-download-read.ts`（`scanFolderZip` 可覆盖上限）、`src/backend/sftp-handler.ts`（`openFolderExport`）、`src/backend/zip-stream.ts`
- DO 内部入口：`src/backend/durable-object.ts`（`/folder-export`）、`src/backend/mcp-driver.ts`（`attachSftpChannel`）
- 迁移：`migrations/0027_folder_exports.sql`、`migrations/0029_folder_export_encryption.sql`
- 审计白名单：`src/shared/audit-actions.ts`、`frontend/src/features/security/audit-format.ts`
- 前端：`frontend/src/features/files/folder-export-api.ts`、`folder-export-controller.ts`、`manager.ts`、`controls-controller.ts`、`view.ts`、`elements.ts`、`page.ts`、`page.css`
- 测试：`tests/folder-export.test.ts`、`tests/sftp-download-stream.test.ts`

## CLI 只读入口（D5）

- `edgessh folder-exports list [--host <selector>] [--json]`、`show <id> [--json]` 读取 `GET /api/folder-exports[?hostId=]` 与 `GET /api/folder-exports/<id>`（需 `read` 令牌，按主机范围过滤）；`download <id> <local> [--force]` 读取 `GET /api/folder-exports/<id>/download`（需 `sftp`，MFA 启用时通过 `EDGESSH_STEP_UP_CODE` 完成 step-up），以流式传输写入本地 `.part` 临时文件后原子落位（`-` 写 stdout），失败/未就绪（409/410）清理临时文件并保留已有目标；不提供创建/取消/重试写操作（留在网页）。

## 配额与计费提示

Cloudflare 免费套餐的 R2 存储与 D1 配额有限，且 `BACKUPS` 桶同时承载云端加密备份（C5）、`RECORDINGS` 桶承载会话录制。后台导出默认每账户并发 1 个、单包 1 GiB、账户配额 2 GiB、保留 24 小时，过期对象由路由入口有界清理；配额按明文 ZIP 大小计算，加密信封在 R2 中另增 64 B 头部与每 1 MiB 块 16 B tag（可忽略）。如需更大规模导出，请结合免费套餐 10 GB 共享额度评估 `FOLDER_EXPORT_*` 配置，避免与备份/录制争用存储或触发 Worker CPU/内存限制。
