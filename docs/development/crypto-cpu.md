# 加密 CPU 实测与优化

本页记录纯 TS / WebCrypto 加密路径在 Node 与本地 workerd（Miniflare，与 `wrangler dev` 同运行时）上的实测数据、T-08 的安全等价优化，以及 bcrypt KDF 在 Workers Free CPU 配额下的建议。

## 结论

- **真正的 CPU 瓶颈是 OpenSSH 新格式加密私钥的 bcrypt KDF**：`rounds=16` 单次派生在 Node / 本地 workerd 约需 180–225ms，是 Workers Free 每请求 10ms CPU 上限的约 18–22 倍；即使 `ssh-keygen -a 1` 也约 13.7ms（Node），仍超过 10ms。Workers Free 无法可靠使用带口令的 OpenSSH 私钥。
- **SSH 传输加密已在 WebCrypto**：`SSHAESCTRCipher` / `SSHAESGCMCipher` 1 MiB 加解密在 Node 约 0.7–1.3ms（约 0.8–1.5 GiB/s），本地 workerd 约 2–3ms；同负载纯 TS aes-js CTR 需约 25–28ms。
- **T-08 替换了可安全等价的纯 TS 路径**：OpenSSH 私钥的 `aes*-ctr` 与 PKCS#8 PBES2 的 AES-CBC 改用 WebCrypto；OpenSSH 私钥的 `aes*-cbc` 因使用递增计数器填充（1,2,…,N）而非 PKCS#7，WebCrypto 会直接抛错，继续保留纯 TS `aes-js`。
- **加密 PKCS#8 通常可在 Free 计划内完成**：默认 PBKDF2 2048×SHA-256 约 0.7–1.2ms；迭代次数 100000 时约 24–26ms，会超过 Free 10ms。OpenSSL 3 默认的 600000 次更高。
- 全部替换保持线缆协议、密钥格式与安全强度不变，并有与纯 TS 实现的逐字节一致性测试及 workerd 测试覆盖。

## 基准脚本

```bash
# Node 基准（默认）
npm run bench:crypto

# 额外在本地 workerd（Miniflare）中测一遍
node --experimental-strip-types scripts/bench-crypto.mjs --workerd

# bcrypt rounds 扫描（1/2/4/8/16）
node --experimental-strip-types scripts/bench-crypto.mjs --rounds-scan

# 机器可读输出
node --experimental-strip-types scripts/bench-crypto.mjs --json
```

- 脚本：`scripts/bench-crypto.mjs`；夹具全部在运行时用 `ssh-keygen` / Node `crypto` 现场生成到临时目录，用完即删。
- 基准环境：Windows 11 x64（AMD64）、Node.js v24.3.0；OpenSSH `ssh-keygen` 显式 `-a 16`（部分新版 OpenSSH 默认轮数已改为 24）。
- 每项重复多次（bcrypt 5 次，AES 1 MiB 7 次，小操作 15–100 次），下表取**中位数**；不同机器与负载会有差异。
- workerd 数据为本地 Miniflare 的墙钟时间（含 WebCrypto 异步调度与 HTTP 边界），**不等于 Cloudflare 生产 CPU 计量**，仅用于确认 Node 与 workerd 同量级。workerd 的 `performance.now()` 分辨率较粗，脚本对亚毫秒操作做了批量计时。

## 实测数据

### Node.js v24.3.0（优化后）

| 操作 | 中位 ms | 平均 ms | 吞吐 / 说明 | 对照 10ms CPU |
| --- | ---: | ---: | --- | --- |
| `bcryptPbkdf`（rounds=16，派生 48B，KDF 部分） | 224.7 | 224.3 | — | 22.5× |
| OpenSSH 加密私钥完整解析（ed25519 · aes256-ctr，144B 私钥段） | 218.3 | 215.9 | 含 bcrypt | 21.8× |
| OpenSSH 加密私钥完整解析（RSA-2048 · aes256-ctr，960B 私钥段） | 212.8 | 212.5 | 含 bcrypt | 21.3× |
| OpenSSH 加密私钥完整解析（ed25519 · aes256-cbc，144B 私钥段） | 218.1 | 217.0 | 含 bcrypt | 21.8× |
| OpenSSH aes256-ctr 私钥段 AES 解密：纯 TS aes-js（144B） | 0.0141 | 0.0217 | 9.7 MiB/s | 0.001× |
| OpenSSH aes256-ctr 私钥段 AES 解密：WebCrypto AES-CTR（144B） | 0.0467 | 0.0479 | 2.9 MiB/s（单次异步调度开销 > 解密本身） | 0.005× |
| OpenSSH aes256-cbc 私钥段 AES 解密：纯 TS aes-js（144B，自定义填充） | 0.0085 | 0.0153 | 16.2 MiB/s | 0.001× |
| `SSHAESCTRCipher.init`（AES-128-CTR importKey） | 0.0076 | 0.0084 | 单次初始化 | 0.001× |
| `SSHAESCTRCipher.encrypt` 1 MiB（WebCrypto） | 0.8712 | 0.9260 | 1147.8 MiB/s | 0.09× |
| `SSHAESCTRCipher.decrypt` 1 MiB（WebCrypto） | 0.8808 | 0.9575 | 1135.3 MiB/s | 0.09× |
| `SSHAESGCMCipher.encrypt` 1 MiB（WebCrypto） | 0.9967 | 1.045 | 1003.3 MiB/s | 0.10× |
| `SSHAESGCMCipher.decrypt` 1 MiB（WebCrypto） | 1.267 | 1.279 | 789.1 MiB/s | 0.13× |
| 纯 TS aes-js CTR 1 MiB（对照：未用于传输） | 27.56 | 27.73 | 36.3 MiB/s | 2.76× |
| 加密 PKCS#8 解析（ed25519 · AES-256-CBC · PBKDF2 2048×SHA-256） | 0.6978 | 0.7106 | — | 0.07× |
| 加密 PKCS#8 解析（RSA-2048 · AES-256-CBC · PBKDF2 2048×SHA-256） | 0.7583 | 0.7748 | — | 0.08× |
| PBKDF2-HMAC-SHA256（2048 次，派生 32B，等效 KDF 部分） | 0.5437 | 0.5447 | — | 0.05× |
| 加密 PKCS#8 解析（RSA-2048 · PBKDF2 100000×SHA-256） | 24.48 | 24.72 | — | 2.45× |
| AES-CBC 解密 64B（ed25519 典型密文）：纯 TS | 0.0253 | 0.0283 | — | <0.01× |
| AES-CBC 解密 64B（ed25519 典型密文）：WebCrypto | 0.0371 | 0.0404 | 异步调度开销为主 | <0.01× |
| AES-CBC 解密 1232B（RSA-2048 典型密文）：纯 TS | 0.0420 | 0.0530 | — | <0.01× |
| AES-CBC 解密 1232B（RSA-2048 典型密文）：WebCrypto | 0.0342 | 0.0368 | — | <0.01× |

bcrypt rounds 扫描（Node，派生 48B）：`rounds=1` 13.65ms、`rounds=2` 27.14ms、`rounds=4` 54.65ms、`rounds=8` 110.4ms、`rounds=16` 223.1ms（近似线性）。

### 本地 workerd（Miniflare）近似测量

| 操作 | 中位 ms（一次采样） | 说明 |
| --- | ---: | --- |
| `bcryptPbkdf`（rounds=16，48B） | 182–218 | 与 Node 同量级；多次运行波动约 ±10% |
| OpenSSH 加密私钥完整解析（ed25519 · aes256-ctr） | 181–232 | 由 bcrypt 主导 |
| OpenSSH 加密私钥完整解析（ed25519 · aes256-cbc） | 186（另一次采样 423，抖动较大） | 纯 TS CBC 解密本身 <0.1ms |
| OpenSSH aes256-ctr 私钥段 AES 解密：纯 TS / WebCrypto | 0.008 / 0.004 | 载荷仅 144B，均远小于 1ms |
| `SSHAESCTRCipher` 1 MiB 加密 / 解密（WebCrypto） | 2–3 / 2–3 | 约 300–500 MiB/s（本地墙钟，含异步与 HTTP 开销） |
| 纯 TS aes-js CTR 1 MiB（对照） | 27 | 未用于传输 |
| 加密 PKCS#8 解析（RSA-2048 · PBKDF2 2048×SHA-256） | 0.8–1.2 | 与 Node 同量级 |

### 优化前后对比

| 路径 | 优化前（基线 `2a5b957`） | 优化后 |
| --- | --- | --- |
| OpenSSH aes256-ctr 私钥段解密 | 纯 TS aes-js | WebCrypto AES-CTR |
| OpenSSH aes256-cbc 私钥段解密 | 纯 TS aes-js | 保留纯 TS（自定义填充不兼容 PKCS#7） |
| PKCS#8 PBES2 AES-CBC 解密 | 纯 TS aes-js | WebCrypto AES-CBC（PKCS#7） |
| OpenSSH 加密私钥完整解析（rounds=16） | 约 205–217ms（Node） | 约 213–218ms（Node） |
| 加密 PKCS#8 解析（PBKDF2 2048） | 约 0.63–0.70ms（Node） | 约 0.70–0.76ms（Node） |
| AES-CBC 1232B 解密（单次） | 0.036ms（纯 TS） | 0.020–0.034ms（WebCrypto） |
| AES-CTR 1 MiB 解密 | 22–28ms（纯 TS，仅作对照） | 0.7–0.9ms（WebCrypto；传输路径本已使用） |

说明：OpenSSH 私钥完整解析的耗时 99% 以上来自 bcrypt KDF，AES 部分只有十几到几十微秒，因此整段解析的优化前后差异在噪声范围内。WebCrypto 对**很小的单次载荷**（144B 私钥段、64B CBC 密文）会多出约 0.01–0.03ms 的异步调度开销，随载荷增大迅速转为优势（1 MiB 快约 15–40 倍）。保留纯 TS 的 OpenSSH CBC 路径只处理约 144B–2KB 的私钥段，耗时同样远小于 0.1ms。

## 已做的改动

- 新增 `src/ssh/aes-webcrypto.ts`：`aesCtrDecrypt`（AES-CTR，`length: 128` 即整块 128 位大端递增，与 RFC 4344 / OpenSSH counter 语义一致）与 `aesCbcDecryptPkcs7`（AES-CBC + 标准 PKCS#7）。
- `src/ssh/openssh-key.ts`：`aes*-ctr` 私钥段改用 `aesCtrDecrypt`；`aes*-cbc` 保留 `aes.ts` 纯 TS 实现，并在注释中说明原因。
- `src/ssh/pem-key.ts`：加密 PKCS#8 的 AES-CBC 改用 WebCrypto，解密/去填充失败统一映射为 `Incorrect private key passphrase`；PBKDF2 与口令导入原本已使用 WebCrypto。
- `src/ssh/aes.ts`：保留原文件（仅 OpenSSH `aes*-cbc` 使用），头部注释注明现状；算法与查找表未改动。
- `src/ssh/crypto.ts`：`SSHAESCTRCipher` / `SSHAESGCMCipher` / `SSHHMAC` 本已使用 WebCrypto，未改线缆行为。
- 测试：`tests/ssh-aes-webcrypto.test.ts` 覆盖 CTR/PKCS#7 与纯 TS 实现的逐字节一致性（含 128 位 counter 进位回绕、非法填充拒绝），并在真实 workerd（Miniflare）中验证 OpenSSH ctr/cbc、加密 PKCS#8 的口令错误映射与指纹一致性。
- `scripts/deploy.ts`：部署与 `--validate-only` 时输出 CPU 提示；本页与[常见部署问题](/deploy/troubleshooting)、[支持范围与限制](/reference/limits)同步说明。

## bcrypt KDF 与 WASM 评估

- **未引入 WASM**：`hash-wasm` 等常见 WASM 包没有 bcrypt_pbkdf（OpenBSD Blowfish + bcrypt_pbkdf 组合），只有 bcrypt 口令哈希；自编译 WASM 需要新增二进制产物、构建链与安全审计面。按 5–10 倍加速估算，rounds=16 仍需约 20–45ms，**依然超过 Workers Free 10ms**，无法改变 Free 计划不可用的结论；而保持 1:1 移植的纯 JS 实现更易逐字节审计。因此继续保留 `src/ssh/bcrypt-pbkdf.ts` 实现。
- **部署建议**（`scripts/deploy.ts` 与文档均给出）：
  1. 使用带口令 OpenSSH 私钥时选择 **Workers Paid** 计划（默认 30s CPU 上限），不要依赖 Workers Free；
  2. 或在 Free 计划下改用**无口令** OpenSSH 私钥——私钥仍由 EdgeSSH 用 `ENCRYPTION_KEY` 以 AES-256-GCM 加密存入 D1，不降低静态存储强度；
  3. `ssh-keygen -a <轮数>` 降低轮数只能减少耗时，实测 `rounds=1` 也约 13.7ms（Node），不能稳定落入 Free 10ms；
  4. 加密 PKCS#8 请在 10ms 预算内控制 PBKDF2 迭代次数（2048 次约 1ms；100000 次约 25ms 已超限），避免 OpenSSL 3 的 600000 次默认值。

## 风险与边界

- 本地 workerd 计时不是 Cloudflare 生产 CPU 计量；真实 CPU 速度与配额计量方式可能有差异，但 bcrypt 超出 10ms 的数量级余量很大。
- WebCrypto 口令错误映射依赖运行时按规范校验并拒绝非法 PKCS#7 填充：Node 与 workerd 均已在测试中覆盖。
- 本次未降低任何安全强度、未改变线缆协议或私钥格式，也未删除仍被 OpenSSH CBC 路径使用的纯 TS AES 实现。
