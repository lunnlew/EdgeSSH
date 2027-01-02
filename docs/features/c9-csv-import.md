# 主机 CSV 批量导入与标签筛选（C9）

主机库此前只能逐条手工录入（200 台上限下效率低），主机列表也没有标签过滤。本能力提供两个互补的改进：

1. **CSV 批量导入**：粘贴或上传一份只含主机元数据的 CSV（名称 / 地址 / 端口 / 用户 / 分组 / 标签，以及可选的跳板链 / 主机指纹 / 主机 CA 公钥），批量新增主机，逐条校验并单独回执失败行；
2. **标签筛选**：主机列表支持按标签过滤，多标签时可选「任一（OR）」或「全部（AND）」匹配；
3. **主机编辑标签**：新建/编辑主机对话框提供「标签」输入（逗号分隔，最多 20 个、每个 ≤32 字符，留空清除），提交最终值；批量打标签仍为并集合并语义。

## CSV 格式

- 首行为表头，支持英文与中文列名别名（`name/名称`、`host/地址`、`port/端口`、`username/用户`、`group/分组`、`tags/标签`、`jump/跳板链/跳板机`、`fingerprint/指纹/主机指纹`、`hostCaKey/主机 CA 公钥`）；
- **必需列**：`name`、`host`、`port`、`username`；可选列：`group`（缺省「个人」）、`tags`（逗号分隔，最多 20 个，每个不超过 32 字符）、`jump`、`fingerprint`、`hostCaKey`；旧版六列 CSV（不含新列）完全兼容；
- `jump`：SSH config 风格的跳板机链编码 `user@host:port|user@host:port`，按连接顺序（第一跳公网在前，后续跳/目标为私网），最多 4 跳，IPv6 地址用方括号包裹，端口省略时默认 `22`；只含主机/端口/用户名，**不包含跳板机凭据**；
- `fingerprint`：主机指纹 `SHA256:<43 位 base64>`，最长 128 字符；`hostCaKey`：单行 OpenSSH 主机 CA 公钥（Ed25519 / ECDSA P-256/P-384/P-521 / RSA），禁止换行，最长 8192 字符；导入时与单主机创建走相同的校验与加密路径（`validate` → `encryptHost`），CA 会实际解析校验公钥内容；
- 含逗号或引号的字段用双引号包裹，内部双引号写两个（标准 CSV 转义）；支持 CRLF 与 UTF-8 BOM；`hostCaKey` 注释中的逗号/引号同样按 CSV 规则转义；
- 单次最多 500 个数据行（账户主机配额 200 台，超出配额的行会以失败回执）。

## 与「备份 / 恢复」导入的语义差异（重要）

| | CSV 批量导入（本能力） | 备份文件导入（口令备份；云端 R2 快照已停用） |
| --- | --- | --- |
| 内容 | 仅主机元数据（名称/地址/端口/用户/分组/标签 + 可选跳板链连接元数据/指纹/主机 CA 公钥） | 完整快照：主机元数据 **+ 凭据** + 密钥链 |
| 凭据 | 不含也不接受；表头出现凭据列整体拒绝 | 凭据经既有校验与密钥链 remap 完整恢复 |
| 密钥链 | 不涉及 | 重建密钥链（remap `keychainId`） |
| 解密 | 无需口令 | 口令备份需口令；历史 `edgessh-backup-data` 数据文件无需口令，当前云端 R2 快照下载入口已停用 |
| 适用场景 | 从 Excel/CMDB 迁移主机清单，连接时现场输凭据 | 灾难恢复 / 迁移整个加密主机库 |

CSV 导入的主机 `hasCredential` 为 false，连接时由用户现场输入凭据，之后可按既有流程加密保存。

## 校验规则与失败回执

服务端是权威校验方（浏览器预览只是辅助提示），逐行校验：

- **表头级**：缺少必需列、出现凭据列（`password`、`privateKey`、`passphrase`、`certificate` 等，含中文别名「密码/私钥/口令/证书」等）、完全无法识别的表头——整份文件拒绝（HTTP 400），不写任何行；
- **行级**：端口必须是 1–65535 的整数（25 端口仍不支持）、主机地址/用户名/名称/分组格式（复用单主机新增的 `validate` 规则）、标签格式、跳板链编码/跳数/字段与公网-私网拓扑约束、指纹格式与长度（≤128）、主机 CA 公钥格式与长度（≤8192）、文件内重复（同一地址+端口+用户名）、与既有主机重复、超出账户 200 台配额；
- 结构/格式错误在解析阶段按行列明（行号 + 原因），其余行级错误由服务端校验回执逐行返回；
- 成功行逐条加密落库（复用 `encryptHost`，一次性同步加密元数据索引）；跳板链只保留主机/端口/用户名（导入后不含跳板凭据，连接前需在编辑主机时补充凭据），目标主机的 `hasCredential` 与跳板链各跳的 `hasCredential` 均为 false；失败行在响应与向导回执中给出「行号 + 名称 + 原因」，未写入数据库。

## 标签筛选

主机列表分组筛选条下方新增标签筛选条：

- 展示当前主机库内出现过的全部标签，点击切换选中；
- 多标签匹配模式可配：「任一」（命中任一选中标签）或「全部」（命中全部选中标签）；
- 筛选只影响列表显示，行内的连接、编辑、收藏、新标签页打开等操作不受影响；标签同时以徽标形式显示在主机行内。
- 编辑主机对话框的「标签」输入框回填当前标签（逗号分隔），保存时提交**最终值**（空数组表示清除），与批量 `PATCH /api/hosts/bulk` 的并集合并语义区分；校验规则与 `normalizeHostTags` 一致。

## 导入导出往返

CSV 导出（`GET /api/hosts/export?format=csv`）使用相同列头 `name,host,port,username,group,tags,jump,fingerprint,hostCaKey`，导出的文件可被再次导入并还原名称、地址、端口、用户、分组、标签、跳板链（主机/端口/用户名）、指纹与主机 CA 公钥；导出明确不含任何凭据/密码/私钥。旧版 CSV 导入不受影响。

## 审计

新增审计动作 `host.import`：每次导入调用记录一条审计（动作 + 计数 + 来源），**不含主机明细**（名称、地址、凭据均不落审计）。Web 登录记 `web`，Cloudflare Access 记 `access`，CLI 令牌记 `cli:<令牌名称>`。

## 接口

`POST /api/hosts/import`（CLI 令牌需 `manage` 权限）：

```json
{ "csv": "name,host,port,username,group,tags\n..." }
```

响应：

```json
{
  "imported": 3,
  "total": 5,
  "failed": [
    { "line": 4, "name": "web-01", "reason": "端口必须是 1–65535 的整数。" }
  ]
}
```

## 前端入口

首页主机列表底部「导入主机」按钮打开导入向导（按需加载，不占首屏体积）：选择文件或粘贴 → 解析预览（行级状态提示）→ 提交导入 → 成功计数与失败行回执 → 完成后刷新列表。

## 实现位置

- CSV 解析与格式规则：`src/shared/host-csv.ts`（Worker 与浏览器共用）
- 导入接口：`src/accounts/hosts.ts`（`POST /api/hosts/import`，注册于 `src/worker.ts` 既有 `/api/hosts` 分支）
- 导入向导：`frontend/src/features/hosts/import/`（view / wizard / 样式，懒加载）
- 标签筛选：`frontend/src/features/hosts/list.ts`、`frontend/src/features/home/view.ts`、`frontend/src/styles/dashboard.css`
- 审计动作：`src/shared/audit-actions.ts`、`frontend/src/features/security/audit-format.ts`
- 测试：`tests/hosts-import.test.ts`（解析与导入接口）、`tests/browser/hosts-import.spec.ts`（向导与标签筛选）

## 已知边界

- CSV 导入的跳板链只含连接元数据（主机/端口/用户名），不包含跳板机凭据，也不编码每跳独立的主机指纹/CA；导入后连接前需在主机编辑对话框补充跳板机凭据；
- CSV 不导入 `locationHostId`、初始命令、终端编码等高级设置，导入后可在主机编辑对话框补充。
