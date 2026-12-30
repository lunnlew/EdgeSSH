# Worker 运行时 Secret

普通用户只需在 Actions 保存 Cloudflare API Token，以及 GitHub 模式所需的 OAuth Client Secret。运行时其余机密由 Action 自动管理，**不用复制回 GitHub，也不用在 Worker 控制台重复填写**。

| Secret | 适用模式 | 来源 |
| --- | --- | --- |
| `ENCRYPTION_KEY` | 两种模式 | 首次安全随机生成；后续保留原值；仅用于解密历史 v1 与派生 kid 的 v2 密文时也可保留 |
| `ENCRYPTION_KEYS` | 可选（仅轮换/多密钥） | 从 GitHub Actions 同名 Secret 显式同步；`kid:base64key` 列表（逗号分隔或 JSON 数组），第一项为写密钥，其余仅解密 |
| `ACCESS_TEAM_DOMAIN` | Cloudflare | 自动读取 Zero Trust 组织 |
| `ACCESS_AUD` | Cloudflare | 自动读取对应 Access 应用 |
| `GH_CLIENT_SECRET` | GitHub | 从 GitHub Actions 同名 Secret 同步 |
| `MESH_API_TOKEN` | 可选（仅 Mesh 节点自动入网） | 从 GitHub Actions 同名 Secret 同步；与主部署 `CLOUDFLARE_API_TOKEN` 分开，权限仅限 Cloudflare One Connector: WARP Edit + Zero Trust Read |

Secret 只通过标准输入交给 Wrangler，不写入文件、命令行参数或构建 artifact。部署后核对当前模式必需的 Secret 名称，而不是要求两种模式的 Secret 同时存在。

## 加密密钥不能随着登录方式切换

`ENCRYPTION_KEY` / `ENCRYPTION_KEYS` 用于 AES-256-GCM 加密主机资料。切换 Cloudflare/GitHub 时不替换它，也不改 D1 或资料归属，因此不需要重新导入主机。

- Worker 已有 `ENCRYPTION_KEY` 时始终保留，即使 Actions 中遗留一个旧值也不会覆盖；`ENCRYPTION_KEYS` 在 Actions 显式配置时同步写入，不删除也不覆盖 `ENCRYPTION_KEY`。
- D1 已有密文但 Worker 既没有 `ENCRYPTION_KEY` 也没有 `ENCRYPTION_KEYS` 时，部署停止，要求恢复原密钥。
- Cloudflare 不提供 Worker Secret 的明文读回；不要删除 Worker 或 Secret。
- 新写入的密文格式为 `v2.<kid>.<iv>.<ciphertext>`：`kid` 默认由密钥 SHA-256 前 8 字节派生（16 位十六进制），也可在 `ENCRYPTION_KEYS` 中显式写成 `kid:key`。AAD 为 `edgessh:v2:<kid>:<accountId>:<hostId>`。历史 `v1.<iv>.<ciphertext>` 仍可解密（AAD `edgessh:v1:<accountId>:<hostId>`）。
- 丢失所有旧密钥后仍无法解密旧资料；直接替换 `ENCRYPTION_KEY` 不会重加密数据。

## 多密钥与轮换

`ENCRYPTION_KEYS` 是可选 Secret，支持逗号分隔或 JSON 字符串数组，每项 `kid:base64key` 或仅 `base64key`（自动派生 kid），最多 8 把。**第一项是当前写密钥，其余只用于解密**。仅配置单个 `ENCRYPTION_KEY` 时行为与旧版一致：它既是写密钥，也解密全部 v1 与由它写出的 v2 密文。

旋转前提：必须能取得旧密钥明文（例如自备并备份在可信密码管理器中的 `ENCRYPTION_KEY`）。自动生成的值无法从 Cloudflare 读回，旧密钥未知时不要轮换。

1. 生成新的 32 字节 Base64 密钥并安全备份。
2. 在 Actions Secrets 配置 `ENCRYPTION_KEYS`，新密钥在前、旧密钥在后（例如 `k_new:NEW_KEY_BASE64,k_old:OLD_KEY_BASE64`），运行 **Deploy**。此时新写入使用 `k_new`，旧数据仍可解密。
3. 用同一组环境变量在本机执行重加密（`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`D1_DATABASE_ID` 或 `D1_DATABASE_NAME`、`ENCRYPTION_KEYS`）：
   ```bash
   npm run rotate:encryption -- --dry-run   # 只校验并统计，不写入
   npm run rotate:encryption                # 扫描所有存密文表，重加密 + 回读校验
   ```
   已是写密钥的行跳过，失败行记录表名/主键/原因（`--failures-file failures.json` 可保存），修复后可直接重跑续跑；`--batch-size` 可调整每批行数。
4. 用只含新密钥的配置再跑一次 `--dry-run`，失败数应为 0（确认没有残留的旧格式/旧 kid 数据）。
5. 在 Actions 将 `ENCRYPTION_KEYS` 改为只剩新密钥并重新运行 **Deploy**；需要时再在 Cloudflare 控制台或 `wrangler secret delete ENCRYPTION_KEY` 删除旧 Secret。

回滚：过渡期可把 `ENCRYPTION_KEYS` 调整为 `k_old:OLD_KEY_BASE64,k_new:NEW_KEY_BASE64`（旧密钥在前恢复为写密钥，保留新密钥读取过渡期写入的数据）后重新部署；不要在重加密完成前直接移除旧密钥。会话/二次验证签名在有 `ENCRYPTION_KEY` 时继续沿用旧密钥，仅在配置 `ENCRYPTION_KEYS` 时使用第一项；删除 `ENCRYPTION_KEY` 或更换第一项会使现有会话失效。完整步骤与回滚说明见仓库根目录 `DEPLOYMENT.md` 的「加密密钥版本与轮换」。

## 需要独立灾备时

可在**首次部署之前**自行生成 32 字节安全随机数的 Base64，保存在可信密码管理器，并作为 Actions `ENCRYPTION_KEY` Secret 提供：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

这是高级可选步骤，不是普通部署前置条件。不要为已经有数据的实例生成替代密钥，不要使用在线生成器、普通密码或 UUID。

GitHub 会话签名通过 HKDF 从现有密钥派生独立用途的签名密钥；不需要再配置 `SESSION_SECRET`，GitHub access token 不写入浏览器或数据库。

## 云端加密备份（C5）的密钥模型与威胁边界

云端自动备份没有用户口令可用：快照只能用**同一套** `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` 派生的密钥加密（v2 envelope，AAD 绑定账户与固定用途 `backup:snapshot:v1`），写入 R2 `BACKUPS` 桶。**这与 CLI `export/import`、网页「备份 / 恢复」的「口令加解密、密钥不出浏览器」模型不同**：

- 能防：D1 丢失、损坏、误迁移或误清空时，从 R2 快照恢复数据；
- **不能防：`ENCRYPTION_KEY`（或 `ENCRYPTION_KEYS` 中的任一密钥）泄露**——能读到该 Secret 的人同样能解开全部 R2 快照，快照的安全性等于 D1 本身，不是端到端加密；
- 需要更强保证时继续使用口令加密导出（密钥不出浏览器），两者互补；
- 丢失全部密钥后，快照与 D1 数据一样无法解密；轮换密钥时旧快照仍需保留对应旧密钥才能解密（密文头带 `kid`，与 D1 行级密文行为一致）。

备份开关与配额（默认关闭，未启用或未绑定 R2 时不写 D1、不发存储请求）：`CRON_BACKUP_ENABLED`、`CRON_BACKUP_INTERVAL_MINUTES`（默认 1440）、`CRON_BACKUP_RETENTION`（默认 7）。功能说明见 `docs/features/c5-backup-r2.md`。
