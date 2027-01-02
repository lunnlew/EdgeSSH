# SFTP 增强：属主、mtime 保留与 ZIP 解压（C9）

本页说明 EdgeSSH 在既有 SFTP v3 文件管理之上的增强能力：修改属主/属组、保留源文件 mtime、远端 ZIP 解压，以及相关的限制、安全防护与协议实现。

## 修改属主 / 属组（chown）

- **协议实现**：EdgeSSH 的 SFTP 客户端为自研 v3 实现（`src/ssh/sftp.ts`），不依赖 `ssh2`。`chown` 直接通过 SFTP v3 `SSH_FXP_SETSTAT` 的 `UID_GID`（`0x00000002`）属性提交，`uid` 与 `gid` 同时编码；未提供的一方由服务端先用 `LSTAT` 读取当前值补齐。不调用非标准的扩展请求。
- **参数**：`sftp_chown` 控制消息接受 `path` 与可选的数字 `uid`/`gid`（至少一个；均为 0–4294967295 的整数），不解析 `/etc/passwd` 或用户名/组名；网页对话框显示当前用户/组名称与数字 ID，仅接受数字输入，GID 留空表示沿用当前组。
- **权限与错误**：chown 通常需要 root 或 `CAP_CHOWN`。远端返回权限不足（SFTP status 3 或 `FAILURE` 且描述含 permission/denied/not permitted）、服务器不支持（status 8 或 `FAILURE` 且描述含 unsupported/not supported/not implemented）、路径不存在（status 2）时分别映射为受控错误码 `chown_permission_denied`、`chown_unsupported`、`chown_not_found`，并在 `sftp_error` 中同时保留原始 SFTP 状态码；绝不静默成功。参数非法映射为 `chown_invalid_id`，路径为符号链接或祖先含符号链接时分别以 `chown_symlink_refused` 或受控路径错误拒绝，避免沿链接修改目标所有权。
- **权限模型与审计**：网页使用已登录会话的 SFTP 辅助通道；CLI 令牌需要 `sftp` 动作（`/api/sftp` 入口的既有门控）。成功后写入 `sftp.chown` 审计事件（`target_type=sftp`，`target_id` 为 `主机|u=<uid>|g=<gid>|p=<路径>` 并截断到 128 字符，不含凭据或文件内容），经 Durable Object 的 `waitUntil` 完成写入，写入失败不影响主操作。
- **CLI**：`edgessh chown <host> <path> <uid> [gid]`；需要 `sftp` 动作。仅支持数字 ID。

## 保留 mtime

默认保留源文件 mtime，且为**尽力而为**：远端 `SETSTAT` 不支持、权限不足或本地文件系统拒绝设置时间时，主流程仍按成功完成，只记录不含路径的受控结构化日志事件 `sftp.mtime_preserve_failed`。

- **上传（网页上传 / 目录上传 / CLI `put` / 分片续传）**：浏览器发送 `File.lastModified`（转 Unix 秒），CLI 发送本地源文件 `mtimeMs`（Unix 秒），协议字段为 `sftp_upload_start.sourceMtime`。服务端在临时文件原子落位后调用 `SETSTAT` 的 `ACMODTIME`（`0x00000008`）把访问时间与修改时间都设为源 mtime；随后 `stat` 回报新的远端 mtime 给前端列表与编辑器基线。`sourceMtime` 与用于并发冲突校验的 `expectedMtime` 相互独立。
- **下载（CLI `get` / 网页下载）**：服务端在 `sftp_download_start` 中返回远端 mtime，并在 `/api/sftp-download` 单文件响应中附带 `Last-Modified` 头。CLI `get` 在本地文件落位后调用 `utimes` 设置源 mtime；`--no-preserve-mtime`（或 `--preserve-mtime` 显式确认默认行为）控制开关。浏览器原生保存流程不允许网页脚本修改落盘文件的 mtime，因此网页端只能提供 `Last-Modified` 元数据，是否保留取决于浏览器/下载管理器。
- **解压与打包**：远端 ZIP 解压对每个文件与目录条目按条目时间调用 `SETSTAT`（目录在文件完成后由深到浅设置，失败不阻断）。目录打包下载（同步 64 MiB 与后台导出）在 ZIP 条目中写入源文件 mtime（DOS 时间精度 2 秒、无时区，服务端按 UTC 解释）。
- **重命名**：`sftp_rename` 由远端文件系统本身保留 mtime，无需额外操作。

## 远端 ZIP 解压

网页文件管理器选中单个 `.zip` 文件后点击「解压」，输入目标目录（默认当前目录，可填子目录名或绝对路径），服务端经现有 SFTP 辅助通道流式读取远端压缩包并写入目标目录。

- **解析器**：不新增依赖，复用 `src/backend/zip-stream.ts` 的 CRC32 与流式 ZIP 生成器；解压侧位于 `src/backend/zip-extract.ts`（中央目录/局部头解析与条目名校验）与 `src/backend/sftp-extract.ts`（远端读写编排）。仅支持标准 ZIP（非 ZIP64、非多卷）、`store`（方法 0）与 `deflate`（方法 8，使用运行时 `DecompressionStream('deflate-raw')` 流式解压）；使用中央目录大小，兼容带数据描述符（bit 3）的压缩包。拒绝加密条目、未知压缩方式、ZIP64 扩展字段、重名条目与目录条目携带数据。
- **流式写入与清理**：先只读取中央目录（上限 2 MiB 内存），再逐条目读取局部头与压缩数据块，每个文件先写入目标目录内的隐藏临时文件（`.cf-webssh-extract-*`），核对条目声明大小与 CRC32 后以 SFTP v3 `RENAME` 原子落位；已存在的远端文件/目录或符号链接在写入前预检并拒绝覆盖。任一条目失败（CRC、大小、IO、写入权限）时删除本次写入的临时文件、已落位文件与新建目录，并返回明确错误；已存在的远端内容不被删除。
- **安全防护**：条目名拒绝绝对路径、`C:` 盘符、`..`/`.`/空段、反斜杠、控制字符与超长名称，并限制目录深度；拒绝符号链接条目；逐级确认父目录为真实目录（拒绝符号链接祖先）并拒绝目标目录本身为符号链接；条目数、单条目大小、解压总量、压缩包大小与压缩比都有上限（见[支持范围与限制](/reference/limits)），防止 zip bomb 与 Worker 内存/CPU 耗尽。
- **进度与审计**：通过现有 SFTP WebSocket 控制通道发送 `sftp_extract_progress`（已处理条目数/总条目数/已写字节/总字节）并在完成时发送 `sftp_extract_result`；失败沿用 `sftp_error` 与受控错误码（`extract_path_traversal`、`extract_symlink`、`extract_limit`、`extract_conflict`、`extract_corrupt`、`extract_unsupported`、`extract_invalid_path`、`extract_invalid_source`）。成功后写入 `sftp.extract` 审计（`target_type=sftp`，`target_id` 为 `主机|n=<条目数>|p=<压缩包>|-><目标目录>` 截断到 128 字符）。
- **打包下载**：现有同步目录下载（`/api/sftp-download?kind=folder`，store 模式流式 ZIP，64 MiB 上限）覆盖选择目录 → ZIP 下载并保留条目 mtime；依赖 R2 的「后台打包」异步导出（B2/S3）已停用，超过 64 MiB 的目录请改用 CLI + `tar` 等工具流式传输。

## 限制与验证

- 上限集中定义在 `src/backend/sftp-limits.ts`：ZIP 解压压缩包/总解压/单条目均为 64 MiB、最多 2000 条目、深度 64 层、压缩比不超过 100:1、中央目录 2 MiB；单文件上传/下载仍为 2 GiB。详见[支持范围与限制](/reference/limits)。
- 单测：`tests/sftp-chown.test.ts`、`tests/sftp-mtime.test.ts`、`tests/sftp-extract.test.ts`、`tests/file-actions.test.ts`、`tests/sftp-control-parser.test.ts` 与 CLI `cli/test/chown-args.test.mjs`；既有 SFTP/目录导出/文件管理测试保持通过。
