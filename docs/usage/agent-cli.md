---
description: 安装 EdgeSSH Agent CLI，通过 GitHub OAuth 或 Cloudflare Access 登录，让本地 AI Agent 安全地执行远端命令、传输文件并完成多步骤任务。
---

# Agent CLI

EdgeSSH CLI 让本地 AI Agent 通过现有 EdgeSSH 工作区执行 SSH 命令、单文件 SFTP 文件操作、原生 `sftp`/`scp -S` 适配、本地回环 TCP/SOCKS5 转发与本地加密的主机库备份恢复，复用网页已保存的主机与凭据；并提供只读查询命令查看已保存片段、密钥链元数据、会话录制列表、主机健康历史、端口转发规则、告警渠道/事件路由、后台文件夹导出任务、进程快照与进程日志。CLI 不内置 AI，也不是 stdio MCP Server；Codex、Claude Code 等能执行本地命令的 Agent 可以直接调用它。服务端另提供无状态 Remote MCP（`POST /mcp`），支持 Streamable HTTP 的 AI 客户端可携带 CLI 令牌直接连接，详见 [Remote MCP](/usage/mcp)。

## 使用前准备

| 条件 | 要求 |
| --- | --- |
| EdgeSSH 服务端 | 本仓库 `main` 已包含单文件 2 GiB 上传/下载、目录 ZIP 64 MiB 上限、GitHub OAuth CLI 与命名/受限/可撤销 CLI 令牌、Git `git-ssh` 流式 exec 适配器、CLI `forward` 本地回环 TCP/SOCKS5 转发、CLI `edgessh-sftp` 原生 `sftp`/`scp -S` 原始 SFTP 适配、Mesh 与多跳 ProxyJump、CLI SSH Agent 认证与加密备份恢复支持 |
| 登录方式 | **GitHub OAuth**（推荐，无需 cloudflared）或 **Cloudflare Access** |
| 本地运行时 | Node.js 22.12 或更新版本，npm 随 Node.js 安装 |
| Access 客户端 | 仅 Cloudflare Access 模式需要官方 [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) |
| 主机 | 已在网页保存可用的 SSH 主机和凭据，并核实主机指纹 |

::: warning 权限与授权
CLI 的远端权限取决于所用令牌：浏览器登录创建的默认令牌拥有全部主机与操作，具体范围以网页「安全与审计 → CLI 令牌」配置或 `edgessh status` 为准，不是只读沙箱。`connect`/`exec`/`sftp` 操作即可建立对应模式连接（主机会话仍受令牌的 `hostIds` 范围限制）：新版 CLI 通过一次 `POST /api/connect` 由服务端解析主机/跳板机配置与凭据并签发绑定票据，不再向 CLI 返回密码或私钥；旧版 CLI 仍走 `/api/session` + `/credentials` 完整报文路径。读取凭据的 `POST /api/hosts/:id/credentials`、`/jump-credentials` 与备份导出仍需要显式 `credentials`（或 `manage`）作用域，仅含 `connect`/`exec`/`sftp` 的令牌访问这些接口仍会被 403 拒绝（迁移 `0028_cli_token_credentials.sql` 为旧令牌回填以保持兼容）。启用 TOTP/Passkey 时，`/api/connect` 与读取凭据同级要求 step-up（CLI 通过 `EDGESSH_STEP_UP_CODE` 自动验证）并记录 `host.credentials.read`/`host.jump_credentials.read` 与 `session.create` 审计。先约定允许操作的主机、目录和命令范围；覆盖文件、修改配置、重启服务和删除数据前需获得相应授权并做好备份。
:::

网站左侧的 **Agent CLI** 页面提供当前站点专属的登录命令、可复制的 Agent 指令及本页链接。接入时使用你自己的站点，不要照搬他人的域名。

## 安装与认证

### 1. 安装 npm 包

官方包为 [@karoy/edgessh](https://www.npmjs.com/package/@karoy/edgessh)，安装后提供 `edgessh` 与供 OpenSSH `-S` 使用的 `edgessh-sftp` 两个命令。当前功能基线为 CLI 0.28.0，服务端与 CLI 应成对更新；0.22.0 的 `exec` 协议与旧版不兼容，0.25.0+ 改用不透明 CLI 令牌、不再接受旧签名 JWT。

```sh
npm install --global @karoy/edgessh
```

不希望全局安装时，用 `npx --yes @karoy/edgessh <命令>` 替代 `edgessh <命令>`。若 npm 上的发布版本落后于本仓库功能，可直接使用本仓库 `cli/` 目录：`node cli/bin.mjs <命令>`。本仓库 CLI 还提供 `edgessh completions <bash|zsh|fish>` 输出对应 shell 的补全脚本（纯静态、零额外依赖、不读配置不联网，覆盖主命令、常用选项与 `forward`/`--on-conflict` 取值），可用 `eval "$(edgessh completions bash)"` 临时启用或写入对应 shell 的补全目录。

### 2. 由用户完成登录

将下列域名换成你的 EdgeSSH 正式入口，只填写 origin，不加路径、查询参数或令牌：

```sh
edgessh login --url https://ssh.example.com
edgessh hosts
```

- **GitHub OAuth 模式**：`login` 自动识别 `/api/health` 的 `authProvider: "github"`，打开本机浏览器完成 GitHub 授权，再经 `/cli-auth` 仅回调 `http://127.0.0.1:<随机端口>/callback`（带随机 `state` 与 PKCE `challenge`）下发 60 秒有效的一次性授权码；CLI 用本地 verifier 通过 `POST /api/cli-token` 兑换不透明 CLI 令牌（`edgessh_cli_` 前缀、32 字节随机数；默认名称「CLI 登录」、30 天有效、全部主机与操作；可用 `--name <label>` 命名），按站点 origin 保存在本地配置中。服务端仅保存 SHA-256 摘要，完整令牌只在创建时返回一次；每个 Worker 请求入口只做一次 D1 校验，不在 WebSocket 每帧查库，验证成功时最后使用时间最多每 60 秒条件更新一次；网页创建/撤销令牌会写入审计（仅令牌 ID），不新增后台任务。无需 Service Token、Access Bypass 或 cloudflared。也可在网页「安全与审计 → CLI 令牌」创建命名、按主机和操作（读取、终端/转发、命令执行、文件传输、读取主机凭据、管理）限制、独立设置 1–365 天有效期的令牌，每个账号最多 50 个有效令牌；`manage` 仅允许配合全部主机。`credentials` 是读取 `/api/hosts/:id/credentials` 与 `/jump-credentials`（显式凭据读取、备份导出与旧版 CLI 连接所需）的显式权限；新令牌必须勾选，`manage` 覆盖它，浏览器登录创建的默认全动作令牌自动包含；升级迁移 `0028_cli_token_credentials.sql` 为含 `connect`/`exec`/`sftp` 的旧令牌回填以保持兼容。新版 CLI 的 `connect`/`exec`/`sftp`/`forward` 连接改用 `POST /api/connect`：只发送主机引用与客户端选项，服务端校验令牌动作/主机范围/模式并按需要求 step-up，返回绑定票据与公开主机元数据（不含凭据），由 `/api/ssh` 的轻量 `connect` 报文通知 `SSHSessionDO` 按票据账户解密保存的主机/跳板机配置；因此仅含 `connect`/`exec`/`sftp` 的令牌即可连接且无需 `credentials`。旧版 CLI 与网页端仍可使用携带凭据的完整 `connect` 报文，`/api/connect` 签发的票据也只在 `serverResolved` 标记下接受轻量报文，旧路径权限检查与 `/api/session` 行为保持不变。非交互环境用新令牌执行 `edgessh login --url ... --token <TOKEN>` 或设置环境变量 `EDGESSH_TOKEN`。撤销令牌立即拒绝新请求与新连接，已建立的活动 SSH/SFTP/进程/转发/exec 会话会在服务端下一次 30 秒周期检查（约 30–60 秒内）被关闭（`/api/connect` 签发的 CLI 会话同样绑定令牌行 id 并受此约束）；令牌自然过期或网页退出登录提升 `authRevision` 同样终止活动会话；旧版 CLI 0.24.0 及更早使用的签名 JWT 不再接受，请成对升级 CLI 与服务端并重新登录或创建令牌。
- **Cloudflare Access 模式**：`login` 调用 `cloudflared access login`，打开系统默认浏览器。用户完成与网页相同的 Access 验证后，cloudflared 接收并缓存应用令牌。浏览器已有登录状态不等于 CLI 已认证，仍需执行这一步；该模式不使用 CLI 令牌。

后续普通命令使用缓存认证模式与缓存令牌（`/api/health` 探测结果按 origin 缓存 24 小时，Access token 按 origin 短时缓存，见[指纹、凭据与本地状态](#指纹凭据与本地状态)），不弹浏览器、不自动重新登录、不自动重试远端命令；`get/put` 的文件传输在连接中断时自动重连续传（见[大文件上传](#大文件上传)）。认证过期、令牌被撤销或当前令牌的主机范围/操作权限不足时由用户重新执行 `login` 或在网页更新令牌（已建立的会话在令牌撤销/过期后约 30–60 秒内被服务端关闭；仅 HTTP 认证失败会自动刷新认证模式并重试当前请求一次，见下方缓存说明）。不要把浏览器 Cookie、CLI 令牌或 Access 令牌贴进 Agent 对话。

`status` 返回当前站点、登录身份与 provider；`hosts` 返回主机元数据，不输出密码或私钥。两者成功后即可接入 Agent。

### 3. 加入 Agent 项目指令

将下面的站点替换为实际入口，再加入 Agent 的项目指令文件或当前任务约定：

```text
通过 EdgeSSH CLI 访问 https://ssh.example.com 的工作区。
先执行 edgessh hosts 获取主机 ID；使用 edgessh exec HOST_ID --json -- 'command' 执行远端命令。
用 edgessh ls/get/put 处理文件；需要 Git 智能传输时用 edgessh git-ssh --host HOST_ID 作为 GIT_SSH_COMMAND（配 GIT_SSH_VARIANT=simple，不用 --json 包装），按需缩小输出并检查退出码。
需要跨多台主机执行同一任务时用 edgessh runbook：本地 YAML/JSON Runbook 用 edgessh runbook --file ./runbook.yaml --hosts HOST_ID_1,HOST_ID_2（--file 与已保存名称/--command 互斥，文件 ≤64 KiB，语法错误以服务端返回的消息为准）；管理定时任务用 edgessh scheduled list|show|toggle <JOB_ID> --enable|--disable|run，查询批量历史用 edgessh history list [--limit N]|show <JOB_ID>，导出会话录制用 edgessh record export RECORDING_ID -o session.cast（asciicast v2）。
只读查询用 edgessh snippets list|show <id|name>、keychain list|show <id>|diagnostics（只输出元数据，绝不读取私钥/口令）、recordings list [--limit N]|show <id>（不导出）、health <host> [--range 24h|7d|30d|90d]、forward-rules list（不输出凭据）；加 --json 获取完整字段。
观测与导出只读查询用 edgessh alert-channels list|show <id>|routes（只显示掩码 URL，不输出明文 URL/令牌）、folder-exports list [--host <host>]|show <id>|download <id> <local> [--force]（下载走流式 .part 临时文件与原子落位，'-' 写 stdout）、processes [snapshot] <host> [--json] [--watch]（使用 connect 会话 + process_attach 附件，只发 process_start）、logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]（只发 process_logs/process_logs_stop，绝不调用 process_kill）；hosts 输出包含 tags/locationHostId/updatedAt 且始终剥离凭据。
需要从本机回环端口访问远端服务时，可用 edgessh forward HOST_ID --local 本地端口:远端主机:远端端口 或 --socks 本地端口；需要把内网端口暴露给远端时可用 --remote 远端端口:本机回环/内网目标:端口（反向隧道，受远端 sshd AllowTcpForwarding/GatewayPorts/PermitListen 约束）。forward 只监听回环地址、SOCKS5 仅 CONNECT、--remote 目标仅限回环/内网、最多 24 个并发连接且最长 600 秒，不支持 UDP，用完立即 Ctrl+C 退出，不要尝试暴露到局域网。
已安装 OpenSSH 且必须使用原生客户端时，可用 sftp -S edgessh-sftp HOST_ID 或 OpenSSH 9+ 的 scp -S edgessh-sftp 传输（目标主机不是 EdgeSSH 主机名时用 EDGESSH_HOST=HOST_ID 指定）；仅支持 SFTP 子系统，单次最长 600 秒、不续传/不重试，不支持旧式 scp 协议或 -i。
只访问当前 CLI 令牌允许的主机和操作。
认证失效或权限不足时请用户手动运行 edgessh login --url https://ssh.example.com 或更新令牌，不自动重新登录。
未知或变化的主机指纹交给用户核实，不自行使用 --accept-new。
不读取、展示或复制本地 Access 令牌、CLI 令牌及 SSH 私钥。
只修改已授权的路径，覆盖前备份，修改后核验，结束后清理本次测试文件。
不要自动重试远端命令、git-ssh 传输（包括推送）或 edgessh-sftp 会话；失败后先核对实际状态，避免重复写入或重复执行。
```

CLI 在执行它的同一台机器上运行；远端或云端 Agent 不能直接使用你本机的 cloudflared 缓存或 CLI 令牌。需要在该执行环境单独配置并认证，不能把个人令牌提交到仓库。支持 Remote MCP 的客户端可携带 CLI 令牌直接连接服务端 `/mcp`（见 [Remote MCP](/usage/mcp)），无需本地 CLI。

### 4. Mesh 与多跳 ProxyJump 主机

CLI 复用网页保存的 `host.jump` 与 Mesh 配置，无需额外参数：

- **Mesh 主机**：Worker 通过 `env.MESH.connect()` 直连 `100.96.0.0/12`，CLI 协议不变。
- **多跳 ProxyJump 主机**：新版 CLI 从 `/api/connect` 响应获得公开的 `host.jump` 链（最多 4 跳），轻量 `connect` 报文只携带 `hostId`、模式、命令与逐跳指纹覆盖 `jumpFingerprints`，不再调用 `/api/hosts/{id}/jump-credentials` 或把嵌套 `jump` 凭据发回服务端；`SSHSessionDO` 按票据绑定的账户解密保存的主机与每一跳凭据并串接直连。每跳与目标主机密钥按 `hop` 与 1 起始 `hopIndex` 分别确认与固化：第一跳写入 `${origin}|jump|${host}:${port}`，后续跳写入 `${origin}|jump2|${host}:${port}`、`jump3` 等。可用 `--jump-fingerprint` 显式固定第一跳指纹；后续跳使用本地 `knownHosts`、主机配置里已保存的指纹、主机证书或 `--accept-new`，避免首连交互确认。旧版 CLI 仍可逐跳读取 `/jump-credentials` 并在完整 `connect` 报文中携带嵌套 `jump`。协议、兼容性与审计细节见 [CLI 单次连接与客户端凭据隔离](/features/s11-connect-endpoint)。

## 常用操作

主机参数可用完整 ID 或唯一名称；同名主机必须用 ID。以下 `HOST_ID` 均需替换。路径有空格时使用引号。

### 命令执行与结构化结果

```sh
edgessh exec HOST_ID --json -- 'uname -a; df -h'
edgessh exec HOST_ID --json --timeout 120 --max-output 2097152 -- 'tail -n 200 /var/log/app.log'
edgessh exec HOST_ID --json --env LANG=C.UTF-8 -- 'printenv LANG'
printf 'hello\n' | edgessh exec HOST_ID --json --stdin -- 'cat'
edgessh exec HOST_ID --json --stdin-file ./input.tar -- 'tar -tzf -'
```

`--` 后是**一个完整命令参数**，按远端用户默认 Shell 解释，不在本地执行。命令可包含换行，UTF-8 编码后最多 4096 字节且不接受 NUL；较长或多行脚本也可先通过 `put` 上传再执行脚本文件。每次 `exec` 都是新的 SSH 连接，不保留上次的 `cd`、变量或 Shell 状态。依赖同一上下文的步骤放进同一个命令，例如 `cd /opt/app && ./check.sh`。`--env KEY=VALUE` 可重复指定 SSH `env` 请求（最多 32 项、单值 4096 字节、合计 8192 字节），是否传入远端进程由 sshd 的 `AcceptEnv` 等策略决定，不要在命令行里放置长期秘密。

`exec` 不申请 PTY，默认 stdin 立即 EOF（类似 `ssh -n`）；需要输入数据时显式使用 `--stdin`（读取本机标准输入，可接管道）或 `--stdin-file <file>`。数据按 64 KiB 分块二进制透传，默认最多 16 MiB，可用 `--max-stdin` 调高到 64 MiB，最多 512 KiB 在途；本地 EOF 后发送远端 EOF。`--stdin` 和 `--stdin-file` 互斥且只用于 `exec`；远端命令提前退出会停止读取本地输入。输出默认最多 1 MiB，可用 `--max-output` 调高到 64 MiB；输出通过带流标签的原始二进制帧经 WebSocket 透传，客户端每处理 512 KiB 确认后服务端才补充 SSH 本地窗口；超限会报错断开。它仍不是交互式终端，不适用于输入密码、确认或 TTY 交互程序；`--json` 的 stdout/stderr 是 UTF-8 文本字段，处理二进制输出时不要用 `--json`。服务器要求 keyboard-interactive / MFA 交互验证时，`exec` / SFTP 会明确失败，不会等待输入；请让用户在真实终端运行交互式 `edgessh connect HOST_ID`（`Ctrl+]` 退出）或在网页终端完成验证。

```json
{"stdout":"Linux\n","stderr":"","exitCode":0,"signal":null}
```

需要边执行边消费输出时，使用 `edgessh exec HOST_ID --json-stream -- '长任务命令'`：按 NDJSON 逐行输出事件，且不影响原有 `--json` 行为。正常流程为 `{"type":"start","host","hostId","command"}` → 若干 `{"type":"stdout"|"stderr","encoding":"base64","data":"..."}`（按到达顺序、原始字节 base64 编码，每帧写入后遵循 stdout 背压再发送 512 KiB `exec_output_ack`）→ 最后 `{"type":"exit","exitCode","signal","bytes":{"stdout","stderr"}}`。CLI 自身失败时 stdout 末行为 `{"type":"error","error","kind"}`（退出码仍按 2/3/4/5，不再另写 stderr 错误行）；`--json-stream` 与 `--json` 互斥且只可用于 `exec`。

CLI 自身失败（`--json` 时 stderr，非 JSON 时为 `edgessh: [kind] ...`）示例：

```json
{"error":"Login is required or expired; run edgessh login --url <site>","kind":"auth"}
```

- CLI 进程退出码跟随远端命令（0..255）；缺失 SSH 退出码或收到远端信号时返回 255。远程命令非零退出仍输出完整结果对象，不写 `edgessh:` 错误行。
- CLI 自身失败按类别返回固定退出码并只写 stderr：`2`（`usage`，参数/本地输入错误，含本地 stdin 文件读取失败、stdin 超过 `--max-stdin` 或默认 16 MiB）、`3`（`auth`，登录/令牌失效、主机指纹未知或变化、SSH 认证失败、非交互 MFA、agent 选择/签名失败）、`4`（`remote`，服务/远端会话/`exec` 超时或输出上限/远端文件操作失败）、`5`（`transfer`，`get`/`put` 的文件检查、覆盖冲突、权限、SFTP 传输或重试耗尽）。`--json` 时 stderr 为 `{"error":"...","kind":"usage|auth|remote|transfer"}`。
- `--json` 需要等命令结束后输出完整结果；不用 `--json` 时 stdout/stderr 流式输出；`--json-stream` 以 NDJSON 逐行输出开始/数据/结束事件（失败时以 stdout 末行 `error` 事件代替 stderr 错误行）。进度、登录浏览器 URL、重试提示和错误只写 stderr；stdout 只写结果/远程输出。`exec --json` 本地失败时不写结果对象，远端（即使退出码非零）仍写出完整结果对象；`exec --json-stream` 本地失败前可能已输出部分事件；`get ... -` 的 stdout 只写文件字节。远端 `exec` 退出码 0..255 可与 CLI 类别码 2/3/4/5 数值重合，以 stderr/结果对象判断。
- 除 `login` 与交互式 `connect` 外，非交互命令不会提示读取终端输入；SIGINT/SIGTERM 返回 130/143，并关闭本地连接。

### 网络连接、IP 优先与 DNS 缓存

CLI 入口默认采用「解析一次、优先 IP、双栈竞速、失败回退」，HTTP JSON 请求（`/api/*`）与 SSH/SFTP WebSocket 共用同一套逻辑，不新增运行时依赖（使用 Node 内置 `dns`/`net`/`tls`/`http`/`https`）：

- 每个 origin 的主机名在进程内解析一次并缓存（并发请求复用同一次 `dns.promises.lookup(host, { all: true })`），同时写入 0600 的 `<配置文件>.dns-cache.json` 短时持久化缓存（10 分钟 TTL，按 origin 隔离，`logout` 会删除）；解析失败时不缓存并回退系统默认解析。
- 候选地址排序 IPv4 优先、IPv6 后备（各自保持系统返回顺序并去重）；采用 Happy Eyeballs 风格 250ms 错峰竞速：首选地址 250ms 未连通则同时尝试下一候选，任一候选失败立即尝试下一个，最先成功连接者胜出并取消其余尝试；全部候选失败时以原主机名经系统解析再回退一次，仍失败则报告原错误。
- 直连候选 IP 时 TLS `servername` 仍设置为 origin 主机名、HTTP `Host` 头保持原主机，继续按原主机名校验证书（不关闭 TLS 校验），状态码、重定向、超时/中断与错误分类保持原有语义。
- `EDGESSH_DNS_CACHE=0` 可关闭缓存与 IP 优先直连，恢复系统默认解析和 Node 全局 Agent。IP 字面量站点、或启用 Node 环境代理（`NODE_USE_ENV_PROXY=1` / `--use-env-proxy` 且对应代理环境变量生效、未被 `NO_PROXY` 排除）时也会跳过 IP 优先，交由系统或代理解析，不会绕过代理。

### 本地常驻连接池（可选 daemon，S18）

CLI 默认在本机按需拉起一个每用户常驻 daemon（`cli/lib/daemon.mjs`），把到 Worker 边缘的传输层连接保留在 CLI 进程之外，跨命令复用：HTTP JSON 请求（`/api/connect`、`/api/hosts`、`/api/batch/exec` 等）经本地 IPC 交给 daemon 用 keep-alive `https.Agent` 发出，复用按 origin 的 TCP/TLS 连接、进程内 TLS 会话票据缓存与上文 S13 的 DNS 缓存；`/api/ssh`、`/api/sftp` WebSocket 经 daemon 的本地回环中继完成到上游的 TLS/WS 升级并双向转发帧（保留文本/二进制帧、关闭码、ping/pong、背压与 4 MiB 首帧/消息上限）。daemon 不可用、IPC 报错、启动超时或协议版本/配置指纹不匹配时自动回退到既有直连路径，输出、退出码与 `--timings` 阶段不退化。**不改变 Worker/DO 协议与 `/api/connect` 语义**；同一主机跨命令复用已建立的 WS+SSH 会话未实现，列为后续项。

- **开关**：`EDGESSH_NO_DAEMON=1` 或 `--no-daemon` 完全走既有直连路径；测试环境（`NODE_TEST_CONTEXT`）默认关闭，可用 `EDGESSH_DAEMON=1` 显式启用。`EDGESSH_DAEMON_DIR` 可指定隔离的运行时目录（测试/多实例），`EDGESSH_DAEMON_IDLE_MS` 调整空闲退出时间（默认 5 分钟）。
- **平台与文件**：Unix 使用 `$XDG_RUNTIME_DIR/edgessh-daemon`（未设置时为配置目录下的 `daemon/`）中的域套接字（目录 0700、socket 0600、token/端口文件 0600）；Windows 使用 `\\.\pipe\edgessh-<hash>` 命名管道，token/端口文件写在用户配置目录下的 `daemon/`（0600，依赖用户目录 ACL）。WS 中继仅监听 `127.0.0.1` 随机端口并同样要求 token。
- **生命周期**：首次请求按需 detached 拉起（启动超时约 1 秒即回退直连，daemon 可在后台继续启动供下次复用）；单实例（IPC 端点占用检测）；空闲超时退出并删除 socket/token/端口文件；CLI 版本或影响传输的环境配置（DNS 缓存、环境代理等）变化时自动重启旧 daemon；Unix 崩溃残留的 socket 在下次启动时清理。运行时文件不含凭据或 CLI/Access 令牌。
- **安全**：daemon 不落盘明文凭据/令牌；上游认证头（Cookie/Authorization/step-up 头）仅随请求在内存中保留，不写日志。IPC 每个连接以 0600 随机 token 文件鉴权（缺失/错误 token 返回 401 或拒绝 WS 升级），同机其他用户因权限（Unix）或用户目录 ACL + 用户名派生命名管道（Windows）无法使用；详见[威胁模型](../reference/threat-model)。
- **回退与排错**：遇到 daemon 启动失败、IPC 断连、版本不匹配或中继拒绝时，本命令直接按直连路径重试当前请求（daemon 已把请求发给上游后的真实错误不会重复执行）；可用 `--no-daemon` 或 `EDGESSH_NO_DAEMON=1` 强制直连验证。daemon 不记录请求日志，排查连接复用可用 `--timings` 对比。

### 连接计时（`--timings` / `EDGESSH_TIMING=1`）

排查连接慢在哪里时，可给 `connect`、`exec`、`git-ssh`、`get`/`put`、`ls` 等需要建立 SSH 会话的命令加 `--timings`，或设置环境变量 `EDGESSH_TIMING=1`（二者任一开启即可）。默认关闭；开启后只在 stderr 追加一行阶段耗时，stdout 仍保持原样（`--json`/`--json-stream` 输出可直接解析）：

```text
edgessh timing: auth discover=120.4ms, connect=51.2ms, WS open=62.3ms, SSH ready=180.9ms, total=414.8ms
```

阶段依次为：`auth discover`（`/api/health`、登录方式识别与获取令牌/CLI 令牌）、`connect`（一次 `POST /api/connect`：服务端解析主机/跳板机目标与凭据、校验权限与 step-up、签发绑定票据并返回公开主机元数据）、`WS open`（`/api/ssh` WebSocket 升级）、`SSH ready`（发送轻量 `connect` 报文由 DO 解析保存凭据到收到 `ready` 帧）和 `total`（从开始计时到 SSH 就绪）。计时使用 `performance.now()`，不写本地配置、不额外请求服务端；输出不包含主机名、地址、用户名、令牌、命令或凭据。

服务端对应观测点（无需额外开关，不新增 D1/KV 写入）：

- Worker `/api/*` 响应附带 `Server-Timing` 响应头，格式为 `auth;dur=…, d1;dur=…, handler;dur=…, total;dur=…`（毫秒，`d1` 为当前请求等待 D1 的累计时间；WebSocket 101 升级响应按 Workers 运行时限制原样透传，不附带该头）。
- Durable Object 的 `ready` 帧附带 `timings` 对象：`dnsMs`、`tcpMs`、`kexMs`、`authMs`、`channelMs`、`totalMs`。多跳 ProxyJump 连接按各跳累计（`dns`/`tcp` 含首跳与直连目标，经跳板机的目标 TCP 由 `direct-tcpip` 通道打开时间计入 `tcpMs`；KEX/认证/通道阶段为所有跳板机与目标会话之和；`totalMs` 从收到 `connect` 报文到目标 `ready`/exec 就绪）。旧客户端会忽略新增字段；现有 `status` 事件顺序与语义不变。
- 开启结构化日志（`OBSERVABILITY_ENABLED`）时，`ssh.connection_ready` / `ssh.connection_failed` 等事件会附带上述数值字段，仍只输出白名单字段与主机哈希，不含主机名、地址、用户名、凭据或命令。

### 批量多主机执行与参数化 Runbook（runbook）

`edgessh runbook` 在一次请求内把同一命令或已保存的 runbook 分发到多台主机并行执行，复用现有 SSH 会话与 `exec` 通道，结果按主机聚合 stdout、stderr、退出码与耗时：

```sh
# 跨多台主机执行单条命令（支持 {{params.x}} 占位符）
edgessh runbook --command 'systemctl is-active {{params.service}}' \
  --hosts HOST_ID_1,HOST_ID_2 --param service=nginx

# 运行已保存的 runbook（名称或 UUID；runbook 名称不唯一时使用 UUID）
edgessh runbook deploy-check --hosts HOST_ID_1,HOST_ID_2 --param release=2026.12 --json

# 直接运行本地 Runbook 文件（CLI 0.28.0+；无需先在网页保存）
edgessh runbook --file ./runbook.yaml --hosts HOST_ID_1,HOST_ID_2 --param service=nginx

# 危险命令需要显式二次确认（未启用任何 MFA 时）
edgessh runbook cleanup --hosts HOST_ID_1 --confirm-dangerous

# 控制并发、单命令超时、总超时与每主机输出上限
edgessh runbook --command 'uptime' --hosts HOST_ID_1,HOST_ID_2,HOST_ID_3 \
  --concurrency 2 --task-timeout 15 --timeout 60 --max-output 131072
```

- `runbook` 始终向 stdout 输出 JSON 结果对象；任一主机失败或总超时时退出码为 `4`，stderr 写 `edgessh: [remote] ...`。
- `--hosts` 必填，逗号分隔且可重复，最多 **20** 台；支持主机 ID 或唯一名称（重名返回 409 并要求 ID）。CLI 令牌必须具有 `exec` 操作权限且目标主机在令牌的主机范围内；不在范围内的主机按不存在处理。
- `--concurrency` 为 1..5（默认 4），是单个 Durable Object 内全局并发命令上限；`--task-timeout` 为单条命令超时 1..300 秒（默认 30）；`--timeout` 为整批总超时 1..600 秒（默认 120）；`--max-output` 为每台主机聚合输出上限，默认 64 KiB、最大 256 KiB（超出按 UTF-8 截断并标记 `truncated`，优先保留 stdout）。
- 所有主机通过**一个**新 Durable Object 的内存执行，不按主机新建 DO；每台主机按计划建立独立 SSH 连接（不保留上次状态）。D1 只批量写入聚合审计（`batch.exec` 与每主机 `batch.exec.host_ok` / `batch.exec.host_failed`），不存储每主机输出；这些批量审计与单条审计共用同一防篡改哈希链（`AUDIT_CHAIN` 原子批量追加，`edgessh audit verify` 可校验）。
- 响应包含 `jobId`、`results`（每台主机 `hostId`/`name`/`ok`/`exitCode`/`stdout`/`stderr`/`durationMs`/`steps`/`skipped`/`timedOut`/`error`）、`timedOut`、`durationMs` 与 `summary`（`total`/`ok`/`failed`/`skipped`）。每个步骤结果含 `id`、`kind`、`command`、`dangerous`、`ok`、`exitCode`、`stdout`、`stderr`、`durationMs`、`truncated`，并行步骤在 `children` 中保留各子命令结果。
- 除 `--command` 内联命令外，可从代码片段库的 runbook（通过 `POST/PUT /api/runbooks` 或兼容的片段 API 保存，需 `manage` 权限）按名称或 ID 运行；未定义 `runbook` 字段的旧片段按单条 `command` 运行。
- `--file <path>`（CLI **0.28.0+**）把本地 YAML/JSON Runbook 文件内容作为内联 runbook 文本随请求的 `runbook` 字段提交，无需先在网页保存；与已保存 runbook 名称/ID、`--command` 三者互斥。CLI 只做本地预检（路径有效、必须是普通文件、UTF-8 文本 ≤ 64 KiB），**不在本地解析**：语法与结构错误由服务端 `parseRunbook` 返回 `runbook 格式无效：…` 消息并原样透传（`[remote]`，退出码 4），不引入新依赖；文件读取失败、路径不是普通文件或超过 64 KiB 时在联网前以 `usage`（退出码 2）拒绝。步骤、并行、变量、占位符、`when` 条件跳过与危险命令门禁与同内容的已保存 Runbook 完全一致（同一服务端解析与执行路径），历史来源记为内联 Runbook（`source: "runbook"`）。

Runbook 使用 YAML（常用子集）或 JSON 定义，最大 32 KiB、最多 100 个步骤、嵌套深度 6、32 个参数、64 个变量：

```yaml
name: deploy-check
description: 检查并重启服务
params:
  service:
    required: true
  restart:
    default: "false"
vars:
  unit: "{{params.service}}.service"
steps:
  - id: inspect
    name: 查看服务状态
    command: "systemctl is-active {{vars.unit}} || true"
    continueOnError: true
  - id: diagnostics
    parallel:
      - id: status
        command: "systemctl status {{vars.unit}} --no-pager"
      - id: uptime
        command: "uptime"
        when:
          tags: [prod]
  - id: restart
    command: "systemctl restart {{vars.unit}}"
    when:
      hostType: [linux]
      tags: [prod]
      distribution: [ubuntu, debian]
```

- 步骤类型：`command` 为单条命令；`steps` 为顺序子步骤（可嵌套）；`parallel` 下的子步骤并发执行（子步骤只能是命令）。`continueOnError: true` 允许该步骤失败后继续后续步骤；默认失败即停止该主机后续步骤。
- `params` 定义参数（`required: true` 或字符串 `default`，二者不能同时设置）；`vars` 定义可被占位符引用的变量（支持引用其他变量，循环引用报错）。占位符使用双花括号包裹 `params.name`、`vars.name` 或 `host.name`（也可省略前缀直接写参数/变量名）。`host.*` 支持 `id`、`name`、`group`、`host`、`port`、`username`、`authMethod`、`family`、`distribution`、`systemName`、`tags`。未定义占位符、缺失必填参数或替换后命令超过 4096 字节都会在执行前返回 400。
- `when` 条件字段：`tags`、`hostType`（匹配 `family`/`distribution`/`systemName` 任一）、`family`、`distribution`、`group`、`name`、`host`、`id`、`username`；不同字段之间为 AND，同一字段多个值为 OR，大小写不敏感，`tags` 为任一命中。条件不满足的步骤记入该主机的 `skipped`（`reason` 为 `condition` 或 `all_children_skipped`），不建立连接也不执行。主机标签可通过主机 API/前端在主机资料中设置（最多 20 个、每个最长 32 字符）。
- 危险命令二次确认：替换后的任一计划命令命中 `rm -rf`、`dd`、`shutdown`/`reboot`/`poweroff`/`halt`、`mkfs`/`mke2fs`/`wipefs`/`shred`、文件重定向 `>`/`>>`/`&>`（排除 `>&` 文件描述符复制与 `/dev/null`）时默认拒绝。启用 TOTP 或 Passkey（任意 MFA 因子）的账号必须提供 step-up 令牌（CLI 在设置 `EDGESSH_STEP_UP_CODE` 时自动兑换 TOTP 并重试一次）；未启用任何 MFA 时必须显式传入 `--confirm-dangerous`（API 为 `confirmDangerous: true`）。拒绝与确认都会写入 `dangerous_command` 审计。被条件跳过的危险步骤不触发确认。
- 批量接口 `POST /api/batch/exec` 受每 IP + 账号 20 次/分钟的限流保护；请求体字段仅允许 `hosts`/`hostIds`、`command`、`runbook`、`runbookId`、`runbookName`、`params`、`concurrency`、`timeoutMs`、`taskTimeoutMs`、`maxOutputBytes`、`confirmDangerous`。

### 定时批量任务（scheduled）

CLI **0.28.0+** 提供 `scheduled` 子命令，复用网页「定时任务」同一组 `/api/scheduled/jobs` 接口与同一套 CLI 令牌，因此审计来源与网页操作一致（`cli:<令牌名>`）；CLI 不在本地判定令牌范围，权限、危险命令门禁与审计都由服务端处理。

```sh
edgessh scheduled list                       # 任务列表（JSON）
edgessh scheduled show JOB_ID                # 单任务详情（含解密后的来源与参数）
edgessh scheduled toggle JOB_ID --disable    # 停用；--enable 启用
edgessh scheduled run JOB_ID                 # 立即手动执行一次
```

- `list` 输出 `{ jobs, total, limit, offset, hasMore, nextOffset }`，每项含 `id`、`name`、`commandName`、`schedule`（`{ type: "interval", minutes }`、`{ type: "cron", expr }` 或一次性 `{ type: "once", runAt }`）、`scheduleLabel`、`enabled`、`hostCount`、`dangerousConfirmed`、`lastRunAt`、`lastJobId`、`lastStatus`、`lastError`、`nextRunAt` 与并发/超时/输出上限；`show` 额外返回解密后的 `command`/`runbookId`、`params` 与 `hostIds`（不含任何凭据），以及 `recentRuns`（近 10 次运行）与 `stats7d`（近 7 天 ok/failed/refused/total 计数与成功率 `successRate`，`refused` 不入分母）。stdout 始终是 JSON。
- `toggle` 必须显式给出目标状态 `--enable` 或 `--disable`（二者互斥且不可省略），请求体与网页开关一致为 `{ enabled: true|false }`；CLI 不做「先读取再翻转」，避免竞态与误操作。任务 ID 必须是 UUID，`list` 不接受额外参数；参数与组合错误在联网前以 `usage`（退出码 2）拒绝。
- `run` 立即手动执行一次（服务端在调度 Durable Object 内同步跑完整批量执行），返回摘要 `{ status, runJobId?, total?, ok?, failed?, skipped?, durationMs?, error? }`。`status` 为 `ok` 时退出码 0；`failed`（执行失败）、`refused`（危险命令未确认）、`skipped`（任务已停用或已被其他运行占用）、`missing` 都表示本次运行没有按计划完成：stdout 仍输出完整摘要，stderr 写 `edgessh: [remote] Scheduled run finished with status <status>`（`--json` 时为 `{"error":"...","kind":"remote"}`）并以 4 退出。等待时限由 `--timeout`（默认 600 秒）约束。
- 权限：服务端对 `/api/scheduled/jobs*` 统一要求 `manage` 令牌（`list`/`show` 同样如此）。只读令牌调用 `toggle`/`run` 会收到服务端 403「CLI 令牌没有执行此操作的权限。」，CLI 归为 `auth` 并以退出码 3 结束。
- 任务的创建、编辑与删除仍只在网页「定时任务」页面完成（涉及主机集、调度表达式与危险命令确认）；CLI 只覆盖查询、启停与手动执行。

### 批量执行历史（history）

CLI **0.28.0+** 提供只读的 `history` 子命令，读取现有 `GET /api/batch/history` 与 `GET /api/batch/history/<id>`（需 `read` 令牌；按主机范围限制的令牌只能看到全部主机都在范围内的任务，越权任务返回 403）。

```sh
edgessh history list                # 最近 20 条任务摘要
edgessh history list --limit 50     # 1..50，默认 20
edgessh history show JOB_ID         # 单任务详情 + 每主机结果
```

- `list` 输出 `{ jobs, total, limit, offset, hasMore, nextOffset, retentionDays }`，每项为任务摘要：`jobId`、`source`（`command`/`runbook`/`runbookId`/`runbookName`）、`commandName`、`scheduledJobId`（定时任务 id，手动批量执行为 `null`）、`hostCount`、`okCount`、`failedCount`、`skippedCount`、`timedOut`、`durationMs`、`createdAt`、`expiresAt`。`--limit` 必须是 1..50 的整数，超出范围在联网前以 `usage`（退出码 2）拒绝。
- `show` 输出与接口字段完全一致的 `{ job, hosts }`：每台主机含 `hostId`、`name`、`ok`、`exitCode`、`durationMs`、`error`、`stdout`、`stderr`、`truncated`、`skipped`、`timedOut`。其中 `stdout`/`stderr` 是服务端按保留策略**截断后的摘要**（单流 ≤ 32 KiB，截断时 `truncated: true` 并带 `…[输出已截断]` 标记），完整输出只在执行当次响应中返回；超过保留期（默认 30 天）的任务已被清理。
- 退出码遵循统一分类：参数错误 `2`；令牌权限不足或任务超出令牌主机范围（403）`3`；任务不存在/已过期（404）等服务端错误 `4`。stdout 始终是 JSON，`--json` 只影响 CLI 自身错误的 stderr 格式。

### 会话录制导出（record export）

`edgessh record export <id> -o <file.cast>` 读取现有 `GET /api/recording/<id>/export`，将已脱敏的会话录制导出为 asciicast v2（`.cast`），可交给标准 asciinema player 离线回放：

```sh
edgessh record export RECORDING_ID -o session.cast   # 写文件并输出 JSON 摘要
edgessh record export RECORDING_ID --output -        # 原始 .cast 写到 stdout
```

- 权限：与回放接口一致，需要浏览器会话或 CLI `read` 令牌，按令牌主机范围过滤；跨账号/不存在/已过期返回 404（`remote` 4），越权主机或缺少权限返回 403（`auth` 3）。启用 MFA 时导出要求 step-up（与导出私钥/下载云端备份同级）：设置 `EDGESSH_STEP_UP_CODE` 后 CLI 自动完成验证并重试一次，缺少或错误验证码以 `auth`（3）失败；每次成功导出写 `recording.export` 审计，只记录录制 ID 与来源，不含导出内容。
- `-o, --output <file>` 必填；写入本地文件（0600）时 stdout 输出 `{ ok, file, bytes, filename, contentType }`，`-o -` 写原始 `.cast` 且不能同时使用 `--json`。录制 ID 仅允许 `[A-Za-z0-9_-]{1,64}`；非法 ID、缺少输出路径、`--force`/`--agent` 等组合在联网前以 `usage`（2）拒绝。
- 格式：header 行含 `version: 2`、`width: 80`、`height: 24`、`timestamp` 与通用 `title`（不含主机/账号等敏感信息）；事件行为 `[time, "o", data]`，时间是相对录制开始的秒数（毫秒精度），终端输出、stdout 与 stderr 均映射为 `o`，录制不含输入因此不产生 `i`，文件结束即会话结束（asciicast v2 无单独结束/resize 事件）。输出经 JSON 转义保持单行，可安全包含控制字符与多字节 UTF-8。
- 客户端不建立 SSH 会话或 Durable Object；响应带 `Cache-Control: no-store` 与安全文件名 `edgessh-recording-<id>.cast`，服务端逐分片解密流式输出，单录制受既有大小上限约束。

### 只读查询命令（snippets / keychain / recordings / health / forward-rules）

以下命令只读查询已有服务端接口，不建立 SSH/SFTP 会话、不调用 Durable Object，也不包含任何创建/修改/删除或导出操作；默认输出人类可读文本，`--json` 输出完整字段（错误仍按 `usage` 2 / `auth` 3 / `remote` 4 分类，`--json` 时 stderr 为 `{"error","kind"}`）。它们复用现有认证缓存、step-up、daemon 与 `--timings` 路径（`--timings` 仅在 stderr 追加 `query` 阶段，不改变 stdout 结果）。

```sh
edgessh snippets list [--json]
edgessh snippets show <id|name> [--json]
edgessh keychain list [--json]
edgessh keychain show <id> [--json]
edgessh keychain diagnostics [--json]
edgessh recordings list [--limit N] [--json]
edgessh recordings show <id> [--json]
edgessh health <host> [--range 24h|7d|30d|90d] [--json]
edgessh forward-rules list [--json]
```

- `snippets list|show`：读取现有 `GET /api/snippets` 与 `GET /api/snippets/<id>`；服务端对 `GET /api/snippets*` 只读查询要求 `read` 令牌，创建/修改/删除仍要求 `manage`。`show` 接受片段 UUID 或唯一名称（名称按列表匹配，重名以 `usage` 2 拒绝）；人类可读 `show` 对 `command`/`runbook` 各按 16 KiB 字节上限截断并标注原始字节数，`--json` 返回完整字段。`snippets` 不初始化默认片段库的额外写入口，也不返回任何凭据。
- `keychain list|show|diagnostics`：`list`/`show` 只输出密钥公开元数据（id、名称、公钥、公钥类型/摘要、指纹、证书存在性与内容、更新时间），**绝不输出私钥或口令**；服务端没有单条密钥详情路由，`show` 按 `GET /api/keychain` 列表过滤实现，未命中以 `remote` 4 报错（文档与帮助中已说明）。`GET /api/keychain` 要求 `manage` 令牌；`diagnostics` 读取 `GET /api/keychain/diagnostics`（同样要求 `manage`，启用 MFA 时还需要 step-up，可用 `EDGESSH_STEP_UP_CODE` 自动验证并重试一次），只输出状态、问题与主机引用摘要，不返回私钥或口令。人类可读输出对公钥/证书分别按 4 KiB/8 KiB 截断。
- `recordings list|show`：读取 `GET /api/recordings` 与 `GET /api/recording/<id>`；需 `read` 令牌，服务端按令牌主机范围过滤（越权主机 403 → `auth` 3，跨账号/不存在/过期 404 → `remote` 4）。`--limit` 为 1..50 的整数（默认 20），`list` 输出 `{ recordings, total, limit, hasMore }`；`show` 只返回录制元数据与事件计数/最晚时间戳摘要，不返回事件正文。**不提供导出**：导出需要 step-up 与审计，继续走 `edgessh record export` 或网页入口。
- `health <host>`：读取 `GET /api/host-health/<hostId>?range=24h|7d|30d|90d`；需 `read` 令牌，账号隔离并按令牌主机范围过滤（范围外主机返回 404）。`<host>` 支持主机 UUID 或唯一名称（名称先经 `GET /api/hosts` 解析），`--range` 默认 `7d`；人类可读输出在线率、延迟 avg/p50/p95 分位与离线事件摘要，`--json` 返回完整 summary/daily/weekly/events。
- `forward-rules list`：读取 `GET /api/forward-rules`（服务端要求 `manage` 令牌），只输出规则元数据 `{ id, name, hostId, port, mode, updatedAt }`，**不输出任何凭据/口令**；规则创建/修改/删除仍只在网页或既有接口完成。
- 只读边界与组合校验：上述命令均不接受 `--force`、`--agent` 等写/连接选项（联网前以 `usage` 2 拒绝）；`--limit` 仅用于 `history list` 与 `recordings list`，`--range` 仅用于 `health`；401/403 权限不足归 `auth` 3，404/429/5xx 与网络错误归 `remote` 4。

### 观测、告警与文件夹导出只读命令（alert-channels / folder-exports / processes / logs）

以下命令复用现有服务端只读接口与进程监控协议，不新增服务端路由、不提供任何创建/修改/删除、取消、重试或 `process_kill` 写操作；默认输出人类可读文本，`--json` 输出结构化字段（`logs --json` 为 NDJSON 事件流），错误按 `usage` 2 / `auth` 3 / `remote` 4（下载本地覆盖/写入错误另用 `transfer` 5）分类。`hosts` 继续输出 JSON，并补充白名单元数据 `tags`（仅非空时存在）、`locationHostId`（仅配置了位置参考主机时）与 `updatedAt`，`jump` 递归剥离所有凭据字段；缺失 `tags` 可按空数组处理。

```sh
edgessh alert-channels list [--json]
edgessh alert-channels show <id> [--json]
edgessh alert-channels routes [--json]
edgessh folder-exports list [--host <selector>] [--json]
edgessh folder-exports show <id> [--json]
edgessh folder-exports download <id> <local> [--force]   # '-' 写 stdout 原始 ZIP
edgessh processes [snapshot] <host> [--json] [--watch]
edgessh logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]
```

- `alert-channels list|show|routes`：只调用 `GET /api/alert-channels`、`GET /api/alert-channels/<id>` 与 `GET /api/alert-routes`（CLI 令牌需 `read` 动作；`routes` 的 `routes[event]` 包含禁用渠道 ID，便于与网页一致查看）。输出白名单字段 `id`/`name`/`type`/`enabled`/`events`/`maskedUrl`/`urlHost`/`hasToken`/`chatId`（如有）/`createdAt`/`updatedAt`/`lastTestAt`/`lastResult`（如有）；**绝不输出 URL 明文、令牌明文、模板或扩展字段**。`show` 的 `<id>` 必须是 UUID；创建/修改/删除/测试与路由写入需 `manage` 与 step-up，留在网页完成。
- `folder-exports list|show`：只调用 `GET /api/folder-exports[?hostId=]` 与 `GET /api/folder-exports/<id>`（需 `read`）。`--host <selector>` 接受主机 UUID 或唯一名称（名称先经 `GET /api/hosts` 解析为 `hostId` 查询参数）。输出 `id`/`hostId`/`path`/`filename`/`status`（`pending`/`running`/`ready`/`failed`/`cancelled`/`expired`）/`processedFiles`/`fileCount`/`processedBytes`/`sizeBytes`/`error`/`etag`/`createdAt`/`startedAt`/`finishedAt`/`expiresAt`/`updatedAt`；人类可读按固定上限截断路径/错误。创建、取消、重试仍只在网页或既有接口完成。
- `folder-exports download <id> <local> [--force]`：调用 `GET /api/folder-exports/<id>/download`（需 `sftp` 令牌动作，启用 MFA 时可通过 `EDGESSH_STEP_UP_CODE` 自动完成 step-up 并重试一次）。响应经流式通道直写本地 `${local}.<随机>.part` 临时文件，核对 `Content-Length` 后原子落位（新文件 0600，`--force` 覆盖保留原权限位），任何失败/中断/未就绪都会清理 `.part` 且保持已有目标不变；为支持大文件不整块读入内存，下载与 `record export` 一样直连 transport、不经 daemon 整包缓冲。`<local>` 为 `-` 时写原始 ZIP 到 stdout 且不接受 `--json`/`--force`；否则 stdout 输出 `{ ok, id, file, bytes, filename, contentType }`。HTTP 401/403 → `auth` 3；404/409（未就绪/失败/已取消）/410（过期）/429/5xx、网络中断与长度不完整 → `remote` 4；本地覆盖冲突或文件写入错误 → `transfer` 5。默认/最长时限 21600/86400 秒（`--timeout` 1..86400）。
- `processes [snapshot] <host> [--json] [--watch]`：先经 `POST /api/connect` 以 `mode=connect`（需 `connect` 动作）建立交互模式 SSH 会话，收到 `ready` 后服务端下发的 `process_attach` URL 再打开 `/api/processes` 附件 WebSocket（服务端要求 `manage` 动作，因此令牌需同时具备 `connect` 与 `manage`）；仅发送 `process_start`，接收 `process_ready`/`process_snapshot`/`process_error`。默认收到第一帧后关闭；人类可读输出 CPU/负载、内存/交换、网络摘要和 PID/USER/CPU%/MEM%/MEM/COMMAND 表（命令按 120 字节截断并追加 `…`，最多显示 500 行并提示剩余数量，完整进程数仍保留在 `--json`）。`--json` 原样输出快照对象 `{ type:"process_snapshot", metrics, processes, timestamp }`；`--watch` 持续刷新服务端后续推送的快照（`--json` 为每帧一行 NDJSON），Ctrl+C 退出（SIGINT 130 / SIGTERM 143）。
- `logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]`：复用相同的 `mode=connect` 会话与 `/api/processes` 附件（需 `connect`+`manage`），发送 `process_logs`：`pid` 需为 1..2147483647 的整数，`--lines` 1..2000（默认 200），`source` 为 `auto`（默认，优先 journalctl，缺失且提供 path 时回退受限 tail）/`journal`/`file`；`--source file` 必须提供 `--path`，路径仅允许 `/var/log/` 下 `[A-Za-z0-9._/-]` 且不得包含 `.`/`..`/空段/控制字符（本地先校验并以 `usage` 2 拒绝，服务端仍二次校验符号链接与白名单）。人类可读将 chunk 原样写 stdout；`--json` 输出 NDJSON：`{"type":"start",requestId,pid,source,target,follow}`、`{"type":"chunk",requestId,data,truncated?}`、`{"type":"end",requestId,reason}`，错误仍按统一约定写到 stderr（已输出的 chunk 不会被撤回）。`--follow` 下 Ctrl+C/SIGTERM 会先行发送 `process_logs_stop` 并干净退出（130/143）。服务端沿用 200/2000 行、单块 4096 字符、64 KiB/s 速率（超出标记 `truncated`）、总字节 1 MiB、最长 10 分钟与每会话 4 条并发流上限，超限以 `process_logs_end: limit` 结束。错误码映射：`invalid_request`/`path_not_allowed` → `usage` 2；`tool_missing`/`not_found`/`permission_denied`/`limit`/`timeout`/`internal` → `remote` 4；`process_error` 与连接/认证错误按现有 `remote`/`auth` 分类。每次成功打开日志流由服务端写 `process.logs` 审计（仅主机/pid/来源摘要，不含日志内容）。
- 组合校验：`--lines`/`--follow`/`--source`/`--path` 仅适用于 `logs`，`--watch` 仅适用于 `processes`，`--host` 仅适用于 `git-ssh` 或 `folder-exports list`，`--force` 仅适用于 `folder-exports download`；`alert-channels`/`folder-exports` 不接受 `--agent`。`--timings` 对 `alert-channels`/`folder-exports list|show` 增加 `query` 阶段、对 `folder-exports download` 增加 `download` 阶段，同时保留连接/认证阶段且不改变 stdout。

### Git 智能传输（git-ssh）

CLI **0.24.0+** 提供 `git-ssh` 子命令，作为 Git 的 SSH transport adapter，把 `git-upload-pack` / `git-receive-pack` 的原始二进制标准输入、输出和错误经现有**有界流式 `exec`** 透传，不需要新增 Worker、Durable Object、端口或后台连接：

```sh
# 单次命令（推荐显式 simple 变体）
GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' \
  git clone git@github.com:org/repo.git
GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' \
  git -C ./repo push git@github.com:org/repo.git main

# 仅对当前仓库生效（--global 会写入用户级配置）
git config ssh.variant simple
git config core.sshCommand 'edgessh git-ssh --host HOST_ID'
git clone git@github.com:org/repo.git
```

- `--host <host>` 接受已保存 EdgeSSH 主机的 ID 或唯一名称；省略时使用 Git 传入的远端主机名去掉 `user@`（如 `git@github.com` → `github.com`）。**Git URL 中的 host、user（如 `git@`）和端口不参与 EdgeSSH 的 SSH 拨号或凭据选择**；实际连接、凭据、主机指纹/CA、ProxyJump/Mesh 与 `--agent` 全部沿用所选 EdgeSSH 主机，只有 URL 中的仓库路径会作为远端 pack 命令参数。
- 只接受单行 `git-upload-pack` 或 `git-receive-pack` 命令（UTF-8 ≤ 4096 字节，不含 NUL/换行）；其他命令（包括 `git-lfs-authenticate`、`git-upload-archive` 和自定义 `--receive-pack`/`--upload-pack`）在建立连接前以 `usage`（退出码 2）拒绝。Git 自动探测 SSH 变体时可能先用 `-G` 探测，本命令拒绝后会回落到 simple；仍推荐显式设置 `GIT_SSH_VARIANT=simple` 或 `ssh.variant=simple`。`git-ssh` 不接受 `--json`、`--stdin`/`--stdin-file`、`--env`、`--retries` 或 `--force`。
- 远端命令不申请 PTY；stdin/stdout/stderr 以原始字节双向流式传输，输出沿用服务端 512 KiB 流控确认，退出码跟随远端 pack 命令（缺失退出码或远端信号为 255）。默认输入最多 **64 MiB**、stdout+stderr 输出合计最多 **64 MiB**（服务端硬上限同为 64 MiB），可分别用 `--max-stdin`、`--max-output` 调低；默认时限与最长时限均为 **600 秒**（`--timeout 1..600`）。任一侧超限、超时或连接中断会中止本次 Git 传输，**不自动重试、不续传**；pack 超过 64 MiB 的仓库请改用远端已有工具或其它传输方式。CLI 自身错误只写 stderr，按 `usage` 2 / `auth` 3 / `remote` 4 退出，不会污染 Git 正在读取的 stdout 协议流。
- 不兼容本地 OpenSSH 命令行参数（`-p`/`-l`/`-o`、完整的 `GIT_PROTOCOL` 环境协商、ProxyCommand 或任意扩展命令），不实现 Git LFS 的 SSH 鉴权通道；HTTPS 等其他 Git transport 交由 Git 自己处理。Git 子模块或多仓库使用时需各自传入相同适配器配置。

### 本地 TCP / SOCKS5 转发与远程 -R 反向隧道（forward）

CLI **0.26.0+** 的 `forward` 子命令在单条 forward 模式 SSH 会话上复用 `direct-tcpip` 通道，把本机回环端口转发到远端 SSH 服务器可访问的目标；CLI **0.28.0+** 新增 `--remote` 反向隧道（`ssh -R` 等价能力），远端 SSH 服务器监听指定端口，连入流量经 DO/CLI 桥回本机回环/内网目标。不新增 Worker、D1 表或后台任务，也不写审计。

```sh
# 本地 8080 -> 远端 127.0.0.1:80；同时提供本机 SOCKS5（CONNECT only）
edgessh forward HOST_ID --local 8080:127.0.0.1:80 --socks 1080
# 多条监听、系统分配本地端口与 IPv6 目标
edgessh forward HOST_ID --local 0:db.internal:5432 --local 8443:[::1]:443 --socks 0
# 仅本机 curl 使用 SOCKS5 时
curl --socks5-hostname 127.0.0.1:1080 http://example.internal/
# 反向隧道：远端 sshd 监听 8080，访问远端 127.0.0.1:8080 即到达本机 127.0.0.1:80
edgessh forward HOST_ID --remote 8080:127.0.0.1:80
# 反向隧道：显式远端绑定地址（需 sshd GatewayPorts 允许）、动态端口与内网目标
edgessh forward HOST_ID --remote "[0.0.0.0]:8443:192.168.1.10:8443" --remote 0:127.0.0.1:3000
```

- `--local LOCAL_PORT:REMOTE_HOST:REMOTE_PORT` 与 `--socks LOCAL_PORT` 至少与 `--remote` 三选一并可组合、均可重复；本地端口 `0` 由系统分配，非 0 本地端口不可重复，远端 IPv6 主机用 `[::1]` 形式，远端端口 1..65535。`--bind` 只允许 `127.0.0.1`（默认）、`::1` 或 `localhost`，不提供非回环监听。就绪后只在 stderr 打印带实际端口的 `Forwarding ...` / `SOCKS5 ...` 行；stdout 不输出内容。
- **`--remote [BIND_ADDR:]REMOTE_PORT:LOCAL_HOST:LOCAL_PORT`**：远端 SSH 服务器通过 `tcpip-forward` 全局请求监听 `REMOTE_PORT`（默认绑定 `127.0.0.1`；可选 `[0.0.0.0]`/`[*]`/`[::1]`/`[localhost]` 前缀，是否放行由 sshd `GatewayPorts` 决定）；远端端口 `0` 由服务器分配并在 stderr 行中回显。连入的 `forwarded-tcpip` 通道由 DO 通知 CLI，CLI 连接 `LOCAL_HOST:LOCAL_PORT` 完成桥接——该目标**只允许回环或内网地址**（`localhost`、`127.0.0.0/8`、`::1`、`10/8`、`172.16/12`、`192.168/16`、`fc00::/7`），防止反向隧道被用于穿透访问任意外网。绑定被 sshd 拒绝（端口占用、`AllowTcpForwarding no`、`PermitListen`/`GatewayPorts` 策略）或 20 秒未确认时整个运行以 `[remote]` 4 失败，不静默降级；会话结束时 CLI 尽力发送 `cancel-tcpip-forward`，连接断开时 sshd 也会自动释放全部监听端口。
- 前台运行，Ctrl+C / SIGINT / SIGTERM 干净退出并关闭本地监听、连接与反向绑定；`--timeout` 默认 600、范围 1..600 秒，超时结束整个会话。`forward` 不接受 `--json`、`--force`、`--stdin`/`--stdin-file`、`--env` 或 `--retries`；主机选择、指纹/主机 CA、ProxyJump/Mesh、`--agent` 与其他主机命令一致，非交互认证/MFA 失败直接报错。
- 本地与反向连接复用同一 SSH forward 会话，合计最多 24 个并发通道，超过后新连接被关闭。每方向 256 KiB 流控窗口、单帧最多 64 KiB；本地/目标关闭写方向发送 `CHANNEL_EOF`，远端 EOF/close 半关闭并清理对应 socket。SOCKS5 仅支持无认证 CONNECT（IPv4/域名/IPv6），BIND/UDP ASSOCIATE 以 `0x07` 拒绝，不支持的方法以 `0xFF` 拒绝；无 UDP 转发、无 SOCKS5 用户名密码认证。
- 本地转发的目标主机和端口由远端 SSH 服务器解析/连接；反向转发的监听端口由远端 sshd 分配并把连入流量送回 CLI 所在机器，两端均受远端 SSH 的 `AllowTcpForwarding`/`PermitOpen`/`PermitListen`/`GatewayPorts` 等策略约束，Worker 不直接拨号这些目标。GitHub 模式受限 CLI 令牌需要 `connect` 操作并允许所选主机。会话、通道、本地端口与反向绑定均在退出/断线/超时后释放，不落盘、不留后台任务；活跃会话会计入 DO 存活时间，用完应立即退出。
- **本地命名配置与健康检查**：`edgessh forward save <name> <host> --local ... [--socks ...] [--remote ...] [--bind ...]` 把映射保存到本地 CLI 配置的 `forwards` 映射（仅主机选择器与监听/目标配置，不含凭据）；`forward list` 列出（离线）、`forward remove <name>` 删除（离线）；`forward run <name>` 按保存配置启动（`--timeout` 等仍可用，但不能用 `--local`/`--socks`/`--remote`/`--bind` 覆盖）。`forward check <name>` 做轻量健康检查：确认主机仍可经 `/api/hosts` 唯一解析，逐个尝试绑定非 0 本地端口后立即释放，并校验 `--remote` 条目（目标回环/内网、端口范围、绑定地址合法）——不建立 SSH/WebSocket 会话；stdout 输出 JSON 报告 `{ ok, name, host, bind, listeners, checks }`，其中 `--remote` 条目为 `name: "remote"` 检查项（只验证配置本身，远端端口可用性由会话建立时的 sshd 决定）；全部通过退出 0，失败项（如端口被占用 `port already in use` 或主机不存在）列出在 `checks` 中并以 `[remote]` 退出 4（认证失败仍为 `[auth]` 3，配置不存在为 2）。`forward run` 遇到端口冲突时在会话建立后以 `[usage]` 2 退出并清理；令牌失效/主机被删/凭据或指纹错误在监听前以 `[auth]` 3 或 `[remote]` 4 失败，不留下本地监听。保存配置会随 `edgessh logout` 一并清除。

### 原生 sftp / scp -S 适配器（edgessh-sftp）

CLI **0.27.0+** 提供第二个可执行文件 `edgessh-sftp`，供本机 OpenSSH `sftp -S edgessh-sftp` 与 OpenSSH 9+ 的 SFTP 模式 `scp -S edgessh-sftp` 使用；它复用现有 `sftp` 模式 SSH 会话与 `/api/sftp` 附件 WebSocket，在 SFTP 子通道上受控透传原始字节，不新增 Worker、D1 表、令牌操作或后台任务，也不写审计。需要配套服务端。

```sh
# -S 程序直接执行，不能附加额外参数；可写 edgessh-sftp 的完整路径
sftp -S edgessh-sftp HOST_ID
sftp -S edgessh-sftp user@host.example.com

# OpenSSH 9+ 的 scp 默认使用 SFTP 协议，可作为 -S 程序
scp -S edgessh-sftp ./file.txt user@host.example.com:/tmp/file.txt
scp -S edgessh-sftp -r user@host.example.com:/tmp/site ./site

# OpenSSH 目标主机不是 EdgeSSH 主机名时，用环境变量指定已保存主机
EDGESSH_HOST=HOST_ID sftp -S edgessh-sftp user@host.example.com
```

- 主机选择：`EDGESSH_HOST` 优先（已保存主机的 ID 或唯一名称）；否则取 OpenSSH 目标中去掉 `user@` 的主机名，按现有主机名选择规则匹配 EdgeSSH 已保存主机。OpenSSH 目标里的用户名、端口和 `-o` 选项不参与拨号/认证；凭据、指纹/主机 CA、ProxyJump/Mesh 仍沿用所选 EdgeSSH 主机。适配器不接受 `--host`、`--agent`、`--accept-new` 或 `--json`。
- 参数仅接受 OpenSSH 传入的传输选项（`-o` 形式、`-l`、`-p` 与 `-v`/`-q`/`-x`/`-4`/`-6`/`-C`/`-T`/`-n` 等无害选项），要求 `-s` 与 `sftp` 子系统；`-i`、旧式 scp 协议（`scp -O`）、exec/其它子系统或未知参数会在连接前以 `usage` 退出码 2 拒绝。
- 通道固定使用现有 `sftp` 模式 SSH 会话和 `/api/sftp` 附件：原始 SFTP 字节仅在 OpenSSH 与已认证 SSH 通道之间透传，Worker 不解析 SFTP 操作或路径，文件访问范围与权限由远端 SSH 账号和 OpenSSH 客户端决定。客户端输入单帧 ≤64 KiB、256 KiB 信用窗口并在写入 SSH 后补充；服务端输出沿用 SSH 本地窗口并由客户端按累计处理字节确认（每 256 KiB）；stderr 以 JSON/base64 帧返回；远端退出码/信号在关闭时回报。
- 单次运行硬时限 **600 秒**，超时、断线、OpenSSH 退出或 Ctrl+C 会关闭通道与会话；**不自动重试、不续传、不落盘、不写审计、不留后台任务**。受限 CLI 令牌需要允许所选主机的 `sftp` 操作。超过 600 秒或需要续传的批量/大文件传输应改用 `get/put`（默认 6 小时、自动重试与断点续传）或拆分任务。
- 只实现 SFTP 子系统透传：不提供通用 `ssh` 命令、旧式 scp 协议（`scp -O`）、`rsync` 或 `-i` 私钥注入；OpenSSH 的目录递归由客户端自身经 SFTP 协议完成，仍受 600 秒总时限约束。

### 主机库加密备份（export/import）

CLI **0.16.0+** 支持通过现有受认证 API 做本地加密的全量主机/凭据/密钥链备份与恢复：

```sh
export EDGESSH_BACKUP_PASSPHRASE='a-long-unique-passphrase'
edgessh export ./hosts-backup.json
edgessh import ./hosts-backup.json --dry-run
edgessh import ./hosts-backup.json
edgessh import ./hosts-backup.json --on-conflict skip
```

- `export <file>` 导出全部主机（含凭据）、每跳跳板机凭据和全部密钥链私钥；本地用口令 `scrypt(N=32768,r=8,p=1)` + `AES-256-GCM` 加密后写入 `format:"edgessh-backup", version:1` JSON（POSIX 0600；已存在需 `--force`）。文件 ≤32 MiB、最多 200 主机/100 密钥链；备份文件含全部敏感凭据，必须与口令分开保存。
- 口令必须 12..1024 字节且不能含 NUL，通过 `EDGESSH_BACKUP_PASSPHRASE` 环境变量或 `--passphrase-file <file>`（优先、去末尾一个换行）提供；不会发送给服务端或写入文件。不要放进命令行参数或提交到仓库。
- `import <file>` 解密并校验 envelope/KDF/密文认证/字段/密钥链引用；`--dry-run` 只校验并输出数量，不写入也不发 API 请求。实际导入先重建密钥链并把主机/跳板链的 `keychainId` 重映射到新 ID，再创建/更新主机。`--on-conflict create|skip|overwrite|rename` 控制按主机名匹配到目标工作区已有主机时的策略：`create`（默认）保持原有行为，总是新建密钥链与主机，不读取已有列表；`skip` 跳过同名主机（仅被跳过或未被待导入主机引用的密钥链也不创建）；`overwrite` 通过 `PUT /api/hosts/:id` 覆盖同名主机并保留其 ID（旧密钥链条目不会删除）；`rename` 以 `<原名> (imported)`、`(imported 2)` … 唯一名称新建。备份加密格式不变。
- 导入不是事务：逐项执行并返回 `results`（每项密钥链/主机的 created/overwritten/renamed/skipped/failed 与错误）及 `counts`、`ok`、`failed`；单个项目失败不会中止其余项目，已成功的项目保留，存在失败时 stdout 仍输出完整汇总，stderr 打印提示并以 4（认证类失败为 3）退出，可能留下部分新密钥/主机需要人工核对。服务端会重新校验并加密存储；不导出 CLI 令牌/cookie，也不建立 SSH/DO 会话，只计入 API 请求配额；网页端首页「备份 / 恢复」提供同格式的本地加密导出、恢复与「仅校验」界面（网页端无冲突策略，始终新建）。

### SSH Agent 认证（--agent）

CLI **0.16.0+** 和配套服务端支持用本机 SSH agent 完成公钥认证，私钥不发送给 EdgeSSH：

```sh
edgessh exec HOST_ID --agent --json -- 'uname -a'
edgessh get HOST_ID --agent --agent-key 'SHA256:...' /var/log/app.log ./app.log
edgessh exec HOST_ID --agent --agent-socket /run/user/1000/ssh-agent.sock -- 'hostname'
```

- `--agent` 默认连接 `$SSH_AUTH_SOCK`（Windows 使用 `\\.\pipe\openssh-ssh-agent`）；可用 `--agent-socket <path>` 指定其他 agent 路径。agent 中只有 1 个受支持原始 key 时自动使用，多个时必须用 `--agent-key <SHA256指纹|comment|base64公钥>` 选定，避免误用。
- 支持 Ed25519、RSA（`rsa-sha2-256`/`rsa-sha2-512`，拒绝旧 `ssh-rsa` SHA-1 签名）和 ECDSA P-256/P-384/P-521 原始 key；agent 中的证书 key 与其他类型会被忽略。Worker 只发送待签名的 `publickey` 认证数据，CLI 会核对其中的用户名、服务、算法和公钥必须与当前连接/所选 key 一致后，才调用本机 agent 签名。
- 使用 `--agent` 时该次连接**不读取/不发送**目标主机保存的密码或私钥凭据；也不写入主机记录。`--agent` 可用于 exec/connect/文件等主机命令；CLI **0.16.0+** 支持 ProxyJump 目标主机使用 agent，此时跳板机链仍按各跳配置读取并使用已保存的跳板机凭据（跳板机 hop 本身不支持 agent）。网页终端不支持 agent；需要交互 MFA 时使用 `edgessh connect --agent`（非交互命令会明确失败）。Web 端仍只支持密码或保存的私钥；agent 解锁/确认由本机 SSH agent 处理。

### 文件管理

```sh
edgessh ls HOST_ID /var/log
edgessh get HOST_ID /var/log/app.log ./app.log
edgessh get HOST_ID /var/log/app.log - | tail -n 100
edgessh get HOST_ID /srv/app ./app-backup --recursive
edgessh mkdir HOST_ID /tmp/my-agent-task
edgessh put HOST_ID ./config.json /tmp/my-agent-task/config.json
edgessh put HOST_ID ./site /var/www/site --recursive --force
edgessh mv HOST_ID /tmp/my-agent-task/config.json /tmp/my-agent-task/config.saved.json
edgessh chown HOST_ID /tmp/my-agent-task/config.json 1000 1000
edgessh rm HOST_ID /tmp/my-agent-task/config.saved.json
tar czf - ./project | edgessh exec HOST_ID --stdin -- 'tar xzf - -C /tmp/my-agent-task'
edgessh get HOST_ID /tmp/my-agent-task/config.json - | jq .
```

`get/put` 默认只传输单个文件；除 `get ... -` 直接输出原始字节外，文件操作结果为 JSON。加 `--recursive`（`-r`）可递归传输目录树：`get <host> <remoteDir> <localDir> --recursive` 下载远端目录到本地目录，`put <host> <localDir> <remoteDir> --recursive` 上传本地目录到远端目录。递归模式先列出/扫描目录树再逐文件复用同一套单文件传输（`.part` 原子落位、权限位、mtime、`--force`、`--retries` 断点续传），符号链接与设备/FIFO/socket 等特殊文件跳过并计入 `skipped`（不跟随符号链接），空目录保留；单次最多 **5000 个文件**与 **5000 个目录**，超出或服务端目录列表被截断（单个远端目录服务端上限 2000 条目）时明确报错中止（不静默截断），单个文件仍受 2 GiB 上限约束并在传输前指明超限文件。目标已存在文件默认报错中止（与单文件一致），确认后加 `--force` 覆盖。条目名拒绝 `.`/`..`、`/`、`\`、绝对路径与控制字符，并用 `path.posix`/`path.resolve` 校验不会逃逸目标目录，防止恶意 SFTP 服务端路径穿越。进度（`transferred n/m <relative>`）与重试提示只写 stderr（`--json` 省略进度）；stdout 输出汇总 JSON `{"files","directories","skipped","bytes"}`，任一文件失败即中止并在汇总中附加 `"errors":[{"path","message"}]`（相对路径，不含凭据）且返回非零退出码。整个递归传输复用一条会话/通道，通道中断时按 `--retries` 仅重试当前文件、不重做已完成文件。`--recursive` 仅对 `get/put` 有效，与 `get ... -` 互斥。`get/put` 默认尽力保留源文件 mtime（上传发送 `sourceMtime` 由服务端 `SETSTAT` 设置远端时间，下载落位后用本地 `utimes` 设置源 mtime），可用 `--no-preserve-mtime` 关闭；mtime 设置失败不影响传输成功结果。`get HOST_ID <remote> -` 不写本地目标或 `.part` 临时文件，可按已输出偏移续传，最多 2 GiB；stdout 只包含文件内容，不接受 `--json`/`--force`/`--recursive`，重试提示和错误只写 stderr，下游管道提前关闭会中止且不重试（stdout 可能已有部分内容）。未加 `--recursive` 时目录与归档仍通过与 `tar`/`jq`、`exec --stdin` 等本地工具管道协作处理；递归模式不实现增量同步、`--delete`、硬链接或 ACL/xattr 镜像。`rmdir` 只删除空目录；`chown` 只接受数字 `uid`/`gid`（`gid` 可省略以沿用当前组，需要远端 root/`CAP_CHOWN` 与 `sftp` 令牌动作，成功写 `sftp.chown` 审计）；需要递归删除目录或修改权限时，请使用网页文件管理器或现有工具。`mv` 不覆盖已存在的目标。

上传与下载**默认拒绝覆盖**。确认目标内容已备份后，显式传 `--force` 才覆盖：

```sh
edgessh put HOST_ID ./config.json /tmp/my-agent-task/config.json --force
edgessh get HOST_ID /tmp/my-agent-task/config.json ./config.json --force
```

覆盖上传使用隐藏临时文件（`.cf-webssh-upload-*`）和 OpenSSH `posix-rename@openssh.com` v1 原子落位；服务器不支持时拒绝覆盖并保留原文件，不先删除目标。非覆盖上传同样先写隐藏临时文件，落位前确认目标仍不存在，再以 SFTP v3 RENAME 落位。下载完成并核对长度后才落到目标文件，失败清理本地 `.part` 文件。连接中断时同一 `get/put` 命令会自动重连续传，具体偏移与重试上限见下节。

文件权限与元数据语义：新建目标使用源文件普通权限位（`0777`，剥离特殊位）按接收端 umask 裁剪（`put` 用远端、`get` 用本机）；`--force` 覆盖已有普通文件时保留目标原权限位。默认尽力保留 mtime（`--no-preserve-mtime` 关闭；size/mtime 仍用于续传冲突检测）；不复制属主、ACL、xattr。`get` 只读普通文件（远端符号链接源会跟随到目标），`--force` 替换本地目标符号链接本身而不写入原链接目标（类似 `rsync`，与 `scp`/`cp` 默认不同）；`put` 拒绝把远端符号链接、目录或特殊文件作为覆盖目标，本地目录或特殊文件在传输前明确拒绝。需要批量时间或做目录同步时，组合 `tar`/`touch` 或远端已有工具，不要预期 `get/put` 静默跳过非普通文件。

### 与现有工具协作

EdgeSSH 不重做 `ssh` / `scp` / `rsync` 等通用工具，只提供它们需要的连接、字节流、退出码和边界；目录、归档、权限与时间戳交给现有工具。Git 通过上节的 `git-ssh` 适配器复用 Git 自己的智能协议实现，不需要 EdgeSSH 另写 Git 客户端：

```sh
# 远端已有命令照常执行（多级目录、权限、归档脚本）
edgessh exec HOST_ID -- 'mkdir -p /tmp/task/a/b && chmod 700 /tmp/task/a/b'
# 本地 tar 打包 -> stdin 上传 -> 远端 tar 解包；EdgeSSH 不解析目录或元数据
tar czf - -C ./project . | edgessh exec HOST_ID --stdin -- 'tar xzf - -C /tmp/task'
# 远端 tar 打包经 stdout 下载，保留原始字节；处理二进制不要加 --json
edgessh exec HOST_ID -- 'tar czf - -C /tmp/task .' > task.tgz
# 单文件可接本地工具管道
edgessh get HOST_ID /var/log/app.log - | gzip > app.log.gz
```

与常见工具相比，EdgeSSH 的**有意差异**：

| 对比项 | EdgeSSH 行为 |
| --- | --- |
| `ssh HOST cmd` | CLI `exec` 不申请 PTY、默认 stdin 立即 EOF（类似 `ssh -n`）；需要输入时显式用 `--stdin`/`--stdin-file`；一次执行一个命令字符串并保留远端 0..255 退出码。交互式 Shell 或多步状态请用 `edgessh connect` 或网页终端。 |
| `scp` 文件传输 | `get`/`put` 默认只传单个普通文件；CLI 0.28.0+ 可用 `--recursive`/`-r` 递归目录（最多 5000 文件/目录，跳过符号链接与特殊文件，逐文件复用续传/权限/mtime，不跟随符号链接，不复制属主/ACL/xattr/新文件特殊位）；默认拒绝覆盖，确认后才加 `--force`；权限按源普通位与接收端 umask 处理；仍不实现同步、`--delete` 或覆盖后删除旧目录语义，大目录/归档也可用 `tar` 等工具经 stdin/stdout 传输。 |
| `sftp` / `scp -S` 原生客户端 | CLI 0.27.0+ 的 `edgessh-sftp` 作为 OpenSSH `sftp -S` 与 9+ SFTP 模式 `scp -S` 程序，透传 SFTP 子系统原始字节（可配合客户端自身的递归/权限行为）；仅 SFTP 子系统，不支持 `scp -O` 旧协议、`-i` 或 `rsync`，单次硬时限 600 秒、无重试/续传，Worker 不解析路径且仍受远端 SSH 权限约束。 |
| `rsync` 同步 | 不实现增量同步、校验和、`--delete`、硬链接/符号链接或 ACL/xattr 镜像。网页递归上传/下载与 CLI `get/put --recursive` 都是一次性传输，不删除目标中多余文件；需要同步策略时在目标机器运行已有工具或自行组合脚本。 |
| `git` SSH 传输 | CLI 0.24.0+ 的 `git-ssh` 适配器通过 `GIT_SSH_COMMAND`/`core.sshCommand`（配 simple 变体）透传 `git-upload-pack`/`git-receive-pack` 原始二进制流；Git URL 的 host/user/port 被忽略，实际连接使用所选 EdgeSSH 主机；每次传输默认输入最多 64 MiB、stdout+stderr 输出合计最多 64 MiB、最长 600 秒，不重试/不续传，不支持 Git LFS SSH 鉴权与任意远端命令。 |
| `ssh -L` / `ssh -D` / `ssh -R` 转发 | CLI 0.26.0+ `forward` 只监听回环地址，支持 TCP `--local` 与 SOCKS5 无认证 CONNECT `--socks`；CLI 0.28.0+ 新增 `--remote` 反向隧道（远端 sshd 监听，流量桥回本机回环/内网目标，绑定地址默认 `127.0.0.1`、显式 `[0.0.0.0]` 需服务端 `GatewayPorts` 允许）。单条 forward SSH 会话复用最多 24 个通道（本地+反向合计），每方向 256 KiB 窗口、单帧 64 KiB，默认/最长 600 秒；不支持 UDP 与 SOCKS5 用户名密码；两端目标与绑定均受远端 SSH 服务器转发策略（`AllowTcpForwarding`/`PermitOpen`/`PermitListen`/`GatewayPorts`）控制。 |
| `mkdir -p` / `chmod` / `touch` | CLI 只保留单路径 `ls`/`mkdir`/`mv`/`rm`/`rmdir`/`chown` 的便捷 SFTP 控制（`chown` 仅数字 uid/gid）；目录树复制可用 CLI `get/put --recursive`（不删除目标多余文件）；递归删除、权限位、ZIP 解压与任意时间戳由远端现有命令或网页文件管理器处理。网页新建文件夹支持多级路径，并支持修改属主、解压远端 ZIP 与默认尽力保留 mtime。 |

### 大文件上传

CLI **0.17.0+** 和更新后的网页都支持单文件 **2 GiB** 上传；CLI **0.23.0+** 与服务端同步后单文件下载也提升到 **2 GiB**（目录 ZIP 下载服务端单独限 64 MiB）。服务端也需更新到配套版本。传输中断自动重试与续传需要配套服务端，先更新服务端，再升级 CLI：

```sh
npm install --global @karoy/edgessh
edgessh put HOST_ID ./backup.tar /tmp/backup.tar
edgessh put HOST_ID ./backup.tar /tmp/backup.tar --timeout 86400
```

网页端在文件管理中选择目标目录后上传即可，无需把文件整体载入内存。两端都按 64 KiB 分块，最多 8 块（512 KiB）在途；进度以远端确认写入的字节为准，全部确认后才提交。

`get/put` 默认时限为 **6 小时**，可用 `--timeout` 调到最多 **24 小时**，包含认证、建连、自动重试和续传时间；服务端对单次下载同样施加最长 24 小时硬限制，并在同一 SFTP 会话只允许一个下载/在线文本读取任务。`get/put` 遇到连接中断（WebSocket/SFTP 断开、SSH 会话重建）时自动重新建立会话并续传：上传按远端半文件已落盘大小继续，下载按本地已接收字节偏移继续并校验远端文件大小与 mtime；默认最多重试 **3** 次（`--retries 0..10`，退避 0.5/1/2/4 秒），重试次数与总时限都有上限。认证失败、服务端明确拒绝（权限、目标已存在、大小/mtime 冲突、超过限制）不会重试。网页上传与浏览器原生下载不保证跨重连续传（浏览器下载断线或超时后需重新发起）；CLI 进程退出或本地进度丢失后需要重新发起；取消或强制退出要先检查远端状态，可能残留 `.cf-webssh-upload-*` 临时文件。下载上限同为 **2 GiB**；网页目录 ZIP 下载合计上限仍单独为 **64 MiB**，更大的文件或目录请使用服务器已有工具或分批传输。

2 GiB 是应用的单文件限制，不绕过远端磁盘、权限及 SSH 策略；传输期间如果服务器发起会话内 rekey，连接会自动完成重新密钥交换并继续传输。

## 多步骤任务示例

以下是给 Agent 的任务约定示例，不会自动执行，也不代表 CLI 自带发布事务或回滚引擎：

```text
在已授权主机的 /tmp 下创建本次唯一测试目录，不改现有服务。
1. 先只读检查可用工具、空间与权限。
2. 上传脚本、配置和样例文件，逐个校验 SHA-256。
3. 用 exec 在该目录运行检查脚本，验证 stdout、stderr 和退出码。
4. 备份配置，上传新配置，再验证；若校验失败，显式恢复备份并复验。
5. 将本次产物归档，通过 get 下载，在本地验证归档内容与哈希。
6. 删除本次独立目录与临时文件，确认路径已不存在，汇报结果。
中途出现超时或网络错误时先检查远端实际状态，不自动重放写操作；只有 `get/put` 的文件传输层会在同一命令内自动续传。
```

建议使用 `set -eu`、`&&` 和明确的工作目录组织 POSIX Shell 任务。不要把不可信内容直接拼入命令；复杂数据先上传文件，再由远端脚本按结构化格式读取。PowerShell 与 POSIX Shell 的本地变量/引号规则不同，复杂脚本优先用文件传输。

## 指纹、凭据与本地状态

CLI 按“显式 `--fingerprint` → 本地已保存指纹 → 网页保存指纹”选择预期值。首次未知指纹会报错并给出实际值，应通过可信渠道核对后再执行：

```sh
edgessh exec HOST_ID --fingerprint 'SHA256:替换为已核实的指纹' --json -- 'uname -a'
```

`--accept-new` 仅用于用户明确选择首次信任，不接受已知指纹变化，Agent 不应自行开启。主机指纹变化需重新核实，不能以“让命令成功”为由跳过验证。

支持网页保存的密码、OpenSSH / PEM / PKCS#8 私钥、可选 OpenSSH 用户证书与密钥链引用；主机或跳板机保存的主机 CA 公钥也会自动用于验证 OpenSSH 主机证书（通过 CA 验证的首次连接无需 `--accept-new`，且不会自动写入本地固定指纹）。主机凭据仍经 Worker 解密并用于 SSH 认证，不落 CLI 配置；这不是端到端加密，安全边界见[架构与安全边界](../reference/security)。

配置默认在 `$XDG_CONFIG_HOME/edgessh/config.json`，未设置时为 `~/.config/edgessh/config.json`，保存站点、按 origin 隔离的 CLI 令牌、主机/跳板机指纹（主机与每一跳跳板机分别固化）以及按 origin 缓存认证模式的 `authCache` 映射（仅 `provider` 与 `checkedAt` 时间戳，24 小时 TTL，不含任何令牌）；可用 `EDGESSH_CONFIG` 指定独立配置。Access token 不保存在该主配置中：cloudflared 维护自己的共享缓存，CLI 另在 0600 的同目录 `<配置文件>.access-token-cache.json` 中按 origin 短时缓存 `cloudflared access token` 结果（默认最长 5 分钟且不超过 JWT `exp` 提前 30 秒，可用 `EDGESSH_ACCESS_TOKEN_TTL_SECONDS` 设 0..3600 调整，`0` 表示禁用），命中时不再启动 `cloudflared`，令牌不输出、不写日志；GitHub 模式存放的是不透明 CLI 令牌而非旧版签名 JWT。DNS 解析缓存单独保存在同目录的 `<配置文件>.dns-cache.json`（权限 0600，按 origin 保存 IPv4/IPv6 地址与解析时间，10 分钟 TTL，不含凭据；可用 `EDGESSH_DNS_CACHE=0` 禁用），`logout` 会一并删除。

认证缓存与强制刷新：普通命令首次探测 `/api/health` 后缓存 `authProvider` 24 小时，后续命令直接复用，省去每次 `/api/health` 请求与 `cloudflared access token` 进程开销；旧版无 `authCache` 的配置可直接兼容读取。`login` 会刷新该 origin 的认证模式并清除旧 Access token 缓存，`logout` 会清除主配置（含 `authCache`）和本地 Access token 缓存文件；显式 `--url` 以及 `EDGESSH_TOKEN` / `EDGESSH_ACCESS_TOKEN` 环境变量覆盖不会信任旧的 provider 缓存（同时存在两个环境变量或使用 `--url` 时先探测 `/api/health`）。当实际请求返回 401/403/3xx（包括被重定向到 HTML 登录页）或 Access 认证失败时，CLI 清除该 origin 的缓存并回退探测 `/api/health` 一次；若 provider 或令牌发生变化，则按新认证重试当前 HTTP 请求一次，否则按原错误报错，不会静默重新登录或重放远端命令。需要强制刷新时执行 `edgessh logout` 后重新 `edgessh login --url <站点>`，或删除配置中的对应 `authCache` 项 / 本地 Access token 缓存文件。

`edgessh logout` 仅清理 CLI 的站点、令牌、指纹、认证模式缓存、本地 Access token 缓存和 DNS 缓存文件，**不撤销服务端令牌，也不删除 cloudflared 共享缓存或撤销已签发 Access 令牌**。GitHub 模式需要立即撤销单个令牌时，在网页「安全与审计 → CLI 令牌」撤销；撤销全部 CLI 令牌可在网页退出登录（提升 `authRevision`）。撤销、令牌过期或退出登录后，新请求与新连接立即被拒绝，已建立的活动会话会在约 30–60 秒内由服务端周期检查关闭。Access 模式使用 Cloudflare Access 会话撤销。

## 限制与资源

| 项目 | 行为 |
| --- | --- |
| 认证 | GitHub OAuth（回环浏览器登录 / `--token` / `EDGESSH_TOKEN`；CLI 0.25.0+ 使用命名、可限定主机与操作、独立有效期、可在网页撤销的不透明令牌，默认令牌 30 天有效、全部主机与操作（含 `credentials`），单账号最多 50 个有效令牌；`connect`/`exec`/`sftp` 可连接对应模式，新版 CLI 经 `POST /api/connect` 由服务端解析凭据、无需 `credentials` 作用域，显式凭据读取/备份导出仍需 `credentials` 或 `manage`；`processes`/`logs` 需同时具备 `connect` 与 `manage`）或 Cloudflare Access；`--agent` / `--agent-socket` / `--agent-key` 使用本机 SSH agent 公钥认证（ProxyJump 目标主机可用、跳板机 hop 仍用已保存凭据；网页端不支持） |
| 时限 | exec 默认 60 秒，交互/其他默认 600 秒，最多 600 秒；get/put 与 folder-exports download 默认 21600 秒（含重试与续传），最多 86400 秒 |
| 命令长度 | 可包含换行，UTF-8 最多 4096 字节且不含 NUL；较长脚本可先上传再执行 |
| 命令环境 | `--env KEY=VALUE` 可重复，最多 32 项、单值 4096 字节、合计 8192 字节；是否生效取决于 sshd `AcceptEnv` 等策略 |
| 命令输入 | 默认 stdin 立即 EOF；`--stdin` / `--stdin-file` 默认 16 MiB，`--max-stdin` 最高 64 MiB；64 KiB 分块，最多 512 KiB 在途；超限或读取失败报错 |
| 命令输出 | 默认 1 MiB；`--max-output` 最高 64 MiB（服务端硬上限同为 64 MiB）；原始二进制帧按 512 KiB 流控确认；超限报错而非成功截断 |
| 批量 Runbook（`runbook`） | 最多 20 台主机；并发 1..5（默认 4）；单命令超时默认 30 秒、最高 300 秒；总超时默认 120 秒、最高 600 秒；每主机输出默认 64 KiB、最高 256 KiB（超限截断并标记）；runbook ≤32 KiB / 100 步骤 / 深度 6 / 32 参数 / 64 变量；`--file` 本地预检 ≤64 KiB 且不在本地解析（服务端仍按 32 KiB 文本上限校验）；危险命令需 step-up 或 `--confirm-dangerous`；批量审计聚合写入并上链 |
| 定时批量任务（`scheduled`） | CLI 0.28.0+；`list`/`show`/`toggle`/`run` 复用 `/api/scheduled/jobs`，服务端统一要求 `manage` 令牌（只读令牌 403 → `auth` 3）；`toggle` 需显式 `--enable`/`--disable`；`run` 同步执行并返回摘要，非 `ok` 状态退出码 4；创建/编辑/删除仅网页；审计来源 `cli:<令牌名>` |
| 批量执行历史（`history`） | CLI 0.28.0+；只读 `GET /api/batch/history`（`--limit` 1..50，默认 20）与 `GET /api/batch/history/<id>`；需 `read` 令牌，范围令牌越权任务 403 → `auth` 3、未知/过期 404 → `remote` 4；每主机输出为截断摘要（单流 ≤32 KiB，`truncated` 标记）；保留期默认 30 天 |
| 会话录制导出（`record export`） | `GET /api/recording/<id>/export`；需 `read` 令牌并按主机范围过滤，跨账号/不存在/过期 404 → `remote` 4、越权 403 → `auth` 3；启用 MFA 时要求 step-up（`EDGESSH_STEP_UP_CODE`）；`-o/--output` 必填（`-` 写 stdout，与 `--json` 互斥），文件摘要为 `{ ok, file, bytes, filename, contentType }`；导出 asciicast v2（`version:2`、80×24、`[time,"o",data]`），写 `recording.export` 审计 |
| 只读查询（`snippets`/`keychain`/`recordings`/`health`/`forward-rules`） | 仅发 `GET`，不建 SSH/DO、不写数据、不提供导出或写操作；`snippets list/show` 读 `GET /api/snippets[/<id>]`（服务端要求 `read`），人类可读 `show` 对正文按 16 KiB 截断；`keychain list/show` 仅元数据、`show` 按列表过滤（服务端无单条路由），`keychain diagnostics` 需 `manage` 且 MFA 时 step-up，公钥/证书人类可读按 4/8 KiB 截断，**永不输出私钥/口令**；`recordings list`（`--limit` 1..50，默认 20）/`show` 需 `read` 按主机范围过滤，`show` 只给事件摘要；`health <host>` 读 `GET /api/host-health/<hostId>?range=24h\|7d\|30d\|90d`（默认 7d，需 `read` 与主机范围）；`forward-rules list` 读 `GET /api/forward-rules`（需 `read`，无凭据）；默认人类可读，`--json` 完整字段 |
| 观测与导出只读查询（`alert-channels`/`folder-exports`/`processes`/`logs`） | `alert-channels list/show/routes` 读 `GET /api/alert-channels[/<id>]` 与 `/api/alert-routes`（`read`），仅输出掩码 URL/hasToken 等白名单字段，永不输出明文 URL/令牌/模板/扩展字段；`folder-exports list [--host]`（按主机名解析为 hostId）/`show` 读 `GET /api/folder-exports[/<id>]`（`read`）；`folder-exports download <id> <local> [--force]` 读 `GET /api/folder-exports/<id>/download`（`sftp`，MFA 需 step-up），流式写 `.part` 后原子落位、`-` 写 stdout，本地覆盖/写入错误 `transfer` 5；`processes`/`logs` 使用 `POST /api/connect` 的 `connect` 模式（`connect` 动作）+ `/api/processes` 附件（`manage` 动作），只发 `process_start`/`process_logs`/`process_logs_stop`，绝不 `process_kill`；`logs` 行数 1..2000（默认 200）、路径限 `/var/log/`、`--json` 为 NDJSON start/chunk/end，错误码 `invalid_request`/`path_not_allowed`→`usage` 2、其余→`remote` 4；`hosts` 输出含 `tags`/`locationHostId`/`updatedAt` 且始终剥离凭据 |
| Git 传输（`git-ssh`） | 只透传单行 `git-upload-pack`/`git-receive-pack`（≤4096 字节）；默认输入 64 MiB、stdout+stderr 输出合计 64 MiB（可调低）、时限 600 秒；无 PTY、无重试、无续传；`--host` 或 Git 主机名（去 `user@`）选择 EdgeSSH 主机，URL 的 host/user/port 被忽略 |
| 原生 SFTP 适配（`edgessh-sftp`） | CLI 0.27.0+；OpenSSH `sftp -S` / 9+ SFTP 模式 `scp -S`；仅 `-s` + `sftp` 子系统，拒绝 `-i`、`scp -O` 与 exec；复用现有 `sftp` 会话与 `/api/sftp` 附件，原始字节 64 KiB 分块、256 KiB 信用/确认窗口；硬时限 600 秒，无重试/续传/后台任务/审计；`EDGESSH_HOST` 优先否则取目标主机名去 `user@` |
| 本地转发与反向隧道（`forward`） | 一条 forward 模式 SSH 会话；仅回环监听（`127.0.0.1`/`::1`/`localhost`），TCP `--local`、SOCKS5 CONNECT-only `--socks` 与反向隧道 `--remote`（CLI 0.28.0+）均可重复；`--remote` 目标仅限回环/内网（localhost、127/8、::1、10/8、172.16/12、192.168/16、fc00::/7），远端绑定地址默认 `127.0.0.1`；最多 24 并发通道（本地+反向合计），每方向 256 KiB 流控、单帧 64 KiB；默认/最长 600 秒；无 UDP、无 `--json`/`--force`/`--env`；SSH 断开或 Ctrl+C 清理全部本地连接与反向绑定；`forward save/list/run/check/remove` 支持本地命名配置（`forwards` 映射，无凭据），`check` 查主机解析、本地端口占用并校验 `--remote` 配置、不建 SSH 会话 |
| 文件大小 | 单文件上传与下载均最多 2 GiB；64 KiB 分块，上传最多 512 KiB 在途；支持断点续传与自动重试（`--retries`，默认 3、最多 10）；`get ... -` 直接流式写 stdout，不落本地临时文件；`get/put --recursive` 单次最多 5000 个文件与 5000 个目录，超出报错不截断；`get/put` 默认尽力保留源 mtime（`--no-preserve-mtime` 关闭）；网页端远端 ZIP 解压另限压缩包/总量/单条目各 64 MiB、2000 条目、64 层、100:1 压缩比 |
| 文件元数据 | `get/put` 默认只处理普通文件；`--recursive` 跳过符号链接与特殊文件并计数；新目标按源普通权限位经接收端 umask 裁剪，覆盖已有普通文件保留目标权限；`get --recursive` 新建本地子目录按远端目录权限位与 umask 创建；默认尽力保留 mtime（`--no-preserve-mtime` 关闭），不保留属主/ACL/xattr/新文件特殊位；未加 `--recursive` 时符号链接、目录和特殊文件按上文规则拒绝或跟随 |
| 连接 | 每个操作建立独立 SSH，SFTP 复用该连接，成功/失败后释放；`forward` 单会话复用最多 24 个并发本地连接，退出/超时/断线释放；`edgessh-sftp` 每次 OpenSSH 调用复用一条 sftp 模式会话与附件，退出/超时/断线释放 |
| 本地连接池（daemon） | CLI 0.28.0+ 默认启用（`EDGESSH_NO_DAEMON=1` / `--no-daemon` 关闭；测试环境默认关闭）；daemon 空闲 5 分钟退出（`EDGESSH_DAEMON_IDLE_MS` 可调）、启动超时约 1 秒回退直连；单实例，按用户/配置隔离；IPC 仅本机（Unix 0700 目录 + 0600 socket / Windows 命名管道）+ 0600 token；WS 中继仅 `127.0.0.1`；IPC 请求体上限 16 MiB、WS 消息上限 4 MiB；不落盘凭据，不跨命令复用 SSH 会话 |
| 后台任务 | 断开 SSH 不保证终止 `nohup`、systemd 等脱离会话的进程 |
| 使用成本 | CLI 不调用模型 API；SSH 握手、加密、流量及 DO 仍消耗 Cloudflare 资源 |

## 常见问题

### 提示 cloudflared 不存在

仅在 `AUTH_PROVIDER=cloudflare` 时需要：安装[官方客户端](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)，确认它在 Agent 进程的 PATH 中。新装后可能需要重新打开终端或 Agent。GitHub OAuth 站点无需 cloudflared。

### 网页能登录，但 CLI 认证失败

确认使用同一正式 origin 与配套 CLI 版本（命名/受限令牌需要 CLI 0.25.0+，`forward` 需要 CLI 0.26.0+，`edgessh-sftp` 需要 CLI 0.27.0+），再手动执行 `edgessh login --url ...`。GitHub OAuth 模式由 `/api/health` 的 JSON `authProvider` 自动识别；网络失败、超时或 5xx 会直接报 `remote` 错误并说明 health 检查失败，不会静默回退到 cloudflared。令牌过期、被撤销、退出登录或权限/主机范围不足时，重新登录或在网页「安全与审计 → CLI 令牌」创建新令牌，再通过 `--token` 或 `EDGESSH_TOKEN` 传入（已建立的活动会话在令牌失效后约 30–60 秒内被服务端终止，重新登录后重连即可）；`GET /api/cli-token` 已不再签发令牌。若怀疑本地认证模式或 Access token 缓存过期，执行 `edgessh logout` 后重新登录，或删除配置中的 `authCache` 项 / 本地 Access token 缓存文件；代理或 Access 网关问题请核对 `failed to find Access application`，不要为修复 CLI 而放开 Bypass。

### 使用代理时 HTTP 成功、WebSocket 失败

使用 Node.js 24.5+，显式启用 Node 环境代理支持，HTTP 和 WebSocket 会共同使用全局 Agent。启用该代理模式后 CLI 会自动跳过 IP 优先/直连解析，交由代理解析（`NO_PROXY` 命中的主机仍按直连处理，可继续使用 IP 优先）；如需彻底关闭缓存与 IP 优先，设置 `EDGESSH_DNS_CACHE=0`。代理必须可信，按需配置 `NO_PROXY`。

::: code-group
```sh [POSIX Shell]
export HTTPS_PROXY=http://127.0.0.1:7897
export HTTP_PROXY=http://127.0.0.1:7897
export NODE_USE_ENV_PROXY=1
```

```powershell [PowerShell]
$env:HTTPS_PROXY = 'http://127.0.0.1:7897'
$env:HTTP_PROXY = 'http://127.0.0.1:7897'
$env:NODE_USE_ENV_PROXY = '1'
```
:::

### 超时或输出超限

用 `tail/head` 缩小输出，或在限制内提高 `--timeout/--max-output`。操作失败后核对文件、进程和命令的实际状态；连接被关闭不代表远端副作用已回滚。

## 开发者生产验收

最新应用源码提供显式运行的复杂场景测试，不在普通单测中连接真实主机：

```sh
npm run test:cli:production -- --origin https://ssh.example.com --host HOST_ID
```

需先完成该执行环境的 Access 登录与指纹核实。目标应有 `python3`、`tar`、`sha256sum` 及可写 `/tmp`；本地需 `tar`。可重复指定 `--host` 测试多台主机，用 `--cli /path/to/bin.mjs` 指向已安装 npm 包的入口。

测试会在每台主机创建唯一 `/tmp/edgessh-agent-scenario-UUID` 目录，验证多文件发布、二进制往返、特殊路径、配置更新与回滚、并发命令、归档还原及失败处理，最后清理并确认目录不存在。它不会修改现有服务或主机记录，但会消耗 SSH/Cloudflare 资源。只在已获授权的主机执行；如输出 `CLEANUP REQUIRED`，按提示的精确路径核查，不能将测试视为已完成清理。
