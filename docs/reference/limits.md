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
| 文件 | SFTP v3，单文件上传与下载上限均为 2 GiB；目录打包 ZIP 下载合计上限单独为 64 MiB；网页上传与 CLI `get/put` 支持中断续传与自动重试，网页下载由浏览器原生 HTTP 流直接保存且断线或超时后需重新发起；CLI `get HOST REMOTE -` 可把原始字节流式写到 stdout |
| 文件元数据 | CLI `get/put` 只处理普通文件：新目标普通权限位（0777）按接收端 umask 裁剪，覆盖已有普通文件保留目标权限；不保留 mtime、属主、ACL、xattr；符号链接、目录与特殊文件规则见行为边界 |
| 目录 | 浏览与当前目录名称筛选（本地过滤）、新建（网页支持 `a/b/c` 多级或绝对路径）、重命名、删除空目录；网页递归删除目录（单次最多 10,000 项、64 层，不跟随符号链接）；网页递归上传/下载目录（上传目录或由服务端流式打包为 ZIP 下载；单次最多 10,000 项、64 层，跳过符号链接与特殊文件，上传合计 2 GiB、目录 ZIP 下载合计 64 MiB） |
| 主机管理 | 单管理员最多 200 台，切换登录方式共用同一份资料 |
| 内网主机 | Cloudflare Mesh + Workers VPC `connect()`（需合规节点）；或多跳公网跳板机 ProxyJump（最多 4 跳，首跳公网、后续私网与目标） |
| HTTP 端口转发 | Trusted / Isolated 两种模式：Trusted 走主 Worker 同源 `/_forward/<session>/`（不是沙箱，需界面风险确认）；Isolated 走独立预览 Worker（需运行 Actions「部署预览 Worker」且主站与预览跨 site，启动票据 60 秒一次性，授权 Cookie 为 HttpOnly/Secure/SameSite=Strict/Path=/）。授权仅存 DO 内存，最长 1 小时；管理页断开后保留 8 分钟；仅 HTTP/SSE、相对资源、表单、Cookie、重定向与 Basic 鉴权；HTTP 上游限 `127.0.0.1`，上传 16 MiB、CSS 重写 2 MiB、最多 24 并发通道、通道闲置 60 秒；无 HTTPS 上游、WebSocket/CONNECT、Service Worker；同一预览 origin 内不同目标站点不相互隔离 |
| SFTP 权限 | 网页文件管理器 `chmod` 权限修改，接受 3–4 位八进制权限（000–7777）；是否生效取决于远端 SSH 账号与文件系统权限 |
| 一次性命令（CLI `exec`） | CLI 0.22.0+：不申请 PTY；命令为单个参数，UTF-8 最多 4096 字节且可多行（不含 NUL）；stdin 默认立即 EOF，`--stdin`/`--stdin-file` 默认 16 MiB、`--max-stdin` 最高 64 MiB；输出默认 1 MiB、`--max-output` 最高 64 MiB（服务端硬上限 64 MiB）；可重复 `--env`（最多 32 项、单值 4096 字节、合计 8192 字节）；原始二进制帧配合 512 KiB 流控确认；不写审计 |
| Agent CLI | 支持 GitHub OAuth 回环登录与 Cloudflare Access，支持 Mesh / ProxyJump 主机；CLI 0.25.0+ 使用命名、可按主机/操作限制（`read`/`connect`/`exec`/`sftp`/`manage`）、独立 1–365 天有效期、网页可撤销的不透明 CLI 令牌（默认 30 天、全部主机与操作，单账号最多 50 个有效令牌；`manage` 仅限全部主机）；`exec` 支持可配置上限的 `--stdin`/`--stdin-file`、`--max-output`/`--max-stdin`（默认输出 1 MiB、输入 16 MiB，最高均为 64 MiB）、可重复 `--env` 与多行命令（最多 4096 UTF-8 字节）；`git-ssh` 子命令（CLI 0.24.0+）通过 `GIT_SSH_COMMAND`/`core.sshCommand`（配 simple 变体）用有界流式 `exec` 透传 `git-upload-pack`/`git-receive-pack`，默认输入 64 MiB、输出合计 64 MiB、最长 600 秒，不重试/不续传 |
| 原生 SFTP 适配（CLI `edgessh-sftp`） | CLI 0.27.0+：供 OpenSSH `sftp -S edgessh-sftp` 与 9+ SFTP 模式 `scp -S edgessh-sftp` 使用，复用现有 `sftp` 模式 SSH 会话和 `/api/sftp` 附件，受控透传原始 SFTP 子系统字节；仅接受 `-s` + `sftp` 子系统（拒绝 `-i`、旧式 scp `-O`、exec 与未知参数）；原始数据 64 KiB 分块、双向 256 KiB 信用/确认窗口，硬时限 600 秒；不重试、不续传、不落盘、不写审计、无后台任务；`EDGESSH_HOST` 优先，否则取 OpenSSH 目标主机名去 `user@` |
| 本地转发（CLI `forward`） | CLI 0.26.0+：在单条 forward 模式 SSH 会话上复用 `direct-tcpip` 通道，仅监听回环地址 `127.0.0.1`（默认）/`::1`/`localhost`；`--local LOCAL_PORT:REMOTE_HOST:REMOTE_PORT` 与 `--socks LOCAL_PORT` 可重复，端 0 临时分配；最多 24 个并发通道，每方向 256 KiB 确认窗口、单帧 64 KiB，默认/最长 600 秒；SOCKS5 仅无认证 CONNECT（IPv4/域名/IPv6）；无 UDP、无 `-R`、无后台任务/审计 |
| 加密备份/恢复 | CLI `export/import <file>` 与网页端「备份 / 恢复」：本地 scrypt(N=32768,r=8,p=1) + AES-256-GCM 加密全量主机/凭据/跳板凭据/密钥链私钥，格式互通；口令 12–1024 字节；CLI 支持 `--dry-run`，网页端支持「仅校验」；备份 JSON envelope v1、文件上限 32 MiB、最多 200 主机/100 密钥链、4 跳 |
| 安全与审计 | 可选 TOTP（RFC 6238，HMAC-SHA1，6 位/30 秒，±1 时间窗，每步验证码仅成功使用一次）二次验证；5 分钟内 `X-Step-Up-Token` 有效；连续 5 次错误锁定 5 分钟；Cloudflare 模式固定校验部署管理员邮箱；审计日志每账号最多 200 条、仅操作/目标/时间，无凭据/命令/IP |
| 离线提醒 | 浏览器 `Notification` opt-in；连续 2 次探测离线提醒一次、恢复提醒一次；仅当前页面可见且现有按需探测运行时生效；无 Cron、DO alarm、Web Push 或额外 D1 写入 |
| PWA / 离线外壳 | 生产构建注册 ES Module Service Worker；预缓存同源 HTML 外壳、入口 JS/CSS、manifest 与图标，运行时静态资源缓存上限 120 个；仅缓存同源 GET 静态资源，离线打开只显示已缓存界面与提示，不提供离线 SSH / 文件管理 / Web Push，新版本需用户点击更新后重载 |
| 终端编码 | UTF-8、GB18030、Big5，取决于浏览器支持 |
| 网络目标 | 公网地址、Mesh 地址 `100.96.0.0/12`、经 ProxyJump 链转发的私网目标；Cloudflare Workers 不允许出站 TCP 25；CLI `forward` 的目标由远端 SSH 服务器通过 `direct-tcpip` 连接，受该服务器转发策略约束 |

## 暂不支持

- 旧式 OpenSSL 加密 PEM（`Proc-Type` / `DEK-Info`）。
- P-256/P-384/P-521 以外的 ECDSA 曲线。
- UDP 转发与远程端口转发（`-R`）；CLI `forward` 的 SOCKS5 仅支持无认证 CONNECT，BIND/UDP ASSOCIATE 与不支持的方法会被拒绝，监听仅限回环地址。
- 通用原生 `ssh`、`rsync`、SCP 协议（旧式 `scp -O` 或 `scp -S` exec 模式）命令；Git 仅通过 CLI `git-ssh` 适配器支持智能协议，原生文件客户端仅通过 CLI `edgessh-sftp` 的 SFTP 子系统透传支持 `sftp -S` 与 9+ SFTP 模式 `scp -S`，不等于提供本地 `ssh` 兼容实现。
- SSH 压缩。
- 团队共享主机库。
- 本地账号、密码找回或匿名访问。

## 行为边界

- 地球位置不表示在线状态，也不显示伪造的延迟或在线数。
- 浏览器会话吊销（GitHub 模式）：会话 JWT 含唯一 `jti`；`DELETE /api/auth/session`（网页「安全与审计 → 当前会话 → 退出此设备」）只吊销当前浏览器会话，D1 `revoked_sessions` 仅保存被吊销的 `jti`、账号、到期与吊销时间（Unix 秒），不保存会话内容。该点查合并进现有 `workspace_state` 查询，不增加每请求 D1 往返；无缓存，下一次请求立即生效。过期吊销行在下次吊销或登录时清理，无 Cron/DO alarm/后台任务。旧版无 `jti` Cookie 仍受 `authRevision` 约束，不能单独吊销；`/api/auth/logout` 仍全量吊销并作废全部 CLI 令牌；Cloudflare Access 模式不支持单独退出此设备。已建立的 SSH/WebSocket 会话不会被单会话吊销主动断开。
- CLI 令牌治理（GitHub 模式）：D1 `cli_tokens` 只保存完整令牌的 SHA-256 摘要及名称、操作、可选主机范围、`authRevision`、创建/到期时间与最后使用时间（`last_used_at`，Unix 毫秒）；每个 Worker 请求入口做一次 D1 校验，不在 WebSocket 每帧查库，验证成功时仅在为空或超过 60 秒节流窗口才条件更新一次 `last_used_at`（写入失败不影响鉴权），不新增 Cron/DO alarm 或后台清理；网页创建/撤销令牌写入审计（仅令牌 ID，不含明文或摘要）。每个账号最多 50 个有效令牌，创建时顺带清理过期与旧 revision 行；令牌 1–365 天独立到期、网页撤销立即删除生效、退出登录作废全部（由 `auth.logout` 覆盖）；`manage` 只能配全部主机。CLI 会话票据绑定模式与目标主机/端口/用户名/跳板机链，首个 `connect` 帧校验，避免跨主机或跨模式越权；Cloudflare Access 模式不使用 CLI 令牌。
- 二次验证与审计：TOTP 密钥以 AES-256-GCM（AAD `edgessh:v1:<accountId>:security:<accountId>`）存入 D1 `workspace_security`，不记录在日志或审计中；`workspace_security` 同时保存失败计数、锁定截止时间与已使用的时间步 `lastUsedStep`（每次错误验证码或成功使用验证码时更新一次 D1 行）；同一时间步验证码重放会被拒绝且不计入失败尝试。启用后修改主机的连接目标、认证方式、凭据、证书、指纹、主机 CA 或跳板机链与读取凭据一样需要 `X-Step-Up-Token`。`X-Step-Up-Token` 为 5 分钟短期 HMAC JWT（由 `ENCRYPTION_KEY` 经 HKDF 派生签名密钥），网页只存页面内存、CLI 只存当前进程内存，不写入本地存储或 CLI 配置。敏感操作成功后向 D1 `audit_log` 写入一条记录并清理该账号超出 200 条的旧记录；写入失败只记录服务端错误、不阻止主操作；不记录凭据、私钥、命令、IP 或 User-Agent。打开安全面板按需读取状态与审计，不新增 Cron/DO alarm。
- 离线提醒：偏好保存于浏览器 `localStorage`（`workers-webssh.statusAlerts`），通知内容只为已加载的主机名、离线/恢复状态与探测明细；不写入 D1、不发送到 Worker，也不新增 Cron、DO alarm、Web Push 订阅或后台连接。浏览器关闭、站点数据清除或权限被撤销后不会继续提醒；同一浏览器多标签页各自维护连续计数。
- PWA / 离线外壳：Service Worker 作用域为 `/`，只在生产构建注册，只缓存同源 GET 静态资源（HTML 外壳、`/assets/*`、图标、manifest、favicon 与按需加载的同源静态文件，运行时缓存上限 120 个）；明确跳过 `/api/*`、`/auth/*`、`/cli-auth`、`/_forward/*`、`sw.js`、`pwa-sw-policy.js`、带 `Authorization` / `Range` 的请求与含 `Set-Cookie` 的响应，SSH / SFTP / 进程 WebSocket 不经 Service Worker。缓存不存在浏览器本地存储中，不读取或保存 Cookie、凭据、主机资料；安装时预缓存当前页面引用的哈希资源，离线时导航回退到已缓存外壳（没有缓存时返回 503 离线提示页）。首次打开需在线完成安装后离线外壳才生效；清除站点数据或卸载应用会移除缓存。新 Service Worker 不会自动 `skipWaiting`，已有页面点击更新后才切换并重载，旧 `edgessh-pwa-*` 缓存激活时清理；不支持离线 SSH、文件管理、后台同步、Web Push 或周期同步。
- 首页的收藏与最近连接仅保存在当前浏览器 `localStorage`（主机 ID 及最近连接时间，不含凭据），不写入 D1、不发送 Worker 请求、不跨设备同步；清除站点数据后会重置。命令面板仅在当前页面已加载的主机和操作内搜索，不产生额外网络请求。
- 终端搜索在当前浏览器已有的终端缓冲区和滚动历史中匹配（高亮最多 1,000 个），不发送输入、不产生网络请求；上下跳转仅移动本地选区。终端字号（10–24 px）偏好同样只保存在当前浏览器 `localStorage`。
- 主机行在新标签页打开仅通过路径 `/connect/<主机 ID>` 定位主机，链接不含凭据或令牌；新标签页仍需完成管理员验证，之后只读取该主机并进入连接准备流程，不等待首页主机列表、地球或状态探测；连接开始后地址栏替换为 `/workspace`。主机不存在或已删除时返回 `/` 并只显示提示，不会建立 SSH/DO 会话或产生额外探测。
- 网页端「备份 / 恢复」在浏览器本地以与 CLI 相同的 envelope v1 加解密（scrypt + AES-256-GCM，AAD `edgessh-backup:v1`）：导出顺序调用现有 `/api/keychain`、`/api/keychain/:id/private-key`、`/api/hosts`、`/api/hosts/:id/credentials`、`/api/hosts/:id/jump-credentials` API 读取全部密钥链私钥、主机凭据与逐跳跳板机凭据（最多 200 台主机、100 个密钥链密钥、4 跳），由浏览器下载 `edgessh-backup-*.json`。备份口令只用于本地加解密，不发送给服务端、不写入存储，导入或导出尝试结束后清空口令输入框；备份文件包含明文敏感凭据，需与口令分开保管。恢复读取不超过 32 MiB 的文件，先在本地解密并校验字段白名单、密钥链引用与跳板链深度；「仅校验」不调用写入 API；实际恢复顺序 POST 创建新密钥链并 remap `keychainId`（含嵌套跳板），再顺序 POST 创建主机，不覆盖已有记录，不是事务，失败可能留下部分新密钥或主机。不建立 SSH/DO 会话、不新增 D1 表、Cron 或 DO alarm，写入请求按现有 D1 配额计数。
- SSH 配置导入仅在浏览器本地解析（单次最多 256 KiB、预览最多 200 个具体 Host 别名），只读取 `Host`/`HostName`/`User`/`Port`/`ProxyJump`/`IdentityFile` 元数据，不读取本机私钥、不上传配置文件、不发起 Worker 请求、不写入 D1；`Include`/`Match`/`ProxyCommand` 及其他指令不导入。点击「填入表单」只预填新增主机表单，仍需用户补充凭据并显式保存，保存时每个主机产生一次现有 D1 写入。
- 同一城市的多个点位可能接近，主机列表始终是完整入口。
- Worker 处理明文 SSH 凭据，因此不是端到端加密。
- `workers.dev` 和自定义域名均可作为正式入口，使用所选模式的认证保护。
- 同一个固定来源 IP 白名单通常不适用于 Cloudflare Workers 出站连接。
- 交互终端在无输入、无 PTY 输出且无窗口变化 30 分钟后自动断开，以控制 Workers Free 的 Durable Object duration 配额；心跳 `ping` 不算活动，CLI `exec` / SFTP / 跳板机内部转发不受影响。
- 加密私钥解密的 CPU 成本：OpenSSH 新格式私钥的 bcrypt KDF（纯 JS）默认 16/24 轮单次约 0.2–0.4 秒 CPU，超过 Workers Free 每请求 10ms 上限，建议使用 Workers Paid 或改用无口令私钥（仍由 `ENCRYPTION_KEY` + AES-256-GCM 加密存 D1）；加密 PKCS#8 的耗时主要取决于 PBKDF2 迭代次数（2048 次约 0.7–1.2ms，100000 次约 25ms）。实测与优化见[加密 CPU 实测与优化](/development/crypto-cpu)。
- CLI `exec` 命令是单个字符串，可包含换行，UTF-8 编码后最多 4096 字节且不含 NUL；不申请 PTY，默认 60 秒超时（最多 600 秒），不提供无限时长或无限输出，长任务与超大结果应交给远端 `tmux`/`systemd` 或文件。
- CLI `exec --env KEY=VALUE` 可为每次命令设置 SSH 环境变量（可重复；名称限 `[A-Za-z_][A-Za-z0-9_]{0,63}` 且排除原型保留名，最多 32 项、单值 4096 字节、名称与值合计 8192 字节，值不含 NUL）。服务端在 `exec` 请求前按顺序发送 `env` 请求，是否进入远端进程由 sshd 的 `AcceptEnv`/`SetEnv` 等策略决定；值只保留在当前会话内存，会话关闭时清除，不落盘或写入日志，也不应通过命令行长期传递秘密。
- CLI `exec` 输出默认最多接收 1 MiB；`--max-output` 与连接字段 `maxOutputBytes` 可在 1..64 MiB 配置（服务端省略字段时默认 16 MiB，绝对上限 64 MiB）。输出由 SSH 通道经带首字节标签（1=stdout，2=stderr）的原始二进制 WebSocket 帧透传，不再使用 base64；服务端在客户端处理并确认 512 KiB 后才补充 SSH 本地窗口（`exec_output_ack`），在途输出受通道本地窗口约束。超限会报错并断开，不把截断结果标成成功。
- CLI `exec` 标准输入默认立即 EOF；显式 `--stdin` 或 `--stdin-file` 时默认最多发送 16 MiB，可用 `--max-stdin` 提高到 64 MiB（服务端字段 `maxStdinBytes` 同理，默认 16 MiB、绝对上限 64 MiB）；CLI 按 64 KiB 分块且最多 512 KiB 在途，服务端每帧最多 64 KiB、输入队列最多 1 MiB，并只在写入 SSH 通道后回传确认。读取失败、超限或连接中断会中止本次 `exec`，不重试也不截断后当作成功；该输入不是 PTY，也不能用于响应 keyboard-interactive/MFA 提示。
- CLI `git-ssh`（0.24.0+）是 Git 的 `GIT_SSH_COMMAND`/`core.sshCommand` 适配器，推荐同时设置 `GIT_SSH_VARIANT=simple` 或 `git config ssh.variant simple`。它只接受单行 `git-upload-pack` 或 `git-receive-pack` 命令（UTF-8 ≤4096 字节、不含 NUL/换行；其余命令与自定义 `--receive-pack`/`--upload-pack` 在连接前以 `usage` 拒绝），并把 stdin/stdout/stderr 以原始二进制流经上述有界 `exec` 透传，不申请 PTY、不重试、不续传。默认输入最多 64 MiB、stdout+stderr 输出合计最多 64 MiB（可用 `--max-stdin`/`--max-output` 调低，服务端硬上限 64 MiB），默认及最长时限 600 秒。`--host` 指定已保存的 EdgeSSH 主机，省略时取 Git 远端主机名去掉 `user@`；Git URL 中的 host/user/port 被忽略，凭据、指纹/主机 CA、ProxyJump/Mesh 与 `--agent` 均沿用所选 EdgeSSH 主机。不接受 `--json`、`--stdin`/`--stdin-file`、`--env`、`--retries` 或 `--force`；不支持 Git LFS 的 SSH 鉴权通道和 `git-upload-archive`。
- CLI `forward`（0.26.0+）在一条 forward 模式 SSH 会话上复用现有 `direct-tcpip` 通道，执行器只在内存中桥接本地回环 TCP 与 SOCKS5：`--local LOCAL_PORT:REMOTE_HOST:REMOTE_PORT`、`--socks LOCAL_PORT` 至少一个且可重复（本地端口 0 为临时分配，非 0 端口不可重复；远端主机拒绝空白/控制字符，IPv6 用方括号，远端端口 1..65535），`--bind` 仅允许 `127.0.0.1`/`::1`/`localhost`。就绪行只写 stderr；前台运行，SIGINT/SIGTERM 或 `--timeout`（默认 600、范围 1..600 秒）结束会话并关闭全部本地监听/socket。每会话最多 24 个并发通道，服务端到客户端采用累计确认的 256 KiB 窗口、客户端到服务端采用 256 KiB 信用窗口，单帧最多 64 KiB；本地 EOF 发送 SSH `CHANNEL_EOF`，远端 EOF/close 半关闭并清理 socket。SOCKS5 仅无认证 CONNECT（ATYP IPv4/域名/IPv6），BIND/UDP ASSOCIATE 返回 `0x07`，无方法返回 `0xFF`；不支持 UDP、远程 `-R`、SOCKS5 用户名密码或非回环监听。不接受 `--json`、`--force`、`--stdin`/`--stdin-file`、`--env`、`--retries`；不写 D1 或审计、不创建后台任务/Cron/DO alarm，目标解析与连接由远端 SSH 服务器完成并受其 `AllowTcpForwarding`/`PermitOpen` 约束。
- CLI `edgessh-sftp`（0.27.0+）是 OpenSSH `-S` 适配器：每次调用建立一条现有 `sftp` 模式 SSH 会话与 `/api/sftp` 附件 WebSocket，并在 `sftp` 子系统通道上透传原始字节。Worker 只校验帧长与流控、识别远端 `exit-status`/`exit-signal`，不解析 SFTP 操作或路径，文件权限与访问范围由远端 SSH 账号及 OpenSSH 客户端决定。适配器要求 `-s` 与 `sftp` 子系统，只忽略 OpenSSH 传入的无害传输选项（含 `-o` 形式、`-l`、`-p` 等），拒绝 `-i`、旧式 scp 协议（`scp -O`）、exec 或未知选项；`EDGESSH_HOST` 优先，否则取目标主机名去掉 `user@` 匹配已保存主机，目标中的用户名/端口/`-o` 不参与拨号或认证，仍沿用所选主机的凭据、指纹/主机 CA、ProxyJump/Mesh。单次硬时限 600 秒；客户端输入 256 KiB 信用窗口、单帧最多 64 KiB，服务端输出按 256 KiB 累计确认并补充 SSH 本地窗口；超时/断线/退出返回并关闭会话，不重试、不续传、不落盘、不写 D1/审计、无后台任务；受限 CLI 令牌需要 `sftp` 操作与所选主机。
- keyboard-interactive 每次提示限时 5 分钟，最多 16 轮；CLI `exec` / SFTP 等非交互操作遇到交互提示会明确失败，请改用 `edgessh connect` 或网页终端。
- CLI 退出码与 stderr：`exec` 跟随远端 0..255（无退出码、收到远端信号或越界为 255，远程非零退出仍输出结果 JSON）；CLI 自身错误按 `usage`/`auth`/`remote`/`transfer` 分别返回 2/3/4/5，只写 stderr（`--json` 时单行 `{"error":"...","kind":"..."}`，否则 `edgessh: [kind] ...`）。除 `login` 与交互式 `connect` 外不提示输入，非交互 MFA/agent 错误直接归为 `auth`。stdout 只承载结果/远程输出：`exec --json` 本地失败不写结果对象，`get ... -` 只写文件字节，进度、浏览器 URL、重试提示和错误不进入 stdout；SIGINT/SIGTERM 返回 130/143。
- 配置主机 CA 公钥后，KEX 会优先协商主机证书算法；若服务器未提供主机证书，仍按普通主机密钥流程确认指纹。主机证书验证只在 KEX/Rekey 时执行一次签名、有效期、主机名与 critical options 检查，不增加会话时长或长期通道，适合 Workers Free 配额。
- ProxyJump 最多 4 跳：第一跳必须是公网主机，后续跳板机与最终目标必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 域名，每跳端口独立校验并排除 25，链中不得重复 `host:port`。Worker 只拨号第一跳，后续链路都经上一跳已认证会话的 `direct-tcpip` 通道逐级转发；每跳独立进行 SSH KEX、认证、主机指纹/主机证书校验（`hopIndex` 1 起始）。每跳各占一次握手，仍只使用 1 个出站 TCP socket，不增加 DO 时长系数，适合 Workers Free 配额。
- 递归删除目录会先完整遍历再开始删除；超过 10,000 项或 64 层时不会删除任何内容，符号链接只删除链接本身。遍历后若服务器中途报错，可能已删除部分内容，需要人工核对剩余文件。
- 网页新建文件夹使用类似 `mkdir -p` 的规则：单级相对名称通过 `sftp_mkdir` 创建（同名已存在会失败）；含 `/` 的多级或绝对路径通过 `sftp_mkdirp` 逐段创建，已存在目录跳过，遇同名普通文件或符号链接组件明确拒绝。输入含 `..`、空名称或控制字符时在浏览器本地拒绝且不发送请求；不会创建父路径中缺失的权限或修改已有目录权限。
- 网页目录筛选只按当前目录条目的名称做大小写不敏感的子串匹配，仅影响本地显示，不增加 SFTP 或 DO 请求；筛选时保留仍可见的选中项并让表格/虚拟列表键盘导航只遍历可见条目，选中项被筛掉会清除选择以避免操作隐藏文件。刷新保留筛选，切换目录或断开连接时清空。
- 网页文件列表排序（名称/大小/类型/修改时间）只重排浏览器当前目录已加载的条目，目录始终优先；不改变远端文件、不增加 SFTP/Worker 请求。排序偏好仅保存在当前浏览器 `localStorage`（`workers-webssh.fileSort`），不跨设备同步；无本地存储权限时仍可在当前页面内切换排序。
- 单文件下载服务端与 CLI 上限均为 2 GiB，目录打包 ZIP 下载仍单独限制合计 64 MiB。服务端按 64 KiB 有界预读，同一 SFTP 会话同一时间只允许一个下载/在线文本读取任务，单次下载最长 24 小时，超时或取消会释放文件句柄并返回错误。CLI `get/put` 默认 6 小时、`--timeout` 最多 24 小时（包含认证、建连、重试与续传），默认重试 3 次、`--retries 0..10`；只有连接/传输中断才重试，认证、权限、目标冲突与超限不重试。
- CLI `get HOST REMOTE -` 直接把远端文件原始字节写到 stdout，不创建本地目标或 `.part` 临时文件，仍受 2 GiB 下载上限约束；stdout 只含文件内容，`--json`/`--force` 会被拒绝。连接中断时按已输出偏移续传；本地 stdout 管道提前关闭（如下游命令退出）则立即失败且不重试，stdout 可能已有部分字节，需要重新获取。
- CLI 单文件传输元数据：`get/put` 只接受普通文件，目录、设备、FIFO、socket 等明确拒绝，不做递归或同步删除。新建目标使用源文件普通权限位（0777，剥离 setuid/setgid/sticky）按接收端 umask 裁剪（`put` 用远端 umask，`get` 用本机 umask）；覆盖已有普通文件保留目标原权限（含目标已有特殊位）；不复制 mtime、属主、组、ACL 或 xattr，mtime 落位为当前时间（与未启用 `-p`/`-t` 的 `scp`/`rsync` 默认一致；size/mtime 只用于续传冲突检测）。`get` 只读取普通文件并跟随远端源符号链接；`get --force` 替换本地目标符号链接本身而不写入原链接目标（类似 `rsync`，与 `scp`/`cp` 默认不同）；`put` 在覆盖前用 `lstat` 拒绝远端符号链接、目录或特殊文件，非 `--force` 目标已存在仍拒绝；本地目录或特殊文件在传输前拒绝。权限设置失败会明确报错，不静默降级；旧服务端不回传权限字段时，`get` 新建本地文件维持 0600 私密默认，`put` 新文件沿用服务端默认 umask。需要时间戳、目录或批量同步时，请组合 `tar`/`touch`/`chmod` 等现有工具或使用网页文件管理器。
- 传输续传与重试：网页上传与 CLI `get/put` 在连接中断后会自动重连续传；网页下载直接交给浏览器原生 HTTP 流写入磁盘，前端不缓存文件字节，因此 SFTP 断线后无法续传，会中止当前下载并提示重新发起。上传先写目标目录下的隐藏临时文件（`.cf-webssh-upload-*`），完成时覆盖写用 `posix-rename@openssh.com` 原子替换、非覆盖写再次确认目标不存在并以 SFTP v3 RENAME 落位。CLI 下载从已收字节偏移继续并校验远端文件大小与 mtime，不一致时停止并要求重新发起。网页 SFTP 通道最多重连 4 次（约 13 秒），主 SSH 重连成功后也会尝试恢复上传；CLI `get/put` 默认重试 3 次（`--retries 0..10`，退避 0.5–4 秒）；认证/授权失败、服务端明确拒绝（权限、目标已存在、大小/mtime 冲突、超过限制）不会重试。页面刷新或 CLI 进程退出会丢失本地进度，需要重新发起；被放弃的覆盖上传可能留下 `.cf-webssh-upload-*` 临时文件，确认没有进行中的上传后可手动清理。
- 网页目录递归传输：网页「上传目录」按 `webkitRelativePath` 保留层级，在当前目录下创建以所选目录名为根的远端目录树；浏览器目录选择不包含空目录。网页「下载」目录由服务端递归扫描并流式生成不压缩 ZIP 响应（`<目录名>.zip`，压缩包内以所选目录名为根），浏览器原生下载直接写盘，不在浏览器内存中组装 ZIP；保留空目录条目并跳过符号链接与特殊文件。递归上传复用同一条 SSH/SFTP 会话逐文件续传重试，目录 ZIP 下载在断线或超时后需重新发起；单次最多 10,000 项、64 层，上传合计上限 2 GiB、目录 ZIP 下载合计上限单独为 64 MiB（单文件下载为 2 GiB）。单文件与目录下载默认拒绝覆盖已存在的本地目标，单文件上传默认拒绝覆盖已存在的远端文件、网页确认后才覆盖；递归传输不是镜像或同步工具，不会删除目标中多余的旧文件，也不是事务，中途失败不会回滚已完成的文件或目录，需人工检查并清理部分结果。
- 免费套餐的沙箱（如 instabox free）可能禁止运行 VPN / 隧道客户端，在此类主机上不要安装 `warp-svc` 等 Mesh 节点程序；改用 ProxyJump 或 Cloudflare Access TCP。
- SSH Agent 认证（CLI 专用）：`edgessh --agent` 连接本机 agent（`--agent-socket` 可指定路径，默认读取 `SSH_AUTH_SOCK` 或 Windows OpenSSH 管道 `\\.\pipe\openssh-ssh-agent`）；agent 中只有 1 个受支持原始 key 时自动选择，多个时必须用 `--agent-key <SHA256指纹|comment|base64公钥>` 指定，避免误用。支持 ssh-ed25519、RSA（请求 rsa-sha2-256/512，拒绝旧 ssh-rsa SHA-1 签名）和 ecdsa-sha2-nistp256/384/521；忽略 agent 中的证书 key 与其他类型。签名往返仅在认证阶段进行（每次最多 60 秒，单次请求 base64 数据上限 32 KiB、签名上限 32 KiB），Worker 只持有公钥 blob；私钥永不发送到 Worker/D1/网络。CLI 会校验 server 请求的 key/算法及待签数据必须是当前主机用户的 `publickey` 认证请求且公钥匹配，避免把 agent 变成任意数据签名 oracle。`--agent` 跳过读取主机保存的密码/私钥凭据，不写入主机记录；ProxyJump 目标主机可用（跳板机链仍使用各自已保存凭据，跳板机 hop 暂不支持 agent），也不支持网页终端；认证后仍可出现 keyboard-interactive MFA（`connect` 可交互完成，非交互命令会明确失败）。本机 agent 自身权限与解锁提示由本机 SSH agent 管理，EdgeSSH 不读取或导出私钥。
- CLI 加密备份/恢复：`edgessh export <file>` 收集当前工作区全部主机元数据、主机凭据、逐跳跳板机凭据与全部密钥链私钥（通过现有 `/api/hosts`、`/api/hosts/:id/credentials`、`/api/hosts/:id/jump-credentials`、`/api/keychain`、`/api/keychain/:id/private-key` API），在本地以 `scrypt(N=32768,r=8,p=1,salt)` 派生 32 字节密钥并用 `AES-256-GCM`（12 字节随机 IV、AAD `edgessh-backup:v1`）加密，输出格式 `format:"edgessh-backup", version:1`；文件上限 32 MiB，POSIX 上以 0600 原子落位，已存在文件需 `--force`。`import <file>` 解密并校验格式/KDF/密文认证/字段/密钥链引用后，重建密钥链并 remap `keychainId`（含嵌套跳板链），再创建主机；`--dry-run` 不调用写入 API。口令要求 12..1024 字节且不能含 NUL，通过环境变量 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file`（优先）提供，绝不发送给服务端、不进入 argv；导入不是事务，API/额度错误可能留下部分新密钥或主机（不覆盖已有主机）；服务端重建时用 D1 密钥重新加密。`export/import` 不建立 SSH/DO 会话，只产生受认证 API 请求并计入 Workers 请求配额；网页端「备份 / 恢复」复用同一格式与加密参数，但在浏览器内完成加解密，行为见上方网页端备份边界。
- CLI 二次验证：启用 TOTP 后，涉及读取主机/跳板机凭据或导出私钥的 CLI 请求收到 `403 step_up_required` 时，CLI 读取环境变量 `EDGESSH_STEP_UP_CODE`（当前 6 位验证码，不进入 argv/配置/日志）调用 `POST /api/security/step-up`，将得到的 5 分钟令牌仅缓存在当前 CLI 进程内存并重试一次。缺少或非 6 位数字时以 `auth`（退出码 3）失败；验证码错误或被锁定直接返回服务端错误，不重试敏感请求。
- SFTP 权限修改：网页文件管理器通过 SFTP 控制消息 `sftp_chmod` 修改单个文件或目录权限，权限位只接受整数 0..07777（网页要求 3–4 位八进制数）；网页递归上传/下载/删除始终跳过符号链接；网页权限对话框只对文件/目录条目启用，是否生效取决于远端 SFTP 服务器语义、SSH 账号权限与文件系统，不绕过文件的权限检查；操作复用当前 SFTP 会话，但仍计入 DO 请求与相应会话超时。

需要新能力时，先在 GitHub 提交具体使用场景。不要通过删除公网地址校验、Access 校验或主机指纹确认来实现快捷绕过。
