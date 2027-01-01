# 网页下载断点续传（M-4）

单文件网页下载在使用 File System Access API 的浏览器上改为「流式写入磁盘 + Range 断点续传」：断线或流被截断后从已接收字节偏移继续，续传请求由后端校验远端文件未发生变化；不支持该 API 的浏览器回退原有原生下载。后端下载端点在此前「鉴权 + 越界校验」的基础上暴露 `Range`/`offset`，其余服务端限制不变。

## 触发条件与回退

- **流式续传路径**：单个文件下载且浏览器支持 `window.showSaveFilePicker` 时，先弹出系统保存对话框，再由按需懒加载（动态 `import()`，不增大主 chunk）的流式下载引擎逐块写入磁盘；用户在保存对话框取消时按本地取消收尾，不发起服务端请求。
- **原生流回退**：多文件、目录 ZIP 下载或浏览器不支持 File System Access API（如 Safari/Firefox）时，沿用原有浏览器原生 HTTP 流直接保存（`GET /api/sftp-download`），页面会提示「此浏览器不支持断点续传，已用原生下载」；原生流路径与目录 ZIP 下载断线或超时后仍需重新发起。

## 续传行为

- 流式下载记录已安全写入磁盘的绝对字节偏移；fetch 失败、读取流异常或服务端流提前结束（截断）时，任务进入「已中断，等待续传」状态并保留已写入字节，不会把截断当成完成。
- SFTP 断线自动重连：活动的流式下载中止并保留已写入字节（与可续传上传同样计入重连保留条件）；重连成功后自动从 `resumeOffset` 续传所有中断的流式下载。不可续传的原生流下载在断线时仍按原有行为收尾并提示重新发起。
- 续传请求同时携带 `Range: bytes=<offset>-` 头与 `offset` 查询参数（服务端优先读 Range），并附首次响应记录的 `expectedSize`/`expectedMtime`；响应为 206（`Accept-Ranges: bytes` + `Content-Range`），进度与完成事件按绝对字节偏移上报。
- 续传与首次下载使用同一鉴权与 SFTP 附着令牌校验，仍走既有下载队列（同一 SFTP 会话一个活跃下载 + 排队）与单文件 2 GiB、单次 24 小时上限。

## 续传校验与重新下载

- 后端续传时重新 `stat` 远端文件：大小与 `expectedSize` 不一致或 mtime 与 `expectedMtime` 不一致返回 409（远端文件已变化）；偏移越过文件末尾或 2 GiB 上限返回 416（带 `Content-Range: bytes */<size>`）。
- 收到 409/416 时弹出确认「远端文件已变化或已接收的数据不再有效，是否重新下载？」：确认则清空已写文件从头下载；取消则按本地取消收尾并清理临时文件。

## 取消与清理

- 用户取消立即停止接收字节，等服务端取消确认后清理；清理会中止写入（`writable.abort()`）并尽力删除临时文件（`handle.remove()`）。服务端错误、取消确认与请求中止同样清理；连接完全关闭或会话结束则中止全部活动流。
- 下载引擎状态保存在页面内存中，刷新或关闭页面后句柄与进度丢失，需要重新发起下载。

## CLI 递归目录传输（D8）

CLI `get --recursive`/`put --recursive` 不新增协议或服务端端点，逐文件复用上述同一套单文件续传与重试逻辑：下载按本地已接收字节偏移续传并校验远端 size/mtime，上传按远端半文件已落盘偏移续传；整个目录树复用一条 `TransferSession`/SFTP 通道，通道中断时只重试当前文件、不重做已完成文件，单文件仍受 2 GiB 上限与服务端下载队列/时限约束。服务端 `sftp_list` 的 `isTruncated` 截断结果在 CLI 中视为错误而非静默部分传输。

## 实现位置

- 后端：`src/backend/attachment-routes.ts`（Range/offset 解析与 206/416/409）、`src/backend/sftp-download.ts`、`src/backend/sftp-download-read.ts`（偏移进度与完成校验）、`src/backend/sftp-errors.ts`（`SFTPRangeNotSatisfiableError`）、`src/backend/sftp-handler.ts`、`src/backend/sftp-controller.ts`、`src/backend/session.ts`、`src/worker.ts`
- 前端：`frontend/src/features/files/download-stream.ts`（流式下载引擎）、`download-queue.ts`、`download-transfer.ts`、`transfer-controller.ts`
- 测试：`tests/download-range.test.ts`、`tests/browser/transfer-resume.spec.ts`
