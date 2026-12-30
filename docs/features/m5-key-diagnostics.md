# 密钥链体检与连接分层诊断（M-5）

网页密钥链新增「一键体检」，主机编辑对话框的「测试连接」新增 TCP → KEX → 认证 → 主机密钥四阶段诊断与修复建议。前端页面与编辑器保持按需动态加载，不增加入口包体积。

## 密钥链一键体检

- **入口**：`GET /api/keychain/diagnostics`（前端密钥链页「一键体检」按钮调用）。
- **逐密钥输出**：密钥名称、类型（`ssh-ed25519` / `ssh-rsa` / `ecdsa-sha2-nistp256|384|521`）、位数、实时计算的 SHA256 指纹、解析状态、口令状态（未设置 / 有效 / 缺失 / 错误）、OpenSSH 用户证书状态（有效 / 临期 / 已过期 / 尚未生效 / 无效）、证书有效期与 `principal`、`keyId`，以及引用该密钥的主机列表（含跳板机链引用）。
- **异常标注**：密文不可解密（`unreadable`）、私钥解析失败（`parse_failed`）、口令缺失或错误（`passphrase_missing` / `passphrase_invalid`）、证书过期 / 临期 / 尚未生效 / 无效 / 与私钥不匹配、指纹与已保存元数据不一致等均以错误或警告条目明确列出，并汇总正常 / 警告 / 异常数量。
- **性能与复用**：类型与位数由 `src/ssh/key-info.ts` 从公钥行解析；带口令的加密私钥沿用保存校验路径交由 `SSH_SESSIONS` DO 解析（bcrypt 派生不在普通 Worker 执行）；主机引用优先读取账户级加密元数据索引，索引缺失或过期时回退解密主机载荷一次并自愈同步。

## 连接分层诊断

- **阶段顺序**：`TCP 连接` → `密钥交换（KEX）` → `身份认证` → `主机密钥`。每个阶段返回 `status`（`ok` / `failed` / `skipped` / `pending`）、`detail` 与失败时的受控 `reason` 码和 `suggestion` 修复建议。
- **服务端信号**：连接流水线在 TCP 建连后发出 `tcp_connected`（带 `stage: "tcp"`），会话状态事件与失败帧附带 `stage` / `errorKind` / `errorCode`；主机密钥校验失败、KEX 协商失败、认证失败与前置凭据/网络错误都会归因到对应阶段。
- **失败分类**：`src/shared/connection-diagnostics.ts` 以确定性规则把网络（DNS、拒绝连接、超时、策略、25 端口）、KEX（SSH 2.0、算法协商、严格 KEX）、认证（用户名/凭据、口令缺失/错误、密钥链缺失、证书、交互验证、多因素）与主机密钥（指纹不匹配、主机证书、签名、拒绝）错误映射为原因码、中文说明与可操作建议；前端 `connection-test.ts` 按事件流累积阶段结果并在主机编辑对话框中展示。
- **可复现**：分类函数与追踪器为纯模块，不依赖 DOM/网络，单测直接覆盖各阶段成功、失败、跳过与修复建议。

## 安全边界

- 体检响应与审计记录不包含私钥、口令、主机密码或命令内容；只输出展示元数据与受控状态枚举。审计新增 `keychain.diagnostics` 动作（仅记录动作、目标类型与来源）。
- 体检会解密密钥载荷校验解析与口令，与读取凭据同属敏感操作：启用 TOTP / Passkey 时沿用现有 step-up 边界（`X-Step-Up-Token`，前端自动弹出二次验证并重试一次），未启用时无需额外验证。连接诊断复用既有连接测试与主机密钥展示边界，不新增凭据读取接口。

## 实现位置

- 后端：`src/accounts/keychain.ts`、`src/backend/connection-pipeline.ts`、`src/backend/session.ts`、`src/backend/durable-object.ts`、`src/ssh/key-info.ts`、`src/shared/keychain-diagnostics.ts`、`src/shared/connection-diagnostics.ts`
- 前端：`frontend/src/features/keychain/page.ts`、`view.ts`、`page.css`、`frontend/src/features/hosts/connection-test.ts`、`editor.ts`、`editor-dom.ts`、`view.ts`
- 测试：`tests/key-diagnostics.test.ts`
