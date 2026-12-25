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

- `CUSTOM_DOMAIN` 只有纯主机名。
- 域名所在 Zone 已接入同一个 Cloudflare 账户。
- Token 的 Zone Resources 包含这个 Zone。
- Access 应用与 `CUSTOM_DOMAIN` 使用相同主机名。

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
- SSH Agent。

需要多轮交互的 MFA 登录（keyboard-interactive）由网页终端、连接测试、端口转发弹窗和 CLI `connect` 支持；CLI `exec` / SFTP 等非交互操作遇到交互提示会明确失败，请改用 `edgessh connect` 或网页终端。

加密私钥口令错误会明确提示 `Incorrect private key passphrase`；先在受信任终端用同一账号和密钥验证目标，再核对私钥格式与口令。

## 怎样提交有效 Issue

提供：

- 失败所在步骤。
- Action 步骤名称与脱敏错误信息。
- 浏览器、操作系统和目标 SSH 服务类型。
- 能稳定复现的最少步骤。

不要提供密码、私钥、API Token、Access JWT、Cookie、Team Domain、AUD、未脱敏 IP 或完整 Action 日志。
