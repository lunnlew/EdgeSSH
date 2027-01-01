# 数据库迁移（D1 migrations）

本目录存放 EdgeSSH 的 Cloudflare D1 schema 迁移。部署脚本（`scripts/deploy.ts`）在部署 Worker 前执行：

```bash
npx wrangler d1 migrations apply DB --remote
```

本地初始化使用 `npx wrangler d1 migrations apply DB --local`。完整部署与兼容性说明见 [`docs/deploy/migrations.md`](../docs/deploy/migrations.md)。

## 命名与编号规则

- 文件名格式：`NNNN_snake_case.sql`，`NNNN` 为 4 位零填充数字编号（如 `0030_audit_archives.sql`）。
- **编号必须唯一，禁止同号。** Wrangler 按编号排序执行迁移，重复编号会让执行顺序、`d1_migrations` 记录与人工核对产生歧义。
- 新增迁移取当前最大编号 +1：

  ```bash
  ls migrations | sort | tail -1   # 当前最大为 0030_audit_archives.sql
  # 下一个编号：0031
  ```

  推荐直接使用 `npx wrangler d1 migrations create DB <描述>`，它会按最大编号 +1 生成文件。
- 不要重命名或修改**已发布**的迁移文件：D1 在 `d1_migrations` 表中以**文件名**追踪已应用迁移，改名会被当作新迁移再次执行。
- 新迁移只允许纯数字编号；`0018a`/`0018b`/`0018c` 的字母后缀是唯一的历史例外，禁止新增其他字母后缀。

## 校验

`npm run check:migrations`（也包含在 `npm run lint` 与 CI 的 Lint 步骤中）会检查：

- 文件名符合 `NNNN_snake_case.sql`；
- 编号唯一（仅放行 0018 三个历史文件）；
- 不允许重新加入已重命名的旧 0018 文件名；
- 新迁移不使用字母后缀。

当前最大编号：`0030`；下一个可用编号：`0031`。

## 0018 历史说明

`0018` 曾被三个并行开发的功能分支同时占用，形成三个同号迁移：

| 现行文件 | 原文件名 | 内容 |
| --- | --- | --- |
| `0018a_cron.sql` | `0018_cron.sql` | 定时任务 `cron_state`、`cron_host_status`（N-1） |
| `0018b_host_health.sql` | `0018_host_health.sql` | 主机健康历史 `host_health_*`（N-6） |
| `0018c_webauthn_credentials.sql` | `0018_webauthn_credentials.sql` | Passkey/WebAuthn 凭据与 challenge（N-3） |

C8 将三个文件重命名为 `0018a`/`0018b`/`0018c`，**SQL 内容与执行顺序不变**（三者仍都排在 `0019` 之前，顺序为 cron → host_health → webauthn，与原先的字典序一致）。

### 已部署实例兼容性

三个 0018 迁移的 SQL 全部是幂等 DDL（只有 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`，没有 `ALTER`/`INSERT`/`UPDATE`/`DELETE`）。Wrangler 只会对「本地存在但 `d1_migrations` 中没有同名记录」的文件执行迁移，且不会因旧记录在本地找不到文件而报错。因此：

- 已部署实例下次部署时会把 `0018a`/`0018b`/`0018c` 当作新迁移再执行一次：DDL 全部是 no-op，不改变任何数据；
- `d1_migrations` 会保留旧的 `0018_*` 三条记录并新增三条 `0018a/b/c` 记录，仅作历史追踪，不影响后续迁移；
- 无需手工操作。如希望清理旧记录，可在确认部署成功后自行执行：

  ```sql
  DELETE FROM d1_migrations
  WHERE name IN ('0018_cron.sql', '0018_host_health.sql', '0018_webauthn_credentials.sql');
  ```

- 回滚到旧版本也安全：旧版本仍看到旧的 `0018_*` 已应用，新记录被忽略。
- 全新实例只会按 `0018a` → `0018b` → `0018c` 的顺序应用一次。
