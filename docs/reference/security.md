# 架构与安全边界

EdgeSSH 让个人管理员通过浏览器访问 SSH，但它不会把 Worker 变成“不可信中转”。理解信任边界，是决定是否保存生产凭据的前提。

## 请求路径

```text
Cloudflare Access 或 GitHub OAuth（二选一）
  │ 验证外部身份
  ▼
Worker
  ├─ 校验所选方式的 JWT / 签名 Cookie
  ├─ API：按固定管理员 ID 读取同一份资料
  ├─ D1：读取或写入 AES-256-GCM 密文
  └─ 一次性会话票据
        ▼
Durable Object
  ├─ SSH 传输、认证与终端通道
  ├─ SFTP 辅助通道
  └─ 进程与系统信息通道
        ▼
公网 SSH 服务器 / Mesh 地址（100.96.0.0/12）
        │（ProxyJump 时先经公网跳板机链）
        ▼
内网 SSH 目标（仅 direct-tcpip 通道参数）
```

## 身份边界

Cloudflare 模式不信任单独的邮箱请求头。Worker 使用 `jose` 验证 `Cf-Access-Jwt-Assertion`，并检查：

- RS256 签名。
- Issuer 是否属于配置的 Team Domain。
- Audience 是否匹配当前 Access 应用。
- 有效期。
- 用户 `sub` 与邮箱。

主机 API、会话票据和各类 WebSocket 附着都要求有效身份。

GitHub 模式使用随机 state 与 PKCE S256，向 GitHub 核验当前用户，匹配部署时解析的管理员数字 ID，再签发 Secure/HttpOnly/SameSite=Lax Cookie（30 天）。会话校验签名、issuer、audience、有效期与管理员 ID；不信任 Access Cookie，也不保存 GitHub access token。Cloudflare 模式不接受 GitHub 会话。

CLI 使用与浏览器 Cookie  audience 隔离的 `cli-session` JWT（30 天），同样绑定管理员 ID 与 `authRevision`。`GET /api/cli-token` 仅服务已登录浏览器；`GET /cli-auth` 仅允许随机 `state` 与 `127.0.0.1` / `localhost` 回环回调。网页退出会提升 `authRevision`，同时撤销浏览器与 CLI 会话。

会话是无服务端存储的签名 Cookie。退出清除当前浏览器 Cookie；若 Cookie 被窃取，单次退出不会远程吊销副本，它会在到期后失效。请保护浏览器和部署凭据。

## 数据加密

每条主机记录绑定固定管理员 ID。旧库沿用唯一原所有者，新库使用 `admin`；切换登录来源不重写资料或密文。Worker 使用 AES-256-GCM 加密完整主机资料，包括地址、密码或私钥、服务器指纹和位置。

- 每次加密使用随机 96-bit IV。
- AAD 绑定账户和记录 ID。
- 数据库存储 `v1.<base64 IV>.<base64 ciphertext + tag>` 格式密文。
- 列表响应不返回连接凭据。

`ENCRYPTION_KEY` 丢失后，现有密文无法恢复。直接替换 Secret 不会自动重加密数据。

## 不是端到端加密

Worker 是 SSH 客户端，需要在内存中处理明文连接凭据。以下主体属于信任边界：

- 可以修改 Worker 代码并部署的人。
- 可以读取或修改 Worker Secret 的人。
- 可以修改 GitHub Actions 部署凭据的人。
- Cloudflare 账户本身。

因此，EdgeSSH 适合部署在个人或明确受控的账户中，不应把未知第三方部署当作凭据保险箱。

## 目标地址限制

直连模式下 Worker 会经 Cloudflare DoH 解析目标主机并拒绝私人、回环、链路本地等非公网地址，降低 SSRF 和 DNS 重绑定风险。地理定位服务只接收服务器公网 IP，不接收 SSH 用户名、密码、私钥或命令。

本部署支持两个受控例外，均不会放宽任意公网 SSRF：

- **Cloudflare Mesh + Workers VPC**：`isMeshAddress()` 仅接受 `100.96.0.0/12` 的 IPv4 字面量，不做 DNS 解析，也不接受 IPv6 或域名；Mesh IP 永不发送到地理定位服务，位置来自 Mesh 节点连接的公网出口 IP（`origin_ip`）。
- **公网跳板机链（ProxyJump，最多 4 跳）**：Worker 只经 `assertPublicTarget()` 拨号第一跳公网主机；后续跳板机与最终目标都必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 后缀域名，拒绝公网地址与 Mesh 地址，仅作为上一跳已认证会话上的 `direct-tcpip` 通道参数逐级发送。链中 `host:port` 不得重复，每跳与目标各自独立进行 SSH KEX、认证、主机指纹/主机证书校验（1 起始 `hopIndex`），各跳信任状态互不污染，任一跳失败或取消会清理整条链。建议在每跳跳板机用 `AllowTcpForwarding yes` + `PermitOpen` 限定可达的下一跳或目标。

加密私钥（OpenSSH 新格式 bcrypt KDF + AES-CTR/CBC，或 PKCS#8 PBES2/PBKDF2 + AES-CBC）的口令与私钥一并经 AES-256-GCM 加密存 D1，认证后从内存清零；可选 OpenSSH 用户证书随主机或密钥链凭据保存，使用时会先校验证书内嵌公钥与私钥匹配；不支持旧式 OpenSSL 加密 PEM 与 SSH Agent。

主机证书验证仅在 KEX/Rekey 时执行一次：主机记录或跳板机可选保存 CA 公钥（公钥随主机资料加密存储），配置后客户端优先协商主机证书算法，并校验 CA 签名、有效期、主机名 principal（支持 `*` / `?` 通配）、critical options（拒绝任何未支持的 critical option）与 reserved 字段；RSA CA 仅接受 `rsa-sha2-256` / `rsa-sha2-512`，明确拒绝 `ssh-rsa` SHA-1 证书签名。证书首次出现且通过 CA 验证时无需固定指纹即信任；若已有固定指纹，仍以证书内嵌的普通主机公钥计算指纹并强制匹配，证书续期轮换而不更换主机密钥时不会触发指纹变化。验证不增加会话时长或长期后台通道。

keyboard-interactive / MFA 的提示与用户输入只在当前会话的 Durable Object 内存中处理，不写入 D1 或事件日志；网关下发与回传的控制帧会校验提示 ID、数量、类型与长度。单次提示 5 分钟无响应或会话关闭即中止，最多 16 轮；已保存密码仅在无附加上下文的单密码提示中自动复用一次，partial success 后的后续因素必须由用户输入。

目录递归传输同样按受控路径处理：远端目录名拒绝控制字符、路径分隔符、反斜杠与 `.`/`..` 段，递归遍历只处理服务器列表返回的目录与普通文件，跳过符号链接与特殊文件；下载到本地时逐段校验并核对绝对路径仍位于目标根目录内。网页目录下载在浏览器内组装无压缩 ZIP，ZIP 条目名拒绝绝对路径、`..` 和反斜杠，避免目录穿越。`sftp_mkdirp` 拒绝 `..` 段，并逐级 `lstat` 确认已存在的路径组件是目录而非符号链接或普通文件；不会跟随符号链接写入目标树之外。CLI `mkdir -p` 复用该消息，同样受路径校验与逐级目录检查约束，只能用于 `mkdir`。

CLI 通用 TCP / SOCKS5 转发使用主 WebSocket 的 `tunnel` 模式：仅已认证管理员 CLI 能发送 `tcp_open`，通道 ID、目标主机（域名 / IPv4 / 裸 IPv6，拒绝控制字符、空白和区域 ID）与端口（1..65535）逐项校验；本地监听固定绑定 `127.0.0.1`，SOCKS5 仅无认证 CONNECT，不支持 BIND 或 UDP，因此不能从局域网或公网直接访问本地代理。实际目标连接由远端 SSH 服务器按 `direct-tcpip` 发起，Worker 只负责加密的信道复用与 1 MiB 窗口流控（每会话最多 24 个通道），不额外建立到目标的 Worker 出站 socket；目标范围仍受 SSH 服务器的 `AllowTcpForwarding` / `PermitOpen` 等策略约束。断线、超时或 Ctrl+C 会关闭全部本地监听和隧道 socket。

CLI 反向转发（`-R`）同样复用主 WebSocket 的 `tunnel` 模式：CLI 发送 `tcp_reverse_open`（校验反向 ID、默认 `127.0.0.1` 的绑定地址、`0..65535` 端口）后，Worker 才向 SSH 服务器发送带回复标志的 `tcpip-forward` 全局请求；服务器成功绑定后记录 `boundPort`，最多 24 个注册。收到的 `forwarded-tcpip` 入站通道按已注册的服务器端口匹配，只有匹配成功且并发通道未达上限才接受并回复 `CHANNEL_OPEN_CONFIRMATION`（接收窗口 256 KiB），否则拒绝；随后 Worker 只把该通道接到 CLI 预先为该注册配置的固定本地目标，客户端连接失败或关闭会发送 `tcp_close` 并关闭对应 SSH 通道。Worker 不会把 `-R` 当作开放代理，也不在本地额外监听端口；远端监听的绑定地址和对外可达性由 SSH 服务器策略（`GatewayPorts` / `PermitListen` / `AllowTcpForwarding`）决定，默认仅请求回环地址。非回环绑定可能把 CLI 本机服务暴露给服务器所在网络，属于管理员显式选择的风险，应仅在可信服务器上使用并限制远端访问范围。

CLI `chmod -r` / `chown -r` 的递归遍历在服务端完成：使用 SFTP `lstat`/目录列表，不跟随符号链接，遇到符号链接/特殊项只跳过并计入 `skipped`；目标根若是符号链接或特殊项直接拒绝，避免递归操作越出目标树或改到链接目标。单次最多 10,000 项、64 层，先完整收集再应用 SETSTAT，超限会在修改前失败；应用顺序为文件 → 子目录由深到浅 → 根目录，尽量减少修改目录权限后无法进入子项的问题。权限位仍限 0..07777、属主仍仅数值 uid/gid；chown 省略一侧时逐项用 `lstat` 补全另一侧而不是跟随链接；递归修改不是事务，执行阶段远端错误可能留下部分已修改项，需要人工核对。网页文件管理器的权限对话框仍只对单一路径调用 `chmod`。

SFTP 元数据操作同样走受控的远端 SFTP 通道：`sftp_chmod` 仅接受整数权限位 0..07777，`sftp_chown` 仅接受两个 32 位数值 uid/gid 并由服务端补全省略项（不解析用户名、不执行 `chown` 命令），`sftp_symlink` 的链接路径与目标都限制 4096 字节并拒绝 NUL，`sftp_stat` 默认 `lstat` 不跟随符号链接，`sftp_statvfs` 只有在 SFTP VERSION 公告 OpenSSH `statvfs` 扩展时才会发送 EXTENDED 请求。网页权限对话框只允许 3–4 位八进制权限位修改文件/目录（不提供符号链接 chmod），CLI `chmod`/`chown` 通过 SFTP SETSTAT 修改属性，是否跟随符号链接由服务器语义决定；实际能否改权限/属主/创建链接仍由远端 SSH 账号和文件系统决定；递归上传、下载和删除不跟随符号链接，避免通过元数据或链接写入目标目录之外。所有 SFTP 响应仍经过 JSON 编码与路径校验，不把远端返回值直接插入 HTML。

CLI `sync push/pull` 在写入前先完整遍历双方目录树并计算计划：递归条目名沿用受控校验，远端/本地目标路径都必须留在指定根目录内（`localPathFor` 检查解析后的绝对路径前缀）；符号链接与特殊文件一律跳过，不跟随；文件与目录类型不一致、特殊项冲突或未使用 `--force` 的变化文件会中止整个同步，**存在冲突时不会写入或删除任何内容**；`--delete` 才删除目标侧多余项，删除本地/远端空目录前会检查是否包含冲突或特殊项；`--dry-run` 不执行写入。push 覆盖仍要求服务器支持 `posix-rename@openssh.com`（OpenSSH），非覆盖上传/下载继续使用临时文件或原子落位避免覆盖刚出现的文件；完成上传/下载后通过 SFTP `SETSTAT` 或本地 `utimes` 同步 mtime，不传输或执行任意命令。同步不是双向合并/事务，失败或删除阶段不会回滚已完成项，需由使用者核对。

CLI `cat`（只读文本查看）复用在线编辑器的 `sftp_read_text` 通道：仅经服务端校验并返回 ≤2 MiB 的 UTF-8 文本，前 8 KiB 含 NUL 字节的二进制文件、非法 UTF-8 与超限文件直接拒绝，不把二进制内容转发给终端；只按路径读取、不执行 Shell 命令，不创建本地临时文件，输出不插入 HTML/终端控制序列以外的内容（远端文本本身仍可能含控制字符，Agent 不应无条件信任）。

CLI 只读查找 `find` 复用同一 SFTP 列表通道：只校验并返回服务器列出的条目元数据，不读取文件内容、不修改远端；条目名称、路径、类型（file/directory/symlink/other）、大小、mtime 与权限均按既有校验解析，`--name` 模式长度上限 128 字节并转义为字面正则，不执行任意代码/正则；符号链接与特殊项只报告、不递归进入，避免目录穿越或环路；单次最多扫描 10,000 项/64 层，遇到服务器截断列表会停止并标记 `truncated: true`，不静默给出完整结果。

CLI 加密备份（`export/import`）在本地处理敏感数据：导出时从受认证的既有 API 获取主机/跳板凭据与密钥链私钥，立即在 CLI 本机以强口令派生密钥（`scrypt N=32768,r=8,p=1`、16 字节盐）并用 `AES-256-GCM`（随机 12 字节 IV、认证 tag、AAD `edgessh-backup:v1`）加密，只有密文写入备份文件（POSIX 0600、临时文件原子 rename）；口令仅来自 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file`，不进入 argv、配置、日志、备份文件或网络请求。导入时严格校验 envelope 版本/KDF 参数/密文认证/字段白名单/大小限制/密钥链引用，防止原型污染式字段或缺失 keychain 引用；只通过既有 `/api/keychain` 与 `/api/hosts` 写入，服务端重新校验并用 D1 密钥重新加密；`--dry-run` 不写任何资源。备份文件等同全部主机与密钥链秘密的离线副本，必须使用强口令、与口令分开保管并限制文件权限；弱口令可被离线暴力破解，导入非事务、失败可能部分创建。不会导出 CLI 登录令牌/cookie 或 Durable Object 数据，也不改变单管理员信任边界。

CLI SSH Agent 认证（`--agent`）只把本机 agent 中的公钥 blob 与签名结果带到 Worker，私钥始终留在用户本机 SSH agent 中，不写入 CLI 配置、D1 或 Worker 内存；Worker 仅发送待签名的 SSH 认证请求数据，CLI 会校验该数据必须是针对当前用户名、所选公钥、`ssh-connection` 和所选算法构造的 `publickey` 认证请求，且只能使用已选择的本机 key 签名（RSA 仅允许 `rsa-sha2-256`/`rsa-sha2-512`，拒绝旧 `ssh-rsa` SHA-1）。CLI 不读取目标主机存储的密码/私钥凭据，也不把这些凭据发送给 Worker；ProxyJump 目标主机可用 agent，跳板机各 hop 仍使用其已保存的独立凭据（agent 不用于跳板机 hop），目标凭据与跳板机凭据仍是不同信任边界。agent 签名请求限时 60 秒、数据/签名大小有上限。信任边界仍是用户自己的 EdgeSSH Worker 能够请求该 key 为当前主机的 SSH 用户公钥认证请求签名，因此只应对可信站点使用 `--agent`；本机 agent 的解锁、key 权限与用户确认由用户的 SSH agent 管理。

## 会话边界

每个 SSH 会话由 Durable Object 隔离。浏览器使用一次性票据建立主 WebSocket，辅助通道使用附着令牌，并校验同源请求。交互终端连续 30 分钟无输入、无输出且无 resize 时自动断开，心跳 `ping` 不算活动；`exec`/SFTP/跳板机内部转发会话不受此限制。

## 操作建议

- Access 策略或 GitHub 管理员配置只允许明确管理员身份。
- SSH 使用低权限专用账号或密钥。
- 定期撤销不再使用的 Cloudflare Token。
- 不在日志、截图、Issue 中泄露凭据或 Access 信息。
- 真实操作前核对服务器指纹。
