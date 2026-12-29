# EdgeSSH 安全政策

## 支持的版本

| 版本 | 状态 |
| --- | --- |
| `main`（最新） | ✅ 接收安全修补与漏洞修复 |
| 最新正式 Release（CLI 标签 `cli-v*` 对应 `@karoy/edgessh`） | ✅ 接收安全修补 |
| 旧分支 / 旧版本 | ❌ 不再接收安全修补，建议升级至最新 `main` 或最新 Release |

## 漏洞报告

请通过 GitHub Security Advisories 的 **“Report a vulnerability”** 私密报告提交安全问题（仓库主页 → Security → Report a vulnerability）。这是优先且唯一的官方披露渠道；本仓库**不公布独立的安全联系邮箱**，请勿通过公开 Issue 或邮件披露漏洞细节。

- 在补丁发布前，请勿公开讨论或披露漏洞细节。
- **禁止在生产环境或真实 SSH 主机上做破坏性测试**（例如针对非你自己所有的目标做 SSRF 探测、爆破或拒绝服务测试）。安全验证只限你自己部署、自己控制的 EdgeSSH 实例。
- 响应预期：维护者会在收到报告后 **5 个工作日内确认**，并在合理时间内给出初步评估与修复计划；修复后通过 Release note 与公告同步。

## 安全模型摘要

EdgeSSH 是运行在 Cloudflare Workers（Durable Object + D1）上的单管理员 WebSSH/SFTP 工作台。安全模型要点：

- **身份**：Cloudflare Access（固定管理员邮箱 + `jose` JWT RS256 校验）或 GitHub OAuth PKCE + 30 天 `jti` Cookie，二选一；无注册、无本地账号、无多租户。
- **令牌**：CLI 不透明令牌在 D1 中仅保存其 SHA-256 摘要，带操作与主机范围、独立有效期（1–365 天）、单账号最多 50 个；浏览器会话 Cookie 为 Secure/HttpOnly/SameSite，带唯一 `jti` 并支持单设备吊销。
- **二次验证**：可选 TOTP、Passkey（WebAuthn，标准 WebCrypto 验签、signCount 防重放）与一次性恢复码（仅存哈希、用后作废）；启用后敏感操作要求 5 分钟 `X-Step-Up-Token`，连续 5 次失败锁定 5 分钟；注册 Passkey 后 GitHub 网页登录需二次验证，无 Passkey 时回退普通登录。
- **数据**：主机密码、私钥（含加密私钥口令）经 AES-256-GCM 加密后存入 D1，`v2 kid` 多密钥版本化，通过 `npm run rotate:encryption` 轮换。**不是端到端加密**——Worker 是 SSH 客户端，会在内存中处理明文凭据，只应部署在你自己信任并掌控的 Cloudflare 账户中。
- **网络**：Worker 出站按公网目标校验（拒绝私网/回环/链路本地），受控例外仅限 Cloudflare Mesh、ProxyJump 链与 CLI 本机回环转发；端口转发默认只做 HTTP/SSE，并严格过滤 Origin/头部。
- **审计**：敏感操作写入 D1 审计日志（操作/目标/时间/来源类别，不含凭据、命令、Cookie、IP），默认每账号保留最近 200 条（可配 50–1000，数据库硬上限 1000），支持 JSON/CSV 导出。

详细威胁模型、信任边界、已接受残余风险、运维 runbook 与安全响应清单：[威胁模型与安全基线](docs/reference/threat-model.md)。

## 范围外

- 针对第三方主机或非你控制的 Cloudflare 账户的入侵测试；
- 公开披露尚未修复的安全漏洞。

## 致谢

首份安全报告收到后，这里将列出报告者姓名/昵称（经同意）。