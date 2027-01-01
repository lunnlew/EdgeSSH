# 模块边界与协议约定

EdgeSSH 的 Worker 入口只有两层：`src/worker.ts` 处理认证、主机资料 API 与票据，`src/backend/durable-object.ts` 为每个会话创建 Durable Object。SSH 与面板逻辑集中在 Durable Object 内的会话对象，但已经按职责拆分，避免单文件继续膨胀。

## 运行时分层

```text
浏览器前端（frontend/src）
  ├─ main.ts / app/language-bootstrap.ts：入口装配与首帧语言引导
  ├─ app/：路径路由表、History API 路由器、导航控制器（认证、守卫、直达连接）、页面外壳、PWA 与通用语言/提示
  ├─ styles/：全局基础样式 style.css、工作台懒加载样式 workspace.css 与配色/共享弹窗主题 dashboard.css
  ├─ shared/：跨页面基础设施：cloud-api、demo-hosts、i18n、country-flag、icons、host-key、host-identity、host-preferences、auth-prompt、step-up 与共享安全弹窗样式
  ├─ features/home/：首页视图模板、配色定义与选择器、首页控制器装配、事件绑定与地球视图
  ├─ features/hosts/：主机集合、直达读取、列表、编辑视图模板、状态探测、提醒、命令面板、SSH 配置、连接测试与 backup/ 加密备份及对话框模板
  ├─ features/workspace/：会话状态机、连接表单、终端装配、页签、连接链接、工作台模板、运行时装配、元素索引、UI 状态与 WebSocket 重连
  ├─ features/terminal/：终端剪贴板、搜索、高亮规则与内容、工具条、字号偏好、连接重置
  ├─ features/files/：SFTP 管理器、连接控制器、消息路由、控件控制器、元素收集、目录控制器、请求追踪、状态与进度反馈、文件模型与路径校验、文件页与模板、目录树、共享列表、文件操作（含 chown 与解压对话框/进度）、传输控制器、大目录后台导出控制器与懒加载 API（folder-export-controller.ts / folder-export-api.ts）、在线编辑器、编辑器会话与按需装配器 workspace.ts
  ├─ features/forward/：端口转发页面与模板（page.ts / view.ts）、云端规则面板（rules-controller.ts：加载、卡片渲染、新建/编辑/删除与选择持久化）、预览连接与短期会话恢复
  ├─ features/snippets/：代码片段页面、视图模板、编辑器、列表、终端浮窗与存储
  ├─ features/keychain/：密钥链管理页、视图模板与密钥下拉选择工具
  ├─ features/agent-cli/：Agent CLI 接入说明页与视图模板
  ├─ features/security/：安全设置对话框、视图模板与审计格式化
  ├─ features/recordings/：会话录制回放页（page.ts 列表/播放器/xterm 按时间戳回放，page.css 样式）
  ├─ features/processes/：进程管理器、按需装配器 workspace.ts、结束确认对话框控制器、日志抽屉控制器与前端日志状态机（process-logs-panel.ts / logs-model.ts）、面板与确认/日志对话框模板、进程快照校验、格式化与时间解析模型
  └─ public/sw.js / pwa-sw-policy.js：只缓存同源静态外壳，跳过所有 API/认证/转发请求
  ▼ HTTPS / WebSocket
Worker（src/worker.ts）
  ├─ 身份校验、D1 密文主机库、一次性票据与附着令牌
  ├─ session-ticket.ts / session-ticket-signing.ts：无状态签名票据签发（本地签名，无签票 DO 往返）与首次 DO locationHint
  ├─ accounts/session-placement.ts：主机定位 → Cloudflare 区域提示
  ├─ mcp/server.ts：/mcp Remote MCP（CLI 令牌授权、工具编排与审计）
  ├─ accounts/batch.ts：批量执行授权、runbook 解析/规划、危险命令确认与聚合审计
  ├─ accounts/runbook.ts + dangerous-command.ts：YAML/JSON runbook、参数替换、条件跳过与危险命令检测
  ├─ accounts/recording.ts：录制加密分片（R2/D1）、脱敏、配额/保留清理与回放路由
  ├─ exports/folder-export.ts：大目录异步导出任务表、配额/并发限流、过期有界清理与 /api/folder-exports 路由
  ├─ accounts/audit-chain.ts + backend/audit-chain-do.ts：审计 HMAC 哈希链与单写者 AuditChainDO
  ├─ observability/cron.ts：Cron Trigger scheduled handler、受密钥保护的 /__cron、周期任务与 Webhook 通知
  ▼ RPC
Durable Object（src/backend/durable-object.ts）
  ├─ AuxiliaryAttachRegistry（src/backend/attach-registry.ts）：附着令牌与辅助 WebSocket 生命周期
  ├─ attachment-routes.ts：附着入口、下载响应与附着 URL/角色校验
  ├─ mcp-driver.ts：虚拟 WebSocket 驱动 /mcp-exec 与 /mcp-sftp 一次性会话
  ├─ POST /batch-exec：单 DO 内批量无头 exec 编排（src/backend/batch-exec.ts + headless-exec.ts）
  ├─ POST /folder-export：大目录后台导出执行器（src/backend/folder-export-runner.ts，state.waitUntil 内运行）
  ▼
SSHSession（src/backend/session.ts）
  ├─ SSHClient（src/ssh/client.ts）：协议状态机
  ├─ SftpController（src/backend/sftp-controller.ts）+ sftp-control-parser.ts / sftp-task-scheduler.ts：SFTP 附着、控制校验与任务调度
  ├─ RawSftpBridge（src/backend/sftp-raw-bridge.ts）：现有 `/api/sftp` 附件上的原始 SFTP 子系统透传、信用/输出流控与退出码回传（CLI `edgessh-sftp` 适配器）
  ├─ ProcessController（src/backend/process-controller.ts）：进程面板、kill 通道与进程日志跟随（process-logs.ts / process-logs-command.ts）
  ├─ SystemProbeController（src/backend/system-probe-controller.ts）：系统探测辅助通道
  ├─ TerminalInputQueue（src/backend/input-queue.ts）：终端/exec 输入排队与背压
  ├─ ForwardBridge（src/backend/forward-bridge.ts）：CLI 本地 TCP/SOCKS5 复用 direct-tcpip
  ├─ 网页端口转发（src/forwarding/state.ts、http.ts、websocket.ts）：DO 内 HTTP/SSE 与 WebSocket 升级代理、Origin/头重写与帧桥接
  ├─ SessionRecorder（src/accounts/recording.ts）：可选输出录制（仅 record=true 的终端/exec）
  └─ 终端工作区、WebSocket 生命周期
        ▼
公网 SSH 目标 / Mesh / ProxyJump 链
```

`src/shared/` 只放编译后擦除的契约类型：`host-contracts.ts` 描述主机资料，`protocol.ts` 描述 SFTP 与进程面板的 WebSocket 控制报文，`batch-contracts.ts` 描述 Worker→DO 的批量执行请求与结果。Worker 与前端都从同一份类型导入，运行时仍各自校验不可信输入。

## 各模块负责什么

### `src/ssh/client.ts`：SSH 协议客户端

`SSHClient` 不感知 WebSocket、浏览器消息、终端尺寸、SFTP 或进程面板。它只负责：

- 版本交换（标识横幅总长上限、仅接受 SSH 2.0 服务端标识）。
- 初始 KEX、strict KEX、协商算法、服务器发起 rekey 与延迟出站队列。
- 主机密钥/主机证书校验流程中的协议状态，确认结果由注入的 `SSHClientHost` 回调决定。
- 用户认证方法与失败策略、secret 使用后清零。
- 数据包分帧、加解密、序列号、通道消息的收发。
- 将已认证阶段收到的通道消息原样交给 `SSHClientHost.channelMessage`。

`SSHClientHost` 只包含会话层回调：状态通知、主机密钥通知/确认、键盘交互、Agent 签名、认证完成、通道消息、keepalive 回应与远端关闭。新增协议能力应优先放在 `src/ssh/` 并通过该接口通知会话。

`src/ssh/auth.ts` 只负责公钥/Agent 认证请求签名与口令、键盘交互认证转发；OpenSSH/PEM 私钥解析、公钥 blob 校验、DER/PKCS#8 构造与 ECDSA 签名格式转换集中在 `src/ssh/private-key.ts` 的 `SSHPrivateKey`；PEM 容器内的 DER 元素/子节点读取、OID 解码与 INTEGER/OCTET/BIT STRING 校验拆在 `src/ssh/pem-der.ts`；OpenSSH 新格式私钥外层容器解析、bcrypt KDF 参数校验与 AES-CBC/CTR 私钥段解密拆在 `src/ssh/openssh-key.ts`；PKCS#8/PKCS#1 DER 构造、ECDSA 签名转 SSH 格式、SSH MPINT 编码与无符号大整数减/模运算拆在 `src/ssh/key-der.ts`。主机证书 blob/CA 公钥解析与算法兼容判定集中在 `src/ssh/host-certificate.ts`，证书签名校验、选项列表与主体匹配、ECDSA 签名转原始格式拆在 `src/ssh/host-certificate-verify.ts`；主机密钥/证书签名校验编排与算法兼容判定独立在 `src/ssh/host-key-verify.ts`，KEX 状态机只负责把校验失败映射为认证缺陷或重交换错误。`src/ssh/sftp.ts` 负责 `SFTPClient` 请求队列、初始化、超时与包分派；帧编码/解析、`Reader`、属性编解码、协议/状态/超时错误类拆在 `src/ssh/sftp-codec.ts`，跨 chunk 的长度前缀分帧与包长校验拆在 `src/ssh/sftp-frame-reader.ts`。`src/ssh/channel.ts` 的 `SSHChannel` 保留通道窗口、EOF/关闭与确认状态，会话打开/direct-tcpip/PTY/shell/exec/subsystem/窗口调整等报文负载构造及输入校验拆在 `src/ssh/channel-wire.ts`。

### `src/backend/session.ts`：工作区编排

`SSHSession` 保留与用户工作区相关的状态：shell/exec PTY、终端窗口、空闲/keepalive 定时器、端口转发、浏览器 UI 提示的 Promise 与超时，以及 WebSocket 消息编排。

它不再直接实现 KEX、认证或数据包解析，也不提供与 `SSHClient` 阶段混用的桥接属性；工作区进度由独立的 `SessionPhase`（`pending`/`pty`/`shell`/`ready`/`closed`）字段表达，协议阶段只由 `SSHClient` 自己维护。加密发送、通道数据与辅助通道关闭直接调用 `SSHClient` 方法。已认证阶段 SSH 通道消息的协议分派（shell/exec 请求与数据、端口转发、EOF/关闭、窗口调整，以及向系统探测/进程/SFTP 控制器的路由）拆在 `src/backend/channel-dispatch.ts` 的 `ChannelMessageDispatcher`；系统探测辅助通道的打开、限长缓冲、超时与关闭由 `SystemProbeController` 管理；终端/exec 输入的内存队列、64 KiB 帧限制、可配置 exec 输入上限（默认 16 MiB、硬上限 64 MiB，常量集中在 `src/exec-limits.ts`）、窗口背压与延迟 EOF 由 `TerminalInputQueue` 管理。交互终端在 shell 通道打开确认后把保留 want-reply 的 `pty-req` 与 `shell` 请求流水线同批发送，并按序消费两个回复（PTY/shell 被拒仍报错），把通道请求阶段从 2 RTT 降到 1 RTT。`exec` 在通道打开确认后按序发送可选 SSH `env` 请求（`src/ssh/channel-wire.ts` 的 `buildEnvRequestPayload`）与 `exec` 请求；输出由 `SSHSession.sendExecOutput` 封装为带 stdout/stderr 标签的原始二进制 WebSocket 帧，并在客户端确认 `exec_output_ack` 前不补充 SSH 本地窗口，由 `ChannelMessageDispatcher` 跳过自动窗口调整以限制在途内存。CLI `git-ssh` 适配器（`cli/lib/operations.mjs` 的 `validateGitRemoteCommand` / `gitHostSelector` 与 `cli/bin.mjs` 分派）直接复用这条 exec 通道透传 Git 智能协议，不增加 Worker/DO 路由、控制器或常驻连接。`forward` 模式的 WebSocket 控制/二进制帧由 `src/backend/forward-bridge.ts` 的 `ForwardBridge` 转成最多 24 个 `ForwardChannel`（`src/forwarding/channel.ts`）的 `direct-tcpip` 通道，使用 256 KiB 双向确认/信用窗口与 64 KiB 上限的数据帧；`cli/lib/forward.mjs` 只监听本机回环端口并处理 TCP/SOCKS5 CONNECT，复用同一条 forward 会话，不落盘、不写审计、无后台任务。新增辅助通道时，不要在会话中继续堆叠中继细节，应拆成类似 `SftpController` 的控制器。网页端口转发的 `ForwardingState` 位于 `src/forwarding/state.ts`，每个 DO 内存仅保存一个授权，使用 `ForwardChannel` 的 `direct-tcpip` 通道代理到 `127.0.0.1:<port>`；HTTP/SSE 的响应解析、头过滤/Cookie 重定向与重写位于 `src/forwarding/http.ts`；WebSocket 握手校验、上游升级、RFC 6455 帧解析/编码与双向有界桥接位于 `src/forwarding/websocket.ts`（纯协议/桥接与 Workers `WebSocketPair` 适配分离，可在 Node 单测覆盖）；`src/forwarding/routes.ts` 与 `src/preview-worker.ts` 在升级子请求上不绑定请求体/中止信号，由 DO 返回 `101 Switching Protocols` 透传到 Worker。上游仅支持 HTTP：SSH `direct-tcpip` 是字节流，Workers 运行时没有可在任意 `DuplexStream` 上做 TLS 客户端握手的 API（`cloudflare:sockets` 的 `startTls` 仅适用于 `connect()` 创建的 socket），因此不在转发层支持 `wss://`/HTTPS 上游，也不做明文降级或跳过证书校验。平台限制：Workers 不能把上游 HTTP/1.1 `101` 响应直接透传为普通响应，必须用 `WebSocketPair` 接受浏览器连接并由 Worker 返回 `101 Switching Protocols` 响应；这里由 DO 内 `proxyWebSocket` 创建 pair 并返回带 `webSocket` 的 101 响应，再由 Worker 路由原样返回给浏览器。Worker 运行时自身对 WebSocket 发送有内部缓冲，EdgeSSH 在桥接层额外限制单条消息 4 MiB、客户端到上游待写队列 8 MiB、关闭握手宽限 2 秒，并用 `ForwardChannel` 的 SSH 窗口/信用流控约束上游方向；不向浏览器或上游协商 `permessage-deflate`。

### `src/backend/durable-object.ts`：附着令牌与 WebSocket 生命周期

`AuxiliaryAttachRegistry`（`src/backend/attach-registry.ts`）统一管理 SFTP 与进程面板的附着令牌、主 WebSocket 到会话的绑定、令牌过期、辅助 WebSocket 到主连接的归属关系，以及辅助连接关闭/主连接清理时的解绑回调。附着 HTTP/WebSocket 入口（`/sftp`、`/sftp-download`、`/processes`）、附着 URL 校验与附着类型判定拆在 `src/backend/attachment-routes.ts`，跳板机握手的主机密钥/键盘交互提示状态与超时拆在 `src/backend/jump-prompts.ts`；SSH 连接建立流水线（密钥链凭据解析、跳板机校验与多跳串接、逐地址 TCP 连接、取消检查与会话注册）拆在 `src/backend/connection-pipeline.ts`；Durable Object 只保留协议消息分发与路由。`/connect`、`/api/sftp-download` 与两类附着入口都通过注册表校验令牌，主 WebSocket 关闭时由 `cleanupMain()` 一次性作废令牌并关闭全部辅助连接。

### 批量多主机执行（`src/accounts/batch.ts`、`src/backend/batch-exec.ts`）

`POST /api/batch/exec` 的 Worker 侧逻辑在 `src/accounts/batch.ts`：`resolveRunbook` 从 `command`、内联 `runbook`、已保存片段的 `runbookId`/`runbookName` 中解析唯一定义（旧片段回退单条 `command`）；`src/accounts/runbook.ts` 以零依赖的 YAML 子集/JSON 解析器（`parseRunbook`）校验结构，`planRunbookForHost` 完成双花括号占位符（`params.*`/`vars.*`/`host.*`）替换、`when` 条件跳过与危险命令标记；`src/accounts/dangerous-command.ts` 提供纯函数检测。Worker 通过 `resolveHosts` 在令牌主机范围内解析 ID/唯一名称并解密主机载荷，危险命令按账号 MFA 状态（TOTP 或 Passkey）走 step-up 或 `confirmDangerous` 确认并写审计，随后只向一个新建 Durable Object 的 `/batch-exec` 内部入口发送 `BatchExecRequest`（`src/shared/batch-contracts.ts`）。DO 侧 `src/backend/batch-exec.ts` 是纯编排器：`runBatchExec` 用全局信号量限制并发、按主机顺序执行步骤、对 `parallel` 步骤用 `Promise.all` 并发子命令，并以单命令/总超时中止；`src/backend/headless-exec.ts` 的 `HeadlessBatchRunner` 复用 `ConnectionPipeline.establishHeadless` 建立无 WebSocket 的 SSH 会话，通过 `SSHSessionHooks`（`execOutput`/`execOutputOverflow`/`execReady`/`execResult`/`autoAckExecOutput`/`onClose`）自动确认输出窗口并截断超限输出。DO 只返回内存聚合结果，Worker 再以 `recordAuditBatch` 聚合写审计；不按主机创建 DO、不在 DO 内重加密、不为每主机写 D1。

### `src/backend/sftp-controller.ts`：SFTP 附着通道

负责 SFTP 附着 WebSocket 的接入与卸载、控制消息分派、SFTP 通道打开/关闭、待发送上传字节上限、以及 JSON/二进制响应。控制报文字段校验（请求 ID、路径、下载/上传启动参数、权限模式、uid/gid、解压目标）拆在 `sftp-control-parser.ts`，变更请求串行排队与只读请求有界并发槽拆在 `sftp-task-scheduler.ts`；协议解析仍由 `src/ssh/sftp.ts` 完成（v3 `SETSTAT` UID_GID/ACMODTIME 在 `SFTPClient.chown`/`setMtime` 提供便捷封装）。控制器通过 `SftpControllerHost` 获取通道 ID、注册通道、发送加密载荷、关闭辅助通道以及敏感操作审计回调。`SFTPHandler` 负责初始化、列目录与发送队列；远端删除、递归删除、建目录、重命名、权限修改、属主修改（`sftp_chown` 经 `SETSTAT` uid/gid，权限/不支持/不存在映射为受控错误码并写 `sftp.chown` 审计）与目录存在缓存拆在 `sftp-directory-ops.ts`；远端 ZIP 解压由 `zip-extract.ts`（中央目录/局部头解析、路径穿越与符号链接条目拒绝、条目/大小/压缩比上限、store/deflate 流式解压）与 `sftp-extract.ts`（临时文件写入、CRC32 校验、原子落位、失败清理、进度事件与 `sftp.extract` 审计）实现；mtime 尽力保留的 `SETSTAT` 封装与受控失败日志在 `sftp-mtime.ts` 并接入上传落位与解压。`ConnectionPipeline` 为浏览器主会话注入 `SftpAuditSink`（`recordAudit` + `waitUntil`）。下载流与在线文本读取的状态机在 `sftp-download.ts`，目录 ZIP 扫描、读块窗口与 HTTP 流适配在 `sftp-download-read.ts`，上传临时文件/并发写入/原子落位在 `sftp-upload.ts`，临时路径生成、覆盖目标权限/mtime 校验、续传偏移与目标不存在检查拆在 `sftp-upload-destination.ts`，限额、传输回调类型、审计事件与冲突/超时错误分别位于 `sftp-limits.ts`、`sftp-types.ts`、`sftp-errors.ts`。下载流与在线文本读取的状态机在 `sftp-download.ts`，目录 ZIP 扫描、读块窗口与 HTTP 流适配在 `sftp-download-read.ts`，上传临时文件/并发写入/原子落位在 `sftp-upload.ts`，临时路径生成、覆盖目标权限/mtime 校验、续传偏移与目标不存在检查拆在 `sftp-upload-destination.ts`，限额、传输回调类型与冲突/超时错误分别位于 `sftp-limits.ts`、`sftp-types.ts`、`sftp-errors.ts`。单文件下载上限 2 GiB、目录 ZIP 下载上限 64 MiB、单次下载硬时限 24 小时（`MAX_DOWNLOAD_DURATION_MS`）；`SftpDownloadManager` 在单个活跃任务上启动可清理的计时器，超时或取消会走取消回调释放句柄与读出流；同一 SFTP 会话同时只激活一个下载/文本读取任务，其余任务按 FIFO 进入有界等待队列（默认最多 3 个，队列满明确拒绝），通过 `sftp_download_queued`（含 1 起始排队位置与队列长度）、`sftp_download_active`、`sftp_download_start/progress/done/cancelled/error` 回报状态，取消排队任务立即移除并更新后续位置，取消活跃任务、失败或完成后自动推进下一个排队任务。

### `src/backend/process-controller.ts`：进程面板附着通道

负责进程监控 WebSocket、`top` 帧解码与采样、输出缓冲上限以及进程/系统采集命令通道；逐次 kill 的独立 exec 通道、超时、stderr/stdout 限长聚合与结果回包拆在 `src/backend/process-kill.ts` 的 `ProcessKillController`。它通过 `ProcessControllerHost` 获取通道 ID、注册通道、发送加密载荷与关闭辅助通道，并直接把 JSON 控制报文写到附着 WebSocket。

进程日志跟随（C10）在 `process_logs` / `process_logs_stop` 控制消息上复用同一附着 WebSocket：`src/backend/process-logs-command.ts` 负责请求校验（pid/lines/source/`/var/log/` 路径白名单与穿越拒绝）、受限命令构造（`journalctl _PID=<pid>`、`tail -n <lines> -f/-F`、`readlink -f` 二次防符号链接逃逸）、stderr 错误映射与 UTF-8 安全分块/速率/总字节限制；`src/backend/process-logs.ts` 的 `ProcessLogsController` 为每条日志流打开独立 exec 通道，处理打开超时、10 分钟上限、最多 4 条并发、停止与断开清理，并在打开成功时通过 `SSHSession` 注入的 `auditProcessLogs` 钩子写入 `process.logs` 审计（`src/backend/connection-pipeline.ts` 按会话账户与来源组装 `host:<id>;pid:<pid>;<target>` 摘要，不写日志内容）。前端 `frontend/src/features/processes/process-logs-panel.ts` 是抽屉控制器，`logs-model.ts` 是无 DOM 的会话状态机（暂停/继续/清空/停止、256K 字符前端缓冲上限与错误码中英文映射），随进程管理器一起按需动态加载。

### OpenAPI 与 API 参考生成（C10）

`scripts/openapi-routes.mjs` 是 REST/WebSocket/MCP 路由的唯一元数据清单（方法、路径、标签、认证方式、CLI 令牌动作、限流规则名、step-up、审计动作与实现文件），并负责渲染 OpenAPI 3.1 YAML 与可浏览 Markdown 参考页。`scripts/gen-openapi.mjs` 生成 `docs/api/openapi.yaml` 与 `docs/api/index.md`（纯 JS 手写 YAML 序列化，重复运行逐字节一致）；`scripts/check-openapi.mjs` 校验清单合法性、两份产物与生成器输出一致，并从 `src/worker.ts` 与各路由模块解析 `/api`、`/mcp`、`/.well-known`、`/auth`、`/cli-auth`、`/__cron`、`/_forward` 字面量，任何未被清单覆盖的路由或过期的文档都会失败。`npm run docs:openapi` 重新生成，`npm run docs:openapi:check` 单独校验，`npm run test:docs` 在文档构建前自动执行校验；`tests/openapi.test.ts` 覆盖可重复生成、文档篡改与缺漏路由失败用例。

### `src/observability/`：可选可观测性与结构化日志

`log.ts` 是零依赖外部上报的轻量结构化日志：向 `console` 输出单行 JSON，按白名单字段（`event`、`level`、`stage`/`phase`、`errorKind`/`errorCode`、`retryable`、`hostHash`、`durationMs`、`dnsMs`/`tcpMs`/`kexMs`/`authMs`/`channelMs`/`totalMs`、`closeCode`/`closeReason`、`operation`、`mode`、协商算法等）输出，输入中的非白名单字段（密码、私钥、令牌、命令、路径、主机地址、Cookie 等）一律丢弃，允许字段的值也必须是受控令牌/数字；主机标识经 SHA-256 截断为 `hostHash` 后输出。`classify.ts` 只按错误类型/名称与内部固定文案映射为受控错误码，不输出原始错误消息。`OBSERVABILITY_STRUCTURED_LOGS` 是总开关常量，`OBSERVABILITY_SAMPLE_EVERY` 定义高频事件采样（目前只对 `auth.request_rejected` 1/5 与 `sftp.operation_completed` 1/20 采样，失败与连接生命周期事件全量记录），`logObservabilityEvent` 支持注入 sink 以便单测。接入点只保留少量关键位置：Worker 入口异常响应、`SSHSession`/`ConnectionPipeline`/DO 的连接失败与成功协商算法、会话关闭与 DO WebSocket 关闭码、`SftpController` 与转发通道失败及 SFTP 成功采样，以及审计/限流/CLI 令牌更新失败降级路径。持久化到 Workers Logs 默认关闭，通过部署脚本 `OBSERVABILITY_ENABLED` 开关临时开启（见 `DEPLOYMENT.md`）；不新增外部依赖、不上报第三方、不记录每帧终端/SFTP 数据。

连接延迟观测（S19）：`timing.ts` 在 Worker 统一出口为 `/api/*` 非 101 响应附加 `Server-Timing: auth;dur=…, d1;dur=…, handler;dur=…, total;dur=…`，仅用 `performance.now()` 记点；`withD1Timing` 以轻量 Proxy 累计当前请求等待 `env.DB` 的时间，不引入额外 D1/KV 读写或外部请求，也不改变查询语义。S17 后 `/api/session` 与 `/api/connect` 在 Worker 本地签票、不再产生 Worker→DO 子请求；`/api/ssh` 携带有效签名票据跳过 Worker 完整认证时 `auth`/`d1` 仅含本地验签与限流。`src/shared/connection-timing.ts` 的 `ConnectionTimingTracker` 由 `durable-object.ts` 在收到 `connect` 帧时创建并传入 `ConnectionPipeline`：流水线累计 DNS 校验（`assertPublicTarget`）与 TCP/`direct-tcpip` 建连，`SSHSession` 在 `version/kex → auth → ready` 节点累计 KEX、认证与通道耗时；各跳会话共享同一跟踪器，因此 `ready` 帧的 `timings`（`dnsMs`/`tcpMs`/`kexMs`/`authMs`/`channelMs`/`totalMs`）为多跳累计值，`status` 帧不变。`src/observability/log.ts` 白名单只接受这些非负数值字段，不包含主机名/凭据/命令。CLI `cli/lib/timing.mjs` 通过 `--timings` 或 `EDGESSH_TIMING=1` 在 stderr 输出 `auth discover`/`connect`/`WS open`/`SSH ready`/`total` 阶段耗时，默认关闭且不写入 stdout。测试见 `tests/latency-timing.test.ts`、`tests/cli-session.test.ts`、`tests/cli-tokens.test.ts`、`tests/observability.test.ts` 与 `cli/test/exec-json-stream.test.mjs`。

### `src/observability/cron.ts`：定时任务与告警（N-1）

`runCron` 由 `src/worker.ts` 的 `scheduled` handler（Workers Cron Trigger，模板每小时）或 `cronRoute`（`POST /__cron?cron=<name>` + `x-cron-secret`，与 `CRON_SECRET` 常量时间比较；未配置密钥始终 403）触发。`CRON_ENABLED` 默认关闭，关闭时不访问 D1/网络。`cron_state`（迁移 `0018a_cron.sql`）记录每个任务最近执行时间，按 `CRON_INTERVAL_MINUTES` 或 `CRON_<TASK>_INTERVAL_MINUTES` 跳过未到期任务；四个任务顺序执行、单任务失败不影响其他任务：`runOfflineTask` 复用 `hostProbeTarget`/`probeHostTarget` 与 S-1 加密元数据索引，每轮只探测最久未检查的 `CRON_MAX_PROBES` 台主机，连续失败达到 `CRON_OFFLINE_THRESHOLD` 才标记离线并批量 upsert `cron_host_status`；`runCertificateTask` 复用 `src/ssh/certificate-expiry.ts` 的 `inspectCertificate`（T-23，前端模块仅 re-export）汇总临期/过期证书；`runAnomalyTask` 按窗口聚合 `rate_limits` 超限窗口与 `audit_log` 登录事件计数；`runCleanupTask` 有界删除过期限流/step-up/吊销/CLI 授权码/CLI 令牌/超龄审计及孤儿主机状态。`buildCronNotification`/`sendWebhook` 只发送计数与 `hostHash` 脱敏主机标识，支持 generic/飞书/Slack/Discord/Telegram 载荷、可选模板与有限重试，失败只记结构化日志；可选 `EMAIL.send` 补充。单元测试见 `tests/cron.test.ts`，配置与 Free 预算见 `docs/reference/limits.md` 与 `DEPLOYMENT.md`。

### `src/notifications/alert-channels.ts`：告警渠道与事件路由（C7）

`alertChannelsRoute` 注册在 `src/worker.ts`（`/api/alert-channels*` 与 `/api/alert-routes`），把渠道配置存到 D1 `alert_channels`（迁移 `0032_alert_channels.sql`：`id`/`account_id`/`name`/`type`/`url_encrypted`/`token_encrypted`/`chat_id`/`template`/`extra`/`events`/`enabled`/`created_at`/`updated_at`/`last_test_at`/`last_result`）。URL 与令牌分别用现有 `v2` 信封（`encryptBytes`/`decryptBytes`，AAD 绑定账户与 `alert-channel:<id>:url|token`）加密，支持 `ENCRYPTION_KEYS` 按 `kid` 轮换；接口只返回 `maskedUrl`（已知平台固定路径前缀 + `/****`，Telegram 路径整体遮蔽）与 `hasToken`，不回传完整 URL/令牌。校验覆盖 `https://`、类型白名单 `generic`/`feishu`/`slack`/`discord`/`telegram`、Telegram `chat_id`、字段长度/控制字符与每账户最多 10 个渠道（原子计数插入，超出 409）。写操作与测试发送要求 `manage` 令牌，启用 MFA 时 `requireStepUp`；读列表要求 `read`；`PUT /api/alert-routes` 原子重写各渠道 `events` 并拒绝未知事件（400）与非本账户渠道（404）；审计动作 `alert_channel.create/update/delete/test` 与 `alert_routes.update` 走既有哈希链。`src/rate-limit.ts` 新增 `alert-channel-write`（120 次/分钟）与 `alert-channel-test`（20 次/分钟）账号 + IP 双维度规则。

事件常量 `ALERT_EVENT_TYPES` 为 `host_offline`/`host_recovered`/`host_health_degraded`/`cert_expiring`/`cert_expired`/`cron_alert`/`scheduled_batch_failed`/`scheduled_batch_success`。`sendAlertEventToAccount` 查询账户启用渠道并按 `events` 匹配后逐条调用 `sendAlertChannelMessage`（复用平台 payload 构造、模板 `{{title}}`/`{{body}}`/`{{time}}`/`{{counts}}`、5 秒超时、`CRON_WEBHOOK_RETRIES`/`CRON_WEBHOOK_RETRY_DELAY_MS` 重试；单渠道解密/发送失败只记录 `alert_channel.send_failed` 受控日志，不阻塞其余渠道）；`sendAlertEventsToAllAccounts` 供全局 Cron 巡检按触发事件路由到各账户订阅渠道。发送路径接入 `src/health/host-health-webhook.ts`（按账户 × 事件分组，命中渠道的告警跳过环境变量 URL，未命中回退 `HOST_HEALTH_WEBHOOK_*` → `CRON_WEBHOOK_*`）、`src/observability/cron.ts`（`cronAlertEvents` 推导事件，命中渠道时跳 `CRON_WEBHOOK_URL`，否则完全回退，Email/Web Push 不变）与 `src/schedule/scheduled-jobs-do.ts`（按任务账户选择失败/成功事件；成功事件显式路由即发送，未命中回退既有环境变量与 `CRON_SCHEDULED_WEBHOOK_NOTIFY_SUCCESS` 语义）。未配置启用渠道、未命中事件或旧库/D1 不可用时保持既有环境变量行为不变。测试见 `tests/alert-channels.test.ts`、`tests/alert-channels-ui.test.ts` 与 `tests/scheduled-jobs.test.ts`。

### `src/backend/session-ticket.ts` 与 `src/accounts/session-placement.ts`：会话放置

`POST /api/session` 接受可选的 `hostId`，由 `session-placement.ts` 在账号隔离下读取加密主机资料并调用纯函数 `resolveSessionPlacement()` 计算 Cloudflare Durable Object 的粗粒度 `locationHint`（S14）。决策链按优先级取第一个可判定项：目标主机显式 `sessionPlacement`（非 `auto`）→ 跳板链首跳的显式 `sessionPlacement`（跳板载荷自带字段，或按同账户 `jump.hostId` 读取主机行）→ 首跳 `location`（GeoIP）→ 目标主机自身的 `location` → 可选主机字段 `locationHostId` 指向的同账户主机（显式 placement 优先，其次该主机 `location`）→ 请求来源 GeoIP（`request.cf.latitude/longitude/country`）。跳板链多跳时只取首跳；首跳载荷实际是嵌套完整跳板连接载荷（不含位置字段），仅在旧数据/导入数据自带 `location`/`sessionPlacement`/`hostId` 或可按 `hostId` 读到同账户主机行时参与推导，纯地址不做额外网络请求，直接回退下一优先级。`session-ticket.ts` 的 `issueSessionTicket` 与 `resolveConnectSession` 通过 `requestPlacementSource(request)` 传入 `request.cf`（Cloudflare 的 `latitude`/`longitude` 为字符串且可能缺失，优先按经纬度映射，缺失时按 `country` 粗映射，仍无法判断、处于本地开发或 `request.cf` 不存在时返回 undefined 并沿用 Cloudflare 默认放置）；`src/mcp/server.ts`、`src/exports/folder-export.ts` 等无请求上下文的调用方不传该可选参数。`hostSessionContext` 解析 `locationHostId` 与跳板首跳 `hostId` 时只按当前账户读取被引用主机行并提取 `sessionPlacement`/`location`，无效 UUID、自身、不存在、跨账户或解密失败均安全忽略且不阻断连接，也不递归跟随被引用主机的 `locationHostId`。`locationHostId` 为可选主机字段（UUID、同账户、不能指向自身；REST/前端/公开元数据与加密元数据索引贯通；删除被引用主机后悬空引用在放置时忽略），仅用于位置推导、不参与 SSH 连接；CLI/浏览器加密备份不导出该字段（恢复会重建主机 ID）。`session-ticket.ts` 只在该会话对象的首次 `get()` 传入提示，随后在 Worker 本地用 S5 会话签名密钥（独立用途域 `session-ticket:v1`）签发无状态票据（S17，不再在签票时 fetch DO `/ticket`）；未知主机、缺少定位或旧记录回退到 Cloudflare 默认放置，不阻断连接。提示是 best effort，不保证实际机房，创建后的 DO 不会迁移，修改主机机房设置只影响后续新会话。前端 `/connect/:hostId` 新标签页直达路由使用 `GET /api/hosts/:id`（`hostsRoute`，`no-store`）只解密目标主机元数据，不拉取整张列表、位置回填或状态探测，再进入连接准备流程，并在连接开始后把地址替换为 `/workspace`；CLI 仅在连接已保存主机时携带 `hostId`，映射与约束见 `tests/session-placement.test.ts`（跳板/位置参考主机/请求来源与调用方回归）与 `tests/connect-endpoint.test.ts`。主机资料的字段校验、跳板机链解析、连接信任快照、系统信息与安全元数据组装拆在 `src/accounts/host-payload.ts`，`src/accounts/hosts.ts` 的 `hostsRoute` 只负责 D1 持久化、`locationHostId` 同账户校验、定位回填、密钥链校验与响应编排。

### 无状态签名会话票据（S17）

`src/backend/session-ticket-signing.ts` 定义 HS256 签名票据格式（`ver: 1`，issuer `edgessh`，audience `edgessh:session-ticket:v1`，60 秒短 TTL，header 带 `kid`）。载荷包含：DO 会话 id（`did`）、账户（`accountId`）、客户端 IP 的 SHA-256 哈希（`iph`，按 `clientAddress` 归一化规则计算，不存明文 IP）、可选 `hostId`/`mode`/`binding` 目标绑定/`jti`（浏览器会话吊销）/`cliTokenId`（CLI 令牌撤销与过期）/`serverResolved`（仅 `/api/connect` 签发）、`rev`（workspace `authRevision`）、唯一票据 id（`tid`）以及 `iat`/`exp`。签名密钥由 `SESSION_SIGNING_KEYS`/`SESSION_SIGNING_KEY`（未配置时回退 `ENCRYPTION_KEY`）经 HKDF 按独立 `session-ticket:v1` 用途派生，与 Cookie `github-oauth-cookie`、step-up `step-up-token` 密钥域互不复用；验签按 `kid` 选密钥，未知/缺失 `kid` 拒绝且不回落旧派生路径。`SSHSessionDO` 在 `/connect` 本地验签并校验过期、用途域、DO 会话 id、IP 哈希、声称作用域与账户头；首次成功消费把 `tid` 记入 DO storage（带票据过期时间）实现一次性，重复消费与任何格式错误/无效票据（烧掉该 DO 票据槽位）一律拒绝，标记由现有 `ticket-expiry`/`idle-cleanup`/`revoke-check` alarm 清理。`/api/ssh` 在 GitHub 模式携带有效签名票据时可在 Worker 直接验签得到账户并跳过重复的完整账号/CLI 令牌 D1 认证查询；`SSHSessionDO` 在连接建立时仍按票据的 `cliTokenId`/`jti`/`rev` 点查吊销状态、令牌过期与 `authRevision`，保留「CLI 令牌撤销/过期后新连接立即被拒」与主机范围/动作约束（Cloudflare Access 模式继续走完整 Access JWT 校验）。旧 DO `/ticket` 内部入口与存储票据密文已移除；测试见 `tests/session-ticket-stateless.test.ts`、`tests/session-placement.test.ts`、`tests/connect-endpoint.test.ts`、`tests/cli-tokens.test.ts`、`tests/cli-token-session-revocation.test.ts`。

### `src/backend/server-connect.ts` 与 `POST /api/connect`：CLI 单次连接（S11）

新版 CLI 的 `connect`/`exec`/`sftp`/`forward`（含 `edgessh-sftp` 与 `git-ssh`）不再先调用 `/api/hosts` 与 `/api/hosts/:id/credentials`、`/jump-credentials`、`/api/session`，而是发送一次 `POST /api/connect`（`host` 主机选择器或 `hostId` + `mode`）。`session-ticket.ts` 的 `resolveConnectSession` 校验 CLI 令牌动作（`connect`/`forward` 归 `connect`、`exec`、`sftp`）、主机范围与模式，按读取凭据同级要求在启用 MFA 时调用 `requireStepUp`（单次令牌），记录 `host.credentials.read`（存在跳板链时另记 `host.jump_credentials.read`）与 `session.create` 审计，然后按 `hostSessionContext` 解密的保存主机计算跳板链目标绑定并在 Worker 本地签发带 `serverResolved`、`mode`、`binding`、`hostId`、`cliTokenId`、`jti`、`rev` 的 `session-ticket:v1` 签名票据（S17，签票不再调用 DO `/ticket`，见上节）；响应 `{ sessionId, ticket, expiresAt, mode, host }` 中的 `host` 是 `hostMetadata` 公开元数据（主机名、地址/端口/用户名、指纹、主机 CA、跳板链公开指纹与 `hasCredential` 等），绝不包含密码、私钥、口令或跳板凭据。客户端随后打开 `/api/ssh` 并发送轻量 `connect` 报文（`hostId`/主机引用 + `cols`/`rows`/`term`/`mode`/`command`/`stdin`/`maxOutputBytes`/`maxStdinBytes`/`env`/`timeoutMs`/`record`/`expectedFingerprint`/`jumpFingerprints`，`--agent` 时加 `authMethod: "agent"` 与 `agentPublicKey`），`server-connect.ts` 严格拒绝凭据字段；`SSHSessionDO` 仅对带 `serverResolved` 标记、处于 `waiting` 阶段且主机引用一致的票据接受轻量报文，按票据绑定的 `account-id` 从 D1 读取 `hosts.encrypted_payload` 并用环境绑定密钥解密主机与跳板链，构造完整 `SSHConnectionConfig`（`--agent` 仅覆盖目标认证，跳板机仍用保存凭据；密钥链引用继续由 `ConnectionPipeline.resolveKeychain` 按票据账户解析），再通过 `assertSessionAuthorized` 校验模式/目标与票据绑定一致；DO 不解密或记录其他账户主机。旧版携带完整凭据的 `connect` 报文与 `/api/session` 路径保持不变以兼容旧 CLI 与 Web 前端；`/api/connect` 与 `/api/session` 共用 `session` 限流规则（IP + 账号，60 次/分钟）。测试见 `tests/connect-endpoint.test.ts`、`tests/cli-tokens.test.ts`、`cli/test/cli-jump.test.mjs`、`cli/test/exec-json-stream.test.mjs`、`cli/test/git-ssh.test.mjs`、`cli/test/forward.test.mjs`、`cli/test/sftp-adapter.test.mjs`。

### `cli/lib/daemon.mjs` 与 CLI 常驻连接池（S18）

CLI 可选常驻 daemon（`EDGESSH_NO_DAEMON=1` / `--no-daemon` 关闭；测试环境 `NODE_TEST_CONTEXT` 默认关闭，`EDGESSH_DAEMON=1` 显式启用）把传输层复用从单进程扩展到跨 CLI 进程。`cli/lib/daemon-client.mjs` 在首次请求时发现或 detached 拉起 `cli/lib/daemon.mjs`（启动超时约 1 秒回退直连），通过本机 IPC（Unix `$XDG_RUNTIME_DIR/edgessh-daemon` 或配置目录 `daemon/` 下的 0700 目录 + 0600 域套接字；Windows `\\.\pipe\edgessh-<hash>` 命名管道）发送 `/v1/request`（origin/path/method/headers/body/timeoutMs），daemon 使用按 origin 缓存的 `OriginTransport`（keep-alive `https.Agent`、S13 共享 `defaultDnsResolver`、按 origin 的进程内 TLS `session` 票据缓存）转发并在手动重定向/状态码/错误分类上与直连保持一致；`/api/ssh`、`/api/sftp` 通过 daemon 仅监听 `127.0.0.1` 的 HTTP Upgrade 中继（`/v1/ws`）建立上游 WS 并双向转发文本/二进制帧、关闭码、ping/pong 与背压（`maxPayload` 4 MiB）。daemon 的 token 为 0600 随机文件，每次 IPC 请求与 WS 升级都以 `x-edgessh-token` 鉴权；daemon 不落盘凭据/令牌，上游认证头仅按请求在内存中透传。生命周期：单实例（IPC 端点占用检测与残留 socket 清理）、空闲超时退出（默认 5 分钟，`EDGESSH_DAEMON_IDLE_MS`）、CLI 版本或影响传输的环境配置指纹变化时由客户端让旧实例退出并拉起新实例、退出/崩溃清理 socket/token/port 文件。`cli/lib/client.mjs` 在 `send`/`open` 中优先经 daemon，遇到 `DaemonUnavailableError`（daemon 不可用、IPC 报错、启动超时、中继标记 `X-EdgeSSH-Daemon: fallback`）自动回退现有直连路径；daemon 已把请求发给上游后的真实错误（HTTP 状态、超时等）按直连语义分类并抛出，不重复执行。Worker/DO 协议与 `/api/connect`（S11）语义不变；S12 认证刷新/step-up 与 S19 `--timings` 由 CLI 侧保持原逻辑；同一主机跨命令复用已建立 WS+SSH 会话未实现（后续项）。测试见 `cli/test/daemon.test.mjs`（保活复用、TLS 会话票据复用、DNS 共享、WS 帧/关闭码/背压、鉴权拒绝、空闲退出、版本/指纹重启、fallback 回退）与 `cli/test/daemon-e2e.test.mjs`（`exec`/`--json-stream` 大输出/`ls`/`--timings` 经 daemon 与直连结果一致、`EDGESSH_NO_DAEMON`/`--no-daemon` 跳过、daemon 不可用回退直连）。

### `cli/lib/queries.mjs`：CLI 只读查询（C6）

CLI 新增 `snippets list|show`、`keychain list|show|diagnostics`、`recordings list|show`、`health <host>` 与 `forward-rules list`，全部只调用现有 `GET` 路由（`/api/snippets`、`/api/snippets/<id>`、`/api/keychain`、`/api/keychain/diagnostics`、`/api/recordings`、`/api/recording/<id>`、`/api/host-health/<hostId>?range=…`、`/api/forward-rules`），不建立 SSH/DO 会话、不写 D1，也不提供导出/写操作。请求、参数校验、分页/截断与人类可读/`--json` 格式化集中在 `cli/lib/queries.mjs`，复用 `Client.request` 的认证缓存、step-up、daemon 与错误分类，并在 `--timings` 中增加只读 `query` 阶段（仅 stderr）。服务端 `src/worker.ts` 对 `GET /api/snippets*` 要求 `read` 令牌动作（写操作仍为 `manage`），`src/accounts/snippets.ts` 的 `snippetsRoute` 新增单条 `GET /api/snippets/<id>`（返回 `{ snippet }`，未命中 404；列表仍返回 `{ snippets }`）。密钥链无单条详情路由，CLI `keychain show` 按 `GET /api/keychain` 列表过滤，输出经白名单仅保留公开元数据（绝不包含 `privateKey`/`passphrase`）；`keychain diagnostics` 复用 `GET /api/keychain/diagnostics`（`manage` + 启用 MFA 时 step-up），并把服务端口令状态字段映射为 `passphraseState`。`recordings show` 只输出元数据与事件计数摘要；`health` 的名称选择器先经 `GET /api/hosts` 解析为 UUID；`forward-rules list` 仅保留规则元数据字段。测试见 `cli/test/readonly-queries.test.mjs`、`tests/snippets.test.ts` 与 `tests/cli-tokens.test.ts`。

### `src/mcp/` 与 Remote MCP

Worker 在独立命名空间 `/mcp` 提供无状态 Remote MCP（Streamable HTTP，JSON-RPC 2.0），不经过 Cookie / CORS / `/api/*` 路由；`src/worker.ts` 在健康检查后把 `/mcp` 交给 `mcpRoute()`，把 `/.well-known/oauth-protected-resource`（及 `/mcp` 变体）交给 `mcpDiscoveryRoute()`，请求体、方法、Content-Type、Accept 与协议版本错误均在 MCP 层处理，未知错误仍走现有 Worker 可观测性分类（`route: 'mcp'`）。

- `src/mcp/protocol.ts`：声明 22 个工具（`exec`、`ls`、`read`、`get`、`put`、`forward`、`hosts`、`session`、`runbook`、`health`、`recordings`、`audit`、`history`、`scheduled`、`scheduled_run`、`ops`、`backups`、`snippets`、`keychain`、`alert_channels`、`folder_exports`、`forward_rules`）的 JSON Schema `inputSchema`、协议版本（`2025-06-18`/`2025-03-26`/`2024-11-05`）与 JSON-RPC 结果/错误辅助函数。工具定义不包含任何凭据或主机信息。
- `src/mcp/limits.ts` / `src/mcp/encoding.ts`：集中定义 MCP 输出（2 MiB）、stdin（512 KiB）、SFTP 单文件（4 MiB）、请求体（8 MiB）、超时（600 秒）、探测主机数（10）、审计条数（50）、snippets 内容截断（16 KiB/字段，列表 1–50/页）、keychain 公钥/证书截断（4 KiB/8 KiB，列表 1–100/页）与 folder_exports 列表（1–50/页）上限，以及分块 base64/UTF-8 编解码。D6 只读工具（`alert_channels`/`folder_exports`/`forward_rules`）实现集中在 `src/mcp/readonly-tools.ts`。
- `src/mcp/discovery.ts`：RFC 9728 公开发现元数据（`resource` 为 `<origin>/mcp`，origin 优先 `APP_ORIGIN`、缺省回退请求 URL origin；`bearer_methods_supported: ["header"]`、`scopes_supported` 为实际 CLI 令牌操作名、`authorization_servers: []` 如实声明无 OAuth 授权服务器/DCR 端点），以及 401 的 `WWW-Authenticate: Bearer realm="edgessh-mcp", resource_metadata="<origin>/.well-known/oauth-protected-resource"` 指引；两个 well-known 路径公开、无需账号认证，套用安全响应头与 no-store。
- `src/mcp/server.ts`：`mcpRoute()` 只接受 POST（GET/DELETE 等明确 405 + `Allow: POST`；GET 不提供主动推送 SSE，DELETE 不维护会话）、`Content-Type` 仅 `application/json`/`application/jsonrpc`（否则 415）；按 `Accept` 协商：含 `text/event-stream`（q 不低于 JSON）时返回单条 `event: message` + `data: {...}` SSE 事件后结束，含 JSON 或未指定/通配时返回 JSON，两者都不支持返回 406；通知返回 202 空响应体；验证 `MCP-Protocol-Version`（支持列表内回显、未知/空 400），响应头带 `MCP-Protocol-Version`、`Vary: Accept` 与 `Cache-Control: no-store`。用 `Authorization: Bearer <CLI 令牌>`（或 `X-MCP-Authorization`）经 `workspaceState` + `verifyCliToken` 鉴权（2 次 D1 读，复用 60 秒 `last_used_at` 节流），401 附发现元数据指引；S10 IP/账号限流与原有错误映射保持。`initialize`/`ping`/`tools/list` 直接返回协议结果；`tools/call` 做参数校验、按 `TOOL_ACTIONS` 检查令牌操作与主机范围、写 `mcp.tool.call` 审计（`target_type=mcp`、`target_id=<工具名>`、来源 `requestAuditSource` 即 `cli:<名称>`），再执行工具。
  - `exec`/`ls`/`read`/`get`/`put`：通过 `hostSessionContext()` 读取目标主机密文并在 Worker 内组装 `SSHConnectionConfig`（含跳板机链与信任元数据，不信任客户端目标），用 `newUniqueId()` + `locationHint` 调 DO 内部路由 `/mcp-exec` 或 `/mcp-sftp`（`x-account-id`/`x-host-id`）。
  - `hosts`：复用 `listHostMetadata()`（只解密账户级元数据索引）并按令牌 `hostIds` 过滤，可选 `probeHostTarget()` 探测前 10 台；`health`/`recordings`/`audit`/`history`/`scheduled`/`scheduled_run`/`ops`/`backups` 复用既有只读或 `batchRoute`/`scheduledRoute`/`opsStatusRoute`/`backupsRoute` 路径，关闭只读路径中的维护写入与过期清理。
  - `forward`：复用 `forwardRulesRoute()` 保存一条规则（Remote MCP 无状态，不保持活隧道）。
  - `snippets`：调用 `listSnippetsReadOnly()`（`src/accounts/snippets.ts`）只读查询当前账户片段，不初始化默认库、不写 D1；列表返回摘要与分页，按 `id` 读取时 `command`/`runbook` 各按 16 KiB 字节上限截断并标记。
  - `keychain`：只读 `readMetadataIndex()`（`src/accounts/metadata-index.ts`，不回填）并仅在索引缺失/过期时解密对应密钥行，只提取名称/公钥/指纹/证书元数据，永不返回私钥或口令；公钥/证书按 4 KiB/8 KiB 截断并标记。
  - `session`：要求 `manage` 操作，单条 SELECT 读取 `audit_log` 最近记录并派生 `session.create` 会话列表。
  - 工具执行错误以 MCP 结果 `isError: true` 返回（HTTP 200）；认证/越权/主机不存在分别映射 401/403/404 JSON-RPC 错误；SSE 模式下 HTTP 200 的 JSON-RPC 结果/错误均以单条事件输出。
- `src/backend/mcp-driver.ts`：`VirtualWebSocket` 实现 `send`/`close`/`serializeAttachment` 与带超时的异步帧队列；`driveExec()` 与 `driveSftp()` 实现 exec 的 stdin 分块/EOF/输出确认（每 256 KiB ack）与 SFTP `ls`/`read`/`get`/`put` 的请求/二进制分块/上传进度握手，并拒绝未受信任的 `host_key`、处理 `error`/`sftp_error`/`sftp_closed` 与超时/超限。
- `src/backend/durable-object.ts` 的 `handleMcpSession()`：`/mcp-exec` 与 `/mcp-sftp` 校验方法、账号归属、连接模式与 SFTP 操作结构后，使用虚拟 WebSocket 调用现有 `ConnectionPipeline.establish()`（复用密钥链解析、跳板机链、SSRF 校验与 `SSHSession`/SFTP 控制器），驱动完成即 `cleanup()` 并清理临时 `account-id`。每次工具调用都是一次性会话，不保持交互终端或长连接，不新增持久化状态、D1 表或后台任务；测试见 `tests/mcp.test.ts`。

### `src/accounts/metadata-index.ts`：每账户加密元数据索引

主机/密钥链的**列表展示元数据**不写入 `hosts`/`keychain` 的明文列（迁移 `0010`），而是合并为每账户一行、AES-256-GCM 加密的 `account_metadata_index`（迁移 `0016`）。`metadata-index.ts` 负责该索引的加载、写入（乐观并发）与按需同步：

- **结构**：`account_id` 主键、`encrypted_payload`（复用 `v2.<kid>.<iv>.<ct>` 密文格式）、`version`（乐观并发）、`updated_at`。明文 JSON 为 `{ v: 1, hosts: Record<hostId, { updatedAt, metadata, keychainRefs, locationCheckedAt }>, keychain: Record<keychainId, { updatedAt, metadata }> }`，只含公开元数据白名单（不含密码/私钥/口令/跳板机凭据）与删除引用扫描所需的 host→keychain 引用关系。
- **AAD**：`edgessh:v2:<kid>:<accountId>:metadata-index:v1`（常量 `METADATA_INDEX_AAD_ID` 定义在 `src/accounts/crypto.ts`，避免 scripts 的 NodeNext 配置拉入 Bundler 风格 import 链）。绑定账户（防跨账户重放）、固定用途（防与主机 UUID / `keychain:<id>` / `snippet:<id>` 等密文互换）与内容格式版本（`v1`）；行级 `version` 不进入 AAD，由 SQL `WHERE version = ?` 保证不覆盖并发写入。
- **读取路径**（`GET /api/hosts`、`GET /api/keychain`、CLI 令牌 hostIds 范围过滤、密钥链删除引用扫描）只解密这一份索引（一次 AES-GCM），不逐条解密凭据载荷、不读明文元数据列。条目 `updatedAt` 与行 `updated_at` 不一致时按需回退解密该行并同步索引（自愈），单行失败只跳过该行。
- **写入路径**：主机/密钥链 CRUD 与 location/system/host-key 更新在凭据写回成功后调用 `syncHostIndexEntry` / `syncKeychainIndexEntry`（`updateMetadataIndex`：load → apply → store，最多 4 次重试；`INSERT OR IGNORE`（首写 version=1）或 `UPDATE ... WHERE version = ?` 且 `version = version + 1`）。写入失败返回 `persisted:false` 不抛错，不回滚已存凭据一致性，下次读取按行 `updated_at` 自愈。
- **条件请求（S20）**：`GET /api/hosts` 对当前账户（含 CLI 令牌 `hostIds` 范围过滤后的结果）返回稳定强 ETag（`src/accounts/host-etag.ts`：SHA-256 摘要，输入含账户 ID、数量与按 `id` 排序的完整响应主机列表，因此跨账户不命中，增删改、导入、批量操作及位置/系统信息等任意响应字段变化都会改变 ETag）。请求带 `If-None-Match` 时解析 `*`、逗号分隔多值与 `W/` 弱标签并做弱比较：命中返回 `304 Not Modified`、空 body、相同 `ETag` 与 `Cache-Control: private, no-cache`；未命中或无条件请求返回 `200` + ETag + 同缓存头。304 之前仍按既有路径只读元数据索引并触发有界位置回填；后端不解析请求体之外的额外头，CLI/其他客户端忽略 ETag 即可。
- **惰性回填**：`ensureMetadataIndex` 在索引缺失/损坏时用 `buildMetadataIndexFromRows` 构建（优先 0010 明文列，缺失行回退解密载荷一次，单行失败跳过），经 `updateMetadataIndex` 仅补缺失条目；持久化成功后 `clearPlaintextMetadataColumns` 把旧明文元数据列置 NULL（保留列结构以便回滚，不立即 `DROP COLUMN`）。

密钥轮换 `scripts/rekey.ts` 的 `ENCRYPTED_TABLES` 已包含 `account_metadata_index`（`idColumn: 'account_id'`、AAD 固定为 `METADATA_INDEX_AAD_ID`），`npm run rotate:encryption` 会一并把索引重加密为新写密钥。设计、AAD 与回填/回滚说明见[安全文档](/reference/security)「加密元数据索引」。

### `src/accounts/recording.ts`：会话录制与回放

`SessionRecorder` 是挂在 `SSHSession` 上的旁路输出录制器，仅在 `connect` 消息显式 `record: true` 且 `RECORDING_ENABLED` 未关闭时创建（`ConnectionPipeline` 根据 DO 存储的 `account-id` 与 `hostId` 构造 `RecordingContext`）。它只接收终端输出与 `exec` stdout/stderr，不接触输入、凭据、MFA、命令或环境变量；文本先经 `redactRecordingText` 尽力脱敏，再按 UTF-8 ≤4 KiB 事件切分，按约 8 KiB 批量在队列中串行 flush（单次大输出也会在 flush 内分批），逐片以 `encryptBytes`（AES-256-GCM `v2` 格式，AAD context `recording:<id>:<index>`）加密后写入 R2 `RECORDINGS` 或回退 D1 `recording_chunks`。元数据只在 `finalize()` 时单条写入 `recordings`；会话关闭时通过 `state.waitUntil` 异步收尾，录制失败不影响 SSH 会话。单会话/账户配额与保留期由 `recordingLimits()` 解析环境变量并在首次 flush 时读取一次账户已用总量；`purgeExpiredRecordings()` 在列表/读取时惰性删除过期 R2 对象、D1 分片与元数据行。`recordingRoute()` 实现 `GET /api/recordings`、`GET /api/recording/<id>` 与 `GET /api/recording/<id>/export`：要求会话或 CLI `read` 操作，按账户隔离，并对受限主机范围的 CLI 令牌按录制 `hostId` 过滤；`getRecording()` 逐片解密并校验事件结构，跨账户/过期返回 404。导出端点复用同样的存在性/主机范围校验，额外在 MFA 启用时调用 `requireStepUp()` 并写 `recording.export` 审计，随后由 `createRecordingAsciicastStream()` 逐分片解密并经约 16 KiB 批次流式输出 asciicast v2（序列化纯函数位于 `src/accounts/recording-asciicast.ts`：header `version:2`/80×24/时间戳/通用标题，事件 `[time,"o",data]`、毫秒→秒换算、JSON 单行转义、安全文件名），响应 `Cache-Control: no-store` 与 `Content-Disposition: attachment`，空事件仅输出 header，不新增 Cron/DO 且内存只保留单个分片与批次。前端 `features/recordings/page.ts` 的 `RecordingsPage` 懒加载列表并复用 xterm 按事件时间戳回放（播放/暂停/重播、1×/2×/4×），`show()` 加载、`hide()` 暂停；`features/recordings/export.ts` 调用导出接口（403 `step_up_required` 时自动二次验证并重试，随后清除单次令牌）并触发 `.cast` 下载。CLI `record export` 复用 `Client.download()` 与 `EDGESSH_STEP_UP_CODE` step-up。迁移 `0020` 创建 `recordings` 与 `recording_chunks` 表。

### `src/exports/folder-export.ts` 与 `src/backend/folder-export-runner.ts`：大目录后台导出（B2）

同步目录 ZIP（`/api/sftp-download` 的 `kind=folder`）保持 64 MiB 上限；更大的目录由 `folderExportRoute()` 提供 `POST /api/folder-exports`（创建，202）、`GET /api/folder-exports[?hostId=]`（列表）、`GET /api/folder-exports/<id>`（状态/进度）、`GET /api/folder-exports/<id>/download`（Range/ETag 下载）、`POST /api/folder-exports/<id>/cancel` 与 `POST /api/folder-exports/<id>/retry`。任务元数据在 D1 `folder_exports`（迁移 `0027`，加密列迁移 `0029`），状态 `pending → running → ready / failed / cancelled / expired`；ZIP 明文在写入现有 `BACKUPS` R2 桶的 `exports/<accountId>/<taskId>.zip` 前由 `folder-export-crypto.ts` 按 1 MiB 分块 AES-256-GCM 流式加密（64 B 魔数/版本头、每块 nonce 含 salt+块号、AAD 绑定账户/任务/参数/块号；随机文件密钥用 `v2` 信封包装存 D1 `folder_exports.encryption_key`），与 `backups/` 前缀及 `RECORDINGS` 桶隔离；下载按明文 Range 仅读取并解密覆盖块，旧 `encryption='none'` 明文行仍兼容直读。`folderExportLimits()` 解析 `FOLDER_EXPORT_MAX_BYTES`/`FOLDER_EXPORT_MAX_FILES`/`FOLDER_EXPORT_QUOTA_BYTES`/`FOLDER_EXPORT_CONCURRENCY`/`FOLDER_EXPORT_RETENTION_HOURS` 并收敛到硬上限；`assertExportCapacity()` 对进行中任务按 `max_bytes` 预留、就绪任务按 `size_bytes` 计入账户配额，超限返回 429。`purgeExpiredFolderExports()` 不依赖新 Cron，在每个路由入口按账户有界清理（每次 ≤200 条）：先删除 R2 对象，再按状态转为 `expired`/`failed` 或删除终态行。创建/重试/下载在启用 MFA 时调用 `requireStepUp()`，CLI 令牌按 `read`/`sftp` 与 `hostIds` 过滤，写 `folder_export.create`/`download`/`cancel`/`retry` 审计。Worker 通过 `SSH_SESSIONS.newUniqueId()` 新建一次性 DO 并 `POST /folder-export` 派发（携带 `x-account-id`/`x-host-id` 与连接配置）；`SSHSessionDO.handleFolderExport()` 校验任务归属与 `pending` 状态后，用 `state.waitUntil()` 运行 `runFolderExportTask()`，立即返回 202。执行器复用 `ConnectionPipeline.establishHeadless()` 建立无头 SSH 会话，经 `attachSftpChannel()`（`VirtualWebSocket`）附着 SFTP，调用 `ssh.openFolderExport()` 按任务上限扫描并产出 store 模式 ZIP 分块；`ReadableStream` 每次 `pull` 拉取一块、按节流间隔把 `processed_bytes`/`processed_files` 写回 D1 并查询任务是否被取消，运行时支持 `FixedLengthStream` 时用固定长度包装后交给 `BACKUPS.put()`；成功后校验写入字节数与声明大小一致并写 `ready`/`etag`/`expires_at`，任何失败或取消都会删除半成品对象并写 `failed`/`cancelled`。前端 `folder-export-controller.ts` 懒加载 `folder-export-api.ts` 管理任务列表、1.5 秒轮询、取消/重试与 step-up 感知下载（优先 File System Access API 流式写盘，否则 Blob 下载）。

### `src/backups/snapshot.ts` 与 `src/backups/route.ts`：云端加密备份与一键恢复（C5 / C1）

`snapshot.ts` 负责 R2 快照的收集/加密/解密/保留清理与 C1/C5 恢复：`collectSnapshotData()` 按账户读取 `hosts`、`keychain`、`snippets`、`forward_rules`、`scheduled_jobs` 并逐行解密为 `edgessh-backup-data` JSON（各表分别有 200/100/200/200/200 条硬上限，任何越限或解密失败整体失败不截断；主机条目 C5 起额外携带 `tags`、`hostPublicKey`、`locationHostId`），`encryptSnapshot()` 用 `ENCRYPTION_KEYS` 当前写密钥以 `v2` AES-256-GCM（AAD 绑定账户与 `backup:snapshot:v1`）封装为 `edgessh-r2-backup` wrapper 写入 `backups/<accountId>/<jobId>.json`，`runBackupSnapshot()` 写 `backup_jobs` 元数据并按 `CRON_BACKUP_RETENTION` 清理旧份（手动/定时共用）。恢复侧：`readBackupSnapshot()` 先按 `(id, account_id)` 查 `backup_jobs`（不存在/跨账户统一 404）再读 R2 对象（信封 >48 MiB 拒绝），`decryptSnapshotEnvelope()` 校验外层/内层格式、显式拒绝过新的 `version`、账户归属、`v2` 密文认证与明文 ≤32 MiB；`validateRestoreData()` 对五表条目做结构复核（含主机 `tags`、`hostPublicKey`、`locationHostId` 的格式与上限）；`buildRestorePlan()` 只读构建按 ID 对账（`hosts`/`keychain`/`snippets`）与全删重建（无稳定 ID 的 `forward_rules`/`scheduled_jobs`）的计划与 `{ current, snapshot, toAdd, toUpdate, toDelete }` 摘要（旧格式快照缺少自动化三段时保持该表现状；主机缺 `id` 时生成新 ID；密钥链按私钥重新派生公钥/指纹，带口令时沿用 `keychain-validation` DO），所有重新加密在写入前完成；`applyRestorePlan()` 按 `keychain → hosts → snippets → forward_rules → scheduled_jobs` 的顺序分表调用 D1 `batch()`（每表批内原子，跨表失败保留已提交前置表并抛出由路由写失败审计），并在 `keychain`/`hosts` 批内清空 0010 遗留明文元数据列（确保 `account_metadata_index` 重建时解密恢复后的载荷）；随后尽力清理当前账户 `host_certificates`（整体清空、证书到期重新观测）、被删主机的 `cron_host_status`/`host_health_state` 与删除 `account_metadata_index`（读取路径自愈重建），并确保恢复片段时 `snippet_libraries` 标记存在；`hosts`/`keychain`/`snippets` 保留快照源 ID 使跨表引用成立，主机恢复时还原 `tags`/`hostPublicKey` 并丢弃悬挂或自引用的 `locationHostId`（`location` 重置为 `null`，放置按 `sessionPlacement`/GeoIP 重新推导），`forward_rules`/`scheduled_jobs` 生成新 UUID 并保留主机/片段引用，`once` 调度已过执行时刻时以禁用恢复（`next_run_at=NULL`）。`route.ts` 暴露 `GET/POST /api/backups`、`POST /api/backups/:id/download`、`POST /api/backups/:id/restore`（body `{ confirm: true, dryRun?: boolean }`，缺 `confirm` 400，`manage` 权限，MFA 时 `requireStepUp()`，dryRun 只返回摘要不写库；预检失败不写 D1/审计，仅写入阶段失败记录 `backup.restore` 失败审计，成功也写 `backup.restore` 经 S6 哈希链追加，迁移 `0031_audit_details.sql` 的 `details` 列保存 JSON `{ ok, snapshotId, tables, error? }`（快照 ID 与各表计数；仅非空时追加到哈希规范序列末尾，旧记录哈希不变，篡改/删除详情触发 `hash_mismatch`）；恢复绝不触碰 `audit_log` 既有行/`workspace_state`/`workspace_security`/`cli_tokens` 等快照外表）与 `GET /api/backups/:id/preview-restore`（等价 dryRun、`manage`、不要求 step-up）。`src/rate-limit.ts` 将恢复与预览路由映射到 S10 账号+IP 维度规则 `backup-restore`（10 次/分钟，与 S20 `host-status-batch` 独立命名空间共存）；`src/shared/audit-actions.ts` 与前端 `audit-format.ts` 注册 `backup.restore`。迁移 `0031_audit_details.sql` 新增 `audit_log.details`（其余复用 `0022_backup_jobs.sql` 与现有表）；快照格式、恢复语义与安全边界见[云端加密备份](/features/c5-backup-r2)，测试见 `tests/backup-crypto.test.ts` 与 `tests/backup-restore.test.ts`。

### `src/accounts/audit-chain.ts` 与 `src/backend/audit-chain-do.ts`：审计哈希链

`canonicalAuditRecord()` 以固定顺序 JSON 数组序列化审计字段，`computeAuditHash()` 用当前加密密钥经 HKDF（`audit-chain:v1`）派生的 HMAC-SHA256 计算 `hash`；`computeAuditChainFields()` / `computeAuditChainFieldsBatch()` 根据链头为单条或一批记录连续生成 `seq`/`prevHash`/`hash`/`keyId`。`recordAudit()` 优先调用 `AUDIT_CHAIN` Durable Object 的 `/append`，`recordAuditBatch()`（批量执行、危险命令、定时批量）调用 `/append-batch` 在单次调用内分配连续 `seq` 并串联哈希，由 `AuditChainDO` 的 Promise 队列串行化同一账户的单条与批量写入，链头保存在 DO storage，缺失时从 D1 `audit_chain_heads` 恢复；无绑定或测试环境使用 isolate 内按账户串行化的回退链头与回退队列。单条写入复用 `insertChainedAudit()` 的单条 `INSERT INTO audit_log`，批量写入复用 `insertChainedAuditBatch()` 在单次 D1 batch（不可用时逐条）中写入多条带链 `INSERT`，D1 的 `AFTER INSERT` 触发器 `audit_log_chain_head` 同步更新 `audit_chain_heads`；DO 写入失败时返回错误且不推进链头，调用方保持 fail-safe（只记录 `audit.write_failed` 日志，不破坏主操作）。`verifyAuditChain()` 按 `seq` 读取全部带链记录，校验序号连续、`prev_hash` 衔接、HMAC 重算（按 `key_id` 选择保留的密钥，未知密钥报告 `unknown_key`）、链头匹配，并把 `seq IS NULL` 的旧记录计入 `legacy`；存在 legacy 行时返回 `valid: false`、`needsAttention: true` 且 `reason` 包含 `legacy_rows:<n>`（篡改时包含 `tampered:<m>`），保留窗口裁剪后链首 `seq > 1` 时报告 `trimmed`。绑定 R2 归档时，`verifyAuditChain()` 还会按 `from_seq` 读取 D1 `audit_archives` 清单，逐份从 R2 拉取 `audit/<accountId>/<archiveId>.json`、用 `decryptAuditArchiveBody()` 解密并校验行数/序号/锚点/逐条 HMAC，核对归档之间以及归档↔D1 的 `prev_hash` 衔接，返回 `archived`/`archivedVerified`/`archiveCount`/`archivePruned`/`archiveStartSeq`/`archiveEndSeq`/`archiveComplete`/`archives`/`archiveErrors`；归档缺失/不可用/篡改/断链以 `archive_missing`/`archive_unavailable`/`archive_tampered`/`archive_chain_broken` 报告。`GET /api/audit/verify`（Worker 中要求浏览器会话或 `manage` CLI 令牌）与 CLI `edgessh audit verify` 暴露校验结果（CLI 对失败/告警输出原因并以 4 退出）。设计细节见[安全文档](/reference/security)「审计日志」。

### `src/accounts/audit-archive.ts`：审计日志自动归档（C2）

`runAuditArchiveTask()` 在每小时 Cron（`runCron()`，启用了巡检或绑定了 R2 桶时运行，不改变既有 cron 任务键）与 `POST /__cron` 中执行；`runAuditArchiveForAccount()` 以 D1 `audit_log` 行数超过 `AUDIT_LIMIT` 为阈值，按 `created_at ASC, rowid ASC` 读取最旧批次（每批 `AUDIT_ARCHIVE_BATCH_SIZE`，默认 300、最大 500），校验批次内 `seq`/`prev_hash` 连续（异常时中止且不删行），生成 JSONL 明文并用现有 `v2` 信封（AES-256-GCM + `ENCRYPTION_KEYS` 轮换，AAD `edgessh:v2:<kid>:<accountId>:audit:archive:v1:<archiveId>`）加密为外层 JSON wrapper，写入 `audit/<accountId>/<archiveId>.json`（优先 `BACKUPS`，回退 `RECORDINGS`）；随后 `INSERT INTO audit_archives` 记录 `from_seq`/`to_seq`、锚点 `prev_hash`/`first_hash`/`last_hash`、行数、字节数、`bucket`、`kid` 与 `created_at`；清单成功后按 id 删除本批 D1 行（含同批 legacy 行）。任一步失败都不删除 D1 行：清单写失败会回滚删除已上传 R2 对象，R2 put 失败不写清单；清单成功但 D1 删除失败时下一轮先按清单范围清理残留 D1 行再继续。`AUDIT_LIMIT=1000`（等于硬上限）时保留目标下移一批余量，先归档再删除。迁移 `0030_audit_archives.sql` 把 `audit_log_trim` 触发器改为仅在硬上限 1000 兜底，绑定 R2 时 `syncAuditRetention()` 与清理任务不再提前删除未归档行（无 R2 时保持原裁剪语义）。保留期清理 `pruneAuditArchives()` 按 `AUDIT_ARCHIVE_RETENTION_DAYS`（默认 365）与 `AUDIT_ARCHIVE_RETENTION_COUNT`（默认 1000）先 `bucket.delete()` 对象，成功后再 `UPDATE audit_archives SET pruned_at`（保留清单哈希锚点）；每轮每账户最多清理 50 份。`GET /api/audit/archives` 列表与 `GET /api/audit/archives/:id/download` 解密下载（`readAuditArchive()`，`application/x-ndjson`，明文下载上限 16 MiB）共用既有审计路由鉴权（`manage` 令牌），按账户隔离，下载成功写 `audit.archive.download` 审计。

### 前端路由与模块边界

`frontend/src/app/routes.ts` 定义路径与参数（`/`、`/connect/:hostId`、`/workspace`、`/files`、`/snippets`、`/forward`、`/keychain`、`/agent-cli`、`/recordings`），`router.ts` 处理 History API 前进/后退、内部链接拦截和异步守卫（文件传输确认、离开工作台断开）；`navigation.ts` 负责认证启动、登录失效、路由到 `AppShell` 页面切换的映射，以及直达连接的单主机读取与失败恢复。路由激活时由导航器写入 `body[data-route]`（`connect` 映射为工作台样式），页面 CSS 与快捷键只读取该路由状态，不再保留旧的 `data-view` 兼容壳。`features/hosts/store.ts` 集中管理主机列表、凭据保存后的刷新、主机密钥指纹以及 `GET /api/hosts/:id` 单主机查找，首页列表与直达路由共用同一份状态。

`main.ts` 只保留入口装配：主机存储、认证启动、导航、PWA、语言/主题全局按钮与共享认证提示对话框；`app/language-bootstrap.ts` 在首帧写入语言属性，`app/language.ts` 与 `app/toast.ts` 提供可重复应用的通用语言属性和全局提示工具，懒加载页面挂载后沿用同一套状态。首页、文件页、代码片段、端口转发、密钥链、Agent CLI 与录制回放页通过 `AppShellPageLoaders` 在对应路由激活时动态 `import()`，其页面分别归属 `features/home/`、`features/files/`、`features/snippets/`、`features/forward/`、`features/keychain/`、`features/agent-cli/`、`features/recordings/`，所有管理页共用懒加载后的首页布局挂载点。认证后进入首页时，`AppShell` 在空闲回调中按主导航顺序后台装配文件、代码片段、密钥链、转发与 Agent CLI 管理页并保持隐藏挂载（文件页同时预取懒加载列表模块），点击主导航直接切换可见性，不再等待页面模块下载与构造；预加载失败静默跳过并在实际导航时重试，登录失效取消尚未开始的预加载，直达 `/workspace`、`/files` 等路由不触发首页后台预加载。工作台核心控制器（连接表单、SSH 会话、工作台外壳与按需装配的文件/进程控制器句柄）聚合在 `features/workspace/runtime.ts`，只在 `/workspace`、`/connect/:hostId`、`/files`、`/snippets` 或首页快捷连接需要时按需加载；首页首屏只下载首页模块，文件管理器/目录树与进程管理器拆出工作台初始运行时，分别由 `features/files/workspace.ts`、`features/processes/workspace.ts` 在 SFTP / 进程通道附着时动态装配（`/files` 独立页在进入时显式加载文件工作区），密钥链页随主导航后台预加载但安全中心、主机编辑与备份对话框仍在首次打开时加载，xterm 引擎及终端附加模块也独立于工作台运行时，只在进入终端视图时动态加载。文件页连接期间会把终端输出有界缓冲，切到工作台后挂载引擎、回放缓冲并补发真实尺寸，因此 `/files` 无需下载终端依赖。`AppShell` 缓存已加载页面、待应用的主机/账号/通知状态，并用激活序号避免慢加载页面覆盖新路由；`styles/dashboard.css` 作为全局配色/共享弹窗主题在主入口静态引入，保持位于 `styles/style.css` 之前，避免懒加载 CSS 反超共享样式顺序；`styles/workspace.css` 由 `runtime.ts` 静态引入，随工作台运行时按需加载，首页与管理页不再下载终端/文件/进程样式。`index.html` 仅保留通用外壳（顶栏、PWA 入口、网络横幅、全局提示区）与跨首页/工作台共用的主机密钥和交互验证对话框；首页外壳模板位于 `features/home/view.ts`，主机编辑/备份模板分别位于 `features/hosts/view.ts`、`features/hosts/backup/view.ts`，密钥链、Agent CLI、安全对话框、代码片段与转发页模板各自在功能目录的 `view.ts`，工作台模板由 `features/workspace/view.ts` 组合连接面板（`connection-panel-view.ts`）、终端与页签主区（`workspace-main-view.ts`）及结束确认对话框，文件面板模板归属 `features/files/view.ts`，进程面板与确认结束对话框模板归属 `features/processes/view.ts`，进程管理器位于 `features/processes/manager.ts`（控制报文处理与面板交互），延迟加载与附着地址/语言状态缓存由 `features/processes/workspace.ts` 负责，进程 WebSocket 的地址校验、意外断开后的指数退避重连与控制帧发送拆在 `features/processes/process-connection.ts`，进程表格排序、行渲染与资源指标动画拆在 `features/processes/process-view.ts`，结束确认/请求去重/结果回显位于 `features/processes/kill-dialog.ts`，进程快照校验、格式化与 Time 解析等纯函数位于 `features/processes/model.ts`，静态元素索引在 `features/workspace/elements.ts`，其余按职责拆在 `features/workspace/`：

- `session.ts`：SSH 会话状态机（WebSocket、票据授权、重连、终端输入输出、状态与计时器）；状态标签、连接按钮、子标题、链接加载态与文件页同步的 UI 呈现拆在 `session-status-view.ts`；控制消息分发、交互验证/主机密钥提示、连接参数与重连工厂分别拆在 `session-messages.ts`、`session-prompts.ts`、`session-connection.ts`，自动重连管理器生命周期与日志事件分发拆在 `session-reconnect.ts`（SSH 重连在 WebSocket 打开后仍等待 SSH 会话 `ready` 才确认成功，握手前的可重试失败按 1/3、2/3、3/3 累计并在耗尽后停止），会话票据申请拆在 `session-ticket.ts`，在线时长计时与周期 ping 拆在 `session-timers.ts`，共享类型与依赖契约位于 `session-types.ts`。
- `connection-form.ts`：连接表单状态、凭据隔离、密钥文件与表单事件绑定；表单字段校验拆在 `connection-validation.ts`，连接历史的凭据回填/保存/删除/指纹与系统信息持久化拆在 `connection-history.ts`，历史卡片渲染拆在 `connection-history-view.ts`，元素与依赖契约位于 `connection-form-types.ts`。
- `connection-link.ts`：连接链接的安全预填参数读取与 `/workspace` 链接生成；不读取凭据、命令或自动连接参数。
- `terminal-ui.ts`、`network-metrics.ts`、`chrome.ts`、`theme.ts`：终端装配、网络速率、工作台页签/事件流与明暗配色；`terminal-ui.ts` 只在首次需要终端时动态导入 xterm、xterm 样式表、附加组件与 `features/terminal/` 控制器，并负责未加载期间的输出缓冲、主题/字号/连接状态同步，终端细项位于 `features/terminal/`；其中搜索控制器 `search.ts` 进一步把 `@xterm/addon-search` 推迟到首次打开搜索面板时再加载，右键菜单与剪贴板读写位于 `clipboard.ts`，复制/剪切/粘贴快捷键、原生 paste 事件与 Clipboard API 回退协调拆在 `clipboard-shortcuts.ts`。
- `view.ts`、`elements.ts`：工作台视图模板字符串与元素索引；模板在入口装配阶段挂载到 `#app` 后再收集元素。
- `connection-types.ts`、`ui-state.ts`、`ws-reconnect.ts`：连接状态类型、面板控件状态解析与 WebSocket 重连管理。
- `features/keychain/select.ts`：密钥下拉填充的轻量共享工具，避免连接表单与主机编辑静态引入密钥链页面模块。
- `shared/i18n.ts`：中英文文案表、消息翻译与服务端事件文本；`shared/auth-prompt.ts`、`shared/step-up.ts`、`shared/webauthn.ts`、`shared/login-mfa.ts` 承载跨页面认证、Passkey 与二次验证对话框，`shared/cloud-api.ts` 是 Worker API 客户端。

首页拆为 `features/home/home-page.ts`（视图模板与配色定义在 `features/home/view.ts`，配色选择器在 `features/home/palette-picker.ts`，地球视图在 `features/home/globe.ts`）与 `app/shell.ts`：`HomePage` 只同步组合首页模板与首屏控制器，主机编辑、备份恢复和安全中心对话框都在首次打开时再动态加载模板与控制器，主机编辑器由 `features/hosts/editor-loader.ts` 延迟挂载；`AppShell` 负责挂载内嵌页面、切换首页/管理页/工作台可见性、顶部按钮与登录失效清理。主机列表渲染、命令面板、离线提醒、主机编辑表单与模板、状态探测队列、SSH 配置解析、连接测试、加密备份/恢复与图标分别位于 `features/hosts/list.ts`、`command-palette.ts`、`alerts.ts`、`status-alerts.ts`、`editor.ts`、`editor-loader.ts`、`view.ts`、`status.ts`、`ssh-config.ts`、`connection-test.ts`、`backup/dialog.ts`、`backup/view.ts`、`backup/client.ts`、`backup/crypto.ts`、`os-icons.ts` 与按需加载的发行版图标数据 `os-icon-data.ts`（仅在主机已有系统信息时动态加载并补全列表图标，避免首页首屏携带 `simple-icons` 路径数据），共享 SVG 图标在 `shared/icons.ts`。`HostStatusController` 只探测当前 `#host-list` 视口（含 80px 预取边距）内的主机，按批合并调用 `POST /api/hosts/status`（单批上限 50，超过自动分批；旧服务端返回 404/405 时串行回退单主机 `/api/hosts/:id/status`），使用单一 ±20% 抖动定时器（基础 30 秒）并在批量失败时指数退避（上限 5 分钟）；页面隐藏（`visibilitychange`）、离开首页或未认证时暂停并清除定时器，恢复可见时立即强制刷新一次。`HostListView` 负责行 DOM 与筛选，`HostAlertsController` 管理浏览器偏好和系统通知，`PalettePicker` 管理首页配色菜单，`HomeCommandMenu` 组装主机与快捷操作项。主机编辑对话框由 `editor.ts` 负责打开/保存/测试编排，SSH 配置导入在 `editor-ssh-import.ts`，Mesh 入网向导在 `editor-mesh.ts`，跳板机链表单与嵌套输入构建在 `editor-jump.ts`，共享 DOM 访问在 `editor-dom.ts`。

### 运维状态中心与告警渠道面板（C4 / C7）

`frontend/src/features/ops/`（`page.ts`/`view.ts`/`page.css`）懒加载挂载 `/ops` 运维状态中心，展示健康总览、离线事件、证书临期、巡检/定时任务与存储水位，按需调用 `getOpsStatus()`（S20 连接延迟观测由 Worker 统一附加 `Server-Timing`）。C7 在该页模板末尾放置 `#ops-alert-channels` 容器，由 `frontend/src/features/ops/page.ts` 在 `show()` 时动态 `import(/* @vite-ignore */ '/alert-channels-panel.js?v=1')` 加载独立 ES 模块 `frontend/public/alert-channels-panel.js` 并注入 `frontend/src/features/alert-channels/api.ts` 的 API 回调（复用 `cloud-api` 的认证、step-up 与 demo 拦截）；面板纯函数（表单校验、`formFromChannel` 留空语义、路由映射、双语文案与模板）与 DOM 控制器同文件导出，Node 单测直接导入验证。面板提供列表（掩码 URL、类型、启停、路由事件、最近测试结果）、新建/编辑（敏感字段留空保持不变）、启停、删除、测试发送与事件路由保存，文案提供中英文并监听 `<html lang>` 变化即时刷新。面板不进入 Vite 打包产物（不增加 `totalJs`/`totalCss` 与 `/ops` 懒加载 chunk），`frontend/src/app/rail-icons.ts` 把首页侧栏 4 个 lucide 图标拆为独立懒加载 chunk（仅打包静态引用的 4 个图标），使总 JS 预算保持在冻结上限内；`frontend/src/shared/demo-hosts.ts` 的 `demoApiResult` 为 `?demo` 模式提供内存渠道与路由演示数据（生产构建死代码消除）。
### 前端国际化（i18n）规范

前端界面支持中文（`zh-CN`，默认）与英文（`en`）双语，语言偏好保存在浏览器 `localStorage` 的 `workers-webssh.language`，由 `main.ts` 的全局语言按钮切换并派发 `edgessh:language-change` 事件：

- **动态文案**：在 `shared/i18n.ts` 使用 `bilingual(zh, en)`、`localized(zh, en)`、`translate([zh, en])` 或 `messageTranslation(...)` 返回当前语言的文本；成对的 `zh`/`en` 字段对象或 `[zh, en]` 元组由 `localize` / `translate` 读取。服务端返回的英文错误消息通过 `messageTranslation` / `SERVER_MESSAGE_TRANSLATIONS` 映射到中文。
- **静态 HTML 模板**：模板保留中文作为默认回退，并为每个用户可见文本节点或属性（`placeholder`、`aria-label`、`title`、`content`、`alt`）提供成对的 `data-i18n-zh` / `data-i18n-en`（属性写作 `data-i18n-<attr>-zh` / `data-i18n-<attr>-en`），由 `app/language.ts` 的 `applyLanguageAttributes` 统一应用；懒加载页面挂载或语言切换后必须重新应用。
- **禁止硬编码**：除翻译表（`shared/i18n.ts`）与仅用于本地 `?demo` 预览的 `shared/demo-hosts.ts` 外，前端源码不得出现未覆盖的用户可见中文硬编码。
- **审计与测试**：`scripts/i18n-drift-audit.mjs` 使用 TypeScript AST 扫描 `frontend/src` 全部 `.ts` 文件以及 `frontend/public/alert-channels-panel.js`（C7 告警渠道独立面板，使用 `data-zh`/`data-en` 与 `data-ph-zh`/`data-ph-en` 成对属性及 `L(zh, en)` 助手），检查未被双语助手覆盖的中文字符串/模板、缺失成对属性的静态模板、单语三元表达式与裸字面量；`tests/i18n-drift.test.ts` 断言 0 个未覆盖违规并校验审计器本身的正反用例；`tests/browser/i18n.spec.ts` 覆盖英文界面与运行时语言切换。新增页面或文案时必须同步满足审计并通过上述测试。

### `src/health/`：主机健康历史（N-6）

主机健康历史复用 `src/backend/host-status.ts` 的 TCP 探测能力，不重复实现 SSH 探测，也不在请求路径上写 D1：

- `src/health/host-health.ts`：纯领域逻辑（无 I/O）。定义范围 `24h`/`7d`/`30d`/`90d`、保留期 30–90 天（默认 90）、延迟直方图边界（25ms–10s，共 10 桶）、日聚合/周聚合/离线事件/状态模型；`applyHealthSample` 推进连续离线、离线事件开启/合并/关闭、跨天离线时长分摊、窗口在线率与告警状态机（连续离线 N 次提醒一次、恢复提醒、降级提醒与冷却、降级恢复）；`onlineRate`/`percentile`/`histogramPercentile` 计算在线率与 P50/P95 延迟；`buildHostHealthHistory` 生成前端趋势；`parseHostHealthRange`、`clampRetentionDays` 校验输入。
- `src/health/host-health-config.ts`：从 `env` 读取配置并夹取范围（默认关闭、每次最多 8 台、4 秒探测预算、60 分钟落库间隔、保留 90 天、离线阈值 3 次、在线率阈值 90%、窗口 12/最少 6 样本、冷却 30 分钟）。
- `src/health/host-health-cron.ts`：`scheduled` 入口 `runHostHealthCron`。关闭时直接返回；开启时查询主机列表，按 5 分钟时间槽确定性轮转选择最多 `HOST_HEALTH_MAX_PROBES` 台主机，分块探测（每块 4 台）后按账号发送到 `HostHealthDO` 的 `/ingest`（DO 缺失或失败时回退 `ingestHealthSamplesDirect` 批量写 D1），有告警时调用 Webhook，并通过 `host_health_meta` 每 24 小时节流执行一次保留清理。不新增 DO alarm；日志只输出受控事件与哈希主机标识。
- `src/health/host-health-do.ts`：`HostHealthDO` Durable Object（SQLite 存储）。串行处理 `/ingest` 与 `/flush`；在 DO 存储中按主机维护状态、日聚合增量与离线事件（`state:<hostId>`、`daily:<hostId>|<day>`、`event:<eventId>`），跨重启可从 D1 恢复状态；当距上次落库超过 `flushIntervalMs`（默认 60 分钟）或待写键达到 400 时，调用 `flushHealthBuffer` 以 `env.DB.batch` 批量 UPSERT 日聚合/事件/状态并删除 DO 中的已落库键，避免逐请求或逐采样写 D1。
- `src/health/host-health-store.ts`：D1 持久化与查询。`loadHostHealthStates`、`flushHealthBuffer`（读取既有日聚合后用 `mergeDailyDelta` 合并再 UPSERT，保证多次 flush 累加）、`ingestHealthSamplesDirect`（DO 回退路径）、`queryHostHealthHistory`（主机归属 + 日聚合一条索引查询，离线事件一条索引查询）、`cleanupHostHealth`（每批最多 500 行的有界过期清理）、`readHostHealthMeta`/`writeHostHealthMeta`。
- `src/health/host-health-webhook.ts`：告警 Webhook 构造与发送。自动识别 generic/Feishu/Slack/Discord/Telegram 格式，环境变量优先 `HOST_HEALTH_WEBHOOK_*` 并回退 `CRON_WEBHOOK_*`；只允许 HTTPS，载荷只含 `hostHash`、告警类型与计数/阈值；带超时与有限重试，失败日志不含 URL/令牌/响应体。C7 起先按账户 × 事件（`host_offline`/`host_recovered`/`host_health_degraded`）查询启用 UI 渠道，命中则通过 `alert-channels.ts` 发送并从结果中标注 `channels`，未命中的告警继续走原环境变量路径。
- `src/health/host-health-route.ts`：`GET /api/host-health/<hostId>?range=...` 路由处理。校验方法、CLI 令牌 `read` 操作与主机范围、range 合法性，按账号查询并返回 `HostHealthHistory`；404/400/405 行为见安全文档。
- 迁移 `migrations/0018b_host_health.sql` 创建 `host_health_daily`、`host_health_events`、`host_health_state`、`host_health_meta` 四张表及按账号/主机/时间查询的索引；`wrangler.toml` 增加 `HostHealthDO` 绑定/迁移、`HOST_HEALTH_ENABLED` 默认关闭与 `*/5 * * * *` Cron 触发器。
- 前端：`features/hosts/health-chart.ts` 为纯 SVG 几何/格式化函数（在线率柱状图与平均/P95 延迟折线，无第三方图表库），`features/hosts/health-panel.ts` 负责在现有主机编辑对话框（`#host-editor-dialog`）内加载并渲染健康历史（范围切换、摘要、图表、离线事件列表、请求竞态保护），`features/hosts/view.ts` 与 `editor.ts` 挂载该面板，`shared/cloud-api.ts` 提供 `getHostHealth`，`shared/demo-hosts.ts` 提供演示数据。

### `src/backend/host-status.ts`：主机端口探测

`GET /api/hosts/:id/status` 仅针对账号隔离且已保存的主机执行 TCP 探测，不读取或发送凭据，不写入 D1。`hostProbeTarget()` 将普通主机映射为 `target`、Mesh IPv4 映射为 `mesh`、ProxyJump 映射为第一跳公网入口 `gateway`；`probeHostTarget()` 复用 `assertPublicTarget()` 防 SSRF/DNS 重绑定，普通目标只连接已校验 IP，Mesh 仅经 `env.MESH` 拨号，4 秒预算内连接后立即关闭，不进行 SSH 握手或 banner 校验。结果为共享契约 `HostStatusResult`：`online`/`offline`/`unknown` 与 `target`/`gateway`/`mesh` 分开表达，避免把第一跳入口可达误标成内网目标在线。

S20 新增批量端点 `POST /api/hosts/status`（`src/accounts/hosts.ts` 的 `batchHostStatus`，常量见 `src/shared/host-status-limits.ts`）：请求体仅允许 `{ ids: string[] }`，UUID 去重、最多 50 个（超限或非法返回 400，空数组返回 `{ results: {} }` 且不探测）；响应为 `{ results: { [id]: HostStatusResult } }`，与单主机端点同结构且 `Cache-Control: no-store`。认证与单主机状态端点一致（浏览器会话或 CLI 令牌 `read` 动作），CLI 令牌按 `hostIds` 范围过滤；不存在、跨账户、范围外、解密失败或单台探测异常的主机在 `results` 中省略（不泄露存在性、不影响其余主机）。Worker 内部并行探测并发上限 8（`HOST_STATUS_BATCH_CONCURRENCY`），单台沿用既有 4 秒探测超时；限流使用独立规则 `host-status-batch`（IP + 账号双维度，60 次/分钟，见 `src/rate-limit.ts`），不与 `host-write` 共享额度，避免批量入口成为探测放大器。前端 `shared/cloud-api.ts` 的 `probeHostStatusBatch` 实现在按需加载的 `shared/host-status-batch.ts` chunk 中，`HostStatusController` 只探测可见视口行并按 50 台分批，使用单一 ±20% 抖动定时器（30 秒）、失败指数退避（上限 5 分钟）、`document.hidden`/离开首页暂停与恢复立即刷新；主机状态同步到列表文案与地球标记的 `status-*` 类名，手动刷新列表会强制重测当前可见主机。`features/home/globe.ts` 只接收视觉状态并着色，不自行发请求或解释 `gateway`/`mesh` 语义。

列表请求方面，`frontend/src/shared/cloud-api.ts` 的 `apiRequest` 支持自定义请求头与 `304` 识别（返回 `{ data: null, notModified: true, etag }`）；`listHosts` 在内存缓存上次列表与 ETag，后续请求携带 `If-None-Match`，命中 304 时复用旧数组避免界面闪烁，200 时更新缓存。测试见 `tests/host-status-batch-etag.test.ts`、`tests/cloud-api-conditional.test.ts`、`tests/host-status-controller.test.ts` 与 `tests/rate-limit.test.ts`。

### PWA 离线外壳

`frontend/src/app/pwa.ts` 只负责页面层的安装提示、离线横幅与更新按钮，不接触凭据或 SSH 会话；安装按钮按 `[data-pwa-install]` 动态发现，兼容首页懒加载；Service Worker 在 `frontend/src/app/pwa.ts` 仅于生产构建调用 `setupServiceWorker` 注册。构建时 `vite.config.ts` 的 `pwa-precache-manifest` 插件生成 `/pwa-precache-manifest.json`，只列出入口与首页路由的静态依赖（不再把 xterm、编辑器、独立文件页等懒加载 chunk 塞进安装期预缓存）；`frontend/public/sw.js` 安装阶段合并该清单与 HTML 壳直接引用的入口资源，保证离线重载首页可用，其余路由资源在首次在线访问时由静态资源缓存策略按需写入 `ASSET_CACHE`。缓存策略拆在 `frontend/public/pwa-sw-policy.js`（可与 `tests/pwa.test.ts` 在 Node 中直接验证），`frontend/public/sw.js` 只做安装预缓存、激活清理与导航/静态资源响应。所有 `/api`、`/auth`、`/cli-auth`、`/_forward` 与带 `Authorization` / `Range` / `Set-Cookie` 的请求直接放行到网络，绝不写入离线缓存；修改缓存策略或核心预缓存列表时递增 `SHELL_VERSION`，并同步更新 `tests/pwa.test.ts` 与浏览器测试。`frontend/public/icons/` 由 `scripts/generate-pwa-icons.mjs` 按 favicon 几何生成，不引入外部图像依赖。

### `src/shared/host-contracts.ts`：跨层主机契约

`HostLocation`、`HostSystemInfo`、`CloudHost`、`CloudHostJump`、`HostStatusResult` 是 Worker 与前端的纯类型契约。前端 `shared/cloud-api.ts` 以 `import type` 从该文件引入并再导出，Worker 传输加密前的记录、主机 API 与内置示例都使用同一组字段。新增主机字段时先修改共享契约，再修改 Worker 映射、前端表单和测试；不要在两端各复制一份 interface。

### `src/shared/protocol.ts`：SFTP 与进程控制消息

`SftpClientMessage` / `SftpServerMessage` 与 `ProcessClientMessage` / `ProcessServerMessage` 固定 WebSocket 文本控制帧的 `type`、请求 ID 和字段类型；进程日志跟随的 `process_logs` / `process_logs_stop` 与 `process_logs_start|chunk|end|error` 也在同一联合类型中（`ProcessLogSource`、`ProcessLogErrorCode`、`ProcessLogEndReason` 由共享协议导出）；`ProcessSnapshot` 等后端解析模型也从这里导出，前端 `features/processes/manager.ts` 直接复用。前端发送 SFTP 控制消息时以 `SftpClientMessage` 约束参数，后端 `SFTPHandler` / `SftpController` / `ProcessController` 发送消息时以服务端联合类型约束。新增字段时先更新契约，再改前后端和处理函数；传入的消息首先仍是 `unknown`，必须继续按现有规则做运行时校验，不能因为有了类型就跳过边界检查。

### 文件列表的两套渲染器

独立文件页使用懒加载的 `features/files/list.ts` 原生虚拟列表（只挂载视口附近 DOM 行并保留 roving 焦点、键盘导航与输入查找），工作台终端旁的原生表格保留为加载失败回退。左侧目录树由 `frontend/src/features/files/tree.ts` 管理懒展开与路径展开，根/子/不可用节点的构造与可展开判定拆在 `tree-nodes.ts`，从根向下逐级展开、合成不可用祖先子节点与 setCwd 代际取消拆在 `tree-path-expansion.ts`，行渲染与语言切换重绘位于 `tree-renderer.ts`，选择/聚焦/roving tabindex 与键盘/点击交互位于 `tree-navigation.ts`，宽度拖拽与收起持久化位于 `tree-layout.ts`，节点类型与路径纯函数位于 `tree-types.ts`。两者共享 `frontend/src/features/files/list-model.ts` 中的列顺序与表头文案，列值格式化（大小、修改时间、类型）集中在 `frontend/src/features/files/file-list-format.ts`，`frontend/src/features/files/list-controller.ts` 负责筛选、排序、选中项与键盘语义，原生回退表格的虚拟切片、行渲染与事件命中拆到 `frontend/src/features/files/native-file-table.ts`；`workspace.ts` 在工作台/文件页之间延迟装配 `FileManager` 与 `FileTree`，缓存模块就绪前的通道附着、树状态、主机 id 与语言更新（`/files` 独立页进入时显式等待装配）；`manager.ts` 负责 SFTP 会话与事件编排，`connection-controller.ts` 管理 WebSocket 连接、请求代际与断线自动重连，`message-router.ts` 分发 SFTP 文本/二进制消息并归类服务端错误，`controls-controller.ts` 绑定工具栏事件并维护按钮启用状态，`elements.ts` 收集页面元素引用，`request-tracker.ts` 分配带连接代际的请求 ID 并维护待处理请求表，`directory-controller.ts` 管理目录导航与目录树请求路由，按主机 id 延迟加载路径模块并读写最后访问目录的记忆拆在 `directory-path-memory.ts`，当前目录/主目录/后退历史拆在 `path-history.ts`，目录列表共享缓存、在途请求合并与树请求 Promise 结算拆在 `directory-cache.ts`，`feedback-controller.ts` 负责状态文案、错误提示、传输进度、下载队列面板与按请求 ID 管理的隐藏 iframe 触发浏览器原生下载，`actions.ts` 执行新建 / 重命名 / 删除 / 权限修改，`transfer-controller.ts` 统一协调传输生命周期、单文件/目录上传协作与上传下载错误归类；单文件与编辑器保存上传状态机（覆盖确认、分块窗口、确认进度、续传与取消）在 `single-upload-controller.ts`，目录上传状态机（准备远端目录、逐文件上传、冲突确认与取消收尾）由 `folder-upload-controller.ts` 管理，目录选择校验、远端目录排序与上传计划由纯函数模块 `folder-upload-plan.ts` 计算，下行单文件 / 目录下载的请求跟踪、进度、队列状态机与取消归属 `download-transfer.ts`，其中可由 Node 单测覆盖的配额、任务状态转换、队列视图与批量终态文案抽在按需懒加载的纯函数模块 `download-queue.ts`，共享状态与依赖契约在 `transfer-types.ts`；文件列表的 Ctrl/⌘ 多选、Shift 范围多选与批量下载沿用 `list-controller.ts` / `list.ts` / `native-file-table.ts` 的选中集合与原地选中态更新，`editor-session.ts` 管理在线编辑器的打开、保存、冲突处理与断开前自动保存。在线编辑器自身由 `editor.ts` 管理对话框生命周期、自动保存状态与冲突交互，CodeMirror 主题/按键/语言包懒加载在 `editor-code-mirror.ts`，Markdown 预览渲染与消毒在 `editor-preview.ts`，预览层切换/异步渲染/失败降级由 `editor-preview-pane.ts` 管理，快捷键、Tab 焦点回绕与 Esc 分层在 `editor-keyboard.ts`，中英文文案在 `editor-copy.ts`，共享类型（含上传请求契约）在 `editor-types.ts`；`editor-session.ts` 负责打开/文本读取/以远端为准重载，保存状态机、mtime 冲突处理、关闭与断开前自动保存由 `editor-save.ts` 的 `EditorSaveController` 管理。传输离开确认只依赖共享面板的进度状态，由 `leave-confirmation.ts` 提供给独立文件页与路由守卫，因此即使文件页尚未懒加载，工作台传输也能被同一规则拦截。浏览器下载不经过前端分块缓存：`FileConnectionController.nativeDownloadUrl()` 从 SFTP 附着地址派生同源 `GET /api/sftp-download` 地址，Worker 校验登录账号后转发到 Durable Object，由 `session.ts` / `sftp-controller.ts` 调用 `SFTPHandler.openDownloadStream()` 或 `openFolderDownloadStream()` 返回 `ReadableStream` 响应；`src/backend/zip-stream.ts` 以 store 模式流式生成目录 ZIP（文件条目使用数据描述符，`zipArchiveSize()` 与输出字节严格一致以设置 `Content-Length`），`src/backend/download-response.ts` 生成安全的 `Content-Disposition`。进度、完成、取消与错误仍通过现有 SFTP WebSocket 文本帧同步，浏览器只跟踪请求状态，不接收文件二进制帧；CLI 仍使用原有 `sftp_download` WebSocket 分块协议并可断线续传。修改列字段时同时更新共享模型、`tests/file-list-model.test.ts` 和对应浏览器测试，避免两套渲染器行为分叉。

## 协议与资源硬边界

下列不变量由代码与测试共同约束：

- 数据包长度必须在 SSH 最小值与 256 KiB 上限之间，并与协商分组大小对齐；无效帧、padding、MAC 或 AEAD 长度不匹配都会在推进序列号前被拒绝。
- `KEXINIT`、`EXT_INFO` 的每个算法列表、扩展名与值都严格按 UTF-8 和长度边界解析，拒绝截断、超长、非法字符与尾部多余数据。
- strict KEX 初始阶段只允许 KEX 消息、NEWKEYS 或 DISCONNECT；rekey 完成前拒绝普通通道和认证消息。
- 服务器发起的 rekey 使用延迟出站队列并设有字节上限，顺序刷出，不能借 rekey 绕过状态检查。
- 主机信任失败、认证失败属于不可重试的认证缺陷，不再自动重试；临时传输失败沿用既有重试策略。
- 认证成功后立即清除配置中的口令、私钥、证书与 Agent 公钥引用。
- SFTP 上传排队字节、进程监控缓冲与日志流（每块 ≤4096 字符、64 KiB/s、总 1 MiB、最长 10 分钟、每会话最多 4 条并发）、系统探测、键盘交互轮次与响应长度、延迟出站均有明确上限。
- 批量执行固定为单 DO 内全局并发 1..5（默认 4）、最多 20 台主机、单命令超时与整批总超时、每主机输出默认 64 KiB / 最高 256 KiB（超限截断并标记），runbook 限 32 KiB / 100 步骤 / 深度 6 / 32 参数 / 64 变量；危险命令默认拒绝，需 step-up 或显式确认并写审计。
- EdgeSSH 不重新实现 `cat`、`mkdir -p`、`cp`、`scp`、`rsync` 等通用工具；它提供的是让这些工具/现有 SSH 能力在浏览器工作区中可用所需的通道、文件操作与转发支持。

## 协议栈治理

`src/ssh/` 是独立安全边界：服务端、网络和输入全部视为不可信；协议栈不得为兼容性静默降级，也不得在失败后自动改用更弱的算法集合。

| 类别 | 支持范围 | 约束 |
| --- | --- | --- |
| 密钥交换 | `mlkem768x25519-sha256`（运行时提供所需 ML-KEM/Ed25519 原语时优先）、`curve25519-sha256`、`ecdh-sha2-nistp256` | 仅从 `SUPPORTED_KEX_ALGORITHMS` 与显式混合算法探测结果协商；strict KEX 两端标记匹配时启用 |
| 加密 | `aes256-gcm@openssh.com`、`aes128-gcm@openssh.com`、`aes256-ctr`、`aes192-ctr`、`aes128-ctr` | AEAD 模式无独立 MAC；CTR 按方向分别协商 EtM MAC，缺失公共算法即失败 |
| MAC | `hmac-sha2-512-etm@openssh.com`、`hmac-sha2-256-etm@openssh.com`、`hmac-sha2-256`、`hmac-sha2-512` | 拒绝 `hmac-sha1`；AEAD 方向不协商 MAC，CTR 优先 EtM |
| 主机密钥 | Ed25519、ECDSA P-256/P-384/P-521、RSA SHA-2（`rsa-sha2-512` / `rsa-sha2-256`）；配置 CA 时优先 OpenSSH 主机证书 | 拒绝 `ssh-rsa` SHA-1；主机密钥算法必须与 KEX 协商结果兼容，rekey 期间主机密钥不得变化 |
| 用户认证 | password、publickey（PEM/PKCS#8、OpenSSH 证书、加密私钥）、agent、keyboard-interactive/MFA | 认证成功后清除凭据引用；主机信任或认证缺陷不自动重试；交互提示轮次、时长与响应长度有上限 |
| SFTP | v3 分块读写、目录列表、受控删除/建目录/重命名/权限与属主修改、续传、mtime 尽力保留、远端 ZIP 解压 | 路径校验、条目数/响应字节/上传总量/并发读/排队写入都有上限；ZIP 解压另限 64 MiB 压缩包/总量/单条目、2000 条目、64 层与 100:1 压缩比 |

治理规则：

- 优先使用运行时 WebCrypto 原语；必须用 TypeScript 实现的解析、分帧和加密模式保持最小化，并与独立实现或标准测试向量比对。
- 新增算法必须同时提供：算法常量与能力探测、协商位置、失败/降级测试，以及真实 OpenSSH 互操作验收；不要在没有测试矩阵时扩大支持面。
- 协议错误、不可接受的算法、主机信任失败、认证缺陷和 strict KEX 违规必须终止或拒绝，不能换用更弱参数重试。
- 运行时能力变化（Workers WebCrypto 新增或移除 ML-KEM、ML-DSA/Ed25519 支持）由能力探测决定，不依赖部署配置或 UI。

## 协议加固测试

`tests/ssh-protocol-hardening.test.ts` 与 `tests/ssh-client-hardening.test.ts` 覆盖畸形帧、截断 KEX/扩展消息、非法字段、控制消息校验、版本横幅上限与通道消息路由。其余协议测试分布在：

- `tests/ssh-session-failure.test.ts`：认证缺陷、主机信任、strict KEX、rekey 延迟出站与临时密钥清理。
- `tests/process-logs.test.ts`、`tests/process-logs-model.test.ts`：进程日志跟随命令/路径校验、分块与上限、审计/权限与前端日志抽屉状态机。
- `tests/openapi.test.ts`：OpenAPI/API 参考生成可重复性与路由缺漏/文档篡改校验失败。
- `tests/ssh-kex.test.ts`、`tests/ssh-mlkem768x25519.test.ts`：算法协商与混合后量子 KEX。
- `tests/ssh-etm.test.ts`：EtM 与 GCM 认证帧。
- `tests/sftp-*.test.ts`、`tests/process-monitor-cpu.test.ts`、`tests/cli-session.test.ts`：控制器与通道行为。
- `tests/file-list-model.test.ts` 与 `tests/browser/files.spec.ts`：原生表格/独立虚拟列表共享列行为。

## 数据库迁移

迁移文件位于 `migrations/`，部署脚本在发布 Worker 前执行 `wrangler d1 migrations apply DB --remote`（本地为 `--local`）。文件名格式固定为 `NNNN_snake_case.sql`，编号必须唯一；新增迁移取当前最大编号 +1（当前最大 `0032_alert_channels.sql`，下一个为 `0033`），可使用 `npx wrangler d1 migrations create DB <描述>`。不要重命名或修改已发布迁移，D1 在 `d1_migrations` 中按文件名追踪。`npm run check:migrations`（包含在 `npm run lint` 与 CI 中）会拒绝重复编号、旧 0018 文件名与非法字母后缀。

`0018` 历史上被三个并行功能分支同时占用（`0018a_cron.sql`、`0018b_host_health.sql`、`0018c_webauthn_credentials.sql`）；C8 仅重命名文件、不改 SQL。三者均为幂等 DDL（`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`），已部署实例升级后会按新文件名再执行一次 no-op 并追加 `d1_migrations` 记录，旧的 `0018_*` 记录保留但无害；回滚与全新实例均安全。完整规则、兼容性分析与可选清理 SQL 见[数据库迁移与编号规范](/deploy/migrations)与 [`migrations/README.md`](https://github.com/lunnlew/EdgeSSH/blob/main/migrations/README.md)。

## 修改建议

- 协议行为修改放在 `src/ssh/`，并为畸形输入、状态顺序和资源上限补测试；会话层只负责编排。
- 新增浏览器与 Worker 共享字段或控制消息时放进 `src/shared/`，保持 type-only 导出，避免把运行时后端代码打进前端；消息仍须在接收端做运行时校验。
- `tests/*.test.ts` 通过 esbuild 打包真实源码后动态导入；测试里访问控制器内部字段时，遵循现有 fixture（如 `session.client`、`session.sftp`、`session.process`）的写法。
- 完成修改后运行 `npm run typecheck`、`npm test` 与 `npm run build:web`；涉及界面或连接行为时再按 `docs/development/local.md` 做浏览器与真实目标验收。
