# 数据库迁移与编号规范

EdgeSSH 使用 Cloudflare D1 的 migrations（`wrangler d1 migrations apply`）。部署脚本 `scripts/deploy.ts` 会在部署 Worker 前自动执行远程迁移：

```bash
npx wrangler d1 migrations apply DB --remote
```

本地初始化使用 `npx wrangler d1 migrations apply DB --local`。迁移目录为 `migrations/`，完整文件清单与 0018 历史说明见 [`migrations/README.md`](https://github.com/lunnlew/EdgeSSH/blob/main/migrations/README.md)。

## 编号规则

- 文件名格式为 `NNNN_snake_case.sql`（4 位零填充数字 + 下划线 + 小写描述），例如 `0030_audit_archives.sql`。
- **编号必须唯一，禁止同号。** Wrangler 按编号排序执行，重复编号会让执行顺序、`d1_migrations` 追踪与人工核对产生歧义。
- 新增迁移取当前最大编号 +1：

  ```bash
  ls migrations | sort | tail -1
  # 当前最大：0030_audit_archives.sql → 下一个编号：0031
  ```

  推荐使用 `npx wrangler d1 migrations create DB <描述>`，Wrangler 会自动按最大编号 +1 命名。
- 不要重命名或修改已发布的迁移文件。D1 在 `d1_migrations` 表中按**文件名**记录已应用迁移，改名会被视为新迁移再次执行。
- 新迁移只使用纯数字编号，不使用字母后缀（`0018a`/`0018b`/`0018c` 是唯一历史例外）。

## 仓库校验

```bash
npm run check:migrations
```

该命令也已包含在 `npm run lint` 与 CI 的 Lint 步骤中，会检查格式、重复编号、旧 0018 文件名回退与非法字母后缀。当前最大编号 `0030`，下一个可用编号 `0031`。

## 0018 历史与兼容性

`0018` 曾被三个并行功能分支同时占用，形成 `0018_cron.sql`、`0018_host_health.sql`、`0018_webauthn_credentials.sql` 三个同号迁移。C8 将其重命名为：

| 现行文件 | 原文件名 | 对应功能 |
| --- | --- | --- |
| `0018a_cron.sql` | `0018_cron.sql` | 定时任务（N-1） |
| `0018b_host_health.sql` | `0018_host_health.sql` | 主机健康历史（N-6） |
| `0018c_webauthn_credentials.sql` | `0018_webauthn_credentials.sql` | Passkey/WebAuthn（N-3） |

SQL 内容未改动；三者仍排在 `0019` 之前，顺序保持 cron → host_health → webauthn。

**已部署实例无需手工处理**：三个迁移的 SQL 全部是幂等 DDL（`CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`）。Wrangler 只会执行本地存在且 `d1_migrations` 中没有同名记录的文件，且不会因旧记录在本地找不到文件而报错。因此升级后旧实例会把 `0018a`/`0018b`/`0018c` 当作新迁移再执行一次，均为 no-op；`d1_migrations` 保留旧的 `0018_*` 记录并追加新记录，仅作历史追踪，不影响后续迁移。回滚旧版本同样安全（旧版本看到旧的 `0018_*` 已应用，忽略新记录）。全新实例只按 `0018a` → `0018b` → `0018c` 顺序应用一次。

如需清理旧记录，可在确认部署成功后自行执行（可选，不影响功能）：

```sql
DELETE FROM d1_migrations
WHERE name IN ('0018_cron.sql', '0018_host_health.sql', '0018_webauthn_credentials.sql');
```

## 排查

- 部署日志出现 `Migrations to be applied` 且包含已部署过的旧版本迁移时，先确认 `d1_migrations` 中对应记录的文件名是否与仓库一致。
- 迁移失败时 Wrangler 不会写入 `d1_migrations` 记录；修复 SQL 后重新部署即可，不要手工插入 `d1_migrations`。
- 不要在普通部署中清空生产数据；迁移只追加必要 schema。
