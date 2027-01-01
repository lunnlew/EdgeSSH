# 主机库导出与批量运维（Q3）

主机库此前只能逐条查看/编辑/删除，也不支持把主机清单带到其他工具。本能力补齐三块：

1. **主机库导出**：`GET /api/hosts/export?format=csv|ssh-config`，导出明文元数据（CSV 可被 C9 导入直接回环，SSH config 含多跳 `ProxyJump` 链）；
2. **批量修改**：`PATCH /api/hosts/bulk`，一次请求批量打标签（合并语义）或改分组（替换语义）；
3. **批量删除**：`DELETE /api/hosts/bulk`，显式确认参数 + 既有二次验证与删除清理路径，逐台审计。

## 导出格式

### CSV（`format=csv`）

- 表头固定为 `name,host,port,username,group,tags,jump,fingerprint,hostCaKey`，与 C9 导入列别名兼容；CRLF 换行、标准 CSV 双引号转义，`Content-Type: text/csv; charset=utf-8`。
- 名称/地址/端口/用户/分组/标签/跳板链/主机指纹/主机 CA 公钥与导入规则互逆：导出的文件可被 `POST /api/hosts/import` 直接导入且字段一致。`jump` 编码为 `user@host:port|user@host:port`（按连接顺序，最多 4 跳，IPv6 方括号，缺省端口 22），只含主机/端口/用户名，不含跳板机凭据；`fingerprint` 为 `SHA256:<43 位 base64>`；`hostCaKey` 为单行 OpenSSH 公钥；不含密码、私钥或证书等凭据；
- 为保证回环，不对字段做电子表格公式转义；若字段含首尾空白、换行、标签含逗号，或跳板链/指纹/CA 格式无法被导入解析器原样还原，序列化抛出 `HostExportSerializeError`，接口返回 409 并指明主机与字段，不静默改写数据。

### SSH config（`format=ssh-config`）

- 每个主机输出一个 `Host` 块：`HostName`、`Port`、`User`，有跳板机链时输出 `ProxyJump`（按连接顺序展开，支持最多 4 跳）；
- **不含**密码、私钥、口令、SSH 证书、主机指纹与 `IdentityFile`；`Host` 名称无法直接作别名时替换非法字符并在注释中保留原名，别名冲突自动追加 `-2`、`-3` 后缀；
- 生成的配置通过 `ssh -F <file> -G <alias>` 解析验证（单元测试覆盖）；
- `Content-Type: text/plain; charset=utf-8`。

两种导出响应均带 `Cache-Control: no-store` 与 `Content-Disposition: attachment` 附件头；浏览器会话或 `read` 权限 CLI 令牌可调用，CLI 令牌按主机范围过滤，不读取/解密凭据载荷，也不产生审计记录。

### 与「备份 / 恢复」的边界

导出是**明文元数据**清单（地址、端口、用户名、名称、分组、标签、跳板机连接地址、主机指纹与主机 CA 公钥），不含凭据、密钥链和任何加密；不要把它当作机密备份。需要完整恢复主机凭据与密钥链时使用独立的口令加密备份（`edgessh-backup` v1 / 云端快照）。

## 批量修改（PATCH /api/hosts/bulk）

请求体仅允许 `ids`、`tags`、`group`：

```json
{ "ids": ["<uuid>", "..."], "tags": ["prod", "web"] }
{ "ids": ["<uuid>", "..."], "group": "生产环境" }
```

- `ids`：1–50 台、UUID 格式，自动去重；超过 50 台返回 400；
- `tags`：合并语义，与每台主机已有标签取并集并去重（单台仍受最多 20 个、每个 ≤32 字符约束），非法/超限主机单独失败；单主机新建/编辑（`POST /api/hosts`、`PUT /api/hosts/:id`）提交的 `tags` 是**最终值**（整体替换，空数组/空字符串清除），两者语义区分并共用 `normalizeHostTags` 校验规则；
- `group`：替换语义，复用 `normalizeHostGroup`（裁剪空白、最长 40、缺省「个人」）；
- 至少提供 `tags` 或 `group` 之一，且请求体拒绝未知字段；
- 逐台校验、解密载荷、重新加密落库（复用 `encryptHost`），使用 `updated_at` 乐观并发：并发修改、解密失败、越权（令牌范围外，403）或不存在（404）的主机只在 `failed` 回执中列明，不影响其余主机；
- 完成后一次写回加密元数据索引对应条目（失败由读取路径按 `updated_at` 自愈）；
- 审计：成功更新 ≥1 台时记录一条 `host.bulk_update`，目标 ID 为成功台数，来源按现有规则（Web / Access / `cli:<令牌名>`），不含主机明细。

响应：

```json
{ "updated": 20, "total": 21, "failed": [{ "id": "<uuid>", "status": 403, "reason": "CLI 令牌没有此主机的权限。" }] }
```

## 批量删除（DELETE /api/hosts/bulk）

请求体：

```json
{ "ids": ["<uuid>", "..."], "confirm": true }
```

- 缺少 `confirm: true` 直接 400，不删除任何主机；
- 与单主机删除一致要求 `manage` 令牌并通过 `requireStepUp`（启用 TOTP/Passkey 时需二次验证令牌）；
- 逐台调用与单主机删除相同的 `deleteHostRow` 路径（删除加密记录即一并清除其中保存的主机与跳板机凭据），并同步清理加密元数据索引条目；
- 越权 ID 返回 403 失败回执、不存在 ID 返回 404 失败回执，不影响其余主机；
- 审计：每台成功删除的主机记录一条 `host.delete`（目标 ID 为主机 ID，含来源），逐台可追溯。

响应：

```json
{ "deleted": 2, "total": 3, "failed": [{ "id": "<uuid>", "status": 404, "reason": "主机不存在。" }] }
```

## 前端入口与体积

- 首页列表底部新增「导出 CSV」「导出 SSH config」「批量操作」：
  - 导出复用按需加载的 `frontend/src/features/hosts/bulk/panel`（含导出 API 客户端），不进入首屏 chunk；
  - 进入批量模式后按需加载 `HostBulkPanel` 与 `bulk.css`，主机行前显示复选框，顶部显示批量操作栏（计数、全选当前筛选、清空选择、添加标签、改分组、删除所选、完成）；退出批量模式清空选中态；
  - 批量修改/删除在上传后刷新列表并给出成功/失败摘要。
- 首页（`home-page`）chunk 因新增入口与选中态增长约 2.4 KiB，预算在 `scripts/check-bundle-budget.mjs` 中同步调整并注释说明；批量面板与样式不预缓存。

## 实现位置

- 序列化与 SSH config 生成：`src/shared/host-csv.ts`
- 导出/批量接口：`src/accounts/hosts.ts`（路由位于 `src/worker.ts` 既有 `/api/hosts` 前缀分发）
- 字段规范化复用：`src/accounts/host-payload.ts`（`normalizeHostGroup` / `normalizeHostTags`）
- 审计动作：`src/shared/audit-actions.ts`、`frontend/src/features/security/audit-format.ts`
- 前端列表与批量面板：`frontend/src/features/hosts/list.ts`、`frontend/src/features/hosts/bulk/`、`frontend/src/features/home/`
- 文档：`docs/usage/hosts.md`、本页
- 测试：`tests/hosts-import.test.ts`（CSV 回环、`ssh -G`、批量修改/删除与审计）、`tests/browser/hosts-import.spec.ts`（批量操作栏与导出按钮行面）

## 已知边界

- CSV 导出包含跳板链连接元数据（仅主机/端口/用户名，不含跳板凭据）、主机指纹与主机 CA 公钥，均以明文导出且可被 CSV 导入回环；跳板机凭据、密码、私钥、证书与密钥链引用永不导出，需要完整备份时请使用「备份 / 恢复」；
- 批量操作单次上限 50 台；需要处理更多主机时请分批提交（受 200 台账户配额与前端选择列表限制）；
- 单台主机编辑表单已提供「标签」字段（最终值 / 留空清除）；批量打标签仍是多主机的并集合并入口；
- 令牌范围限制：`read` 令牌可导出其范围内主机；批量修改/删除需要 `manage` 令牌（正常签发时 `manage` 仅允许全部主机，若令牌上下文带主机范围则范围外 ID 按 403 单台失败）。
