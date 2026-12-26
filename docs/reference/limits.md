# 支持范围与限制

部署前先核对下表。未支持的能力不会因为调整 Cloudflare 权限或增大超时而出现。

## 当前支持

| 类别 | 支持情况 |
| --- | --- |
| SSH | SSH 2.0、交互式 Shell、PTY、窗口尺寸同步、Keepalive |
| 密钥交换 | `mlkem768x25519-sha256`（运行时支持时优先）、`curve25519-sha256`、`ecdh-sha2-nistp256`；支持 strict KEX 与服务端发起的会话内 Rekey（重新校验主机密钥） |
| 密码认证 | password 与 keyboard-interactive：支持单密码提示自动复用、多轮交互与 MFA（partial success）；网页终端、连接测试、端口转发与 CLI `connect` 提供交互提示 |
| 私钥 | OpenSSH、PEM 或 PKCS#8 的 Ed25519、RSA、ECDSA P-256/P-384/P-521 |
| SSH Agent | CLI `--agent` 通过本机 SSH agent 完成公钥认证（`--agent-socket`、`--agent-key`；`SSH_AUTH_SOCK` 或 Windows OpenSSH agent 管道）；Worker 只收公钥与签名结果，私钥不离开本机；仅支持原始 Ed25519 / RSA SHA-2 / ECDSA P-256/384/521 key，不支持 agent 证书 key；ProxyJump 目标主机可用，跳板机 hop 仍用已保存凭据且不支持 agent |
| 加密私钥 | OpenSSH 新格式（bcrypt KDF + aes128/192/256-ctr/cbc）、PKCS#8（PBES2 + PBKDF2-HMAC-SHA1/256/384/512 + AES-128/192/256-CBC）；口令经 AES-256-GCM 加密存入 D1 |
| SSH 证书 | 用户证书：OpenSSH Ed25519、RSA、ECDSA P-256/P-384/P-521，证书内嵌公钥须与私钥匹配；主机证书：在主机或跳板机配置 CA 公钥后校验 OpenSSH 主机证书（Ed25519、ECDSA P-256/P-384/P-521、RSA SHA-2 CA），校验 CA 签名、有效期、主机名 principal 与 critical options，拒绝 RSA SHA-1 证书签名 |
| 文件 | SFTP v3，单文件上传上限为 2 GiB，下载上限为 64 MiB；网页与 CLI 支持中断续传与自动重试 |
| 目录 | 浏览、新建、重命名、删除空目录；递归删除目录（网页与 CLI `rm -r`，单次最多 10,000 项、64 层，不跟随符号链接）；递归上传/下载目录（网页上传目录或下载为 ZIP，CLI `get/put -r`；单次最多 10,000 项、64 层，跳过符号链接与特殊文件，上传合计 2 GiB、下载合计 64 MiB）；CLI 增量镜像同步 `sync push/pull`（按大小+秒级 mtime 跳过未变化文件并保留 mtime，`--force`/`--delete`/`--dry-run`，限制同递归传输）；CLI 只读查找 `find`（`--name` glob、`--type`、`--max-depth` 1..64，最多扫描 10,000 项，不跟随符号链接，超限/截断返回 `truncated:true`）；CLI 只读文本查看 `cat`（≤2 MiB UTF-8 文本，二进制/非法编码/超限拒绝） |
| 主机管理 | 单管理员最多 200 台，切换登录方式共用同一份资料 |
| 内网主机 | Cloudflare Mesh + Workers VPC `connect()`（需合规节点）；或多跳公网跳板机 ProxyJump（最多 4 跳，首跳公网、后续私网与目标） |
| HTTP 端口转发 | Trusted / Isolated 两种模式 |
| 通用 TCP / SOCKS5 转发 | CLI `edgessh forward -L <localPort>:<host>:<port>`（可重复）与 `--socks5 <port>`，仅绑定 127.0.0.1，经 SSH `direct-tcpip` 转发；每会话最多 24 个并发通道 |
| 反向端口转发 | CLI `edgessh forward -R [bindAddress:]remotePort:localHost:localPort`（可重复），通过 SSH `tcpip-forward` 让服务器监听并经 `forwarded-tcpip` 回到 CLI 固定本地目标；每会话最多 24 个反向端口注册与 24 个并发通道；默认远端绑定 127.0.0.1，端口 0 由服务器分配，受服务器 GatewayPorts / PermitListen / AllowTcpForwarding 约束 |
| SFTP 元数据与链接 | 网页 `chmod`；CLI `stat` / `chmod` / `chown` / `symlink` / `readlink` / `df`，以及递归 `chmod -r` / `chown -r`（单条服务端遍历请求，最多 10,000 项/64 层，不跟随符号链接，符号链接根拒绝，结果带 files/directories/skipped）；数值 uid/gid 与 000–7777 权限位；`df` 依赖 OpenSSH `statvfs` 扩展 |
| Agent CLI | 支持 GitHub OAuth 回环登录与 Cloudflare Access，支持 Mesh / ProxyJump 主机 |
| 加密备份/恢复 | CLI `export/import <file>`：本地 scrypt(N=32768,r=8,p=1) + AES-256-GCM 加密全量主机/凭据/跳板凭据/密钥链私钥；口令 12..1024 字节，来自 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file`；`import --dry-run` 校验不写入；备份 JSON envelope v1、文件上限 32 MiB、最多 200 主机/100 密钥链 |
| 终端编码 | UTF-8、GB18030、Big5，取决于浏览器支持 |
| 网络目标 | 公网地址、Mesh 地址 `100.96.0.0/12`、经 ProxyJump 链转发的私网目标；Cloudflare Workers 不允许出站 TCP 25 |

## 暂不支持

- 旧式 OpenSSL 加密 PEM（`Proc-Type` / `DEK-Info`）。
- P-256/P-384/P-521 以外的 ECDSA 曲线。
- UDP 转发。
- SCP 与原生 `ssh` / `scp` / `rsync` 命令。
- SSH 压缩。
- 团队共享主机库。
- 本地账号、密码找回或匿名访问。

## 行为边界

- 地球位置不表示在线状态，也不显示伪造的延迟或在线数。
- 同一城市的多个点位可能接近，主机列表始终是完整入口。
- Worker 处理明文 SSH 凭据，因此不是端到端加密。
- `workers.dev` 和自定义域名均可作为正式入口，使用所选模式的认证保护。
- 同一个固定来源 IP 白名单通常不适用于 Cloudflare Workers 出站连接。
- 交互终端在无输入、无 PTY 输出且无窗口变化 30 分钟后自动断开，以控制 Workers Free 的 Durable Object duration 配额；心跳 `ping` 不算活动，CLI `exec` / SFTP / 跳板机内部转发不受影响。
- keyboard-interactive 每次提示限时 5 分钟，最多 16 轮；CLI `exec` / SFTP 等非交互操作遇到交互提示会明确失败，请改用 `edgessh connect` 或网页终端。
- 配置主机 CA 公钥后，KEX 会优先协商主机证书算法；若服务器未提供主机证书，仍按普通主机密钥流程确认指纹。主机证书验证只在 KEX/Rekey 时执行一次签名、有效期、主机名与 critical options 检查，不增加会话时长或长期通道，适合 Workers Free 配额。
- ProxyJump 最多 4 跳：第一跳必须是公网主机，后续跳板机与最终目标必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 域名，每跳端口独立校验并排除 25，链中不得重复 `host:port`。Worker 只拨号第一跳，后续链路都经上一跳已认证会话的 `direct-tcpip` 通道逐级转发；每跳独立进行 SSH KEX、认证、主机指纹/主机证书校验（`hopIndex` 1 起始）。每跳各占一次握手，仍只使用 1 个出站 TCP socket，不增加 DO 时长系数，适合 Workers Free 配额。
- 递归删除目录会先完整遍历再开始删除；超过 10,000 项或 64 层时不会删除任何内容，符号链接只删除链接本身。遍历后若服务器中途报错，可能已删除部分内容，需要人工核对剩余文件。
- 传输续传与重试：网页与 CLI 的上传/下载中断后会自动重连续传。上传先写目标目录下的隐藏临时文件（`.cf-webssh-upload-*`），完成时覆盖写用 `posix-rename@openssh.com` 原子替换、非覆盖写再次确认目标不存在并以 SFTP v3 RENAME 落位；下载从已收字节偏移继续并校验远端文件大小与 mtime，不一致时停止并要求重新发起。网页 SFTP 通道最多重连 4 次（约 13 秒），主 SSH 重连成功后也会尝试恢复传输；CLI `get/put` 默认重试 3 次（`--retries 0..10`，退避 0.5–4 秒）；认证/授权失败、服务端明确拒绝（权限、目标已存在、大小/mtime 冲突、超过限制）不会重试。页面刷新或 CLI 进程退出会丢失本地进度，需要重新发起；被放弃的覆盖上传可能留下 `.cf-webssh-upload-*` 临时文件，确认没有进行中的上传后可手动清理。
- 目录递归传输：网页「上传目录」按 `webkitRelativePath` 保留层级，在当前目录下创建以所选目录名为根的远端目录树；浏览器目录选择不包含空目录，需要保留空目录时请使用 CLI `put -r`。网页「下载」目录会在浏览器内组装不压缩的 ZIP（`<目录名>.zip`，压缩包内以所选目录名为根），保留空目录条目并跳过符号链接与特殊文件；CLI `put -r` / `get -r` 也会跳过符号链接与特殊文件，并在 JSON 结果中返回 `files` / `directories` / `skipped` / `size`。递归操作复用同一条 SSH/SFTP 会话并逐文件续传重试，单次最多 10,000 项、64 层，上传合计上限 2 GiB、下载合计上限 64 MiB（网页 ZIP 会占用相应的浏览器内存）。上传/下载默认拒绝覆盖已存在的远端文件或已存在的本地目标，显式 `--force` 才覆盖；递归传输不是镜像或同步工具，不会删除目标中多余的旧文件，也不是事务，中途失败不会回滚已完成的文件或目录，需人工检查并清理部分结果。CLI `-r` 依赖配套服务端的 `sftp_mkdirp` 控制消息（CLI 0.4.0+ 与服务端同步更新）。CLI `mkdir -p`（`--parents`，CLI 0.14.0+）复用同一 `sftp_mkdirp` 消息逐级创建缺失父目录，已存在目录跳过，任一级组件为普通文件或符号链接时拒绝，路径含 `..` 段直接拒绝；逐级请求计入 Worker/DO 配额，受服务器路径与权限约束。
- CLI 通用 TCP / SOCKS5 转发：`edgessh forward <host> -L <localPort>:<targetHost>:<targetPort>` 可重复，`--socks5 <port>` 启动本地 SOCKS5（仅无认证 CONNECT，不支持 BIND/UDP），两种监听都只绑定 `127.0.0.1`。所有本地连接经主 SSH WebSocket 的 `tunnel` 模式与 SSH `direct-tcpip` 通道转发，由远端 SSH 服务器发起目标连接；因此目标可达性与 `AllowTcpForwarding` / `PermitOpen` 等限制由 SSH 服务器决定，Worker 不会像直连主机那样对隧道目标再做公网/私网 SSRF 校验（只有已认证的管理员 CLI 能创建通道，目标主机/端口仍会校验格式，会话复用同一条到 SSH 服务器的出站 TCP 连接）。每会话最多 24 个并发隧道通道，双向各 1 MiB 窗口并通过 ACK 流控限制 Durable Object 内存；每个 32 KiB 数据帧与 ACK 都作为主 WebSocket 消息传输，会计入 Workers Free 的入站消息折算、DO CPU 与会话活跃时长；命令在前台运行，Ctrl+C 或 `--timeout`（默认 21600 秒，范围 1..86400）结束，期间整个 SSH/DO 会话持续计入 Workers Free duration 配额，断线会关闭已建立的本地 TCP 连接。大流量隧道建议使用目标服务器已有工具或非免费账户。网页端仍只提供 HTTP 端口转发，不提供本地 TCP/SOCKS 监听或反向转发界面。
- CLI 反向端口转发：`edgessh forward <host> -R [bindAddress:]remotePort:localHost:localPort` 可重复；`bindAddress` 默认 `127.0.0.1`，IPv6 使用方括号，`remotePort` 可为 `0` 由 SSH 服务器分配并在启动 JSON 的 `remote[].port` 返回；`localPort` 必须为 1..65535，`localHost` 支持域名/IPv4/裸 IPv6。重复的非零 `remotePort` 会被拒绝；每会话最多 24 个反向转发注册、24 个并发通道；未实现的 `cancel-tcpip-forward` 单端口解绑只有整个命令/会话退出时由 SSH 连接关闭回收。入站 `forwarded-tcpip` 通道只按已注册的服务器端口匹配并桥接到 CLI 预先配置的固定本地目标，不会让远端把 CLI 当任意代理；服务端为每个反向通道使用 256 KiB SSH 接收窗口 + 1 MiB WebSocket ACK 流控限制 DO 内存（每个 32 KiB 数据帧与 ACK 同样计入 Workers Free 入站消息折算和 DO 活跃时长）。远端监听地址是否允许非回环、以及端口访问范围由 SSH 服务器的 `AllowTcpForwarding`、`PermitListen`、`GatewayPorts` 等策略决定；非回环绑定可能将本地服务暴露给远端网络，只在可信服务器上使用。启动/请求超时为 15 秒（客户端注册请求保护 20 秒），断线或 `--timeout` 会关闭已建立连接。
- CLI 目录增量同步：`edgessh sync <host> push <localDir> <remoteDir>` 或 `pull <remoteDir> <localDir>`；递归遍历同样跳过符号链接与特殊文件，单次最多 10,000 项、64 层，push 本地源目录总量 ≤2 GiB，pull 远端源目录总量 ≤64 MiB。先完整扫描两侧再执行：未变化（大小与秒级 mtime 相同）跳过；缺失文件新增；不同文件默认中止并报告 conflict，只有 `--force` 才覆盖（push 覆盖仍要求服务器支持 `sftp_mkdirp`/`posix-rename@openssh.com`）；`--delete` 删除目标侧多余文件与空目录（破坏性，需显式确认）；文件/目录类型不一致或涉及特殊/符号链接的冲突始终中止，实际运行发现任何冲突时不会写入或删除任何内容；`--dry-run` 只输出计划与冲突列表。上传/下载后通过 `sftp_settime`/本地 `utimes` 同步 mtime 以便下次跳过；秒级精度内同大小修改可能漏检，重要发布建议 `--force` 或额外校验。同步复用单条 SSH/SFTP 会话并在中断时按当前文件重试/续传（默认 3 次、`--retries 0..10`）；不是事务，失败或 `--delete` 不回滚已完成项。`--dry-run`、`--delete`、`--force` 仅 CLI 支持，网页端没有增量同步或删除界面。
- SSH Agent 认证（CLI 专用）：`edgessh --agent` 连接本机 agent（`--agent-socket` 可指定路径，默认读取 `SSH_AUTH_SOCK` 或 Windows OpenSSH 管道 `\\.\pipe\openssh-ssh-agent`）；agent 中只有 1 个受支持原始 key 时自动选择，多个时必须用 `--agent-key <SHA256指纹|comment|base64公钥>` 指定，避免误用。支持 ssh-ed25519、RSA（请求 rsa-sha2-256/512，拒绝旧 ssh-rsa SHA-1 签名）和 ecdsa-sha2-nistp256/384/521；忽略 agent 中的证书 key 与其他类型。签名往返仅在认证阶段进行（每次最多 60 秒，单次请求 base64 数据上限 32 KiB、签名上限 32 KiB），Worker 只持有公钥 blob；私钥永不发送到 Worker/D1/网络。CLI 会校验 server 请求的 key/算法及待签数据必须是当前主机用户的 `publickey` 认证请求且公钥匹配，避免把 agent 变成任意数据签名 oracle。`--agent` 只替代目标主机凭据，跳过读取目标 `/api/hosts/:id/credentials`/主机保存凭据且不写入主机记录；ProxyJump 模式仍读取各跳已保存凭据并用于跳板机 hop（跳板机 hop 本身不支持 agent），只有最内层目标使用 agent（CLI 0.12.0+）；网页终端不支持 agent；认证后仍可出现 keyboard-interactive MFA（`connect` 可交互完成，非交互命令会明确失败）。本机 agent 自身权限与解锁提示由本机 SSH agent 管理，EdgeSSH 不读取或导出私钥。
- CLI 只读文本查看 `cat <host> <path>`（CLI 0.15.0+）复用在线编辑器的 `sftp_read_text` 消息：仅接受 ≤2 MiB 的 UTF-8 文本，前 8 KiB 含 NUL 字节按二进制拒绝，非法 UTF-8 与超限文件明确报错并提示改用 `get`（单文件下载上限 64 MiB）；默认把原始字节写到 stdout（不追加换行），`--json` 返回 `{ path, content, size, mtime }`。不创建本地临时文件、不打开 Shell/PTY、不修改远端；路径限 4096 字节且拒绝 NUL，请求计入 Worker/DO 配额，默认超时 600 秒，连接中断后不自动重试。
- CLI 远程查找：`edgessh find <host> [path] [--name <glob>] [--type any|file|directory|symlink|other] [--max-depth 1..64]` 只读遍历远端目录，不读取文件内容、不修改远端、不跟随符号链接；符号链接/特殊项匹配时仍报告但不会进入其子项。`--name` 只匹配 basename（大小写敏感，仅 `*`/`?` 通配，模式 ≤128 字节）；`--type` 默认 `any`；`--max-depth` 默认 64（`1` 只列起点目录直接子项）。最多扫描 10,000 项/64 层；超过上限或服务器返回截断的目录列表（目录超过 2000 项）时停止并返回已收集结果，`truncated: true`。扫描复用 SFTP `sftp_list` 与单条 SSH/DO 会话，计请求配额与超时（默认 21600 秒，最多 86400 秒），但只产生小型只读请求和 JSON 结果；网页端暂无递归搜索界面。
- CLI 加密备份/恢复：`edgessh export <file>` 收集当前工作区全部主机元数据、主机凭据、逐跳跳板机凭据与全部密钥链私钥（通过现有 `/api/hosts`、`/api/hosts/:id/credentials`、`/api/hosts/:id/jump-credentials`、`/api/keychain`、`/api/keychain/:id/private-key` API），在本地以 `scrypt(N=32768,r=8,p=1,salt)` 派生 32 字节密钥并用 `AES-256-GCM`（12 字节随机 IV、AAD `edgessh-backup:v1`）加密，输出格式 `format:"edgessh-backup", version:1`；文件上限 32 MiB，POSIX 上以 0600 原子落位，已存在文件需 `--force`。`import <file>` 解密并校验格式/KDF/密文认证/字段/密钥链引用后，重建密钥链并 remap `keychainId`（含嵌套跳板链），再创建主机；`--dry-run` 不调用写入 API。口令要求 12..1024 字节且不能含 NUL，通过环境变量 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file`（优先）提供，绝不发送给服务端、不进入 argv；导入不是事务，API/额度错误可能留下部分新密钥或主机（不覆盖已有主机）；服务端重建时用 D1 密钥重新加密。`export/import` 不建立 SSH/DO 会话，只产生受认证 API 请求并计入 Workers 请求配额；网页端无导入导出界面。
- SFTP 元数据递归操作：`chmod -r <mode> <path>` / `chown -r [uid][:gid] <path>` 由服务端在单条 SFTP 请求内遍历目标目录（不跟随符号链接；符号链接/特殊项跳过并计入 `skipped`），最多 10,000 项、64 层，超限或目标根为符号链接时直接拒绝且不修改；遍历完成后按文件 → 子目录由深到浅 → 目标根目录顺序应用 `SETSTAT`（chown 省略一侧时逐项 lstat 补全当前另一侧），仍不是事务，中途远端错误可能已修改部分条目。结果 JSON 在原有字段上增加 `recursive: true, files, directories, skipped`；`directories` 包含目标根目录。目录模式请确保保留执行位（如 750/755），否则后续访问/遍历可能被远端拒绝；网页权限对话框仍只修改单一路径。元数据校验、权限位/数值 uid/gid 范围与 `df` 限制同 SFTP 元数据操作；每个递归项仍通过同一 SFTP 通道产生 SETSTAT/列表请求，计入 DO 请求和会话超时（默认 600 秒，可用 `--timeout` 调整）。
- SFTP 元数据操作：`chmod` 权限位只接受 0..07777（网页要求 3–4 位八进制数）；`chown` 只接受数值 uid/gid（0..4294967295），CLI 不解析用户名；`stat` 默认 `lstat` 不跟随符号链接，`--follow` 才读取链接目标属性；`symlink` 仅创建链接本身（不跟随、不自动创建父目录），目标字符串与链接路径同普通远端路径一样限制 4096 字节并拒绝 NUL；`readlink` 返回目标字符串；递归上传/下载/删除始终跳过符号链接；CLI `chmod`/`chown` 通过 SFTP `SETSTAT` 完成，是否跟随符号链接由远端 SFTP 服务器的 SETSTAT 语义决定（通常作用于链接目标），网页权限对话框只对文件/目录条目启用。`df` 仅在 SFTP VERSION 公告 `statvfs@openssh.com` = `2` 时发送 EXTENDED 请求，否则明确失败；字段是服务器返回的 uint64（可能以字符串返回超大值）。所有元数据操作复用当前 SFTP 会话、只产生很小的控制消息，但每次枚举或操作仍计入 DO 请求与相应命令超时；同时遵循远端文件系统与 SSH 账号权限，不绕过文件的属主/权限检查。

需要新能力时，先在 GitHub 提交具体使用场景。不要通过删除公网地址校验、Access 校验或主机指纹确认来实现快捷绕过。
