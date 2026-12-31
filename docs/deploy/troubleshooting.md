# 常见部署问题

先找到失败发生在哪一层：GitHub Action、Cloudflare 资源、Access 身份、Worker Secret，还是 SSH 目标。不要通过关闭认证或放宽网络限制来绕过问题。

## Action 找不到账户或认证失败

检查：

- Token 是否限定到一个账户；可访问多个账户时用 `CLOUDFLARE_ACCOUNT_ID` Variable 指定。
- `CLOUDFLARE_API_TOKEN` 是否保存为 GitHub Secret。
- Token 的 Account Resources 是否包含该账户。
- Token 是否过期、撤销或复制不完整。

## D1 创建或 migration 失败

常见原因：

- Token 缺少 Account `D1: Edit`。
- `D1_DATABASE_NAME` 含不支持字符。
- 同一账户中存在名称冲突但权限不足以读取。
- 上一次并发部署仍在运行。

不要手工把某个 D1 ID写进 `wrangler.toml`。部署脚本会按数据库名称解析 ID，并只写入 runner 的临时配置。

## 自定义域名绑定失败

确认：

- `CUSTOM_DOMAIN` 只有纯主机名，不带 `https://`、路径或通配符。
- 域名已接入同一个 Cloudflare 账户。
- Token 具有 `Account → Workers Scripts → Edit`；Workers 自定义域名由该权限覆盖，不需要 Zone 权限。
- Access 应用（Cloudflare 模式）与 `CUSTOM_DOMAIN` 使用相同主机名。

独立预览 Worker 还要核对 `PREVIEW_DOMAIN` 为纯主机名、位于同一账户，并且主站与预览跨 site；同站预览会被界面拒绝。部署报 `10196` 时检查主部署 Token 的 **Connectivity Directory, Accounts：管理员（Admin）**（仅 Mesh VPC 绑定需要）。

## Action 成功，但打开后返回 503

确认最新一次 Deploy 成功，然后检查当前模式：

- GitHub：Actions 中已配置正确的 Client ID/Secret 与 `GH_ADMIN`，Worker 中有 Client Secret。
- Cloudflare：Worker 中已有自动获取的 Team Domain/AUD，对应实际入口的应用。
- 两种模式都必须保留原 `ENCRYPTION_KEY`；不要为了修复 503 生成新密钥。

运行时 Secret 持久保存在 Worker。无需把自动生成的值复制回 GitHub，也不要手工维护另一套配置。

## GitHub 登录失败

- callback 必须精确为 `https://实际入口/auth/callback`。
- Client ID 与 Secret 必须来自同一个 OAuth App。
- `GH_ADMIN` 是个人用户名，不是邮箱或组织名；只允许这个账号登录。
- 回调 code/state 过期时，回到首页重新登录，不重复使用旧回调 URL。
- 若仍先弹 Access，按[切换登录方式](/deploy/switch-login)解除旧入口保护。

## 页面先登录，之后提示 Access 已失效

通常是 `ACCESS_AUD` 来自另一个应用，或 `ACCESS_TEAM_DOMAIN` 属于另一个 Zero Trust 组织。重新从当前自定义域名对应的 Self-hosted 应用复制 AUD。

## 主机能保存但连接超时

检查目标层：

- 主机名是否解析到公网地址。
- SSH 服务端口是否正确。
- 目标防火墙是否允许外部连接。
- 云服务商安全组是否开放对应端口。
- 目标是否只允许固定来源 IP。Cloudflare Workers 出站地址不适合传统固定 IP 白名单。

不要把 `CONNECT_TIMEOUT_MS` 调得很大来掩盖网络不可达。默认 10 秒足以区分正常连接与大多数路由问题。

## 结构化日志排障

连接失败、算法协商、SFTP/转发错误与 DO WebSocket 关闭都会输出单行 JSON 日志（`event`/`stage`/`errorKind`/`errorCode`/`retryable`/`hostHash`/`durationMs` 等字段），不含主机地址、凭据、路径或命令内容：

- 默认未开启持久化：用 `npx wrangler tail <Worker名称> --status error` 或去掉过滤查看实时 JSON 行。
- 需要在 Cloudflare 面板按字段筛选与聚合时，按 [Cloudflare 日志与计费](https://github.com/lunnlew/EdgeSSH/blob/main/DEPLOYMENT.md#cloudflare-日志与计费) 设置 `OBSERVABILITY_ENABLED=true` 并重新部署，排障结束后删除该 Variable 再部署关闭。
- 常见查询：`event = "ssh.connection_failed"` 看失败阶段与 `errorKind`；`event = "ssh.connection_ready"` 按 `kex`/`cipherC2S`/`hostKeyAlgorithm` 看算法分布；`event = "ssh.session_closed"` 按 `closeReason`/`closeCode` 看空闲超时/远端关闭/认证失败；`event = "sftp.operation_failed"` 与采样的 `sftp.operation_completed` 估算 SFTP 错误率；`event = "ws.closed"` 看客户端断开与 DO 重启（`1012`）。
- 日志字段与采样策略详见 [Cloudflare 日志与计费](https://github.com/lunnlew/EdgeSSH/blob/main/DEPLOYMENT.md#cloudflare-日志与计费)。分享日志前仍应移除完整查询字符串、Cookie、令牌等敏感信息；日志本身不会输出这些字段。

## 私钥认证失败

支持的密钥类型为 Ed25519、RSA、ECDSA P-256/P-384/P-521，私钥格式包括：

- OpenSSH 新格式（`-----BEGIN OPENSSH PRIVATE KEY-----`）：带口令的加密私钥使用 bcrypt KDF + aes128/192/256-ctr/cbc。
- PKCS#1 RSA（`-----BEGIN RSA PRIVATE KEY-----`）与 SEC1 EC（`-----BEGIN EC PRIVATE KEY-----`）。
- PKCS#8（`-----BEGIN PRIVATE KEY-----`）与加密 PKCS#8（`-----BEGIN ENCRYPTED PRIVATE KEY-----`，PBES2 + PBKDF2-HMAC-SHA1/256/384/512 + AES-128/192/256-CBC）。

带口令的加密私钥需填写「私钥口令」。

如需证书登录，请额外填写「SSH 证书」：仅支持 OpenSSH 用户证书（类型名以 `-cert-v01@openssh.com` 结尾），证书内嵌公钥必须与私钥匹配；CA 签名、有效期与 principal 由服务端校验，客户端不上送不匹配的证书。

如果服务器使用 OpenSSH 主机证书，请在主机高级设置（或跳板机配置）填写「主机 CA 公钥」——单行 `ssh-keygen -L` 中 Signing CA 对应的普通公钥，例如 `ssh-ed25519 AAAA...`、`ecdsa-sha2-nistp256 AAAA...` 或 `ssh-rsa AAAA...`。仅支持 Ed25519、ECDSA P-256/P-384/P-521 和支持 SHA-256/SHA-512 签名的 RSA CA；证书必须当前有效、主机名匹配 principal（可使用 `*` / `?` 通配）、不含 critical options，且不能使用 SHA-1（`ssh-rsa`）证书签名。配置 CA 后仍可连接普通主机密钥服务器，届时会回落到首次指纹确认流程。

不支持：

- 旧式 OpenSSL 加密 PEM（带 `Proc-Type` / `DEK-Info` 头，EVP_BytesToKey）；请先执行 `openssl pkcs8 -topk8 -v2 aes-256-cbc` 转成加密 PKCS#8。
- P-256/P-384/P-521 以外的 ECDSA 曲线。
- 证书内嵌公钥与私钥不匹配的用户证书、SHA-1 RSA 主机证书签名。
- SSH Agent：网页端不支持；CLI 可通过 `--agent` 使用本机 SSH Agent（跳板机 hop 本身仍只使用已保存凭据）。

需要多轮交互的 MFA 登录（keyboard-interactive）由网页终端、连接测试、端口转发弹窗和 CLI `connect` 支持；CLI `exec` / SFTP 等非交互操作遇到交互提示会明确失败，请改用 `edgessh connect` 或网页终端。

加密私钥口令错误会明确提示 `Incorrect private key passphrase`；先在受信任终端用同一账号和密钥验证目标，再核对私钥格式与口令。

带口令的 OpenSSH 新格式私钥使用 bcrypt KDF（`ssh-keygen` 默认 16/24 轮），纯 JS 下单次解密约需 0.2–0.4 秒 CPU，会超过 Workers Free 每请求 10ms 的 CPU 上限并可能以 CPU 超限失败。请改用 Workers Paid 计划，或改用无口令私钥（EdgeSSH 仍会用 `ENCRYPTION_KEY` 以 AES-256-GCM 加密存入 D1）；降低 `ssh-keygen -a` 轮数也仍会超出 Free 额度。加密 PKCS#8 的耗时主要取决于 PBKDF2 迭代次数（默认 2048 次约 1ms；100000 次约 25ms），高迭代次数同样可能超限。实测数据与优化说明见[加密 CPU 实测与优化](/development/crypto-cpu)。

## CLI 登录、令牌与协议不匹配

- GitHub 模式 `edgessh login` 通过浏览器完成授权并用本机回环回调兑换不透明 CLI 令牌；令牌过期、被网页撤销、退出登录（提升 `authRevision` 作废全部 CLI 令牌）或超出主机/操作范围时会报 `auth`。重新执行 `edgessh login --url <站点>` 或在网页「安全与审计 → CLI 令牌」创建新令牌，经 `--token` / `EDGESSH_TOKEN` 传入。旧版 CLI 0.24.0 及更早使用的签名 JWT 不再接受，CLI 与服务端需成对更新。
- `edgessh logout` 只清理本地站点、令牌、指纹、认证模式缓存和本地 Access token 缓存文件，不撤销服务端令牌，也不删除 cloudflared 共享缓存。
- 受限令牌访问范围外主机、缺少 `connect`（`forward` 使用）或 `sftp`（`edgessh-sftp` 使用）操作、或票据模式与目标不匹配时会被服务端拒绝；请在网页调整令牌或改用具备权限的令牌。
- CLI 0.25.0+ 的令牌治理、0.26.0+ 的 `forward`、0.27.0+ 的 `edgessh-sftp` 都要求配套更新的服务端；出现未知协议、`exec` 输出异常或缺少新命令时，先确认 CLI 与服务端版本匹配。

## CLI 本地转发或原生 sftp 适配失败

- `edgessh forward` 仅监听 `127.0.0.1` / `::1` / `localhost`；本地转发（`--local`/`--socks`）目标由远端 SSH 服务器解析并连接，受其 `AllowTcpForwarding` 与 `PermitOpen` 约束，连接被拒时先检查远端 sshd 策略，而不是放宽本地监听地址。SOCKS5 仅支持无认证 CONNECT，UDP 与 SOCKS5 用户名密码认证不支持；单次默认/最长 600 秒，用完后 Ctrl+C 退出。
- CLI 0.28.0+ 的 `--remote` 反向隧道（`ssh -R` 等价）由远端 sshd 经 `tcpip-forward` 监听：绑定受远端 `AllowTcpForwarding`、`PermitListen` 与 `GatewayPorts` 约束，绑定被拒（含 `GatewayPorts no` 拒绝非回环绑定）时整个运行以 `[remote]` 4 明确失败，请调整远端 sshd 策略或改用默认回环绑定，不要试图绕过；桥回本机的 `--remote` 目标仅限回环/内网地址（`localhost`、`127.0.0.0/8`、`::1`、`10/8`、`172.16/12`、`192.168/16`、`fc00::/7`），公网目标被 CLI 与 DO 双侧拒绝。退出、断线或超时后 sshd 自动释放全部监听端口。
- `edgessh-sftp` 仅支持 OpenSSH `sftp -S` 与 OpenSSH 9+ 的 SFTP 模式 `scp -S`；拒绝 `-i`、旧式 scp 协议（`scp -O`）、exec 或未知参数，单次硬时限 600 秒、不重试/不续传。目标主机名无法唯一匹配 EdgeSSH 主机时，用 `EDGESSH_HOST=<主机 ID 或唯一名称>` 指定；大文件或长时间传输改用 `edgessh get/put`。
- 网页端口转发的 `isolated` 模式提示未部署预览 Worker 时，运行 Actions「部署预览 Worker」并按跨 site 要求填写 `PREVIEW_DOMAIN`；普通 `Deploy` 不会创建或更新预览 Worker。`trusted` 同源页面不是沙箱，只用于可信目标。
- 网页端口转发支持 HTTP/SSE 与同源 WebSocket，但上游仅支持 `http://127.0.0.1:<port>`：若远端服务只监听 HTTPS 或返回 TLS 握手错误，Worker 不会降级证书校验或做明文代理；请改为转发远端本地 HTTP 端口，或使用 CLI `edgessh forward` 建立本地隧道后由本机客户端处理 TLS。WebSocket 升级被 403 拒绝时，确认页面通过同一预览 origin 的 `ws://` 发起（浏览器会发送匹配的 Origin），且未受跨站策略或 Service Worker 干扰；410 表示转发授权已停止或过期。

## 怎样提交有效 Issue

提供：

- 失败所在步骤。
- Action 步骤名称与脱敏错误信息。
- 浏览器、操作系统和目标 SSH 服务类型。
- 能稳定复现的最少步骤。

不要提供密码、私钥、API Token、Access JWT、Cookie、Team Domain、AUD、未脱敏 IP 或完整 Action 日志。
