# 创建 Cloudflare API Token

部署 Token 只负责让 GitHub Actions 管理 Worker、D1 与自定义域名（不再需要 R2 权限）。它不是 EdgeSSH 的登录凭据，也不应作为 Worker 运行时变量。

## 创建入口

1. 登录 Cloudflare 控制面板（Dashboard）。
2. 打开右上角个人资料。
3. 进入 **我的个人资料（My Profile）→ API 令牌（API Tokens）**。
4. 选择 **创建令牌（Create Token）**。
5. 以 **编辑 Cloudflare Workers（Edit Cloudflare Workers）** 模板作为起点。

Cloudflare 中文界面仍可能显示部分英文产品名或权限名，按括号中的英文原名定位即可。控制台的编辑（Edit）/读取（Read）对应 API 文档的 Write/Read。

## 权限建议

以模板创建后，按下表保留或补齐权限。范围、权限名和级别均同时列出中英文：

| 范围 | 权限 | 级别 | 何时需要 | 覆盖能力 |
| --- | --- | --- | --- | --- |
| 账户（Account） | Workers 脚本（Workers Scripts） | 编辑（Edit） | **始终需要** | 部署主/预览 Worker、Durable Object、变量和 Secret；管理 `workers.dev` 子域；绑定 Workers 自定义域名（Custom Domains） |
| 账户（Account） | D1（D1） | 编辑（Edit） | **始终需要** | 查找/创建 D1、检查旧数据、查询工作区状态和执行 migration |
| 账户（Account） | 账户设置（Account Settings） | 读取（Read） | 未配置 `CLOUDFLARE_ACCOUNT_ID` 时需要 | 通过 `/accounts` 自动发现唯一账户；显式配置账户 ID 后可省略 |
| 账户（Account） | 连接目录、帐户（Connectivity Directory, Accounts） | 管理员（Admin） | 启用 Mesh VPC 绑定时 | 允许 Worker 绑定 Workers VPC 网络（`vpc_networks`）；缺失时部署报 `10196` |
| 账户（Account） | Access：应用和策略（Access: Apps and Policies） | 编辑（Edit） | **仅 Cloudflare 登录模式**的首次启用、切回或配置修复 | 查找/创建 Access 应用，读取及更新邮箱策略 |
| 账户（Account） | Access：组织、身份提供程序和组（Access: Organizations, Identity Providers, and Groups） | 编辑（Edit） | **仅 Cloudflare 登录模式**的首次启用、切回或配置修复 | 读取 Zero Trust 团队域，查找身份提供程序，缺少时创建 OTP |

Cloudflare 可能拆分、合并或重命名 Access 权限。若 Cloudflare 登录模式下已经找不到表中的两项精确名称，可使用兼容兜底：在 **账户（Account）** 权限中，将英文名称以 **`Access:`** 开头的权限全部设为 **编辑（Edit）**。中文界面也可能保留 `Access:` 英文前缀；该做法授权范围比上表更宽，仅在界面变化导致无法按最小权限配置时使用。GitHub 与 OIDC 登录模式不需要这样设置。

账户资源（Account Resources）只选择实际部署账户。`CUSTOM_DOMAIN` 和 `PREVIEW_DOMAIN` 使用 **Workers 自定义域名（Workers Custom Domains）** API，由 **Workers 脚本（Workers Scripts）：编辑（Edit）** 覆盖；现有配置不使用普通 Workers 路由，因此无论使用 `workers.dev` 还是自定义域名，都不需要 **区域（Zone）> 区域（Zone）：读取（Read）** 或 **区域（Zone）> 区域（Zone）> Workers 路由（Workers Routes）：编辑（Edit）**。只有自行改成普通 route pattern 时才需要把这两项 Zone 权限加回并限定到目标 Zone。GitHub 与 OIDC 登录模式完全不调用 Access API，因此不需要两项 Access 权限。

若启用控制台的 Mesh 节点自动入网，另需单独创建 `MESH_API_TOKEN`（GitHub Secret），权限仅包含 **Cloudflare One 连接器：WARP：编辑（Cloudflare One Connector: WARP: Edit）** 与 **Zero Trust：读取（Zero Trust: Read）**，账户资源限定到部署账户；它用于节点创建/查询/清理，不要复用主部署 Token，也不要填进 Run workflow 输入框。

### GitHub 登录用户可直接核对的清单

1. **Permissions** 添加 `Account → Workers Scripts → Edit` 和 `Account → D1 → Edit`；不需要 `Workers R2 Storage` 权限，部署脚本不会调用 R2 API 或创建 R2 桶。
2. 默认自动发现账户时，再添加 `Account → Account Settings → Read`；如果已在 Fork 的 Actions **Variables** 设置 `CLOUDFLARE_ACCOUNT_ID`，可省略此项。该值是 32 位 **Account ID**，不是 Zone ID。
3. 使用自定义域名或独立预览 Worker 时无需添加 Zone 权限；Workers 自定义域名由 `Workers Scripts → Edit` 覆盖。`PREVIEW_DOMAIN` 留空时默认使用预览 Worker 的 `workers.dev` 地址。
4. 只有启用 Mesh VPC 绑定（`MESH`）时才添加 `Account → Connectivity Directory, Accounts → Admin`；缺失时部署报 `10196`。若还要自动创建 Mesh 节点，再配置独立的 `MESH_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。
5. **Account Resources** 选择 `Include → Specific account → 实际部署账户`，避免 Token 同时覆盖多个账户而无法自动判断。
6. 普通 GitHub Actions 托管 runner 的出口不固定；不要随意限制 Token 的 Client IP Address Filtering，否则 Actions 可能被拒绝。有效期应覆盖后续部署。
7. 检查摘要后创建 Token，只复制 Token 值，不把名称或 Global API Key 一起粘贴。
8. 保存到自己的 Fork 的 **Settings → Secrets and variables → Actions → Secrets → New repository secret**，名称精确为 `CLOUDFLARE_API_TOKEN`。这是部署 Token，**不是** OAuth App 的 `GH_CLIENT_SECRET`。

不需要额外的 GitHub PAT、`repo`/组织权限、Access/IdP 权限或 Global API Key。不要为解决浏览器登录错误直接扩大所有权限。

EdgeSSH 不使用 **Workers KV 存储（Workers KV Storage）**，也不再使用 **R2 存储（Workers R2 Storage）**；可以移除模板自带的 KV 与 R2 权限。会话录制加密分片统一写入 D1 `recording_chunks`；云端自动加密备份、大目录后台打包导出、审计 R2 归档与录制 R2 存储路径等依赖 R2 的功能均已停用，详见 [R2 相关功能已停用](/deploy/api-token#r2-相关功能已停用)。部署不需要 R2 权限或提前创建任何 R2 桶。

<ScreenshotPlaceholder
  title="API Token 权限与资源范围"
  description="请截取权限表和 Account Resources 选择结果。使用自定义域名时不需要 Zone 权限；启用 Mesh VPC 时展示 Connectivity Directory, Accounts: Admin。必须遮盖 Token 值、账户邮箱和与教程无关的域名。"
  filename="02-cloudflare-api-token-permissions.png"
  src="/screenshots/02-cloudflare-api-token-permissions.png"
  alt="Cloudflare API Token 模板选择页面"
  caption="Cloudflare Token 模板入口示例；最终权限以本页最小权限表为准。可移除 KV 与 R2 权限；自定义域名不需要 Zone 权限。"
/>

## R2 相关功能已停用

EdgeSSH 当前部署不再声明或使用 R2 桶，也不需要给 `CLOUDFLARE_API_TOKEN` 增加任何 R2 权限：

- 云端自动加密备份与一键恢复（C5/C1，含 D7 快照告警渠道段）：任务、API 与界面入口停用，相关请求返回明确错误；
- 审计日志 R2 自动归档（C2）：归档任务跳过、不删除 D1 审计行，归档列表返回 `enabled: false`；
- 大目录后台打包导出（B2/S3）：前端入口隐藏，接口返回停用错误，同步目录 ZIP 下载（≤ 64 MiB）仍可用；
- 会话录制 R2 存储路径：统一使用既有 D1 分片，回放与 `.cast` 导出保持可用；
- 运维状态中心不再展示 R2 桶存储水位。

如果 Token 模板自动附带 `Account → Workers R2 Storage → Edit`，可以安全删除该权限。

## 保存到 GitHub

Token 创建完成后，只会完整显示一次：

1. 复制 Token。
2. 打开 Fork 的 **设置（Settings）→ 机密和变量（Secrets and variables）→ Actions**。
3. 在 **机密（Secrets）** 中创建 `CLOUDFLARE_API_TOKEN`。
4. 粘贴并保存。

不要把 Token 存为普通 Variable。也不要把 Token 写入 `.env`、`.dev.vars`、`wrangler.toml`、README 或截图。

GitHub 模式不需要任何 Access/IdP 权限。创建完成后回到[部署流程](/deploy/actions)，只填写所选模式的参数。自定义域名不依赖 Zone 权限，与登录方式无关。

## 验证与排错

Action 报 `Authentication error` 或 `Invalid API Token` 时：

- 确认复制的是 API Token，不是 Global API Key。
- 确认 Secret 名称精确为 `CLOUDFLARE_API_TOKEN`。
- 确认 Token 尚未被撤销或过期。
- 确认 Account Resources 包含 `CLOUDFLARE_ACCOUNT_ID` 对应账户。
- 确认 `CUSTOM_DOMAIN` / `PREVIEW_DOMAIN` 是纯主机名且所涉域名由同一 Cloudflare 账户托管；无需 Zone 权限。

Action 能部署 Worker、但无法创建 D1 时，通常是缺少 **账户（Account）> D1（D1）：编辑（Edit）**。自定义域名绑定失败时，先确认域名位于同一 Cloudflare 账户，再检查 **Workers Scripts：编辑（Edit）**；该权限覆盖 Workers 自定义域名，无需 Zone 权限。部署报 `10196` 时检查 **Connectivity Directory, Accounts：管理员（Admin）**（仅 Mesh VPC 绑定需要）；不要因 Worker 上传成功就认定域名或 Mesh 绑定权限也已齐全。

**区分部署权限与运行时登录**：Cloudflare Token 由 Actions 部署时使用；Worker 登录读取 D1 绑定并与 GitHub 交换 OAuth 令牌，不携带这个部署 Token。浏览器回调 403“不是管理员”应检查登录账号；点击登录出现通用 500 应先按 [GitHub 登录排障](/deploy/github-oauth#按失败阶段排查)定位。2026-10-07 已修复的 Base64 密钥解码错误无需新增权限或换密钥。

## 文档站部署权限

文档站由 GitHub Actions 自动发布到 GitHub Pages，使用 GitHub 内置 `GITHUB_TOKEN`（`pages: write` / `id-token: write`），不需要 Cloudflare API Token 或 Cloudflare Pages 权限。详见[文档站与自动部署](/development/docs-site)。
