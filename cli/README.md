# EdgeSSH CLI

让 Codex 等本地 Agent 复用 EdgeSSH 的主机、凭据和 SSH/SFTP 通道，支持直连公网、Cloudflare Mesh 以及「公网跳板机 → 内网主机」多跳 ProxyJump（最多 4 跳），需要 Node.js 22.12+；仅 Cloudflare Access 登录模式另需官方 [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)。

## 安装与登录

当前发布版本为 **0.28.0**，服务端与 CLI 应成对升级；本版新增 `chown <host> <path> <uid> [gid]` 属主/属组修改、`get/put` 默认尽力保留源 mtime（`--no-preserve-mtime` 关闭）以及 `get/put --recursive`/`-r` 递归目录传输（单次最多 5000 个文件与 5000 个目录，跳过符号链接与特殊文件，逐文件复用续传/重试/权限/mtime），`chown` 仅接受数字 ID 且需要 `sftp` 令牌动作与远端 root/`CAP_CHOWN`。主要版本边界：**0.28.0+** 提供 `runbook --file`（直接运行本地 YAML/JSON Runbook 文件，无需先在网页保存）、`scheduled list|show|toggle|run`（管理定时批量任务）与 `history list|show`（查询批量执行历史），让纯 CLI 会话也能完成「本地 Runbook → 定时任务 → 批量历史」全流程；**0.27.0+** 提供 `edgessh-sftp`，供 OpenSSH `sftp -S edgessh-sftp` 与 9+ SFTP 模式 `scp -S` 复用现有 `sftp` 会话和 `/api/sftp` 附件，透传原始 SFTP 子系统（仅 `-s` + `sftp` 子系统，拒绝 `-i`/`scp -O`/exec，600 秒硬时限，256 KiB 流控窗口，不重试/不续传）；**0.26.0+** 提供 `forward` 本地回环 TCP/SOCKS5 转发（单条 forward 模式 SSH 会话复用 `direct-tcpip`，最多 24 个并发通道，默认及最长 600 秒，SOCKS5 仅无认证 CONNECT，不支持 UDP 或远程 `-R`）；**0.25.0+** 改用命名、可限定主机与操作、独立 1–365 天有效期、可在网页撤销的不透明 CLI 令牌（配套服务端迁移 `0009_cli_tokens.sql`），旧版签名 JWT 不再接受，需重新登录或创建令牌；**0.24.0+** 提供 `git-ssh` 适配器，经有界流式 `exec` 为 Git 提供 `GIT_SSH_COMMAND`/`core.sshCommand` 智能传输（推荐 `GIT_SSH_VARIANT=simple` 或 `git config ssh.variant simple`）；**0.23.0+** 单文件下载上限提升到 2 GiB（目录 ZIP 下载服务端仍单独限 64 MiB，单次下载服务端硬时限 24 小时，同一 SFTP 会话同一时间只允许一个下载/在线文本读取任务）；**0.22.0** 的 `exec` 改为带 stdout/stderr 标签的原始二进制帧并加入客户端确认流控，同时支持可配置输入/输出硬上限、`--env` 与多行命令，与旧服务端协议不兼容，请一起部署。此前能力：自 0.18.0 起提供 `exec` 标准输入、大文件上传、传输续传、SFTP 控制消息、CLI SSH Agent 认证与本地加密 `export`/`import` 备份恢复；`get ... -` 标准输出自 0.19.0 起提供；单文件权限对齐与远端符号链接覆盖保护自 0.20.0 起提供（旧服务端不回传权限时，`get` 新建本地文件保持 0600，`put` 新文件沿用服务端默认 umask）；退出码分类与 `{"error":"...","kind":"..."}` 结构化错误输出自 0.21.0 起提供。

```sh
npm install --global @karoy/edgessh
edgessh login --url https://ssh.example.com
edgessh hosts
```

安装后提供 `edgessh` 与用于 OpenSSH `-S` 的 `edgessh-sftp` 两个命令。不全局安装时，用 `npx --yes @karoy/edgessh <命令>` 替代 `edgessh <命令>`。源码开发仍可在仓库根目录执行 `npm --prefix cli ci` 后用 `node cli/bin.mjs`，或执行 `npm install --global ./cli` 从本地安装。

Cloudflare Access 模式下，`login` 调用 `cloudflared access login`，自动打开系统浏览器。用户完成原来的 Access 登录后，cloudflared 安全接收并缓存应用令牌。后续命令优先复用按 origin 缓存的 Access token（默认最长 5 分钟且不超过 JWT `exp` 提前 30 秒，可保存在独立 0600 缓存文件中，也可用 `EDGESSH_ACCESS_TOKEN_TTL_SECONDS` 调整或设为 `0` 禁用），命中时不再启动 `cloudflared access token`；未命中或已过期时再通过 `cloudflared access token` 获取，同时携带同源 `Origin`、Access header/cookie 访问现有接口。令牌不会输出到 CLI 的标准输出，也不会写入 CLI 主配置。

这是 Access 的官方用户登录流程：[Cloudflare 文档](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/)。不需要 Service Token、额外回调服务或 Access Bypass。Access 应用应覆盖 EdgeSSH 整个域名，保护 `/api/*` 和 WebSocket。

GitHub OAuth 模式（`AUTH_PROVIDER=github`）由 CLI 自动识别 `/api/health` 的 `authProvider`：`edgessh login` 在本机回环端口启动一次性回调，打印并在支持的系统上打开 `${origin}/cli-auth?redirect=...&state=...&challenge=...`；管理员在已登录的浏览器完成授权后，回环回调只收到 60 秒有效的一次性授权码，CLI 用本地 PKCE verifier 调用 `POST /api/cli-token` 兑换不透明 CLI 令牌（`edgessh_cli_` 前缀、32 字节随机数；默认名称「CLI 登录」、30 天有效、全部主机与操作；可用 `--name <label>` 命名）。服务端仅保存令牌的 SHA-256 摘要，完整令牌只在创建时返回一次并保存在 CLI 配置（0600），不会打印到标准输出。也可在网页「安全与审计 → CLI 令牌」创建命名、按主机与操作（读取、终端/转发、命令执行、文件传输、读取主机凭据、管理）限制、独立设置 1–365 天有效期的令牌；`manage` 仅允许配合全部主机，每个账号最多 50 个有效令牌。读取已保存的主机/跳板机凭据（CLI 连接、`--agent` 的跳板机链与本地加密备份导出所需）要求令牌包含 `credentials` 或 `manage` 操作；新令牌需在网页显式勾选 `credentials`，浏览器登录创建的默认令牌自动包含全部操作。迁移 `0028_cli_token_credentials.sql` 会为已存在且含 `connect`/`exec`/`sftp` 之一的旧令牌自动回填 `credentials`，保持升级前行为不变。非交互环境可把新令牌交给 `edgessh login --url <site> --token <TOKEN>` 或直接设置 `EDGESSH_TOKEN`。`/cli-auth` 只接受 `127.0.0.1` / `localhost` 的 `/callback` 重定向、随机 `state` 与 S256 `challenge`，不开放任意跳转，也不在回调 URL 中返回长效令牌；Cloudflare Access 模式不使用 CLI 令牌。

令牌在每次 Worker 请求入口只做一次 D1 验证，不在 WebSocket 每帧查询，验证成功时最后使用时间最多每 60 秒条件更新一次；网页创建/撤销令牌写入审计（仅令牌 ID，不含明文或摘要），不新增后台任务；撤销立即生效，网页退出登录提升 `authRevision` 同时作废该账号全部 CLI 令牌。令牌到期、被撤销或权限/主机范围不足时命令直接报错，用户重新执行 `edgessh login` 或更新令牌。Agent 调用普通命令不会自动弹浏览器、重试登录或重复执行远端命令；`get/put` 的网络中断续传只在同一条文件传输命令内进行。

认证模式缓存与自动恢复：普通命令首次识别 `/api/health` 的 `authProvider` 后，会在 CLI 配置的 `authCache` 中按 origin 缓存 `github`/`cloudflare` 与探测时间（24 小时 TTL，不含任何令牌），后续命令直接复用缓存而不再请求 `/api/health`；`login`/`logout` 会刷新或清除该缓存，显式 `--url` 与环境变量令牌覆盖不会信任旧缓存。实际请求返回 401/403/3xx（含被重定向到 HTML 登录页）或 Access 认证失败时，CLI 清除该 origin 的认证缓存并回退 `/api/health` 探测一次；若解析出的 provider 或令牌发生变化，会用新认证重试当前 HTTP 请求一次（不重复执行远端命令），否则按原错误报错。强制刷新认证模式可执行 `edgessh logout` 后重新 `login`，或删除配置中的对应 `authCache` 项。

需要 HTTP(S) 环境代理时，使用 Node.js 24.5+，设置 `HTTPS_PROXY`（以及按需设置 `HTTP_PROXY`、`NO_PROXY`），再启用 `NODE_USE_ENV_PROXY=1`。也可从源码运行 `node --use-env-proxy cli/bin.mjs <命令>`；HTTP 和 WebSocket 均沿用 Node 全局代理，不会自行改变系统网络配置。只使用可信代理。

入口网络默认「解析一次、优先 IP、双栈竞速、失败回退」：对站点 origin 的主机名，CLI 每个进程解析一次并按 origin 缓存 IPv4/IPv6 列表，同时写入 0600 的 `<配置文件>.dns-cache.json` 短时持久化缓存（10 分钟 TTL；`EDGESSH_DNS_CACHE=0` 可关闭缓存与 IP 优先直连，恢复系统默认解析与全局 Agent）。解析失败时回退系统默认解析。连接时优先 IPv4、IPv6 作为后备，采用 250ms 错峰的 Happy Eyeballs 竞速：首选地址超时未连通或失败后立即/错峰尝试下一候选，取最先成功的连接；全部候选失败时再以原主机名通过系统解析回退一次，仍失败则报告原错误。HTTP JSON 请求与 WebSocket 共用这套逻辑（HTTP 改用内置 `http(s).request` + 自定义 `Agent`，WebSocket 传入同款 `Agent` 的 `lookup`/连接实现；不新增运行时依赖），直连候选 IP 时 TLS `servername` 仍为 origin 主机名、HTTP `Host` 头保持原主机，证书校验与错误分类不变。IP 字面量、`EDGESSH_DNS_CACHE=0`，或启用 Node 环境代理（`NODE_USE_ENV_PROXY=1` / `--use-env-proxy` 且对应代理变量生效、未被 `NO_PROXY` 排除）时不做直连 IP 优先，交由系统解析或代理解析。

## 本地常驻连接池（可选 daemon，S18）

CLI 默认在本机按需拉起一个每用户常驻 daemon（`cli/lib/daemon.mjs`），把到 Worker 边缘的传输层连接保留在 CLI 进程之外，跨进程复用：HTTP JSON 请求（`/api/connect`、`/api/hosts` 等）经本地 IPC 交给 daemon 用 keep-alive `https.Agent` 发出，复用按 origin 的 TCP/TLS 连接、进程内 TLS 会话票据缓存与 S13 的 DNS 缓存；`/api/ssh`、`/api/sftp` WebSocket 经 daemon 的本地回环中继完成到上游的 TLS/WS 升级并双向转发帧，保留文本/二进制帧、关闭码、ping/pong、背压与首帧大小限制。daemon 不可用、IPC 报错、启动超时或协议版本/配置指纹不匹配时自动回退到原有直连路径，输出、退出码与 `--timings` 阶段不退化。**不改变 Worker/DO 协议与 `/api/connect` 语义**；同一主机复用已建立的 WS+SSH 会话（跨命令的 SSH 会话复用）未实现，列为后续项。

- 开关：`EDGESSH_NO_DAEMON=1` 或 `--no-daemon` 完全走既有直连路径；测试环境（`NODE_TEST_CONTEXT`）默认关闭，可用 `EDGESSH_DAEMON=1` 显式启用。`EDGESSH_DAEMON_DIR` 指定隔离的运行时目录（测试/多实例），`EDGESSH_DAEMON_IDLE_MS` 调整空闲退出时间（默认 5 分钟）。
- 平台：Unix 使用 `$XDG_RUNTIME_DIR/edgessh-daemon`（未设置时为配置目录下的 `daemon/`）中的域套接字（目录 0700、socket 0600）；Windows 使用 `\\.\pipe\edgessh-<hash>` 命名管道（同一运行时目录写入 0600 token/端口文件）。WS 中继仅监听 `127.0.0.1` 随机端口并同样要求 token。Node.js 要求不变（>=22.12，仅用内置 `net`/`http`/`https`/`tls`/`child_process`/`fs`）。
- 生命周期：首次请求按需 detached 拉起（启动超时约 1 秒即回退直连，daemon 可在后台继续启动供下次复用）；单实例（IPC 端点占用检测）；空闲超时退出并清理 socket/token/端口文件；CLI 版本或影响传输的环境配置变化时自动重启旧 daemon。Unix 上异常崩溃残留的 socket 在下次启动时清理。
- 安全：daemon 不落盘明文凭据/令牌；上游认证头仅随请求在内存中保留，不写日志。IPC 每个连接以 0600 随机 token 文件鉴权（缺失/错误 token 返回 401 或拒绝升级），同机其他用户因目录/套接字/token 文件权限（Unix）或用户目录 ACL + 用户名派生命名管道（Windows）无法使用。详见 `docs/reference/threat-model.md` 的本地 daemon 条目。

## 常用命令

主机参数可以是完整 ID 或唯一的主机名；重名时必须使用 ID。

```sh
edgessh hosts
edgessh export ./hosts-backup.json
EDGESSH_BACKUP_PASSPHRASE='…' edgessh import ./hosts-backup.json --dry-run
edgessh exec "日本服务器" --json -- 'uname -a; df -h'
edgessh exec "日本服务器" --json-stream -- 'tail -n +1 /var/log/app.log'
edgessh exec "日本服务器" --agent -- 'uname -a'
edgessh exec "日本服务器" -- 'systemctl status nginx'
edgessh exec "日本服务器" --env LANG=C.UTF-8 -- 'printenv LANG'
printf 'hello\n' | edgessh exec "日本服务器" --stdin -- 'cat > /tmp/input.txt'
edgessh exec "日本服务器" --stdin-file ./input.bin -- 'sha256sum'
edgessh runbook --command 'systemctl is-active {{params.service}}' --hosts "日本服务器,新加坡服务器" --param service=nginx
edgessh runbook deploy-check --hosts "日本服务器,新加坡服务器" --param release=2026.12
edgessh runbook --file ./runbook.yaml --hosts "日本服务器,新加坡服务器" --param service=nginx
edgessh scheduled list
edgessh scheduled show JOB_ID
edgessh scheduled toggle JOB_ID --disable
edgessh scheduled run JOB_ID
edgessh history list --limit 10
edgessh history show JOB_ID
edgessh record export RECORDING_ID -o session.cast
edgessh snippets list
edgessh snippets show <id|name> --json
edgessh keychain list
edgessh keychain show KEY_ID
edgessh keychain diagnostics
edgessh recordings list --limit 10
edgessh recordings show RECORDING_ID --json
edgessh health HOST_ID --range 24h
edgessh forward-rules list --json
edgessh alert-channels list --json
edgessh alert-channels routes
edgessh folder-exports list --host HOST_ID
edgessh folder-exports show EXPORT_ID
edgessh folder-exports download EXPORT_ID ./export.zip
edgessh processes HOST_ID --watch
edgessh logs HOST_ID 1234 --lines 200 --follow
edgessh connect "日本服务器"
edgessh ls "日本服务器" /var/log
edgessh get "日本服务器" /var/log/nginx/error.log ./error.log
edgessh get "日本服务器" /var/log/nginx/error.log - | tail -n 100
edgessh get "日本服务器" /srv/app ./app-backup --recursive
edgessh put "日本服务器" ./config.json /opt/app/config.json --force
edgessh put "日本服务器" ./site /var/www/site --recursive --force
edgessh mkdir "日本服务器" /opt/app/new-directory
edgessh mv "日本服务器" /tmp/old.txt /tmp/new.txt
edgessh rm "日本服务器" /tmp/new.txt
edgessh rmdir "日本服务器" /opt/app/new-directory
GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' git clone git@github.com:org/repo.git
edgessh forward "日本服务器" --local 8080:127.0.0.1:80 --socks 1080
edgessh forward save web "日本服务器" --local 8080:127.0.0.1:80 --socks 1080
edgessh forward list
edgessh forward check web
edgessh forward run web
edgessh forward remove web
sftp -S edgessh-sftp 主机名
EDGESSH_HOST=HOST_ID scp -S edgessh-sftp ./file.txt user@host:/tmp/file.txt
edgessh completions bash > ~/.local/share/bash-completion/completions/edgessh
```

`exec` 的命令是一个完整参数；在 Shell 中用引号包裹，用 `--` 隔开 CLI 选项。命令可包含换行（不含 NUL，最多 4096 UTF-8 字节），按 SSH 服务器默认 Shell 解释，不在本地执行。`exec` 不申请 PTY，默认 stdin 立即 EOF（类似 `ssh -n`）；需要管道输入时显式使用 `--stdin` 读取本机标准输入，或用 `--stdin-file <file>` 读取本地文件。输入按 64 KiB 分块以原始二进制帧透传，默认上限 16 MiB，可用 `--max-stdin` 调高（最高 64 MiB）；服务端确认写入 SSH 后最多 512 KiB 在途，本地 EOF 后发送远端 EOF，远端命令先退出时停止读取本地输入。`--env KEY=VALUE` 可重复指定 SSH `env` 请求（最多 32 项、单值 4096 字节、合计 8192 字节），是否传入远端进程由 sshd 的 `AcceptEnv` 等策略决定；不要在命令行里放置长期秘密。`--json` 的 stdout/stderr 仍是 UTF-8 文本字段，二进制输出请不用 `--json` 并重定向 CLI 标准输出。适合一次性 Agent 调用；需要多条依赖当前目录或变量的命令时放在同一次调用内，长任务仍应交给远端 `tmux`/`systemd`。`connect` 提供前台交互终端，`Ctrl+]` 退出，`Ctrl+C` 发送给远端。它只在交互式终端中可用。服务器要求 keyboard-interactive / MFA 交互验证时，`connect` 会在终端中逐轮提示输入（不回显的字段不会写入终端输出）；`exec` / SFTP 等非交互操作会明确失败并提示改用 `connect` 或网页终端。

`--json` 的执行结果示例：

```json
{"stdout":"Linux\n","stderr":"","exitCode":0,"signal":null}
```

`exec --json-stream` 在保持 `--json` 行为不变的前提下，按 NDJSON 逐行输出流式事件（每行一个 JSON 对象，stdout 只写事件）：

```sh
edgessh exec HOST_ID --json-stream -- 'long-running-command'
```

```json
{"type":"start","host":"prod","hostId":"…","command":"long-running-command"}
{"type":"stdout","encoding":"base64","data":"aGVsbG8K"}
{"type":"stderr","encoding":"base64","data":"d2Fybgo="}
{"type":"exit","exitCode":0,"signal":null,"bytes":{"stdout":6,"stderr":4}}
```

- `start` 在已建立 SSH 会话、即将执行命令时输出一次，包含解析后的主机名/ID 和完整命令字符串。`stdout`/`stderr` 事件按到达顺序逐帧输出，负载是原始字节的 base64（二进制安全），事件之间不合并、不重排；每条事件写入后若 stdout 返回背压会先等待 `drain`，再继续消费下一帧并按 512 KiB 窗口发送 `exec_output_ack`，因此下游处理慢时不会无限堆积内存。`exit` 是正常结束时的最后一条事件，携带进程退出码（缺失退出码或远端信号为 `255`）、信号与累计字节数。
- CLI 自身失败（连接/认证失败、输出超限、`usage` 等）时，stdout 最后一行是 `{"type":"error","error":"...","kind":"usage|auth|remote|transfer"}`，进程退出码沿用 `errors.mjs` 的分类（2/3/4/5）；此时不再向 stderr 另写错误行。`--json-stream` 与 `--json` 互斥，且只能用于 `exec`（不支持 `git-ssh`/`get`/`put` 等）。`--stdin`/`--stdin-file`/`--env`/`--max-output`/`--max-stdin` 可照常组合使用。

CLI 进程退出码与错误输出约定：

- `exec` 进程退出码跟随远端命令（0..255）；SSH 未提供退出码、收到远端信号或超出该范围时进程返回 255（JSON 中保留远端数值以供诊断）。远端命令非零退出仍是命令结果：不写 `edgessh:` 错误行，`--json` 时 stdout 仍输出完整结果对象。`connect` 正常结束返回 0。
- CLI 自身失败按类别返回固定退出码，错误只写 stderr：
  - `2`（`usage`）：命令/参数/互斥选项或本地前置条件错误，包括本地配置/备份文件、`--stdin-file` 读取失败、stdin 超过 `--max-stdin` 或默认 16 MiB 等。
  - `3`（`auth`）：登录或令牌失效/过期、主机指纹未知或变化、SSH 认证失败、非交互命令遇到 MFA/keyboard-interactive、SSH Agent 选择或签名失败。
  - `4`（`remote`）：EdgeSSH HTTP/WebSocket 服务异常、远端 SSH 会话/命令执行超时或输出上限、`ls`/`mkdir`/`mv`/`rm`/`rmdir` 等远端操作失败。
  - `5`（`transfer`）：`get`/`put` 的文件检查、覆盖冲突、权限应用、SFTP 传输错误或续传重试耗尽；传输命令中的服务端 API 错误仍为 `4`，认证错误仍为 `3`。
  - `exec` 的远端退出码范围是 0..255，可能与 CLI 类别码 2/3/4/5 重合；可用 stderr 是否出现 `edgessh: [kind]` / `--json` 时 stderr 是否有错误对象，以及 `--json` 时 stdout 是否输出完整结果对象来区分（本地失败时 stdout 为空，远端非零退出仍有结果对象）。
- `--json` 时 CLI 自身错误在 stderr 输出单行 `{"error":"...","kind":"usage|auth|remote|transfer"}`；不带 `--json` 时为 `edgessh: [kind] ...`。`get ... -` 的 stdout 只写文件字节，CLI 错误仍只写 stderr。
- stdout 只承载命令结果或远程命令输出；进度、登录浏览器 URL、传输重试提示和错误只写 stderr（`--json` 时省略传输重试提示；`--json-stream` 时以 stdout 末行 `error` 事件代替）。`exec` 不用 `--json` 时远端 stdout/stderr 分别透传；`exec --json` 仅在远端命令结束并取得退出状态后一次性写结果对象，本地失败时不写结果对象；`exec --json-stream` 逐行输出开始/数据/结束事件，数据事件在到达时即时输出，本地失败时前序事件可能已输出，并以末行 `error` 事件与退出码判断。
- 除 `login` 的浏览器流程与交互式 `connect` 外，非交互命令不会等待终端输入；SSH 认证提示会直接以 `auth` 错误失败并提示改用 `connect` 或网页终端。SIGINT/SIGTERM 返回 130/143，并关闭本地连接。主机列表、文件列表和文件操作成功结果始终是 JSON。
- 排查连接延迟可用 `--timings` 或环境变量 `EDGESSH_TIMING=1`（默认关闭）：仅在 stderr 追加一行 `edgessh timing: auth discover=…ms, hosts=…ms, credentials=…ms, session ticket=…ms, WS open=…ms, SSH ready=…ms, total=…ms`，stdout 的 JSON/NDJSON 结果不变；服务端 `/api/*` 响应附带 `Server-Timing`，DO `ready` 帧附带 `timings` 数值字段，详见 [Agent CLI 文档](../docs/usage/agent-cli.md)。

## 批量多主机执行与 Runbook（runbook）

```sh
edgessh runbook <name|id> --hosts h1,h2 --param KEY=VALUE [--json]
edgessh runbook --command '<command>' --hosts h1,h2 [--concurrency 4] [--task-timeout 30] [--timeout 120]
edgessh runbook --file ./runbook.yaml --hosts h1,h2 [--param KEY=VALUE] [--confirm-dangerous]
```

- `--hosts` 必填（逗号分隔、可重复，最多 20 台，ID 或唯一名称）；`--param` 可重复；`--command` 与已保存 runbook 互斥。
- `--file <path>`（CLI **0.28.0+**）读取本地 YAML/JSON Runbook 文件，把文件内容作为内联 runbook 文本随 `POST /api/batch/exec` 的 `runbook` 字段提交，无需先在网页保存；与已保存 runbook 名称/ID 和 `--command` 三者互斥。CLI 只做本地预检（路径有效、必须是普通文件、UTF-8 文本 ≤ 64 KiB），**不在本地解析**：YAML/JSON 语法、步骤/参数/变量上限等结构校验由服务端 `parseRunbook` 完成，其 `runbook 格式无效：…` 消息原样透传（`[remote]` 退出码 4），不引入任何新依赖。文件读取失败、路径不是普通文件或超过 64 KiB 时在联网前以 `usage`（退出码 2）拒绝。
- 步骤、并行、变量、占位符、`when` 条件跳过与危险命令门禁和已保存 Runbook 完全一致（同一服务端解析与执行路径），默认拒绝与 `--confirm-dangerous` 放行、审计写入都不变；历史记录里的来源标记为内联 Runbook（`source: "runbook"`，名称取文件内 `name` 或「(内联 Runbook)」）。
- 并发 `--concurrency` 1..5（默认 4），单命令超时 `--task-timeout` 1..300 秒（默认 30），整批超时 `--timeout` 1..600 秒（默认 120），每主机输出上限 `--max-output` 默认 64 KiB、最高 256 KiB（超限截断并标记 `truncated`）。
- stdout 始终输出 JSON 结果（`jobId`、`results[]`、`summary`、`timedOut`、`durationMs`）；任一主机失败或总超时时退出码 `4`，stderr 写 `edgessh: [remote] ...`。
- 危险命令（`rm -rf`、`dd`、`shutdown`/`reboot`、`mkfs`、文件重定向等）默认拒绝：启用 TOTP 时通过 `EDGESSH_STEP_UP_CODE` 自动完成 step-up 并重试；未启用 TOTP 时必须加 `--confirm-dangerous`。拒绝与确认都会写 `dangerous_command` 审计。
- Runbook 为 YAML/JSON（`params`、`vars`、`steps`；步骤支持 `command`、顺序 `steps`、并行 `parallel`、`when` 条件跳过与 `continueOnError`），占位符 `{{params.x}}`、`{{vars.x}}`、`{{host.name}}` 等；完整格式、条件字段与边界见 [Agent CLI 文档](../docs/usage/agent-cli.md#批量多主机执行与参数化-runbookrunbook)。

## 定时批量任务（scheduled）

CLI **0.28.0+** 提供 `scheduled` 子命令，复用网页「定时任务」同一组 `/api/scheduled/jobs` 接口与同一套 CLI 令牌，因此审计来源与网页操作一致（`cli:<令牌名>`）：

```sh
edgessh scheduled list [--json]
edgessh scheduled show <jobId> [--json]
edgessh scheduled toggle <jobId> --enable|--disable [--json]
edgessh scheduled run <jobId> [--json]
```

- `list` 输出 `{ jobs, total, limit, offset, hasMore, nextOffset }`（每项含 `id`/`name`/`commandName`/`schedule`/`scheduleLabel`/`enabled`/`hostCount`/`dangerousConfirmed`/`lastRunAt`/`lastJobId`/`lastStatus`/`lastError`/`nextRunAt` 与执行参数）；`show` 输出单任务详情（含解密后的 `command`/`runbookId`、`params` 与 `hostIds`，不含任何凭据）。stdout 始终是 JSON。
- `toggle` 必须显式给出目标状态：`--enable` 或 `--disable`（二者互斥，也不可省略），CLI 不做「先读后翻转」，避免竞态与误操作；请求体与网页一致为 `{ enabled: true|false }`。
- `run` 立即手动执行一次（服务端同步跑完整批量执行后返回摘要 `{ status, runJobId?, total?, ok?, failed?, skipped?, durationMs?, error? }`）。`status` 为 `ok` 时退出码 0；`failed`/`refused`/`skipped`/`missing` 都表示本次运行没有按计划完成，stdout 仍输出完整摘要，stderr 写 `edgessh: [remote] Scheduled run finished with status <status>`（`--json` 时为 `{"error":...,"kind":"remote"}`）并以 4 退出。`--timeout`（默认 600 秒）约束本次等待。
- 任务 ID 必须是 UUID（大小写均可，CLI 统一转小写）；`list` 不接受额外参数。参数/组合错误在联网前以 `usage`（2）拒绝。
- 权限：服务端对 `/api/scheduled/jobs*` 统一要求 `manage` 令牌（`list`/`show` 也是）；只读令牌调用 `toggle`/`run`（以及 `list`/`show`）会收到服务端 403，CLI 归为 `auth` 并以退出码 3 结束。CLI 不在本地判定令牌范围。

## 批量执行历史（history）

CLI **0.28.0+** 提供只读的 `history` 子命令，读取现有 `GET /api/batch/history` 与 `GET /api/batch/history/<id>`（需 `read` 令牌；范围令牌只能看到全部主机都在范围内的任务）：

```sh
edgessh history list [--limit N] [--json]
edgessh history show <jobId> [--json]
```

- `list` 输出 `{ jobs, total, limit, offset, hasMore, nextOffset, retentionDays }`，每项为任务摘要（`jobId`/`source`/`commandName`/`hostCount`/`okCount`/`failedCount`/`skippedCount`/`timedOut`/`durationMs`/`createdAt`/`expiresAt`）；`--limit` 为 1..50 的整数（默认 20），超出范围在联网前以 `usage`（2）拒绝。
- `show` 输出与接口字段完全一致的 `{ job, hosts }`：每主机含 `hostId`/`name`/`ok`/`exitCode`/`durationMs`/`error`/`stdout`/`stderr`/`truncated`/`skipped`/`timedOut`，其中 `stdout`/`stderr` 是服务端按保留策略截断后的摘要（单流 ≤ 32 KiB，截断时 `truncated: true`），完整输出只在执行当次响应中返回。
- 退出码遵循统一分类：参数错误 2、令牌权限不足或越权任务（403）3、任务不存在/已过期（404）等服务端错误 4。

## 会话录制导出（record export）

`edgessh record export <id> -o <file.cast>` 通过 `GET /api/recording/<id>/export` 下载服务端已脱敏录制的 asciicast v2 文件（需 CLI `read` 令牌，按令牌主机范围过滤；启用 MFA 时与导出私钥/下载备份一致需要 step-up，可用 `EDGESSH_STEP_UP_CODE` 自动完成并重试一次）：

```sh
edgessh record export RECORDING_ID -o session.cast
edgessh record export RECORDING_ID --output - > session.cast
```

- `-o, --output <file>` 必填：写入本地文件（POSIX 上权限 0600）并在 stdout 输出 JSON 摘要 `{ ok, file, bytes, filename, contentType }`；`-o -` 将原始 `.cast` 写到 stdout，此时不允许 `--json`。
- 录制 ID 仅允许 `[A-Za-z0-9_-]{1,64}`；非法 ID、缺少 `-o`、额外参数以及 `--force`/`--agent` 等组合在联网前以 `usage`（退出码 2）拒绝。
- 权限与服务端一致：越权主机范围或令牌缺少 `read`（403）归 `auth`（退出码 3），录制不存在/已过期（404）等服务端错误归 `remote`（退出码 4）；`--json` 按统一 `{"error","kind"}` 写 stderr。
- 导出文件符合 asciicast v2：header 行为 `{"version":2,"width":80,"height":24,"timestamp":...,"title":...}`，事件行为 `[time, "o", data]`（时间相对会话开始、单位秒；终端/stdout/stderr 均映射为 `o`，录制不含输入所以没有 `i`）。响应带 `Cache-Control: no-store` 与安全文件名 `edgessh-recording-<id>.cast`。

## 只读查询命令（snippets / keychain / recordings / health / forward-rules）

以下命令只发起 `GET` 请求，复用现有 CLI 认证缓存、step-up、daemon 与 `--timings` 路径，不建立 SSH/SFTP 会话，也不提供任何创建/修改/删除或导出操作。默认输出人类可读文本（长内容按固定上限截断并标明），`--json` 输出完整字段；stdout 始终是命令结果，错误与 `--timings` 只写 stderr。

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

- `snippets list|show`：读取 `GET /api/snippets` 与 `GET /api/snippets/<id>`（服务端只读查询需 `read` 令牌，写操作仍需 `manage`）；`show` 接受 UUID 或唯一名称（名称按列表匹配，重名以 `usage` 2 拒绝）。人类可读 `show` 对 `command`/`runbook` 各按 16 KiB 字节上限截断并提示原始字节数，`--json` 返回完整字段。
- `keychain list|show|diagnostics`：`list`/`show` 只输出密钥元数据（名称、公钥类型/摘要、指纹、证书信息、更新时间），**永不输出私钥或口令**；服务端没有单条密钥详情路由，`show` 按 `GET /api/keychain` 列表过滤实现，未命中以 `remote` 4 报错。服务端 `/api/keychain` 要求 `manage` 令牌；`diagnostics` 复用 `GET /api/keychain/diagnostics`（同样要求 `manage`，且启用 MFA 时需要 step-up，可用 `EDGESSH_STEP_UP_CODE` 自动完成一次重试），只输出健康状态与问题摘要。人类可读输出对公钥/证书分别按 4 KiB/8 KiB 截断。
- `recordings list|show`：读取 `GET /api/recordings` 与 `GET /api/recording/<id>`（需 `read` 令牌，服务端按令牌主机范围过滤）。`--limit` 为 1..50 的整数（默认 20），列表输出 `{ recordings, total, limit, hasMore }`；`show` 只输出录制元数据与事件计数/时长摘要，不返回事件正文。**不提供导出**：导出需要 step-up 与审计，继续使用 `edgessh record export` 或网页入口。
- `health <host>`：读取 `GET /api/host-health/<hostId>?range=24h|7d|30d|90d`（需 `read` 令牌，账号隔离并按令牌主机范围过滤）；`<host>` 支持主机 ID 或唯一名称（名称先经 `GET /api/hosts` 解析），`--range` 默认 `7d`。人类可读输出在线率、延迟分位（avg/p50/p95）与离线事件摘要；`--json` 返回完整历史（summary/daily/weekly/events）。
- `forward-rules list`：读取 `GET /api/forward-rules`（服务端要求 `manage` 令牌），只输出规则元数据（id/name/hostId/port/mode/updatedAt），**不输出任何凭据**；规则创建/修改/删除仍只在网页或既有接口完成。
- 错误与退出码沿用统一约定：参数错误 `usage` 2；登录/令牌失效或 403 权限不足 `auth` 3（`--json` 时 stderr 为 `{"error","kind"}`）；404/429/5xx 与网络错误 `remote` 4。`--force`、`--agent` 等不适用于只读查询的组合在联网前以 `usage` 2 拒绝。

## 观测、告警与文件夹导出只读命令（alert-channels / folder-exports / processes / logs）

以下命令复用现有服务端只读查询、告警渠道、异步文件夹导出与进程监控协议，不新增服务端路由、不写审计以外的数据，也不提供任何创建/修改/删除、重试、取消或 `process_kill` 操作；默认输出人类可读文本，`--json` 输出完整结构化字段（`logs --json` 为 NDJSON 事件流）。`hosts` 继续输出 JSON，并补充 `tags`（有标签时）、`locationHostId`（有位置参考主机时）与 `updatedAt`，仍严格白名单剥离任何密码/私钥/口令/令牌字段。

```sh
edgessh alert-channels list [--json]          # GET /api/alert-channels (read)
edgessh alert-channels show <id> [--json]     # GET /api/alert-channels/<id> (read)
edgessh alert-channels routes [--json]        # GET /api/alert-routes (read)
edgessh folder-exports list [--host <selector>] [--json]  # GET /api/folder-exports[?hostId=] (read)
edgessh folder-exports show <id> [--json]     # GET /api/folder-exports/<id> (read)
edgessh folder-exports download <id> <local> [--force]    # GET /api/folder-exports/<id>/download (sftp)
edgessh processes [snapshot] <host> [--json] [--watch]    # POST /api/connect + /api/processes
edgessh logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]
```

- `alert-channels list|show|routes`：只调用 `GET /api/alert-channels`、`GET /api/alert-channels/<id>` 与 `GET /api/alert-routes`（CLI 令牌需 `read` 动作；路由响应包含禁用渠道，便于与网页一致地查看事件映射）。只输出白名单字段 `id`/`name`/`type`/`enabled`/`events`/`maskedUrl`/`urlHost`/`hasToken`/`chatId`（如有）/`createdAt`/`updatedAt`/`lastTestAt`/`lastResult`（如有）；**绝不输出 URL 明文、令牌明文、模板或扩展字段**。`show` 的 `<id>` 必须是 UUID；创建/修改/删除/测试与路由写入仍需 `manage`+step-up，只在网页提供。
- `folder-exports list|show`：只调用 `GET /api/folder-exports[?hostId=]` 与 `GET /api/folder-exports/<id>`（需 `read`）。`--host <selector>` 支持主机 UUID 或唯一名称（名称先经 `GET /api/hosts` 解析后作为 `hostId` 查询参数；校验失败/重名按 usage）。输出任务 `id`/`hostId`/`path`/`filename`/`status`/`processedFiles`/`fileCount`/`processedBytes`/`sizeBytes`/`error`/`etag`/`createdAt`/`startedAt`/`finishedAt`/`expiresAt`/`updatedAt`；人类可读按固定上限截断路径与错误。创建、取消与重试仍只在网页或既有接口完成。
- `folder-exports download <id> <local> [--force]`：调用 `GET /api/folder-exports/<id>/download`（需 `sftp` 令牌动作，启用 MFA 时可用 `EDGESSH_STEP_UP_CODE` 自动完成 step-up 并重试一次）。下载经客户端流式传输直接写入本地 `${local}.<随机>.part` 临时文件，完成后核对 `Content-Length` 并原子落位（新文件 0600，`--force` 覆盖时保留原文件权限位），失败/中断/未就绪时清理临时文件且不破坏已有目标；不经过 daemon 整包缓冲（与 `record export`/`download` 一致），大文件不整块读入内存。`<local>` 为 `-` 时把 ZIP 原始字节写到 stdout（不接受 `--json` 或 `--force`），否则 stdout 输出 JSON 摘要 `{ ok, id, file, bytes, filename, contentType }`。服务端 401/403 归 `auth` 3；404/409（未就绪/失败/已取消）/410（过期）/429/5xx/网络中断/长度不完整归 `remote` 4；本地覆盖冲突或文件写入错误归 `transfer` 5。默认/最长时限与 `get/put` 相同（21600/86400 秒，`--timeout` 调整）。
- `processes [snapshot] <host> [--json] [--watch]`：复用 `POST /api/connect` 的 `mode=connect`（需 `connect` 动作）建立交互式模式 SSH 会话，接收服务端 `ready` 后下发的 `process_attach` URL 并打开第二条 `/api/processes` 附件 WebSocket（服务端 `/api/processes` 要求 `manage` 动作，因此令牌需同时具备 `connect` 与 `manage`）；协议仅发送 `process_start`（不使用 `process_kill` 等写操作），接收 `process_ready`/`process_snapshot`/`process_error`。默认读取第一帧快照后关闭；人类可读输出 CPU/负载、内存/交换、网络（如有）与进程表（PID/用户/CPU%/内存/命令，命令按 120 字节截断并标记 `…`，最多显示 500 行并提示剩余数量）。`--json` 原样输出服务端快照对象（含 `type:"process_snapshot"`、`metrics`、`processes`、`timestamp`）；`--watch` 持续显示服务端后续推送的快照（`--json` 时为每帧一行的 NDJSON），Ctrl+C 退出（SIGINT 130 / SIGTERM 143）。
- `logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]`：同样使用 `mode=connect` 会话与 `/api/processes` 附件（需 `connect` + `manage`），发送 `process_logs`（`requestId`、`pid`、`lines` 1..2000 默认 200、`follow`、`source` 默认 `auto`、可选 `path`），处理 `process_logs_start`/`process_logs_chunk`/`process_logs_end`/`process_logs_error`。`--path` 必须是 `/var/log/` 下的普通字符路径且不含 `.`/`..`/空段（本地先行校验为 `usage` 2）；`--source file` 必须提供 `--path`。人类可读把日志 chunk 原样写 stdout；`--json` 输出 NDJSON 事件：`{"type":"start",requestId,pid,source,target,follow}`、`{"type":"chunk",requestId,data,truncated?}`、`{"type":"end",requestId,reason}`（错误仍按统一约定写 stderr，已输出的 chunk 保留）。`--follow` 下 Ctrl+C/SIGTERM 会尽力发送 `process_logs_stop` 并干净退出（130/143）；服务端继续执行 200 行默认/2000 最大、总字节 1 MiB、速率 64 KiB/s、10 分钟时长与每会话 4 流上限，超限时以 `process_logs_end: limit` 结束。错误码映射：`invalid_request`/`path_not_allowed` → `usage` 2；`tool_missing`/`not_found`/`permission_denied`/`limit`/`timeout`/`internal` → `remote` 4；`process_error` 与连接错误归 `remote` 4；认证/升级失败归 `auth` 3，网络/WS 中断归 `remote` 4。
- 组合校验：`--lines`/`--follow`/`--source`/`--path` 仅适用于 `logs`，`--watch` 仅适用于 `processes`，`--host` 仅适用于 `git-ssh` 或 `folder-exports list`，`--force` 仅适用于 `folder-exports download`（其余新只读命令在联网前以 `usage` 2 拒绝）；`alert-channels`/`folder-exports` 不接受 `--agent`。`--timings` 对 `alert-channels`/`folder-exports list|show` 追加 `query` 阶段，对 `folder-exports download` 追加 `download` 阶段，对 `processes`/`logs` 沿用连接阶段计时，stdout 内容不变。daemon 可用于所有 JSON 请求与 SSH/process WebSocket 中继，下载仍直连 transport 以支持流式写盘。

## 加密备份与恢复（export/import）

```sh
export EDGESSH_BACKUP_PASSPHRASE='a-long-unique-passphrase'
edgessh export ./hosts-backup.json
edgessh import ./hosts-backup.json --dry-run
edgessh import ./hosts-backup.json
edgessh import ./hosts-backup.json --on-conflict skip
edgessh import ./hosts-backup.json --on-conflict overwrite
edgessh import ./hosts-backup.json --on-conflict rename
```

- `export <file>` 通过现有 API 读取当前工作区的全部主机（含凭据）、每跳跳板机凭据与全部密钥链私钥，在本地用口令派生密钥后加密写入备份文件；文件已存在时必须 `--force` 才覆盖。输入/输出文件上限 32 MiB、最多 200 台主机/100 个密钥链条目。备份文件 JSON envelope 含 `format:"edgessh-backup"`, `version:1`，KDF 固定 `scrypt(N=32768,r=8,p=1,salt)`，使用 `AES-256-GCM`（随机 12 字节 IV、AAD `edgessh-backup:v1`）认证加密，主文件在 POSIX 上以 0600 权限原子落位。
- 口令必须 12..1024 字节（不含 NUL），通过环境变量 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file <file>` 提供（文件只去掉末尾一个换行，优先于环境变量）；**不会发送到服务端或写入备份文件**。备份包含所有明文凭据/私钥（仅本地加密），请与口令分开保存、限制文件访问；弱口令可被离线暴力破解。
- `import <file>` 验证格式/KDF/密文认证、主机/跳板字段与 keychain 引用后，先通过现有 `/api/keychain` 重新创建密钥链（记录旧 ID → 新 ID），再通过 `/api/hosts` 创建/更新主机并重映射 `keychainId`（包括嵌套跳板机链）。`--on-conflict` 控制与目标工作区已有主机（按**主机名完全匹配**）冲突时的策略，仅改导入映射，不改变 scrypt + AES-256-GCM 备份格式：
  - `create`（默认，向后兼容）：总是新建密钥链条目与主机，不读取已有主机列表，也不覆盖已有主机（与旧版本行为一致）。
  - `skip`：同名主机不导入（不发起主机写入，也不为该主机创建主机）；仅被跳过主机引用、或未被任何待导入主机引用的密钥链条目同样跳过，其余密钥链与主机正常创建。
  - `overwrite`：对同名已有主机发送 `PUT /api/hosts/:id`，用备份中的完整主机配置（含凭据、跳板链、指纹等，keychainId 指向本次新建的密钥链条目）覆盖；主机 ID 保留，**不会删除旧密钥链条目**（可能留下不再被引用的密钥，需要时在网页清理）。启用 TOTP 二次验证时修改连接目标/凭据同样需要 `EDGESSH_STEP_UP_CODE`。
  - `rename`：同名主机以新名称创建，依次尝试 `<原名> (imported)`、`<原名> (imported 2)` …（总长不超过 80 字符），同时避开已有名称与本次导入已分配的名称；原主机不变。
- `--dry-run` 只做解密/结构/引用校验并输出数量，不写入任何主机或密钥，也不发任何 API 请求（因此不预演冲突策略结果）。
- 导入**不是事务**：先逐项创建所需密钥链，再逐项创建/更新主机并记录每项结果。单项 API/校验错误不会中止其余项目，最终汇总 `{ file, dryRun, hosts, keychain, onConflict, ok, failed, counts, results }`：`results` 逐项给出 `{ item: "keychain"|"host", name, action: "created"|"overwritten"|"renamed"|"skipped"|"failed", id?, originalName?, error?, errorKind? }`，`counts` 汇总主机各动作数量。存在失败项时 CLI 仍输出完整汇总（已成功的项目保留），stderr 打印 `[remote]`（含认证类失败时为 `[auth]`）提示，并以退出码 4（或 3）结束；失败原因如密钥链创建失败（引用它的主机随之失败）、额度已满、同名冲突下的服务端拒绝等。中途失败可能留下已创建的部分密钥或主机，需要人工核对。恢复时服务端仍会用 D1 的 `ENCRYPTION_KEY` 重新加密保存。
- `export`/`import` 不建立 SSH 会话、不消耗 Durable Object，只产生主机/凭据/密钥链 API 请求；输出始终是 JSON 汇总（export 为 `{ file, hosts, keychain, createdAt }`，import 为 `{ file, hosts, keychain, dryRun, onConflict, ok?, failed?, counts?, results? }`，dry-run 不含逐项结果）。`--agent`、SFTP 等主机选项不适用于备份命令；网页端首页「备份 / 恢复」提供同格式的本地加密导出、恢复与「仅校验」界面（网页端不提供冲突策略，始终新建）。

## 加密备份的安全边界

备份文件**不是**端到端 SSH 会话记录，而是管理员凭据的全量副本：一旦文件与口令同时泄露，攻击者可获得全部主机与密钥链私钥。只在受控目录生成/存放备份，使用强随机口令并单独保管，传输后及时清理临时副本；不要提交到代码仓库或粘贴进对话。导入前建议先 `--dry-run` 并在测试工作区验证。CLI 只通过现有受认证 API 读写，不把口令发送到 Worker，也不绕过服务端主机/密钥校验与 200 主机/100 密钥/密钥链使用限制。

## SSH Agent 认证（--agent）

```sh
edgessh exec HOST_ID --agent --json -- 'uname -a'
edgessh get HOST_ID --agent --agent-key 'SHA256:...' /var/log/app.log ./app.log
edgessh connect HOST_ID --agent --agent-socket /run/user/1000/ssh-agent.sock
```

- `--agent` 使用本机 SSH agent 完成 `publickey` 认证，私钥始终留在本机；默认读取 `$SSH_AUTH_SOCK`，Windows 回退到 `\\.\pipe\openssh-ssh-agent`，可用 `--agent-socket <path>` 指定。agent 只有一个受支持原始 key 时自动选择；多个时必须用 `--agent-key <SHA256指纹|comment|base64公钥>` 指定，否则报错并列出指纹（避免误用）。
- 支持 Ed25519、RSA（请求 `rsa-sha2-256`/`rsa-sha2-512`，拒绝旧 `ssh-rsa` SHA-1 签名）和 ECDSA P-256/P-384/P-521 原始 key；agent 中的证书 key 与其他类型被忽略。Worker 只收到公钥 blob 和签名结果；CLI 会校验待签数据必须是当前用户名、所选公钥、`ssh-connection` 与所选算法构成的 `publickey` 认证请求才调用 agent，避免成为任意签名 oracle。
- `--agent` 跳过读取目标主机保存的密码/私钥凭据（目标 `/api/hosts/:id/credentials` 不下发也不发送），不修改主机记录；可用于 `exec`、`connect`、文件等命令。ProxyJump 主机链仍按各跳配置读取并使用已保存的 jump 凭据，只有目标主机使用 `--agent`；跳板机 hop 本身暂不支持 agent，网页端不支持 agent。需要 MFA/keyboard-interactive 时用交互式 `connect --agent`；非交互命令会明确失败。读取目标主机凭据需要令牌含 `credentials`（或 `manage`）操作；使用 `--agent` 且无跳板机时可跳过目标凭据接口，但跳板机凭据与本地备份导出仍需 `credentials`。
- Agent 往返仅发生在认证阶段，每次签名请求 60 秒超时、签名数据/响应大小受限；认证完成后 Worker 清除公钥引用。Agent 自身解锁/确认由本机 SSH agent 管理。

## 文件传输

`get/put` 默认只传输单个文件，支持中断重连续传与 `--retries` 重试；加 `--recursive`（短选项 `-r`）可递归传输目录树（见下节「递归目录传输」）。权限修改、递归删除等仍请使用网页文件管理器或现有工具。`get <host> <remote> -` 把远端文件的原始字节直接写入本机标准输出，不创建本地目标/临时文件，可直接接到 `jq`、`grep`、`tar` 等本地工具；该模式 stdout 只承载文件内容，因此不接受 `--json`、`--force` 和 `--recursive`（会明确报错），也不输出 JSON 结果。下载上限为 2 GiB；连接中断时按已输出偏移续传，重试提示和错误只写 stderr；若下游管道提前关闭则中止且不重试，stdout 可能已有部分字节，需要重新获取。

与本地工具协作时，目录和流式内容不需要新增专用命令，直接组合 `exec --stdin` / `get ... -` 与现有工具即可：

```sh
tar czf - ./project | edgessh exec HOST_ID --stdin -- 'tar xzf - -C /srv && echo extracted'
edgessh exec HOST_ID -- 'tar czf - -C /srv project' | tar xzf - -C ./restore
jq . config.json | edgessh exec HOST_ID --stdin -- 'tee /tmp/config.json >/dev/null'
edgessh get HOST_ID /etc/app/config.json - | jq .
```

`get/put` 的文件元数据语义（单文件默认；递归目录逐文件复用同一套语义，与 scp/rsync 默认行为对齐，且不实现同步或删除）：

- 只复制普通文件。未加 `--recursive` 时，目录、设备、FIFO、socket 等非普通文件会明确报错，不会静默跳过、递归或改成空文件。加 `--recursive` 时，符号链接与特殊文件会被跳过并计入汇总（不跟随符号链接）。
- 新建目标文件使用源文件的普通权限位（`0777`，不携带 setuid/setgid/sticky）并按接收端 umask 裁剪：`put` 使用远端 SSH 账号/服务器的 umask，`get` 使用本机 umask。`--force` 覆盖已有普通文件时保留目标原有权限位（含目标已有的特殊位）。不复制属主、组、ACL 或 xattr。`get --recursive` 新建的本地子目录使用远端目录权限位（`0777` 位）按本机 umask 裁剪，根目录权限尽力从远端父目录列表读取（读不到时按 umask 默认创建）。
- 默认尽力保留源 mtime（`--no-preserve-mtime` 关闭）：上传发送 `sourceMtime` 由服务端 `SETSTAT` 设置远端时间，下载落位后用本地 `utimes` 设置源 mtime；设置失败不影响传输成功。远端 size/mtime 仍用于下载续传冲突检测。
- `get` 读取远端符号链接时跟随到目标普通文件；`get --force` 遇到本地目标符号链接会像 `rsync` 一样把链接本身替换为普通文件，不写入原链接指向的路径（`scp`/`cp` 默认会跟随目标链接，这是有意差异）；非 `--force` 仍按已存在拒绝。本地目标目录或非普通文件在下载前明确拒绝。
- `put` 的本地源为指向普通文件的符号链接时跟随内容；本地目录、设备等非普通文件在上传前明确拒绝。`put --force` 遇到远端目标是符号链接、目录或特殊文件时拒绝覆盖并保留原目标（不同于会替换链接的 `rsync`），非 `--force` 仍按目标已存在拒绝。远端源/目标权限检查失败、权限设置失败均明确报错，不静默降级。

### 递归目录传输（`get --recursive` / `put --recursive`）

```sh
edgessh get HOST_ID /srv/app ./app-backup --recursive [--force] [--preserve-mtime|--no-preserve-mtime] [--retries N]
edgessh put HOST_ID ./site /var/www/site --recursive [--force] [--preserve-mtime|--no-preserve-mtime] [--retries N]
```

- `--recursive`（`-r`）只对 `get`/`put` 有效，与 `get ... -`（stdout 下载）互斥；未加 `--recursive` 时遇到目录的报错信息保持不变。
- **下载**：先对远端目录发 `sftp_list` 确认是目录，再递归列出目录树；本地目录不存在时创建。本地目标文件已存在且未加 `--force` 时**报错中止**（不会静默跳过），`--force` 覆盖；单个文件仍复用 `downloadResumable` 的 `.part` 临时文件 + 原子落位、权限位、`--preserve-mtime`（默认保留，`--no-preserve-mtime` 关闭）与 `--retries` 断点续传语义。
- **上传**：本地目录用 `lstat` 递归扫描（不跟随符号链接）；远端目录用 `sftp_mkdirp` 自动逐级创建（旧服务端不支持 `mkdirp` 时退回逐级 `sftp_mkdir` 并忽略已存在错误）；每个文件复用 `uploadResumable` 的续传、权限位、mtime 与 `--force` 语义。无 `--force` 时远端已存在文件由服务端拒绝并中止。
- **跳过规则**：符号链接与设备/FIFO/socket 等特殊文件跳过并计入汇总 `skipped`，不跟随符号链接；空目录会保留/创建。
- **上限**：单次递归传输最多 **5000 个文件**与 **5000 个目录**，超出时明确报错中止（不静默截断）；单个文件仍受 2 GiB 上传/下载上限约束，超限会在传输前报错并指明相对路径；单个远端目录受服务端 `sftp_list` 列表上限（2000 条目）约束，列表被截断（`isTruncated`）时同样视为错误。
- **安全校验**：条目名必须是不含 `/`、`\`、NUL、控制字符且不是 `.`/`..` 的单段名称；远端条目与本地路径均用 `path.posix`/`path.resolve` 规范化并校验不会逃逸目标目录（拒绝 `..`、绝对路径与分隔符注入），本地已存在的目录组件必须是真实目录（拒绝符号链接/普通文件），防止恶意 SFTP 服务端路径穿越。
- **输出与退出码**：进度（`edgessh: transferred n/m <relative>`）与重试提示只写 stderr，`--json` 时省略进度；stdout 始终输出一个汇总 JSON：`{"files","directories","skipped","bytes"}`。任一文件失败即中止并返回非零退出码，stdout 仍输出汇总并附加 `"errors":[{"path","message"}]`（相对路径，不含凭据）。SFTP/目录列表错误沿用 `get/put` 现有分类（`[transfer]` 退出码 5），HTTP/认证错误仍为 `[remote]` 4 / `[auth]` 3，参数/上限错误为 `[usage]` 2。
- **连接与重试**：整个递归传输复用一条 `TransferSession`/SFTP 通道（daemon 启用时同样复用连接池）；通道中断时按 `--retries` 仅重试当前文件并续传，已完成的文件不重做；`--timeout` 仍作为整体生命周期，`--timings` 阶段沿用既有连接计时。
- **不做的事**：不实现增量同步、校验和、`--delete`、硬链接或 ACL/xattr 镜像；不复制目录属主/组；不修改远端已存在文件的权限语义。

## Git 智能传输（git-ssh）

CLI **0.24.0+** 的 `git-ssh` 子命令把 Git 的 `git-upload-pack` / `git-receive-pack` 请求经现有有界流式 `exec` 透传：stdin/stdout/stderr 保留原始二进制字节与远端退出码，不申请 PTY、不新增 Worker/DO 端点、不写入审计。它用于 `GIT_SSH_COMMAND` 或 `core.sshCommand`：

```sh
# 单次命令：Git 会追加远端主机名与 pack 命令；推荐显式指定 simple 变体
GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' \
  git clone git@github.com:org/repo.git

# 仅对某个本地仓库生效（也可用 --global 写入用户配置）
git config ssh.variant simple
git config core.sshCommand 'edgessh git-ssh --host HOST_ID'
git clone git@github.com:org/repo.git
```

- `--host <host>` 接受 EdgeSSH 已保存主机的 ID 或唯一名称；省略时取 Git 传入的远端主机名并去掉 `user@`（如 `git@github.com` 取 `github.com`）。**Git URL 中的 host/user/port 不用于拨号、认证或跳板机选择**；实际连接、凭据、指纹/主机 CA、ProxyJump/Mesh 与 `--agent` 全部沿用所选 EdgeSSH 主机。URL 中的仓库路径才是远端执行的 `git-upload-pack`/`git-receive-pack` 参数。
- 远端命令仅接受单行 `git-upload-pack` 或 `git-receive-pack`（UTF-8 ≤ 4096 字节，不含 NUL/换行），其余命令或选项（含 `git-lfs-authenticate`、`git-upload-archive`、自定义 `--receive-pack`/`--upload-pack`）在连接前以 `usage`（退出码 2）拒绝。Git 自动探测 SSH 变体时可能先以 `-G` 探测；会被本命令拒绝并回落到 simple，但推荐显式配置 `ssh.variant=simple` 以免探测。本命令不接受 `--json`、`--stdin`/`--stdin-file`、`--env`、`--retries` 或 `--force`。
- Git 通道固定使用双向流式 `exec` 与原始二进制帧：默认输入最多 **64 MiB**、stdout+stderr 输出合计最多 **64 MiB**（服务端硬上限同为 64 MiB），可用 `--max-stdin`/`--max-output` 调低；默认及最长时限均为 **600 秒**（`--timeout` 1..600）。超限、超时或连接中断会中止本次 Git 传输，**不自动重试、不续传**；大型仓库 pack 超过 64 MiB 时请改用服务器已有工具或分开传输。退出码跟随远端 pack 命令（无退出码/远端信号为 255），CLI 自身错误只写 stderr 并按 `usage` 2 / `auth` 3 / `remote` 4 分类。
- 只实现 Git 智能协议外壳；不实现 SSH 协议本体的本地 `ssh` 兼容选项（`-p`/`-l`/`-o`、原样转发 ssh 的 `GIT_PROTOCOL` 环境协商、ProxyCommand 或扩展命令），也不支持 Git LFS 的 SSH 鉴权通道；HTTPS LFS 等由 Git 自身处理。Git 子模块/多仓库需要各自传入相同适配器配置。

## 本地 TCP / SOCKS5 转发（forward）

CLI **0.26.0+** 的 `forward` 子命令在单条 `forward` 模式 SSH 会话上复用现有 `direct-tcpip` 通道，把本机回环端口转发到远端 SSH 服务器可访问的目标；服务端不新增独立 Worker、D1 表或后台任务，也不写审计。

```sh
# 本地 8080 -> 远端 127.0.0.1:80；同时开启仅本机使用的 SOCKS5
edgessh forward "日本服务器" --local 8080:127.0.0.1:80 --socks 1080
# 多条 --local / --socks、临时本地端口（0 由系统分配）与 IPv6 远程目标
edgessh forward HOST_ID --local 0:db.internal:5432 --local 8443:[::1]:443 --socks 0
```

- `--local LOCAL_PORT:REMOTE_HOST:REMOTE_PORT` 与 `--socks LOCAL_PORT` 至少提供一个，均可重复；本地端口 `0` 表示由系统分配，非 0 本地端口不能重复；远端主机拒绝空白/控制字符（IPv6 用方括号），远端端口 1..65535。`--bind` 仅允许 `127.0.0.1`（默认）、`::1` 或 `localhost`，不接受 `0.0.0.0` 等非回环地址。
- 监听器就绪后在 stderr 输出 `Forwarding ...` / `SOCKS5 ...` 行（含实际本地端口）；stdout 不输出内容。命令前台运行，Ctrl+C（SIGINT/SIGTERM）干净退出；`--timeout` 默认 600、范围 1..600 秒，到期自动关闭全部本地连接和 SSH 会话。`forward` 不支持 `--json`（直接转发与 `forward run` 会拒绝；`save`/`list`/`check`/`remove` 输出始终是 JSON）、`--force`、`--stdin`/`--stdin-file`、`--env` 或 `--retries`；主机选择、指纹/主机 CA、ProxyJump/Mesh、`--agent` 与认证规则和其他主机命令一致（非交互认证/MFA 失败会直接报错）。
- 所有本地连接复用同一条 forward 模式 SSH 会话，每个本地 TCP 连接映射为一个远端 `direct-tcpip` 通道；同时在途通道最多 24 个，超过时新连接立即关闭。每个方向使用 256 KiB 确认/信用窗口，单条二进制帧最多 64 KiB；本地关闭写方向时发送 SSH `CHANNEL_EOF`，远端关闭时半关闭并清理本地 socket。服务端仅在内存中转发，不落盘、不写审计、不创建后台任务或 Cron/DO alarm。
- SOCKS5 仅支持无认证 `CONNECT`（IPv4、域名与 IPv6 目标）；`BIND`/`UDP ASSOCIATE` 以 reply code `0x07` 拒绝，不支持的方法以 `0xFF` 拒绝，握手超时 10 秒；不转发 UDP。`forward` 也不实现远程端口转发（`-R`）、SOCKS5 用户名/密码认证或非回环监听。
- 目标主机和端口由远端 SSH 服务器解析/连接（Worker 不直接拨号这些目标），实际可达性、权限和日志由目标 SSH 服务器的 `AllowTcpForwarding` / `PermitOpen` 等策略决定；本机回环监听不会暴露到局域网。GitHub 模式的受限 CLI 令牌需要 `connect` 操作并允许所选主机。

### 转发配置持久化与健康检查（forward save/list/run/check/remove）

`forward` 可把常用转发映射保存为本地命名配置（写入 CLI 配置文件 `forwards` 字段，不保存任何凭据/令牌，也不写服务端），随后直接启动或检查：

```sh
edgessh forward save web HOST_ID --local 8080:127.0.0.1:80 --socks 1080
edgessh forward save db 日本服务器 --bind ::1 --local 15432:db.internal:5432
edgessh forward list
edgessh forward check web
edgessh forward run web
edgessh forward remove web
```

- 配置名 1..64 个字符，仅限字母、数字、`.`、`_`、`-`；`save <name> <host>` 中的 `<host>` 是主机 ID 或唯一名称（不是 `--host` 选项）；`--bind`/`--local`/`--socks` 规则与直接 `forward <host>` 相同并在保存时校验。保存的配置为 `{ host, bind, listeners, savedAt }`，`forward list` 按名称排序输出 `{ forwards: [...] }`。
- `save`/`list`/`remove` 完全离线，不需要已登录站点，也不访问网络；`remove` 删除不存在的配置以 `usage`（退出码 2）报错。子命令保留字优先于主机名：若主机 ID/名称恰好是 `save`/`list`/`run`/`check`/`remove`，请使用该主机的 ID（或改名）后再直接 `forward`。
- `forward run <name>` 读取配置后按保存的主机选择器解析主机，走与直接 `forward` 相同的 forward 模式 SSH 会话与全部限制（`--timeout` 等选项仍可用，但不接受 `--local`/`--socks`/`--bind` 覆盖）。**端口冲突**发生在建立 SSH 会话之后的监听阶段：任一本地端口被占用时以 `[usage]`（退出码 2）报错并释放已建立的会话与已监听端口，不会自动改用其他端口。**会话/令牌/主机失效**（token 过期或被撤销、主机被删除、凭据/指纹错误等）在监听前失败：认证类返回 `[auth]`（3），服务端/连接类返回 `[remote]`（4），不会留下任何本地监听。
- `forward check <name>` 是轻量健康检查：验证配置结构、调用现有 `/api/hosts` 确认保存的主机仍可唯一解析，并逐个尝试绑定非 0 本地端口（绑定后立即释放；端口 0 视为运行时分配直接通过），**不建立 SSH/WebSocket 会话、不消耗 Durable Object**。stdout 输出 JSON 报告 `{ ok, name, host, bind, listeners, checks: [{ name: "host", ok, detail|error }, { name: "port", ok, kind, localPort, address, error? }] }`；全部通过退出 0，任一检查失败时 stderr 输出 `[remote]` 提示并以 4 退出（认证/令牌错误仍直接按 `[auth]` 3 抛出，配置不存在为 2）。检查通过不代表远端 SSH 转发策略允许目标，实际连接仍需由远端 SSH 服务器决定。

## 原生 sftp / scp -S 适配器（edgessh-sftp）

CLI **0.27.0+** 提供第二个可执行文件 `edgessh-sftp`，作为 OpenSSH `sftp -S` 与 OpenSSH 9+ SFTP 模式 `scp -S` 的 SSH 程序替代。它复用现有 sftp 模式会话与 `/api/sftp` 附件 WebSocket：在已经打开的 SFTP 子系统通道上受控透传原始 SFTP 字节，不重新实现 SFTP 客户端，也不新增 Worker、D1 表、令牌操作或后台任务。

```sh
# 用 OpenSSH sftp，主机名按 EdgeSSH 已保存主机的 ID 或唯一名称匹配
sftp -S edgessh-sftp HOST_ID
sftp -S edgessh-sftp user@示例主机

# OpenSSH 9+ 的 scp 默认走 SFTP 协议，可作为 -S 程序使用
scp -S edgessh-sftp ./local.txt user@示例主机:/tmp/local.txt
scp -S edgessh-sftp user@示例主机:/tmp/remote.txt ./remote.txt

# OpenSSH 传入的目标主机不是 EdgeSSH 主机名时，用环境变量指定
EDGESSH_HOST=HOST_ID sftp -S edgessh-sftp user@example.com
EDGESSH_HOST=HOST_ID scp -S edgessh-sftp -r ./site user@example.com:/var/www/site
```

- `-S` 的值由 OpenSSH 作为可执行文件直接调用，不支持在 `-S` 后附加其他参数；可以把 `edgessh-sftp` 所在目录加入 `PATH`，或填写其完整路径（`sftp -S /path/to/edgessh-sftp ...`）。适配器自行解析 OpenSSH 传入的传输选项（`-o`、`-l`、`-p`、`-v`/`-q`/`-x`/`-4`/`-6`/`-C`/`-T`/`-n` 等）并强制要求 `-s` 与 `sftp` 子系统；`-i`、旧版 scp 协议（`scp -O`）、exec 或其他子系统与未知选项会在连接前以 `usage`（退出码 2）拒绝。
- 目标主机选择：优先使用环境变量 `EDGESSH_HOST`（必须匹配已保存主机的 ID 或唯一名称）；否则取 OpenSSH 目标中去掉 `user@` 的主机名，通过现有 `gitHostSelector` 规则选择 EdgeSSH 已保存主机。OpenSSH 目标里的用户名、端口与 `-o` 选项不参与拨号或认证；实际连接、凭据、指纹/主机 CA、ProxyJump/Mesh 全部沿用所选 EdgeSSH 主机。适配器不接受 `--host`、`--agent`、`--accept-new` 或 `--json` 参数。
- 每次运行建立一条现有 `sftp` 模式 SSH 会话和 `/api/sftp` 附件 WebSocket；原始字节只在已认证的 SSH 通道与 OpenSSH 客户端之间双向透传，Worker 不解析 SFTP 操作或路径，文件权限、用户与访问范围完全由远端 SSH 账号和 OpenSSH 客户端决定。沿用会话的分块与流控：客户端到服务端单帧 ≤64 KiB、256 KiB 信用窗口并在写入 SSH 通道后补充；服务端输出沿用 SSH 本地窗口，客户端按累计处理字节确认（阈值 256 KiB）；stderr 以 JSON/base64 帧返回，远端退出码/信号在关闭前回报。
- 单次运行硬时限 600 秒，超时、连接中断或 Ctrl+C 会关闭通道与会话；不自动重试、不续传、不做后台保活、不写审计、不在每帧查询 D1，也不打开 PTY 或 Shell。大于 600 秒才能完成的批量传输应改用 CLI `get/put`（支持续传与最长 6 小时，默认重试 3 次）或拆分任务；受限 CLI 令牌需要允许所选主机的 `sftp` 操作。
- 仅支持 SFTP 子系统，不实现 `ssh` 一般命令、旧式 scp 协议（`-O`）、SCP 服务端模式、`rsync` 传输或 OpenSSH `-i` 私钥/独立 `ssh_config` 解析；需要原生客户端时请使用已配置的 EdgeSSH 主机与凭据。

## 主机指纹和本地状态

CLI 优先使用显式 `--fingerprint`、本地保存的指纹、网页已保存的指纹。首次未知指纹会报错并显示实际指纹；核对后指定：

```sh
edgessh exec "日本服务器" --fingerprint 'SHA256:这里替换为核实后的指纹' -- 'uname -a'
```

也可以明确选择首次信任：

```sh
edgessh exec "日本服务器" --accept-new -- 'uname -a'
```

接受后会保存指纹；`--accept-new` 不接受已知主机的指纹变化。已知指纹变化需要先核实，再显式传入新指纹。支持网页保存的密码、OpenSSH / PEM / PKCS#8 私钥、可选 OpenSSH 用户证书和密钥链引用，沿用现有凭据解密和 SSH 认证逻辑；不会在主机列表中输出秘密，也不会把 SSH 凭据写入本地。

如果网页主机或跳板机配置了「主机 CA 公钥」，CLI 会自动携带该 CA 并优先验证服务器提供的 OpenSSH 主机证书。通过 CA 验证的首次连接无需 `--accept-new`，也不会自动写入本地 `knownHosts` 固定指纹；已存在的固定指纹仍必须与证书内嵌主机公钥的指纹一致，变化时照常拒绝。

**Mesh 与多跳 ProxyJump**：Mesh 主机（`100.96.0.0/12`）由 Worker 的 `env.MESH.connect()` 拨号，CLI 无需额外参数。ProxyJump 主机（`edgessh hosts` 的 `jump` 链，最多 4 跳）会调用 `/api/hosts/{id}/credentials` 与逐跳 `/api/hosts/{id}/jump-credentials?hop=N`（第一跳不带查询参数），在 connect 报文附带嵌套 `jump` 配置；每一跳与目标各自独立做 SSH 主机密钥/主机证书确认，第一跳指纹以 `${origin}|jump|${host}:${port}` 固化，后续跳以 `${origin}|jump2|${host}:${port}`、`jump3` 等固化，目标以 `${origin}|${host}:${port}` 固化。可用 `--jump-fingerprint` 显式固定第一跳指纹，后续跳使用已保存指纹、主机 CA 或 `--accept-new`：

```sh
edgessh hosts
edgessh exec "内网 NAS" --jump-fingerprint 'SHA256:跳板机指纹' --fingerprint 'SHA256:目标指纹' -- 'hostname'
```

CLI 配置默认位于 `$XDG_CONFIG_HOME/edgessh/config.json`，未设置时为 `~/.config/edgessh/config.json`，保存站点、按 origin 隔离的登录令牌、主机/跳板机指纹、`forward save` 保存的命名转发配置（`forwards` 映射，仅主机选择器/回环监听/远端目标，不含任何凭据）以及按 origin 缓存认证模式的 `authCache` 映射（仅 `provider` 与 `checkedAt` 时间戳，24 小时 TTL，不含凭据），文件权限为 0600（Unix）。Access token 缓存单独保存在同目录的 `<配置文件>.access-token-cache.json`（权限 0600，按 origin 绑定，默认最长 5 分钟或到 JWT `exp` 前 30 秒，可用 `EDGESSH_ACCESS_TOKEN_TTL_SECONDS` 设为 0..3600 调整，`0` 表示禁用）；DNS 结果缓存单独保存在同目录的 `<配置文件>.dns-cache.json`（权限 0600，按 origin 保存 IPv4/IPv6 地址与解析时间，10 分钟 TTL，可用 `EDGESSH_DNS_CACHE=0` 禁用）。`logout` 会一并删除这些缓存文件。`logout` 会清除整个本地配置（包括已保存的转发配置）；可用 `EDGESSH_CONFIG` 指定路径。

`edgessh logout` 清除 CLI 站点、令牌、指纹、认证模式缓存、本地 Access token 缓存文件和 DNS 缓存文件，**不撤销服务端令牌，也不删除 cloudflared 的共享令牌缓存或撤销 Access 令牌**。GitHub 模式下撤销单个令牌到网页「安全与审计 → CLI 令牌」，撤销立即生效；要作废全部 CLI 令牌可在网页退出登录（提升 `authRevision`）。

## Shell 补全（completions）

`edgessh completions <bash|zsh|fish>` 输出对应 shell 的补全脚本（纯静态脚本、零额外依赖、不读取配置也不访问网络），覆盖全部主命令、常用选项、`completions` 的 shell 参数、`forward`/`scheduled`/`history`/`record`/`snippets`/`keychain`/`recordings`/`forward-rules`/`alert-channels`/`folder-exports` 子命令以及 `--on-conflict`/`--range`/`--source` 取值。补全不会查询远端主机/路径（避免阻塞或泄露信息）。

```sh
# bash
eval "$(edgessh completions bash)"                # 当前会话临时启用
edgessh completions bash > ~/.local/share/bash-completion/completions/edgessh
# zsh（需启用 compinit）
eval "$(edgessh completions zsh)"
edgessh completions zsh > ~/.zfunc/_edgessh
# fish
edgessh completions fish > ~/.config/fish/completions/edgessh.fish
```

自动化环境可通过 `EDGESSH_ACCESS_TOKEN`（Access 模式）或 `EDGESSH_TOKEN`（GitHub 模式，使用不透明 CLI 令牌）注入令牌；它们只在进程内使用，优先于认证模式缓存，也不会读写本地 Access token 缓存（同时设置两者或显式 `--url` 时先回退 `/api/health` 探测 provider）。CLI 的远端权限取决于所用令牌：浏览器登录创建的默认令牌拥有全部主机与操作，网页「安全与审计 → CLI 令牌」可创建受限令牌并在请求入口校验主机范围与模式（`connect`/`exec`/`sftp`/`forward`）；读取主机/跳板机凭据还需要 `credentials`（或 `manage`）操作，仅含 `connect`/`exec`/`sftp` 的令牌会收到 403 并归类为 `auth`（退出码 3）。`manage` 允许管理工作区 API，且只能配全部主机，令牌管理接口本身仅限浏览器使用。工作区启用网页端 TOTP 二次验证后，CLI 读取主机/跳板机凭据或导出密钥链私钥等敏感请求同样受服务端保护：通过 `EDGESSH_STEP_UP_CODE` 提供当前 6 位动态验证码（不通过命令行参数传递），CLI 会换取 5 分钟令牌并在当前进程内缓存后重试原请求；缺少验证码、验证码错误或锁定会以 `auth` 类别（退出码 3）失败，不重试敏感请求。

## 资源消耗与连接释放

- CLI 是本地程序，不调用模型 API，不常驻、不轮询主机；除 `get/put` 在连接中断后自动重连续传外，不自动重连。
- `git-ssh` 不启动常驻守护进程或额外通道；每次 Git 传输建立一条有界 `exec` SSH 会话，与 `exec` 共用 600 秒时限、输入 64 MiB、stdout+stderr 输出合计 64 MiB 硬上限和服务端流控确认，不重试、不落盘。Git 退出或终止子进程后本地 WebSocket/SSH 会话随 CLI 关闭清理。
- `forward` 不启动常驻守护进程，每次运行只建立一条 `forward` 模式 SSH 会话（不打开 PTY、Shell 或系统信息探测），复用该会话的 `direct-tcpip` 通道；本地只监听回环地址，最多 24 个并发通道，每方向 256 KiB 流控窗口、单帧最多 64 KiB，默认/最长 600 秒。Ctrl+C、超时、SSH 断开或 CLI 退出都会关闭所有本地监听和连接并释放会话；不写 D1/审计、不留下后台转发或定时任务。每条活跃通道随 SSH 会话计入 Durable Object 存活时间，请按需设置 `--timeout` 或用完后立即 Ctrl+C。
- `edgessh-sftp` 不常驻、不轮询主机，每次 OpenSSH 调用只建立一条 `sftp` 模式 SSH 会话与现有 `/api/sftp` 附件；单次硬时限 600 秒、原始 SFTP 数据按 64 KiB 分块与 256 KiB 窗口流控，不自动重试/续传、不落盘、不写审计或后台任务。OpenSSH 退出、超时、Ctrl+C 或断线会关闭 WebSocket 与 SSH 会话；活跃期间仍计入 Durable Object 存活时间，大文件或批量目录请改用可续传的 `get/put`。
- `hosts` 只调用现有主机列表 API，不建立 SSH 连接。该接口原有的缺失地理信息回填逻辑保持不变。输出为 JSON，包含白名单元数据（含 `tags`、`locationHostId`、`updatedAt` 与递归剥离凭据的 `jump` 摘要；`tags` 缺省时省略），绝不输出密码、私钥、口令或任何凭据字段。
- 一次远端操作通常调用主机列表、凭据读取、会话票据三个 HTTP 接口，再创建一个 SSH WebSocket / Durable Object。SFTP 在同一 SSH TCP 连接上附加一个文件 WebSocket 和 SFTP 子通道。
- `exec` 和 SFTP 模式不打开 PTY、Shell、系统信息探测或进程监控。交互式 `connect` 沿用网页终端行为。
- 成功、错误、超时、SIGINT/SIGTERM 都会关闭本地 WebSocket，复用 Durable Object 原有的关闭清理释放 SSH TCP。SSH 命令结束也会主动关闭服务端会话。
- `exec` 默认最长 60 秒，交互和其他命令默认 600 秒，均可用 `--timeout 1..600` 调整。`get/put` 与 `folder-exports download` 默认 6 小时（21600 秒，含重试与续传），可用 `--timeout 1..86400` 调整，包含认证与建连时间。服务端同样执行会话期限，并对单次单文件/目录 ZIP 下载施加 24 小时硬限制和同一 SFTP 会话单任务并发限制；客户端强制退出或断网时也有最长存活边界。SSH 的握手、加密、传输依然消耗 Workers/DO 资源；大文件、密集命令和长期交互不会免费。
- CLI 默认最多接收 1 MiB 命令输出，`--max-output` 可调整到最高 64 MiB；服务端硬上限同为 64 MiB（未指定时默认 16 MiB）。输出由 SSH 通道经 WebSocket 原始二进制帧透传，客户端每处理 512 KiB 返回确认后才补充 SSH 本地窗口；超限会报错并断开，不把截断结果标成成功。Agent 应优先用 `tail`、`head` 等缩小输出，长任务或超长输出交给远端文件/`tmux`。
- `exec --stdin` / `--stdin-file` 默认最多发送 16 MiB，可用 `--max-stdin` 调高到最高 64 MiB；64 KiB 分块、最多 512 KiB 在途，服务端按帧限 64 KiB、队列限 1 MiB 并确认写入 SSH 后回报进度。超限、本地读取失败或输入中连接断开都会中止，不重试、不自动截断。输入不是交互式认证；需要密码或 MFA 输入时仍应使用 `connect`。
- 单文件上传与下载最多 2 GiB；网页目录 ZIP 下载单独保持 64 MiB 合计上限。上传按 64 KiB 流式读取，服务端协商后最多 8 块（512 KiB）在途，只有收到全部写入确认才提交成功，不按文件体积预分配内存；上传先写目标目录下的隐藏临时文件（`.cf-webssh-upload-*`）再落位。下载按 64 KiB 流式读取并在服务端使用最多 8 块有界预读，同一 SFTP 会话同一时间只允许一个下载/在线文本读取任务；下载到本地文件时成功后才原子落到目标路径，并按上述元数据规则设置权限，失败删除 `.part` 临时文件；`get <host> <remote> -` 直接向 stdout 流式写原始字节，不创建本地临时文件，同样受 2 GiB 上限和连接中断续传约束，但不接受 `--json`/`--force`。上传下载到本地文件默认拒绝覆盖，显式 `--force` 才允许覆盖普通文件；重定向到本地文件时的覆盖语义由本机 Shell 决定。
- `get/put` 在连接中断后会自动重建 SSH/SFTP 会话并续传：上传从远端半文件已落盘大小继续，下载从本地已收字节偏移继续并校验远端文件大小与 mtime；默认重试 3 次，可用 `--retries 0..10` 调整（退避 0.5/1/2/4 秒，内部同样封顶 10 次），总时限由 `--timeout` 强制截止。认证失败或服务端明确拒绝（权限、目标已存在、大小/mtime 冲突、超限、下载超时）不会重试。`--retries` 仅适用于 `get/put`。
- `--agent` 不读取或上传目标私钥；只向 Worker/网络发送目标公钥 blob，并由本机 agent 对目标 `publickey` 用户认证数据签名（ProxyJump 跳板机仍使用已保存凭据）。Agent 连接仅存在于本机 CLI 进程期间；不建立额外 SSH/DO 会话，不增加 Workers 配额系数；跳板机 hop 暂不支持 agent。
- `export/import` 使用本地 `scrypt` + `AES-256-GCM` 加密/解密备份，输出文件权限尽量设为 0600；口令只从 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file` 读取，不进入命令行参数、配置或网络请求；导入 dry-run 不发写入请求。备份包含所有主机与密钥链凭据，访问文件即等同访问这些秘密。
- `record export` 只调用现有 `GET /api/recording/<id>/export`，不建立 SSH 会话或 Durable Object；服务端逐分片解密并流式输出，单录制大小受既有 `RECORDING_MAX_BYTES`（默认 1 MiB、硬上限 5 MiB）约束；导出会写 `recording.export` 审计（仅录制 ID 与来源，不含内容）。
- `snippets`/`keychain`/`recordings`/`health`/`forward-rules` 只读查询只调用对应 `GET` 接口，不建立 SSH 会话或 Durable Object；daemon 启用时复用同一 HTTP 连接池与 `--timings` 阶段，`recordings show` 不返回事件正文，`keychain` 永不读取或输出私钥/口令。
- `alert-channels`/`folder-exports list|show` 只调用对应只读 `GET` 接口，不建立 SSH/DO 会话也不含凭据；`folder-exports download` 流式读取服务端 `GET /api/folder-exports/<id>/download`（每任务上限默认 1 GiB、账户配额 2 GiB），本地经 `.part` 临时文件与原子改名落位，失败清理；`processes`/`logs` 建立一条 `connect` 模式 SSH 会话及 `/api/processes` 附件 WebSocket，只发送 `process_start`/`process_logs`/`process_logs_stop`（不发送 `process_kill`），日志内容仅流式转发不落盘，服务端写 `process.logs` 审计（仅主机/pid/来源摘要）。

```sh
edgessh put HOST_ID ./backup.tar /tmp/backup.tar
edgessh put HOST_ID ./backup.tar /tmp/backup.tar --timeout 86400
```

`get/put` 在同一命令内自动重连续传；本地进程被强制终止、超时放弃或断网期间页面/进程退出的，本地进度会丢失，需要重新发起。取消或强制退出后先检查远端状态，断网可能留下半文件或覆盖上传的 `.cf-webssh-upload-*` 临时文件，确认没有进行中的上传后再清理，不能视为自动回滚。浏览器文件管理器的目录上传/下载与递归删除功能保留在网页端，浏览器文件夹选择不包含空目录。传输仍受远端磁盘、权限及 SSH 服务端策略约束；传输期间服务器发起会话内 rekey 时会自动完成重新密钥交换并继续。

上传覆盖要求服务器支持 `posix-rename@openssh.com` v1（OpenSSH 支持）。不支持时会报错并清理上传临时文件，保留原目标，不会先删除原文件；非覆盖上传在落位前会再次确认目标不存在，避免覆盖其他进程刚创建的文件。

这些上限限制 EdgeSSH 连接的存活时间，不保证终止远端通过 `nohup`、`systemd` 或其他方式脱离 SSH 的进程。此类远端任务由用户通过后续命令管理。

## 给 Agent 的使用约定

在 Agent 项目指令中加入：

> 通过 `edgessh hosts` 获取主机 ID，使用 `edgessh exec <id> --json -- '<command>'` 执行命令，使用 `ls/get/put` 处理文件。只访问当前 CLI 令牌允许的主机和操作。先缩小输出范围，按需查询。认证失效或权限不足时提示用户手动执行 `edgessh login --url <site>` 或更新令牌。未知指纹（含跳板机指纹）交给用户确认，不自行使用 `--accept-new`。不要读取或展示本地 Access / CLI 令牌。修改和删除远端内容遵循用户当前授权范围。

CLI 本身不带 stdio MCP Server，也不内置 AI。Agent 使用它已有的本地命令执行工具调用即可；若客户端支持 Remote MCP（Streamable HTTP），可直接用本 CLI 创建的 CLI 令牌连接服务端 `/mcp`，无需本地 CLI：

- 在网页「安全与审计 → CLI 令牌」创建令牌（或使用 `edgessh login` 创建的令牌），按需选择 `read`/`connect`/`exec`/`sftp`/`credentials`/`manage` 操作与主机范围（MCP 工具本身不读取主机凭据 API，但 CLI 连接/备份等需要 `credentials`）。`exec` 工具需 `exec`；`ls`/`read`/`get`/`put` 需 `sftp`；`forward`（保存转发规则）需 `connect`；`hosts` 需 `read`；`session` 需 `manage`（仅全部主机令牌）。
- 客户端配置：URL `https://<站点>/mcp`，请求头 `Authorization: Bearer <CLI 令牌>`，`Content-Type: application/json`（或 `application/jsonrpc`），仅支持 `POST`。可先用 curl 验证：

```sh
curl -sS https://ssh.example.com/mcp \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $EDGESSH_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

- 令牌校验失败返回 401，越权操作或主机范围外返回 403；工具调用写入 `mcp.tool.call` 审计，来源为 `cli:<令牌名称>`。Remote MCP 是无状态的：每次 `exec`/SFTP 调用按需创建一次性 DO 会话，不保持交互终端或活隧道；`forward` 只保存转发规则。完整工具、参数与限制见仓库 `docs/usage/mcp.md`。

## 开发与测试

```sh
npm ci
npm --prefix cli ci
npm run typecheck
npm test
npm run test:cli
npm run test:cli:ssh
npm run build:web
npx wrangler deploy --dry-run
```

`test:cli:ssh` 在 Unix 上使用临时密钥、独立的 ssh2 SSH/SFTP 服务器与真实 EdgeSSH `SSHSession`，验证命令输出/退出码与错误分类（usage/auth/remote/transfer）、标准输入管道与文件、二进制文件往返、覆盖保护、文件权限对齐与非普通路径拒绝、指纹、超时、SIGTERM、输出上限和 TCP 释放。需要系统有 `ssh-keygen`，不需要 root。HTTP/Access 网关在测试中模拟；实际域名上的 Cloudflare Access 浏览器登录仍需部署后人工验收。`test:cli` 还覆盖 `forward` 参数校验、本地回环 TCP/SOCKS5 CONNECT、24 通道上限、双向流控与 CLI 会话集成，`forward-profiles` 覆盖命名配置保存/列出/删除、`forward check` 主机解析与端口占用检查以及保存配置的 `forward run` 会话；`exec-json-stream` 覆盖 NDJSON 事件顺序、base64 载荷、背压与确认窗口、错误分类以及 `--json` 兼容性；`completions` 覆盖三种 shell 脚本内容与无网络输出；`import-conflict` 覆盖 `--on-conflict` 各策略、密钥链重建/重映射、部分失败报告与 bin 退出码；`sftp-adapter` 测试覆盖 OpenSSH `sftp`/`scp -S` 参数解析、原始 SFTP 信用/输出确认、stderr 与退出码，以及带假 HTTP/WebSocket 网关的适配器端到端运行，`sftp-raw-bridge`/`sftp-raw-controller` 覆盖原始子系统桥接与控制器流程。

生产仅新增 `ws` 一个 CLI 依赖；`ssh2` 只用于开发测试，不进入 Worker 或 CLI 生产安装。后端在现有 `connect` 消息的 `mode`、`command`、`timeoutMs` 基础上支持 `stdin`、`maxOutputBytes`、`maxStdinBytes`、`env`、二进制输入帧、`exec_eof`/`exec_input_ack`、`exec_output_ack`、`agent_sign`/`agent_sign_response` 认证控制消息、SFTP 控制消息（续传字段、`sftp_mkdirp`、`sftp_rmtree`、`sftp_chmod` 等）以及 `forward` 模式的控制消息（`forward_open`/`forward_close`/`forward_eof`/`forward_ack`/`forward_credit`）和带 4 字节大端通道 ID 前缀的二进制数据帧，以及现有 `/api/sftp` 附件上的原始 SFTP 控制消息（`sftp_raw_init`/`sftp_raw_ready`/`sftp_raw_credit`/`sftp_raw_output_ack`/`sftp_raw_eof`/`sftp_raw_close`/`sftp_raw_stderr`）和原始二进制数据帧；`exec` 输出是带首字节标签（1=stdout，2=stderr）的原始二进制帧与 `exec_result`，不再使用 base64 JSON，也不提供旧协议兼容层。不新增 D1 表或 API 路由；网页原有连接消息继续兼容。网页下载改由 `GET /api/sftp-download` 返回原生 HTTP 流，目录下载由服务端流式生成无压缩 ZIP；CLI 继续使用原有 `sftp_download` WebSocket 分块协议。

## 发布 npm 包

`Publish CLI` 工作流在推送 `cli-v*` 标签或手动触发时，在 `cli/` 目录运行 `npm ci` 与 `npm test`，并在标签与 `cli/package.json` 版本一致后执行 `npm publish --provenance --access public` 发布 `@karoy/edgessh`。需要在仓库的 Actions Secrets 配置对该包有发布权限的 `NPM_TOKEN`。发布前先更新 `cli/package.json` 及 `cli/package-lock.json` 中的版本并提交，再推送匹配的标签（例如 `cli-v0.27.0`）。
