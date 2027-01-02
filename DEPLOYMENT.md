# EdgeSSH 部署与验收

完整产品与使用文档：[https://lunnlew.github.io/EdgeSSH/](https://lunnlew.github.io/EdgeSSH/)（由 GitHub Actions 自动发布）。

## 终端复制与 CPU 监控验收

- 终端选中文字后，在终端内任意位置右键，使用独立菜单的“复制”；菜单打开后新增输出不应改变本次待复制的文本。无选区时“复制”禁用，可使用“全选”。
- 有终端选区时，`Ctrl+C`、`Ctrl+Insert` 和 `Cmd+C` 复制选区；无选区时 `Ctrl+C` 仍向 SSH 发送中断。远端应用接管鼠标时，普通右键交给远端程序，`Shift+右键` 打开本地菜单；拖选使用 xterm 的原生修饰键（非 macOS 为 `Shift`）。
- 复制在本机浏览器执行，正式入口使用 HTTPS；浏览器限制剪贴板时会尝试传统复制，失败显示提示。无需为此增加 Cloudflare 权限。
- Linux 整机 CPU 使用相邻两次 `/proc/stat` 的差值，不使用反复启动 `top` 的第一帧。首份数据仅建立基线，显示 `--`；计数重置或采样无效时重新建立基线。`iowait` 计为空闲、`steal` 计为忙，`guest` 不重复计入。进程表中的 `%CPU` 仍由 `top` 提供，与整机占用口径不同。
- 更新后需要重新构建前端并部署 Worker（现有 Deploy 工作流会执行），刷新页面并重新建立 SSH 连接后验收；旧连接仍可能运行旧的采集命令。

## 先确定入口并选择一种登录方式

本项目只有一个管理员、一份主机资料库。`AUTH_PROVIDER` 决定唯一生效的认证方式，不同时维护两套登录状态。两种方式都部署到 Cloudflare Workers，但 **GitHub 模式不需要 Zero Trust 或 Access 权限**。

多数用户建议先准备自定义域名，例如 `ssh.example.com`。在 GitHub **设置（Settings）> 机密和变量（Secrets and variables）> Actions** 配置：

| 名称 | 类型 | Cloudflare 模式 | GitHub 模式 |
| --- | --- | --- | --- |
| `AUTH_PROVIDER` | Variable | `cloudflare`（默认） | `github` |
| `CLOUDFLARE_API_TOKEN` | Secret | 必填 | 必填 |
| `CUSTOM_DOMAIN` | Variable | 推荐填写实际主机名 | 推荐填写实际主机名 |
| `PREVIEW_DOMAIN` | Variable | 可选；仅部署独立预览 Worker 时使用 | 可选；仅部署独立预览 Worker 时使用 |
| `ADMIN_EMAIL` | Variable | 管理员邮箱 | 不需要 |
| `GH_CLIENT_ID` | Variable | 不需要 | OAuth App 的 Client ID |
| `GH_CLIENT_SECRET` | Secret | 不需要 | OAuth App 的 Client Secret |
| `GH_ADMIN` | Variable | 不需要 | 首次启用时用于解析数字 ID 的 GitHub 用户名 |
| `GH_ADMIN_ID` | Variable | 不需要 | 通常不填；显式更换管理员时填写新的数字用户 ID |

`CUSTOM_DOMAIN` 只填完整主机名，不带 `https://`、路径或通配符。域名必须由部署账户的 Cloudflare Zone 管理；Action 会自动绑定 Worker，Cloudflare 负责 DNS 与证书。需要使用免费 `workers.dev` 地址时将它留空，不能填写 `*.workers.dev`。

从旧版 GitHub 登录配置升级时，先在仓库 Actions 设置中将 `GITHUB_CLIENT_ID`、`GITHUB_ADMIN`（如有）分别改为 `GH_CLIENT_ID`、`GH_ADMIN`，并将原 `GITHUB_CLIENT_SECRET` 的值重新保存为 **Secret** `GH_CLIENT_SECRET`。若曾显式设置 `GITHUB_ADMIN_ID`，改为 `GH_ADMIN_ID`。完成这些配置后再合并或拉取新版并运行 Deploy；旧 Secret 无法从 GitHub 读回，不要为迁移更换 OAuth App 或 `ENCRYPTION_KEY`。已有管理员数字 ID 会从 D1 沿用。

敏感值不要放 Variable。工作流只校验所选方式的配置，另一种方式的旧配置不会参与认证。

## Cloudflare 模式准备

1. 在 Cloudflare **启用 Zero Trust**，完成团队域名与计划初始化。组织开通涉及账户确认，不由脚本代办。
2. Fork 本仓库，启用 GitHub Actions，在 **设置（Settings）> 机密和变量（Secrets and variables）> Actions** 保存 `CLOUDFLARE_API_TOKEN` Secret，并按上表保存 `CUSTOM_DOMAIN` 与 `AUTH_PROVIDER` Variable。
3. 在 **Actions > Deploy > 运行工作流（Run workflow）** 输入管理员邮箱，运行并等待摘要给出访问地址。可将邮箱保存为 `ADMIN_EMAIL` Variable，省去重复输入。

无需手动创建 Access 应用、OTP、D1，也无需抄录 Account ID、Team Domain 或 AUD。填写 `CUSTOM_DOMAIN` 时使用自定义域名；留空才使用 `https://edgessh.<账户子域>.workers.dev`。

Access 应用策略决定哪些身份能完成登录，但 Worker 还会在服务端固定校验 `ADMIN_EMAIL` 对应的管理员邮箱（首次部署从策略或输入解析并写入 D1）。控制台里额外加入的邮箱或其他 IdP 身份即使通过 Access，也会被 Worker 以 `403` 拒绝，因此不构成第二管理员。要更换管理员，请修改 `ADMIN_EMAIL`（或 Run workflow 输入）后重新部署，以同步更新 Access 策略和 D1 固定值；更换会使旧会话失效。

## GitHub 模式准备

### 第 1 步：Fork 并确定唯一入口

1. Fork 本仓库，打开**自己的 Fork** 的 **Actions** 页面，按页面提示启用工作流。首次部署使用最新 `main`，文档源码同样位于 `main`。
2. 二选一确定入口，不要把两种方案混填：

| 方案 | Actions Variable `CUSTOM_DOMAIN` | OAuth App 的主页与回调 |
| --- | --- | --- |
| 自定义域名 | 如 `ssh.example.com`，**只填主机名** | `https://ssh.example.com` 和 `https://ssh.example.com/auth/callback` |
| 免费 workers.dev | **不创建或留空**，不能填 workers.dev 地址 | 部署摘要里的正式入口，以及该入口加 `/auth/callback` |

自定义域名必须已由部署所用 Cloudflare 账户托管，建议使用尚未绑定其他应用的子域名；不需要手动新建 Worker、D1 或为本项目抄写 DNS 路由。若旧入口已经启用 Access，先按下文“切换登录方式”解除旧网关，不要叠加两层认证。

**本步检查**：你知道将来打开哪个入口；`CUSTOM_DOMAIN` 中没有 `https://`、斜杠、占位符或文档站域名。配置自定义域名后，备用 workers.dev 入口会关闭。

### 第 2 步：创建 GitHub OAuth App

在 GitHub **个人头像 > Settings > Developer settings > OAuth Apps > New OAuth App** 创建应用。注意是 **OAuth Apps**，不是 GitHub Apps，也不是 Personal access tokens。

| 表单字段 | 填写示例 |
| --- | --- |
| Application name | `My EdgeSSH`（名字自定） |
| Homepage URL | `https://ssh.example.com` |
| Authorization callback URL | `https://ssh.example.com/auth/callback` |

使用 workers.dev 且首次不知道地址时，可以先用 `https://example.com` 和 `https://example.com/auth/callback` 占位；**第 5 步必须替换为你自己的真实入口后才能登录**。

保存应用，复制 **Client ID**；点击 **Generate a new client secret**，安全保存刚生成的 **Client Secret**。二者必须来自同一个 OAuth App。不要把 Client ID、Client Secret、Cloudflare API Token 相互混用。

GitHub OAuth App 必须由用户在 GitHub 创建；普通 GitHub Token 没有官方“创建 OAuth App”的 REST 接口，工作流不会假装自动完成它。

### 第 3 步：在 Fork 的 Actions 保存配置

进入**仓库**（不是个人 OAuth App 页面）的 **Settings > Secrets and variables > Actions**。在两个页签分别点击 **New repository variable** / **New repository secret**；不要建到未被工作流引用的 Environment 中。

| 页签 | Name（原样复制） | Value / Secret |
| --- | --- | --- |
| Variables | `AUTH_PROVIDER` | `github`（小写） |
| Variables | `GH_CLIENT_ID` | 上一步的 Client ID |
| Variables | `GH_ADMIN` | 唯一允许登录的个人 GitHub 用户名 |
| Variables | `CUSTOM_DOMAIN` | 仅自定义域名方案填写，如 `ssh.example.com` |
| Secrets | `GH_CLIENT_SECRET` | 同一 OAuth App 的 Client Secret |
| Secrets | `CLOUDFLARE_API_TOKEN` | 按下一节最小权限创建的 Cloudflare API Token |

例如管理员个人主页是 `https://github.com/example-user`，`GH_ADMIN` 就填 `example-user`，不是完整 URL、邮箱、组织名或显示昵称。Value 不加引号、尖括号或注释。通常不要填 `GH_ADMIN_ID`、`ADMIN_EMAIL`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` 或 `ENCRYPTION_KEY`，也不需要额外的 GitHub PAT。

如需指定账户，在 **Variables** 保存 `CLOUDFLARE_ACCOUNT_ID`（32 位 Account ID，不是 Zone ID）。这种情况下 Token 可省略 Account Settings Read；不指定则需该读取权限且 Token 只应覆盖一个账户。

**本步检查**：两个 Secret 都在 **Secrets** 页签；`AUTH_PROVIDER`、`GH_CLIENT_ID`、`GH_ADMIN` 在 **Variables** 页签。工作流不会从 Secret 读取后三者。旧版 `CUSTOM_DOMAIN` Secret 优先于同名 Variable；若更换域名，务必同步处理旧值，避免仍部署到旧入口。不要手动在 Cloudflare 创建同名运行时覆盖配置。

### 第 4 步：运行 Deploy，检查整次任务而非单个步骤

打开 **Actions > Deploy > Run workflow**，选择 **main**，管理员邮箱框留空，点击运行。等待整次任务变绿，打开运行摘要。

首次部署会复用或创建 Worker 和 D1、迁移数据库、固定管理员数字 ID，并安全生成/保存加密密钥；重跑保留原密钥与资料。GitHub 模式部署结束前，还会实际访问正式入口：

- `/auth/login` 必须返回指向 GitHub 的 **302**，且能够签发 OAuth 临时 Cookie；
- 未携带登录 Cookie 的 `/api/auth/me` 必须返回 **401**，证明 D1 工作区与认证配置可读取且未开放匿名访问；
- 验收失败会让 Deploy 失败，而不是只凭“上传 Worker 成功”宣告可用。

**本步检查**：整次 Deploy 成功，日志有“GitHub 登录入口签名与 D1 工作区验收通过”，摘要显示 `github`、你的正式入口和回调地址。`/api/health` 返回正常或首页能打开，不能替代登录验收。此检查不向 GitHub提交授权，不验证 Client Secret 是否被撤销，仍须完成下一步。

### 第 5 步：回填回调地址并完成真实登录

1. 回到 **个人 Settings > Developer settings > OAuth Apps > 你的应用**。
2. 把摘要中的入口填入 **Homepage URL**；把完整回调地址填入 **Authorization callback URL**，保存。协议必须为 `https://`，域名必须相同，路径精确为 `/auth/callback`，不要多加末尾斜杠。
3. 打开摘要中的正式入口，点击 **登录**，使用 `GH_ADMIN` 指定的账号授权。若浏览器登录了别人的 GitHub，先切换账号。
4. 成功后应回到主机总览；同一浏览器访问 `/api/auth/me` 应返回 **200** 和 `provider: "github"`。随后用自己授权的服务器验证 SSH；没有 SSH 主机不会影响 GitHub 登录验证。

不要收藏或重新使用带 `code`、`state` 的 callback 地址；每次失败都从首页重新点登录。上面的占位 URL 只解决“先取得正式地址”的顺序问题，不是有效登录配置。

登录时仅读取 GitHub 公开身份，不申请仓库、组织或私人邮箱权限。首次部署将用户名解析为数字用户 ID 并固定在 D1；后续普通部署直接复用该 ID，不会因用户名改名或易主而改变管理员。仅在明确更换管理员时设置 `GH_ADMIN_ID` 为新的数字 ID 并部署，部署会同时撤销旧会话；完成后可保留该值作为显式配置。

### 已部署用户：修复“服务暂时不可用，请稍后重试”

2026-10-07 修复了一个可复现的 GitHub 登录代码缺陷：自动生成的 `ENCRYPTION_KEY` 是标准 Base64，但旧代码按 Base64URL 解码；密钥包含 `+` 或 `/` 时，点击登录可能直接返回 **500**，甚至还没跳到 GitHub。原测试密钥不含这些字符，所以没拦住它。**该缺陷不代表你填错配置，也不是缺少 Access 权限。**

1. 在 Fork 执行 **Sync fork > Update branch**，确认已包含本次 Base64 解码修复。只重新运行旧提交对应的任务，不会获得新代码。
2. 保留现有 Worker、D1、OAuth App、`GH_CLIENT_SECRET` 和 `ENCRYPTION_KEY`。不要删除资源、清库、反复生成新密钥来碰运气。
3. 对更新后的 **main** 运行一次 **Deploy**，确认整次任务成功并通过上述入口验收。
4. 从摘要中的入口重新登录，不使用旧 callback 链接。

修复使用原密钥字节，不迁移或重加密已有主机资料。若更新后仍失败，按下文的“失败阶段”排查；同一句通用 500 也可能来自其他异常，不能只凭文案认定是这一原因。

## API Token 权限

在 Cloudflare **我的个人资料（My Profile）> API 令牌（API Tokens）> 创建令牌（Create Token）**，以 **编辑 Cloudflare Workers（Edit Cloudflare Workers）** 模板为起点，再按下表删减或补齐权限。Cloudflare 中文界面可能仍显示部分英文；范围、权限名和级别均同时列出中英文。控制台的编辑（Edit）/读取（Read）对应 API 文档的 Write/Read。

| 范围 | 权限 | 级别 | 何时需要 | 覆盖能力 |
| --- | --- | --- | --- | --- |
| 账户（Account） | Workers 脚本（Workers Scripts） | 编辑（Edit） | **始终需要** | 部署主/预览 Worker、Durable Object、变量和 Secret；读取或注册 `workers.dev` 子域；绑定 Workers 自定义域名（Custom Domains） |
| 账户（Account） | D1（D1） | 编辑（Edit） | **始终需要** | 查找/创建数据库、检查旧数据、查询工作区状态和执行 migration |
| 账户（Account） | 账户设置（Account Settings） | 读取（Read） | 未配置 `CLOUDFLARE_ACCOUNT_ID` 时需要 | 通过 `/accounts` 自动发现唯一账户；显式配置账户 ID 后可省略 |
| 账户（Account） | Access：应用和策略（Access: Apps and Policies） | 编辑（Edit） | **仅 Cloudflare 登录模式**的首次启用、切回或配置修复 | 查找/创建 Access 应用，读取及更新邮箱策略 |
| 账户（Account） | Access：组织、身份提供程序和组（Access: Organizations, Identity Providers, and Groups） | 编辑（Edit） | **仅 Cloudflare 登录模式**的首次启用、切回或配置修复 | 读取 Zero Trust 团队域，查找身份提供程序，缺少时创建 OTP |
| 账户（Account） | 连接目录、帐户（Connectivity Directory, Accounts） | 管理员（Admin） | 启用 Mesh VPC 绑定时 | 允许 Worker 绑定 Workers VPC 网络（`vpc_networks`）；缺失时部署报 `10196` |

若启用控制台的 Mesh 节点自动入网，还需单独创建 `MESH_API_TOKEN`（GitHub Secret），权限仅包含 **Cloudflare One 连接器：WARP：编辑（Cloudflare One Connector: WARP: Edit）** 与 **Zero Trust：读取（Zero Trust: Read）**，账户资源限定到部署账户。它用于 `POST/GET/DELETE /accounts/{id}/warp_connector` 与 `GET /accounts/{id}/devices/registrations`；不要复用主部署 Token，也不要把 Token 填进 Run workflow 输入框。

Cloudflare 可能拆分、合并或重命名 Access 权限。若 Cloudflare 登录模式下已经找不到表中的两项精确名称，可使用兼容兜底：在 **账户（Account）** 权限中，将英文名称以 **`Access:`** 开头的权限全部设为 **编辑（Edit）**。中文界面也可能保留 `Access:` 英文前缀；该做法授权范围比上表更宽，仅在界面变化导致无法按最小权限配置时使用。GitHub 登录模式不需要这样设置。

账户资源（Account Resources）只选择实际部署账户。若 Token 可访问多个账户，设置 Actions Variable `CLOUDFLARE_ACCOUNT_ID`，脚本不会猜测目标账户。GitHub 登录模式完全不调用 Access API，因此不需要两项 Access 权限。

EdgeSSH 的 `CUSTOM_DOMAIN` 使用账户级 **Workers 自定义域名（Workers Custom Domains）** API，该能力由 **Workers 脚本（Workers Scripts）：编辑（Edit）** 覆盖；现有配置不使用普通 Workers 路由。因此，无论使用 `workers.dev` 还是 `CUSTOM_DOMAIN`，都不需要模板自带的 **区域（Zone）> Workers 路由（Workers Routes）：编辑（Edit）** 或 **区域（Zone）：读取（Read）**。只有自行把 `wrangler` 配置改成普通 route pattern 时，才需要把这两项 Zone 权限加回并限定到目标 Zone。

EdgeSSH 不使用 **Workers KV 存储（Workers KV Storage）**，也不再使用 **R2 存储（Workers R2 Storage）**；模板自带的 KV 与 R2 权限都可以移除。部署流程不调用任何 R2 API、不查找或创建 R2 桶，因此**不需要 R2 权限**。会话录制加密分片统一写入 D1 `recording_chunks`；依赖 R2 的云端自动加密备份（C5/C1）、R2 审计归档（C2）、大目录后台打包导出（B2/S3）与会话录制 R2 存储路径均已停用，开启入口与相关 UI 已隐藏或返回明确停用错误。文档站由 GitHub Actions 自动发布到 GitHub Pages，使用 GitHub 内置 `GITHUB_TOKEN`（`pages: write` / `id-token: write`），不需要 Cloudflare API Token 或 Cloudflare Pages 权限。

API Token 只存 GitHub Secret，不放普通变量、代码或命令行输入框。不要将 Token 填到 Run workflow 的邮箱字段。

## 独立预览 Worker 与端口转发

| 模式 | 默认入口 | 适用场景 | 部署要求 |
| --- | --- | --- | --- |
| `trusted` | 主 Worker `/_forward/<session>/` | 你信任的目标网站 | 无需第二 Worker；默认模式 |
| `isolated` | 独立预览 Worker | 不可信或可能被入侵的目标网站 | Actions 运行 `部署预览 Worker`，预览域名必须跨 site |

同源路径、HttpOnly Cookie 和新窗口不是沙箱；恶意脚本仍可代发主站 SSH API。主站 Cookie 不会转发给远端，但不防同源 JavaScript 调用接口。界面会显示风险警告并要求信任确认；连接期间禁用切换，用户需先点击停止再切换。未部署预览 Worker 时选择 isolated 不会回退到标准转发，而是明确拒绝连接。

普通 push 或 `Deploy` 只发布主 Worker，不新建 preview。需要 isolated 时，先按需在 Actions Variables 保存 `PREVIEW_DOMAIN`（留空默认 `<WORKER_NAME>-preview.<账户子域>.workers.dev`），再运行 Actions **部署预览 Worker**；该 workflow 先更新主 Worker 配置，再调用原可复用 Deploy 并传入 `deploy_preview=true`，仅该流程设置 `DEPLOY_PREVIEW_WORKER`。它发布只绑定 `SSH_SESSIONS` 的预览 Worker，不绑定 D1、ASSETS、加密密钥或主站接口，并设置主站 `PREVIEW_ORIGIN`。已有 `PREVIEW_ORIGIN` 在常规发布中保留，不自动删除；普通发布不会更新预览代码，修改预览实现时须重新运行该 workflow，现有预览 Worker 无需重新部署即可在界面切换。

主站与预览必须跨 site：自定义域名加默认 `workers.dev` 可行；自定义域名加同站自定义域名会拒绝；同账户双 `workers.dev` 也会拒绝，主站只有 `workers.dev` 时需独立自定义域名。专用 preview 同一 origin 内不同目标网站不相互隔离，切换前关闭旧预览窗口。

操作步骤：在端口转发页面选择主机和端口转发类型（如 `127.0.0.1` HTTP）→ 选择 `trusted` 或 `isolated`（trusted 需勾选界面信任确认，isolated 不需要）→ 确认指纹并连接。连接期间禁用模式切换，需先点击停止再切换。离开管理页或刷新后，Worker 保持 SSH 转发 8 分钟；期限内重新进入可恢复显示、重新打开预览或立即停止。8 分钟到期、用户点击停止、SSH 断线或 Durable Object 重启后预览失效；仅关闭目标预览 tab 不保证停止。isolated 票据 60 秒内只能兑换一次，兑换后的授权最长 1 小时；trusted 链接依赖主站登录及账户绑定，不使用一次性 fragment。

标准实现改写 HTML 属性、`srcset`、CSS URL、`Location`、Cookie 名称与 Path，并注入常见 `fetch`/XHR/EventSource/history/cookie 兼容脚本；不承诺任意网站透明代理。严格 CSP、动态 ES 模块、写死的 location、复杂 inline CSS/JS 框架仍可能需要 baseURL 配置，优先使用 isolated。仅支持 HTTP/SSE、相对资源、表单、目标 Cookie、重定向和 HTTP Basic 鉴权；HTTP 上游限 `127.0.0.1`，上传 16 MiB，CSS 重写 2 MiB，最多 24 个并发通道，通道闲置 60 秒。HTTPS 上游、WebSocket、Service Worker、写死的 `localhost`、OAuth 固定 callback 不支持。转发响应只作用于当前转发会话，不提供通用代理；`trusted` 页面与主站同源，仍可能借浏览器会话调用主站 API。

文件传输：SFTP 单文件上传与下载上限均为 2 GiB（网页与 CLI）；目录打包 ZIP 下载合计上限单独为 64 MiB，由服务端递归扫描并流式生成无压缩 ZIP、浏览器原生下载直接写盘（不在浏览器内打包）。网页上传与 CLI `get/put` 中断后自动重连续传，网页下载由浏览器原生 HTTP 流保存，断线后需重新发起。网页文件管理器支持目录递归上传/下载（单次最多 10,000 项、64 层，上传合计 2 GiB、目录 ZIP 下载合计 64 MiB，跳过符号链接与特殊文件）与单路径 `chmod` 权限修改。CLI `export/import` 支持本地口令加密的完整主机/凭据/密钥链备份与恢复（scrypt + AES-256-GCM，口令来自环境变量或文件，导入 `--dry-run` 只校验；备份文件需与口令分开保管）；CLI `--agent` 支持本机 SSH agent 公钥认证（私钥不离开本机；ProxyJump 目标主机可用而跳板机 hop 仍用已保存凭据；网页端不支持）；GitHub 模式 CLI 0.25.0+ 使用命名、可限定主机/操作、独立 1–365 天有效期、可在网页撤销的 CLI 令牌。`git-ssh`、`forward`、`edgessh-sftp` 的完整参数与边界见下文「CLI 调用」及 [CLI 文档](cli/README.md)。

## 自动执行顺序

1. 校验本地配置，运行类型检查、测试、前端构建和 Wrangler dry-run。
2. 自动发现唯一账户（显式账户 ID 优先），读取现有 Worker Secret **名称**，不尝试读取密钥明文。
3. 有 `CUSTOM_DOMAIN` 时使用该入口；否则读取账户 `workers.dev` 子域，未注册时自动注册确定性名称。已有子域不改名，避免影响其他 Worker。
4. 根据 `AUTH_PROVIDER` 仅准备所选认证：Cloudflare 普通重部署核对实际入口仍有 Access 网关，首次启用或从 GitHub 切回时核对应用、策略、Team Domain 与 AUD；GitHub 首次解析并固定管理员数字 ID，后续直接复用。
5. GitHub 模式不调用 Zero Trust API；Cloudflare 模式不需要 GitHub OAuth 参数。既有 Access 应用不重写人工 IdP 配置。
6. 按 ID 或名称复用 D1，不存在才创建；指定 ID 不存在时直接失败，不用新空库替代。不访问 R2 API，也不查找或创建任何 R2 桶。
7. 已有 `ENCRYPTION_KEY` 或 `ENCRYPTION_KEYS` 则保留；显式配置 `ENCRYPTION_KEYS` 时同步写入该 Secret（不覆盖、不删除已有 `ENCRYPTION_KEY`）；没有密钥且 D1 没有主机资料时，用安全随机数生成 32 字节 `ENCRYPTION_KEY`。会话/step-up 签名密钥与数据加密密钥分离：显式配置 `SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY` 时同步到 Worker（未配置时保留原值并回退旧派生行为）；`SESSION_IDLE_TIMEOUT_MINUTES` 作为普通 Variable 写入生成配置。
8. 执行远程 migration，仅应用增量 schema，不清空数据；单行 `workspace_state` 永久保存资料所有者、当前认证方式和会话代次。
9. 自动沿用旧库唯一资料所有者 ID，新库使用固定 `admin`。即使主机表后来清空，工作区 ID 也不再重新推断。新增 Secret 通过标准输入交给 Wrangler；若配置了 `MESH_API_TOKEN` 会一并写入 Worker Secret，`CLOUDFLARE_ACCOUNT_ID` 作为运行时变量写入。部署后核对当前模式必需的 Secret，并输出入口和 GitHub 回调地址。

生产任务通过 concurrency 串行运行，失败可修正原因后重跑，已创建的资源会复用。请勿用多个仓库同时管理同一个 Worker。

设置自定义域名时关闭备用 `workers.dev` 入口；两个 Worker 都关闭 Cloudflare 版本预览 URL；独立 workflow 发布专用 preview Worker 的正式地址。Cloudflare 模式校验 Access JWT；GitHub 模式使用 state、PKCE 和签名 HttpOnly Cookie。缺少认证不降级为匿名 SSH。

## 工作流按需执行与条件隔离

- **按需执行**：`Deploy` 工作流对 `push` 忽略纯文档路径（`docs/**`、`**/*.md`、`.github/workflows/docs.yml`），由 `Deploy docs` 单独发布；其余推送先由 `changes` 作业按 `git diff` 分类，分别决定是否运行单元检查、浏览器回归与 Worker 部署。手动触发或被其他工作流调用时始终完整执行。
- **效率优化**：Playwright 浏览器按 `package-lock.json` 缓存，浏览器测试使用 `--workers=4 --retries=1` 降低高负载下的偶发失败；`npm run check` 只包含应用类型、单测与 Wrangler dry-run，文档校验由 `npm run test:docs` 在文档工作流中执行。
- **条件隔离允许**：`Deploy` 的部署作业绑定 `production` 环境（可在 **Settings → Environments → production** 配置必需审核人、等待计时器或部署分支策略）；`Deploy docs` 使用 `github-pages` 环境且只拥有 `pages: write` / `id-token: write`。可复用工作流通过显式 `secrets:` 映射传递最小凭据，不使用 `secrets: inherit`。

## 发布 CLI npm 包

- `Publish CLI` 工作流仅在推送 `cli-v*` 标签或手动触发时运行；推送标签时会校验标签与 `cli/package.json` 版本一致，先安装 `cli/` 依赖并运行 CLI 测试，再执行 `npm publish --provenance --access public` 发布 `@karoy/edgessh`。
- 发布前在仓库 **Settings → Secrets and variables → Actions** 保存具有该包发布权限的 `NPM_TOKEN`；工作流只在必需的发布步骤通过 `NODE_AUTH_TOKEN` 引用该 Secret，不使用 `secrets: inherit`。
- 发布新版本时先更新 `cli/package.json` 与 `cli/package-lock.json` 的版本并提交到 `main`，再推送对应的 `cli-v<version>` 标签，或在 Actions 中手动运行 `Publish CLI`。

## 上游更新（不自动跟进）

本仓库不包含自动拉取或自动部署上游 `aozorae/EdgeSSH` 提交的工作流。上游代码会接触你的 Cloudflare Secret 与 SSH 凭据，任何“按提交标记自动部署”的机制都等价于把生产部署权限授予上游提交者，因此默认不启用。

需要跟进上游时，在本地或 Fork 中人工 `git fetch` 上游 `main`、审查差异并合并到自己的 `main` 后再推送（或手动运行 `Deploy`）。`Deploy` 工作流中的第三方 Action 均固定到完整提交 SHA，避免标签被移动带来的供应链风险。

## 其他可选配置

| 名称 | GitHub 位置 | 默认/示例 |
| --- | --- | --- |
| `ADMIN_EMAIL` | Variable，兼容 Secret | `you@example.com`；Run workflow 输入优先 |
| `CLOUDFLARE_ACCOUNT_ID` | Variable，兼容 Secret | 仅多账户 Token 或 Mesh 节点自动创建需要指定 |
| `MESH_API_TOKEN` | Secret | 仅启用 Mesh 节点自动入网时填写；见 [Cloudflare Mesh 私有节点](#cloudflare-mesh-私有节点可选) |
| `WORKER_NAME` | Variable | `edgessh` |
| `D1_DATABASE_NAME` | Variable | `<Worker 名>-accounts` |
| `D1_DATABASE_ID` | Variable | 指定已有 D1 UUID，不填则按名称查找 |
| `ACCESS_IDP_IDS` | Variable | 新应用采用的 IdP UUID，多个用逗号分隔 |
| `GH_ADMIN_ID` | Variable | 仅显式更换 GitHub 管理员时填写数字用户 ID |
| `PREVIEW_DOMAIN` | Variable | 仅 `部署预览 Worker` 使用；留空为 `<WORKER_NAME>-preview.<账户子域>.workers.dev` |
| `ENCRYPTION_KEY` | Secret，仅恢复/迁移使用 | 仅 Worker 尚无密钥时使用；已有密钥不会覆盖 |
| `ENCRYPTION_KEYS` | Secret，仅轮换/多密钥 | `kid:key[,kid:key...]` 或 JSON 数组；第一项为写密钥，其余仅解密；显式配置时同步到 Worker，留空或删除则保留 Worker 现有值 |
| `SESSION_SIGNING_KEY` | Secret，可选（单签名密钥） | 32 字节 Base64；与资料加密密钥分离，签名带派生 `kid`；仅在未配置 `SESSION_SIGNING_KEYS` 时生效；显式配置时同步到 Worker |
| `SESSION_SIGNING_KEYS` | Secret，可选（签名轮换/多密钥） | `kid:key[,kid:key...]` 或 JSON 数组（最多 8 把）；第一项签发、其余验签；显式配置时同步到 Worker，留空或删除保留 Worker 现有值；移除旧密钥后旧 `kid` 令牌立即失效 |
| `SESSION_IDLE_TIMEOUT_MINUTES` | Variable | 浏览器会话空闲超时分钟数 5–43200（默认 `1440` = 24 小时）；绝对上限仍为 30 天；CLI Bearer 与 Cloudflare Access 不受影响 |
| `AUDIT_LIMIT` | Variable | 每账号审计保留条数 50–1000（默认 200） |
| `AUDIT_SESSION_CREATE` | Variable | `on`（默认）/`off`/整数 N（每 N 条 `session.create` 记录 1 条） |
| `RECORDING_ENABLED` | Variable | `off`/`0`/`false` 关闭会话录制；默认开启（仍需客户端显式 `record: true`） |
| `RECORDING_MAX_BYTES` | Variable | 单会话录制上限，默认 1 MiB，硬上限 5 MiB |
| `RECORDING_QUOTA_BYTES` | Variable | 每账户未过期录制总量上限，默认 16 MiB，硬上限 64 MiB（0 禁用新录制） |
| `RECORDING_D1_MAX_BYTES` | Variable | D1 分片单会话上限，默认 256 KiB（录制统一走 D1） |
| `RECORDING_RETENTION_DAYS` | Variable | 录制保留天数 1–30（默认 7） |

`DB`、`AUDIT_CHAIN`、`SSH_SESSIONS`、`ASSETS`、`MESH` 是资源绑定，不是需要用户创建的变量；`wrangler.toml` 不声明任何 R2 桶绑定（`r2_buckets`），部署脚本只自动查找/创建 D1 数据库，不调用 R2 API。`CONNECT_TIMEOUT_MS` 已有默认值 `10000`。

### R2 相关功能已停用

本部署不再依赖 R2，以下功能已停用且不需要 R2 权限或建桶：

- 云端自动加密备份与一键恢复（C5/C1，含 D7 快照 `alertChannels` 段）：`GET /api/backups` 仅返回不可用状态，其余备份/恢复入口返回 409；安全面板不再显示云端备份入口与按钮；定时任务始终跳过。
- 审计日志自动归档到 R2（C2）：归档任务安全跳过且不删除 D1 审计行；`GET /api/audit/archives` 返回 `{ enabled: false, archives: [] }`，归档下载返回 410；审计仍保留既有 D1 保留窗口与哈希链校验。
- 大目录后台打包导出（B2/S3）：前端「后台打包」入口已隐藏，创建/重试/下载返回 409 停用错误；同步目录 ZIP 下载仍保持 64 MiB 上限。
- 会话录制 R2 存储路径（N-4）：录制与回放统一使用既有 D1 分片与回放/导出逻辑，上限受 `RECORDING_D1_MAX_BYTES` 约束；旧部署遗留的 R2 录制记录不再列出或可读。
- 运维状态中心不再展示 R2 桶用量，仅保留 D1 存储水位估算。

## 定时任务与告警（可选，N-1）

默认关闭；未配置时 Worker 的 `scheduled` handler 与 `/__cron` 都不会执行任务、不写 D1、不发通知。需要时按以下步骤开启（`wrangler.toml` 模板已包含 `[triggers] crons = ["0 * * * *"]` 与 `[vars] CRON_ENABLED = "false"`，部署脚本会保留 `[triggers]` 与 `[vars]`）：

1. 在 Fork 的 `wrangler.toml` 的 `[vars]` 中把 `CRON_ENABLED` 改为 `"true"`（或 `"1"`/`"on"`），重新运行 **Deploy**。`[triggers] crons` 默认每小时整点（UTC）触发；Free 套餐支持 Cron Trigger，建议保持小时/天级，不要改为每分钟。多个计划可按 Cloudflare 语法增加，任务仍按各自间隔在 `cron_state` 中节流。
2. 配置敏感值（推荐 Worker Secrets，不要写进 `wrangler.toml` 或 Actions Variable；部署脚本不会删除已有 Worker Secret）：
   - `CRON_SECRET`：手动/内部调用 `POST /__cron?cron=<name>` 时 `x-cron-secret` 头的共享密钥；**未配置时该 HTTP 路由始终 403**。建议用 `openssl rand -base64 32` 生成，`npx wrangler secret put CRON_SECRET`（或在 Cloudflare 控制台 Workers → 设置 → 变量和机密 添加）。
   - `CRON_WEBHOOK_URL`：通知 Webhook 地址，只接受 `https:`。
   - `CRON_WEBHOOK_TOKEN`（可选）：`generic` 类型时作为 `Authorization: Bearer` 发送。
3. 可选的非敏感配置写在 `wrangler.toml` 的 `[vars]`（或本地部署时通过环境变量，部署脚本按模板 vars 生成配置；直接在控制台改普通变量会在下次部署被覆盖）：

| 名称 | 默认 | 说明 |
| --- | --- | --- |
| `CRON_ENABLED` | `false` | 总开关；`true`/`1`/`on`/`yes` 开启 |
| `CRON_INTERVAL_MINUTES` | — | 统一任务间隔（分钟，1–10080）；未设置时按任务默认值 |
| `CRON_OFFLINE_INTERVAL_MINUTES` | `60` | 主机离线探测间隔 |
| `CRON_CERT_INTERVAL_MINUTES` | `1440` | 证书临期检查间隔 |
| `CRON_ANOMALY_INTERVAL_MINUTES` | `60` | 登录/限流异常汇总间隔 |
| `CRON_CLEANUP_INTERVAL_MINUTES` | `1440` | 过期数据清理间隔 |
| `CRON_MAX_PROBES` | `8` | 每轮最多探测主机数（1–10，Free 下控制子请求/CPU） |
| `CRON_OFFLINE_THRESHOLD` | `3` | 连续失败多少次标记离线（1–20） |
| `CRON_PROBE_TIMEOUT_MS` | `4000` | 单次 TCP 探测超时（100–10000ms） |
| `CRON_CERT_WARNING_DAYS` | `14` | 证书临期阈值（天） |
| `CRON_ANOMALY_WINDOW_MINUTES` | `60` | 限流/登录异常统计窗口（分钟） |
| `CRON_AUDIT_MAX_AGE_DAYS` | `90` | 清理超过该天数的审计记录 |
| `CRON_WEBHOOK_TYPE` | 按 URL 推断 | `generic` / `feishu` / `slack` / `discord` / `telegram` |
| `CRON_WEBHOOK_TEMPLATE` | — | 文本模板，支持 `{{title}}` / `{{body}}` / `{{time}}` / `{{counts}}` |
| `CRON_WEBHOOK_CHAT_ID` | — | Telegram 目标 chat_id（必填） |
| `CRON_WEBHOOK_RETRIES` | `2` | 失败后重试次数（0–5，总尝试 = 1 + 重试） |
| `CRON_WEBHOOK_RETRY_DELAY_MS` | `250` | 重试退避基数（毫秒） |
| `CRON_NOTIFY_EMPTY` | `false` | 设为 `true` 时即使无告警也发送巡检摘要 |
| `CRON_EMAIL_TO` / `CRON_EMAIL_FROM` | — | 可选邮件补充；需配置 `EMAIL` `send_email` 绑定且发件地址已验证 |

4. 手动触发验证（可选，需已配置 `CRON_SECRET`）：
   ```bash
   curl -X POST "https://你的入口/__cron?cron=manual" -H "x-cron-secret: $CRON_SECRET"
   ```
   返回 JSON 摘要（`enabled`、各任务状态、`offline`/`certificates`/`anomalies`/`cleanup` 计数、`notified`）；缺少 `cron` 参数返回 400，密钥错误或未配置 `CRON_SECRET` 返回 403，非 POST 返回 405。标准 Cron Trigger 由 `scheduled` handler 执行，不需要 HTTP 暴露。

**任务与预算**：主机离线探测复用现有 `host-status` 与 S-1 加密元数据索引，只处理最久未探测的有限主机并批量写入 `cron_host_status`（连续失败达到阈值才标记离线）；证书临期复用 T-23 解析；异常汇总读取 `rate_limits`/`audit_log` 聚合计数；清理任务每类每次最多删除 500 行过期 `rate_limits`、`step_up_uses`、`revoked_sessions`、`cli_auth_codes`、`cli_tokens`、超龄 `audit_log` 与孤儿主机状态。迁移 `0018a_cron.sql` 由部署脚本自动应用。每小时触发每天 24 次，默认每轮至多 8 次主机探测 + 少量批量 D1 写入；不增加普通请求的 D1 写入。通知载荷只含计数与主机 ID 的 16 位不可逆哈希，不含主机名、IP、凭据或限流键。

**Webhook 类型**：`feishu`（飞书/Lark 自定义机器人 `msg_type=text`）、`slack`（`{ text }`）、`discord`（`{ content }`）、`telegram`（`{ chat_id, text }`，URL 使用 `https://api.telegram.org/bot<token>/sendMessage`）、`generic`（`{ source, event, title, text, counts, timestamp }`，可选 Bearer Token）。失败按配置有限重试后静默放弃，并输出 `cron.webhook_failed` 结构化日志（不含 URL/响应体）；未配置 Webhook 或邮件时跳过，不报错。

**安全注意**：`CRON_SECRET`、`CRON_WEBHOOK_URL`（可能含 Telegram Bot Token/Slack 密钥）与 `CRON_WEBHOOK_TOKEN` 只放 Worker Secret，不要提交到仓库或写入普通变量；`/__cron` 不是普通 API 路由，不要在前面移除密钥校验或把 `CRON_SECRET` 写进前端。详见 `docs/reference/security.md`「定时任务入口与 Webhook 安全」与 `docs/reference/limits.md`「定时任务与告警」。

### Web Push 告警（可选，PWA）

在现有 Cron 告警与定时任务通知旁挂 Web Push 通道，不新增 Cron Trigger 或 Durable Object。未配置 VAPID 密钥时全链路静默关闭：不访问 D1、不发送任何推送请求，安全面板显示「未启用」。

1. 生成一对 P-256 VAPID 密钥，分别以无填充 base64url 保存：公钥为 65 字节未压缩点（以 `0x04` 开头），私钥为 32 字节标量。可用 `npx web-push generate-vapid-keys` 或任意 P-256 密钥工具导出。
2. 配置 Worker Secrets（不要写入 `wrangler.toml` 或 Actions Variable；部署脚本不会删除已有 Worker Secret）：
   ```bash
   npx wrangler secret put VAPID_PUBLIC_KEY
   npx wrangler secret put VAPID_PRIVATE_KEY
   npx wrangler secret put VAPID_SUBJECT   # 可选：mailto: 或 https:// 联系地址；缺省取 APP_ORIGIN 或内置占位地址
   ```
3. 用户从 HTTPS 入口安装 PWA 后，在「安全与审计 → Web Push 告警（PWA）」点击「订阅推送通知」并允许通知权限。订阅登记到 D1 `push_subscriptions`（迁移 `0025_push_subscriptions.sql` 由部署脚本自动应用），每账号最多 5 个；每个设备可单独移除。
4. 订阅接口（需管理员会话或 `manage` CLI 令牌）：`GET /api/security/push` 返回启用状态、公钥与订阅摘要；`POST /api/security/push/subscriptions` 登记/刷新 `{ endpoint, keys: { p256dh, auth } }`；`DELETE /api/security/push/subscriptions/<id>` 移除。端点为 `https://`，变更每账号限流 30 次/5 分钟，写入 `push.subscribe` / `push.unsubscribe` 审计；摘要只含端点哈希与主机名，不回传完整端点或密钥。
5. 触发条件与 Webhook 一致（离线主机、证书临期/过期、异常汇总、定时任务失败等），载荷仅含计数与截断主机哈希（≤3000 字节）；单轮最多处理 20 条订阅，404/410 失效端点自动清理（单次发送最多 5 条），其它失败输出 `cron.webpush_failed` 日志；不改变 `CRON_ENABLED` 等原有开关。
6. 浏览器前提：桌面 Chrome / Firefox、Android 安装态直接支持；iOS / iPadOS 需 16.4+ 并先「添加到主屏幕」后从安装应用打开。Web Push 不会把 `/api/*` 放入离线缓存。

**Web Push 安全注意**：`VAPID_PRIVATE_KEY` 只放 Worker Secret，不要提交到仓库、前端或日志；`GET /api/security/push` 仅返回公钥。详见 `docs/usage/pwa.md` 与 `docs/reference/limits.md`「Web Push 告警（PWA）」。

## Cloudflare Mesh 私有节点（可选）

Mesh 让没有公网 IP 的 Linux 服务器通过 Cloudflare One 私有网络加入 EdgeSSH。Worker 与 Durable Object 使用 `wrangler.toml` 中的 Workers VPC 绑定直连 Mesh 地址：

```toml
[[vpc_networks]]
binding = "MESH"
network_id = "cf1:network"
remote = true
```

`src/backend/security.ts` 的 `isMeshAddress()` 仅放行 `100.96.0.0/12`；该地址段跳过公网 SSRF 校验，改由 `env.MESH.connect()` 拨号，其余主机仍走原有公网校验与 `cloudflare:sockets`。

### 前置条件

- 账户已开通 Cloudflare One Mesh；控制台路径：`https://dash.cloudflare.com/?to=/:account/mesh`
- 主 `CLOUDFLARE_API_TOKEN` 含 **连接目录、帐户：管理员**，否则部署失败并报 `10196`
- 若使用自动创建节点，另配 `MESH_API_TOKEN`（Secret）和 `CLOUDFLARE_ACCOUNT_ID`（Variable）；`/api/mesh/config` 返回 `{"enabled":true}` 时「添加主机」才会显示 **Mesh 节点（自动入网）**

### 目标机要求与安装命令

目标机需 **Debian 12/13 或 Ubuntu 22.04+，≥3 vCPU**，且能访问 `pkg.cloudflareclient.com` 与 Cloudflare WARP UDP 端口。生成命令会先校验 `$VERSION_CODENAME`（仅允许 `jammy`、`noble`、`bookworm`、`trixie`、`questing`、`forky`），不支持的系统直接报错退出，不会写入失效的 apt 源。例如 Ubuntu 20.04（`focal`）不在 Cloudflare 软件源中，且 `jammy` 包依赖 `GLIBC_2.34`，不能简单替换代号套用。

安装命令会完成：安装 `gnupg` 与 Cloudflare apt 源、安装 `cloudflare-mesh`、开启 IP 转发 sysctl、用 connector token 注册并连接。无 systemd 的容器需要自行启动 `dbus-daemon` 与 `/bin/warp-svc` 后再执行 `warp-cli --accept-tos connector new <token>`；普通 Debian/Ubuntu 主机会由 systemd 自动拉起。

### 入网流程与清理

1. 「添加主机」→ 连接方式选 **Mesh 节点（自动入网）** → 填写名称与 Mesh 节点标识 → 点击「创建 Mesh 节点并生成命令」。
2. 复制命令到目标机执行；界面每 4 秒轮询 `/api/mesh/nodes/{id}`，通过 `GET /accounts/{id}/devices/registrations?id=<client_id>` 解析 `virtual_ipv4`，上线后自动回填主机地址；同时调用 `GET /accounts/{id}/warp_connector/{id}/connections` 读取 `conns[].origin_ip`，保存主机时作为 `locationHost` 用于地理定位（`/warp_connector/{id}` 的 `connections` 字段已废弃）。
3. 填写 SSH 凭据（建议私钥）与主机指纹，测试连接并加密保存。
4. 「清理节点」会调用 `DELETE /api/mesh/nodes/{id}` 删除 Cloudflare Mesh 节点并重置表单，同时显示成功/失败反馈；取消或关闭弹窗也会静默清理未完成的节点，避免留下孤儿节点。已保存的 EdgeSSH 主机不会因此自动删除。

手动方式：也可先在 Cloudflare Mesh 面板创建节点、拿到 Mesh IP，再在 EdgeSSH 里以「常规 SSH 主机」填写该 IP（前提是 `MESH` 绑定已启用）。

### 安全边界

- `isMeshAddress()` 仅放行 `100.96.0.0/12` 的 IPv4 字面量；该段在 `isPrivateAddress()` 中属于私有地址，是「目标地址限制」的受控例外之一。其他受控例外（ProxyJump、CLI `forward`、`edgessh-sftp` 适配）见[架构与安全边界](docs/reference/security.md)与下文，均不放宽任意公网 SSRF；非 Mesh 目标仍执行公网解析校验与已校验 IP 直连，防 DNS 重绑定。
- `env.MESH.connect()` 的范围是当前账户 `cf1:network` Mesh 网络，涵盖向导创建的节点以及账户内其他 Mesh 节点/设备（如 WARP 设备），不限于向导登记的 IP；端口沿用 1–65535（排除 25）校验，不强制为 22。
- 地理定位 `locateHost()` 会先过滤私有地址，Mesh IP 不会发送给 ipwho.is / geojs.io；主机保存的 `locationHost` 仅来自 `origin_ip` 中的公网地址，解析不到位置时显示「位置未知」。
- Mesh 管理 API 与主机 API 共用管理员认证、HTTPS 与同源 CSRF 检查；connector token 只在创建时返回给浏览器用于生成安装命令，不写入 D1，弹窗关闭时清空。
- 单管理员部署中，能登录 EdgeSSH 的主体本就可以在 Mesh 节点上执行任意 SSH 命令。如需进一步收窄，可把 Mesh 目标端口限制为 22，或按 D1 登记的 Mesh IP 白名单放行。

<a id="worker-runtime-secrets"></a>

## 公网跳板机（ProxyJump）

无需安装 Mesh 客户端、也无需 Cloudflare Access TCP 应用，只要有一台公网可 SSH 的跳板机，即可在「连接方式」选择「公网跳板机 → 内网主机」接入 NAT/内网服务器；如果内网仍隔着一层堡垒机，可继续添加最多 3 台上游跳板机（链路共 4 跳），连接顺序为 Worker → 第一跳（公网）→ 上游跳板机…… → 目标。

### 配置步骤

1. 在跳板机上准备专用 SSH 账户与密钥（建议 Ed25519，禁止密码登录），记录公网地址、SSH 端口、主机名指纹（`ssh-keyscan -p <jumpPort> <jumpHost> | ssh-keygen -lf -`）。
2. 在每台跳板机的 `/etc/ssh/sshd_config` 限制转发目标，避免跳板机成为开放内网代理：

   ```sshconfig
   AllowTcpForwarding yes
   PermitOpen "10.0.0.6:2223 10.0.0.5:2200"
   ```

   保存后 `sshd -t && systemctl reload sshd`。`PermitOpen` 必须与该跳实际需要转发到的下一跳 `host:port`（或最终目标）完全一致。注意第一跳的 `PermitOpen` 放行第二跳私网地址，第二跳放行最终目标地址；上游跳板机必须是私网 IP 或 `.internal` / `.local` / `.localhost` 域名。
3. 在 EdgeSSH 添加主机：
   - 主机地址填内网私网 IP（如 `10.0.0.5`）或 `.internal` / `.local` / `.localhost` 域名；端口填内网 SSH 实际端口（如 `2200`，不必为 22）；填写内网目标用户名与凭据、指纹。
   - 展开「公网跳板机 → 内网主机」，填写第一跳跳板机公网地址、端口（如 `2222`）、用户名、凭据、指纹与可选主机 CA 公钥。
   - 如需多跳，点击「添加下一跳」逐跳填写私网地址、端口、用户名、凭据、指纹与可选主机 CA 公钥（最多共 4 跳）。
   - 测试连接并加密保存。之后终端、文件管理、进程监控和端口转发均自动走整条跳板机链。

### 安全边界

- **Worker 只拨号第一跳公网跳板机**：`assertPublicTarget()` 先经 Cloudflare DoH 解析并拒绝私网/保留地址，再连接校验过的 IP；后续跳板机与最终内网目标不参与 Worker 侧 DNS 解析或 TCP 连接，只是在上一跳认证完成后作为 `direct-tcpip` 通道参数逐级发送。
- **链路地址限制**：第一跳必须是公网地址；后续每一跳与最终目标都必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 后缀域名，拒绝公网地址与 Mesh 地址 `100.96.0.0/12`，防止把跳板机当作任意公网代理。每跳端口各自按 1–65535 校验并排除 25，均不强制为 22；链中 `host:port` 不得重复形成回环，最多 4 跳。
- **逐跳独立认证**：每一跳与目标机各自完成完整 SSH KEX、认证与主机指纹/主机证书校验；未固定指纹时浏览器按第一跳到目标的顺序串行弹窗确认（消息带 1 起始的 `hopIndex`），任一跳确认结果不会污染其他跳的信任列表。每跳凭据用 `AES-256-GCM` + 账户/主机 AAD 加密存 D1，列表与编辑接口仅暴露 `hasCredential`，`/api/hosts/{id}/jump-credentials?hop=N` 按需返回第 N 跳（0 起始）凭据。
- **级联清理**：关闭时先关闭目标与最内层会话（通过 `direct-tcpip` 逐级发 `CHANNEL_CLOSE`），再按链路反向关闭到第一跳 TCP；连接取消、超时或 WebSocket 断开都会终止整条链路资源，凭据用后即清零。

### 性能、认证与 Workers Free 评估

- **认证并行、握手串行**：各跳与目标机的密钥链读取、首跳公网 SSRF/DNS 校验在连接前并行执行；各层 SSH 握手按「第一跳 KEX/认证 → `direct-tcpip` → 下一跳 KEX/认证 → … → 目标机」串行，避免凭据在主机指纹确认前发出。
- **开销**：相比直连多 N 层 SSH（N = 跳数 + 目标），首连每跳约 +5~7 RTT；稳态每层增加 AES-GCM 加解密与通道窗口管理，SFTP 64 KiB 块会按每层 32 KiB 分片逐级转发。WebCrypto 原生 AES-GCM 开销很小，且 `SSHSessionDO.webSocketMessage` 属于 Durable Object 请求（默认 30 s CPU/请求），不受 Worker `fetch` 的 10 ms CPU 上限约束；上限 4 跳控制链路过深的握手 CPU 与故障面。
- **Workers Free 口径**（以 Cloudflare 官方计费为准，2026-12）：Workers 100,000 请求/天（账户内所有 Worker 共享）、10 ms CPU/次 Worker `fetch`、50 子请求/请求、6 并发出站连接/请求；Durable Objects（SQLite 后端）100,000 请求/天（入站 WS 消息按 20:1 折算，相当于 200 万条入站消息/天）、13,000 GB-s/天，按 128 MB 固定内存折算 ≈ 104,000 秒/天 ≈ 28.9 小时/天的**累计活跃会话时长**；D1 与 DO SQLite 合计 5,000,000 行读/天、100,000 行写/天、5 GB 存储（账户总计）；Cloudflare Mesh 免费 50 节点 + 50 用户。
- **真实瓶颈与休眠**：代码已使用 `state.acceptWebSocket()`（`src/backend/durable-object.ts:174`）与 `serializeAttachment()` 休眠 API，但 `SSHSession.readLoop()` 在 SSH TCP 连接存活期间始终挂起 `await reader.read()`（`src/backend/session.ts:354`），Durable Object 因此不具备休眠资格，活跃会话全时长计入 duration。1 个 24 小时常连终端约占 83% 的 duration 配额，2 个常连会超额；每天 4~8 小时、1~2 个并发会话仅占 28%~55%，余量充足。Worker 请求与 D1 行读写在个人使用下远未触顶（每次 CLI 操作约 4~5 个 Worker 请求，1,000 次/天约 5,000 请求）。
- **Free 档使用建议**：避免多终端 24 小时挂机；`exec`/SFTP/`forward` 可用 `--timeout` 限制（`exec` 默认 60 秒、上限 600 秒；CLI 输出默认 1 MiB、输入默认 16 MiB，均可配置到最高 64 MiB，服务端硬上限 64 MiB；`forward` 默认/最长 600 秒，单条 forward 模式 SSH 会话最多复用 24 个并发本地通道、每方向 256 KiB 流控，仅回环监听与 SOCKS5 CONNECT，不支持 UDP 或远程 `-R`，用完后 Ctrl+C 释放；原生 `sftp`/`scp -S` 适配（`edgessh-sftp`）硬时限 600 秒、双向 256 KiB 流控、不重试/不续传、无后台任务，大批量或长传输应改用 `get/put`；长任务交给远端 `tmux`/`systemd`，不提供无限输出或无限时长）；Git 智能协议通过 CLI 0.24.0+ `git-ssh` 走同一流式 `exec`，默认输入最多 64 MiB、stdout+stderr 输出合计最多 64 MiB、最长 600 秒、无重试或续传，超过该体积的 pack 应改用已有工具；SFTP 单文件下载上限 2 GiB、目录 ZIP 下载单独限 64 MiB，同一 SFTP 会话只允许一个活跃下载且单次下载硬上限 24 小时（CLI `get/put` 默认 6 小时，`--retries` 默认 3、最多 10）；交互终端已内置 **30 分钟空闲自动断开**（`src/backend/session.ts` 的 `INTERACTIVE_IDLE_TIMEOUT_MS`）：仅统计真实终端输入、PTY 输出与窗口 resize，心跳 `ping`/`pong` 不算活动；超时先下发 `status: idle_timeout` 再以正常关闭码 `1000` 结束会话，前端不会自动重连。该保护覆盖直连、Mesh 与 ProxyJump 的交互终端，不影响 `exec`/SFTP/进程监控及跳板机内部转发会话。ProxyJump 相比直连只增加每跳的握手 RTT 与少量 CPU，Worker 仍只占用 1 个出站 TCP socket，不增加 DO 时长系数，可在 Free 账户运行；最多 4 跳的上限用于控制握手 CPU 与认证面。
- **复用**：同一 Durable Object 内的 SFTP、进程监控与端口转发复用已建立的整条跳板机链，不重复认证。

### CLI 调用

CLI 与网页共用同一套主机、凭据和跳板机链：直连公网、Mesh 与多跳 ProxyJump 主机均可直接执行 `exec` / `connect` / `ls` / `get` / `put` / `forward` 以及原生 `sftp`/`scp -S` 适配。

- **原生 SFTP 适配（CLI 0.27.0+）**：安装 CLI 后即可用 `sftp -S edgessh-sftp HOST_ID` 或 OpenSSH 9+ 的 `scp -S edgessh-sftp ...`；目标主机不是 EdgeSSH 主机名时用 `EDGESSH_HOST=HOST_ID` 指定。复用现有 `sftp` 会话与 `/api/sftp` 附件透传原始 SFTP 子系统，仅接受 `-s` 与 `sftp` 子系统（拒绝 `-i`、旧式 scp `-O`、exec），单次硬时限 600 秒、64 KiB 分块、256 KiB 流控窗口，不重试/不续传/不写审计、无后台任务。受限 CLI 令牌需要 `sftp` 操作并允许所选主机；大文件或批量同步建议使用可续传的 `get/put`。

- **本地转发（CLI 0.26.0+）**：`edgessh forward <host> --local 本地端口:远端主机:远端端口 [--socks 本地端口]` 仅监听本机回环地址，使用一条 `forward` 模式 SSH 会话复用最多 24 个 `direct-tcpip` 通道，每方向 256 KiB 流控、单帧 64 KiB、默认/最长 600 秒；SOCKS5 仅无认证 CONNECT，无 UDP、远程 `-R` 或后台任务，目标由远端 SSH 服务器解析连接并受其 `AllowTcpForwarding`/`PermitOpen` 约束。受限 CLI 令牌需要 `connect` 操作并允许所选主机。

- **GitHub OAuth 模式**：`/api/health` 返回 `authProvider: "github"`；CLI（0.25.0+）使用不透明 CLI 令牌，D1 `cli_tokens`（迁移 `0009_cli_tokens.sql`，最后使用时间见 `0013_cli_token_last_used.sql`）仅保存 SHA-256 摘要、名称、操作/主机范围、`authRevision`、到期时间与最后使用时间，每账号最多 50 个有效令牌，创建时清理过期/旧 revision 行；创建/撤销写入审计（仅令牌 ID，不含明文或摘要）。`edgessh login` 通过 `/cli-auth?redirect=http://127.0.0.1:<port>/callback&state=...&challenge=...` 在本机回环接收 60 秒一次性授权码，再用本地 PKCE verifier `POST /api/cli-token` 兑换默认令牌（30 天、全部主机与操作，可用 `--name` 命名）；仅允许 `127.0.0.1` / `localhost` 回调与随机 state，避免长效令牌出现在 URL。`GET /api/cli-token` 不再签发令牌；命名、按主机/操作限制、独立有效期（1–365 天）和撤销通过已登录浏览器「安全与审计 → CLI 令牌」或 `/api/cli-tokens` 管理，管理接口拒绝 CLI bearer 令牌。每个 Worker 请求入口做一次 D1 校验，不在 WebSocket 每帧查库；验证成功时仅在最后使用时间为空或超过 60 秒节流窗口才条件更新一次，撤销立即生效，退出登录提升 `authRevision` 作废旧令牌（由 `auth.logout` 审计覆盖）。读取主机/跳板机凭据的 `/api/hosts/:id/credentials` 与 `/jump-credentials` 要求令牌含 `credentials`（或 `manage`）操作并保留 token 主机范围、二次验证与审计；迁移 `0028_cli_token_credentials.sql` 为已存在且含 `connect`/`exec`/`sftp` 的旧令牌回填 `credentials`，新令牌需显式勾选。非交互环境用新令牌执行 `edgessh login --token <TOKEN>` 或 `EDGESSH_TOKEN`；旧版 CLI 0.24.0 及更早的签名 JWT 不再接受，需成对升级。
- **Cloudflare Access 模式**：沿用 `cloudflared access login` / `token` 与既有 Access 请求头，CLI 不变。
- **ProxyJump**：CLI 读取 `host.jump` 链并逐跳调用 `/api/hosts/{id}/jump-credentials?hop=N`（第一跳不带查询参数），在 connect 报文携带嵌套 `jump`；每跳与目标主机密钥按 `hop` / 1 起始 `hopIndex` 分别确认与固化，第一跳指纹写入 `${origin}|jump|${host}:${port}`，后续写入 `${origin}|jump2|...`、`jump3` 等（`--jump-fingerprint` 可显式固定第一跳指纹；后续跳使用已保存指纹、主机证书或 `--accept-new`）。

## 密钥生命周期与旧版升级

- `ENCRYPTION_KEY` 的持久化来源是 **Cloudflare Worker Secrets**。Cloudflare 模式自动取得并保存 Team Domain/AUD；GitHub Client Secret 由 GitHub Actions Secret 同步到 Worker。不要保存为 Variable 或明文配置。
- 新部署不需要 GitHub 写 Secrets 权限或额外 GitHub Token。生成的值不写入文件、命令行参数或 Actions artifact。
- 重跑、推送新代码时保留原加密密钥。GitHub 中遗留的同名密钥不会替换 Worker 中的密钥。
- **已有 D1 主机资料但缺少密钥时停止部署。** 必须恢复原密钥，不能生成新密钥假装修复。Cloudflare API 不提供 Secret 明文读回，自动生成的密钥也不会显示给用户；不要删除 Worker/Secret。需要独立灾备时，可在首次部署前自行生成并安全备份 32 字节 Base64 密钥，再保存为 `ENCRYPTION_KEY` GitHub Secret。
- 旧部署无需重新输入邮箱，也不要求复制 Secret 回 GitHub；同为 Cloudflare 模式的普通重部署会实际探测入口仍受 Access 保护并保留现有 Secret，不要求新增 Zero Trust API 权限。首次启用或从 GitHub 切回时才从 Access 应用核对 Team Domain、AUD 与策略；任何路径都不会仅凭 Secret 名称判定有效，也不会改写人工维护的 IdP 或身份策略。
- 若需要自动创建/管理 Access，或更换 hostname，请提供 `ADMIN_EMAIL`。自动管理使用账户级 Access API；原有 Zone 级应用请先核对，不要在同一 hostname 叠加应用。
- 切换认证方式不改变 `ENCRYPTION_KEY`、D1 和管理员资料所有者。不要通过更换密钥来切换登录方式。
- 新写入的密文使用 `v2.<kid>.<iv>.<ciphertext>` 格式，旧 `v1` 密文继续可解密；需要更换加密密钥时按下一节轮换，不要直接替换 `ENCRYPTION_KEY`。

## 加密密钥版本与轮换

### 密文格式与 AAD

- `v1`（历史格式）：`v1.<base64 IV>.<base64 ciphertext+tag>`，AAD 为 `edgessh:v1:<accountId>:<hostId>`；解密时优先尝试 `ENCRYPTION_KEY`，再依次尝试 `ENCRYPTION_KEYS` 中的密钥。
- `v2`（当前写格式）：`v2.<kid>.<base64 IV>.<base64 ciphertext+tag>`，AAD 为 `edgessh:v2:<kid>:<accountId>:<hostId>`；解密按 `kid` 精确选密钥，未知 `kid` 直接报错。
- `kid` 默认由密钥字节的 SHA-256 前 8 字节（16 位十六进制）派生，确定性、不泄露密钥；也可在 `ENCRYPTION_KEYS` 中显式写成 `kid:base64key`（`kid` 只能含字母、数字、`_`、`-`，最长 32 位）。显式 `kid` 之外仍会登记该密钥的派生 `kid`，以兼容历史上由 `ENCRYPTION_KEY` 写出的 v2 密文。
- 覆盖表：`hosts`、`keychain`、`snippets`、`forward_rules`、`workspace_security`（TOTP）；各表 AAD 的 `hostId` 部分沿用现有调用（主机 ID、`keychain:<id>`、`snippet:<id>`、`forward-rule:<id>`、`security:<accountId>`）。

### 多密钥配置

- 保持只配置 `ENCRYPTION_KEY` 时行为不变：它是唯一写密钥，也用于解密全部 v1 与由它写出的 v2 密文。
- 配置 `ENCRYPTION_KEYS`（逗号分隔或 JSON 字符串数组，每项 `kid:base64key` 或仅 `base64key`）时：**第一项是当前写密钥**，其余只用于解密；最多 8 把。
  - 示例（Actions Secret）：`ENCRYPTION_KEYS=k_new:NEW_KEY_BASE64,k_old:OLD_KEY_BASE64`
  - 旧的 `ENCRYPTION_KEY` Secret 在 Worker 中会继续保留，并作为额外的解密密钥（v1 与派生 kid 的 v2）；它不会被新部署删除或覆盖。
- 会话/二次验证签名密钥优先使用独立的 `SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY`（见下一节「会话 / step-up 签名密钥轮换（S5）」），与资料加密密钥解耦；未配置独立签名密钥时仍回退旧行为：有 `ENCRYPTION_KEY` 时沿用旧密钥（轮换资料密钥不会强制登出），仅在配置 `ENCRYPTION_KEYS` 时用第一项。移除 `ENCRYPTION_KEY` 或改变其内容会使依赖旧派生的无 `kid` 会话与未过期 step-up 令牌失效，需重新登录。
- 部署脚本校验密钥格式、数量、重复密钥/重复 `kid` 与冲突；不合法的 `ENCRYPTION_KEYS`、`SESSION_SIGNING_KEYS`、`SESSION_SIGNING_KEY` 与 `SESSION_IDLE_TIMEOUT_MINUTES` 会在部署前失败。

### 轮换操作步骤

前提：必须能取得**旧密钥的明文值**（例如原本由 Actions Secret `ENCRYPTION_KEY` 自备并已备份）。Cloudflare API 无法读回自动生成的 Worker Secret；若旧密钥已丢失/未知，无法轮换，只能保持原状。

1. 生成新密钥：`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`，安全保存。
2. 在 GitHub Actions Secrets 新增/更新 `ENCRYPTION_KEYS` 为 `k_new:NEW_KEY_BASE64,k_old:OLD_KEY_BASE64`（新密钥在前 = 写密钥，旧密钥在后仅解密），运行 **Deploy**。此时新写入数据用 `k_new`，旧数据仍可用 `k_old` 解密。
3. 在本机用同一组密钥和 Cloudflare 凭据运行重加密工具（幂等，可重复执行；不会创建不存在的数据库）：
   ```bash
   export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... D1_DATABASE_ID=...
   export ENCRYPTION_KEYS='k_new:NEW_KEY_BASE64,k_old:OLD_KEY_BASE64'
   npm run rotate:encryption -- --dry-run    # 只校验可解密性并统计，不写入
   npm run rotate:encryption                 # 分批重加密 + 回读校验；--batch-size 50 可调
   ```
   已是 `k_new` 的行会跳过；失败行写入日志并可用 `--failures-file failures.json` 保存，修复后直接重跑即可续跑。所有行通过回读校验且失败数为 0 后再继续。
4. 确认已无旧格式/旧 kid 数据：用只含新密钥的配置再做一次只读检查，失败数应为 0：
   ```bash
   ENCRYPTION_KEYS='k_new:NEW_KEY_BASE64' npm run rotate:encryption -- --dry-run
   ```
5. 在 Actions 将 `ENCRYPTION_KEYS` 改为只剩新密钥 `k_new:NEW_KEY_BASE64`，运行 **Deploy**。旧数据已全部用新密钥重加密，可安全移除旧密钥。
6. 如需彻底从 Worker 删除历史 `ENCRYPTION_KEY` Secret，在 Cloudflare 控制台（Workers → 设置 → 变量和机密）或本地 `wrangler secret delete ENCRYPTION_KEY` 删除；删除前再次确认第 4 步通过。注意：若尚未配置独立会话签名密钥（`SESSION_SIGNING_KEYS` / `SESSION_SIGNING_KEY`），删除或改变 `ENCRYPTION_KEY` 会使依赖旧派生的无 `kid` 会话全部失效；配置独立签名密钥后即可在轮换资料密钥时保持现有会话有效（见下一节）。
7. 若原本在 Actions 保存了旧 `ENCRYPTION_KEY` Secret，完成轮换后一并更新或删除，避免后续误用。

### 回滚说明

- **第 2 步部署后、重加密前**：把 `ENCRYPTION_KEYS` 改回旧密钥列表（或删除该 Secret 后重部署）即可；期间可能已有少量数据以 `k_new` 写入，因此过渡期回滚时应保留 `k_new` 作为第二项：`ENCRYPTION_KEYS=k_old:OLD_KEY_BASE64,k_new:NEW_KEY_BASE64`（旧密钥在前恢复为写密钥，新密钥用于读取过渡期数据）。
- **重加密部分完成后**：同样可把写密钥切回旧密钥（`k_old` 在前、`k_new` 在后），已重加密为 `k_new` 的行仍可读；数据处于新旧混合状态但都能解密。确认无需回滚后可再次运行重加密。
- **不要**在重加密完成前从 `ENCRYPTION_KEYS` 移除旧密钥，否则旧格式/旧 kid 行会因未知 kid 或解密失败而报错（工具会逐行报告失败且不修改该行）。
- 切勿直接替换 Worker 上的 `ENCRYPTION_KEY` 而不保留旧密钥：那等同于丢弃旧数据密钥。

### 会话 / step-up 签名密钥轮换（S5）

浏览器会话 Cookie 与 step-up JWT 的签名密钥与资料加密密钥分离，可独立轮换，且旧密钥留在验签集合时无需强制全员重新登录：

- **格式**：`SESSION_SIGNING_KEYS` 为逗号分隔或 JSON 数组的 `kid:base64key` 列表，最多 8 把；第一项用于签发，其余旧密钥仅用于验签。单密钥 `SESSION_SIGNING_KEY` 为 32 字节 Base64，`kid` 由密钥内容派生（`SESSION_SIGNING_KEYS` 非空时优先并忽略单密钥）。JWT header 携带 `kid`，验签按 `kid` 精确选密钥；无 `kid` 的旧会话/step-up 令牌始终按 `ENCRYPTION_KEY` 派生密钥回退兼容。
- **轮换步骤**：
  1. 生成新的 32 字节 Base64 密钥并安全备份：`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`。
  2. 在 GitHub Actions Secrets 配置 `SESSION_SIGNING_KEYS=k_new:NEW_KEY_BASE64,k_old:OLD_KEY_BASE64`（旧密钥保持原 `kid` 与密钥内容），运行 **Deploy**。新签发令牌使用 `k_new`，旧 `k_old` 会话与未过期 step-up 令牌继续有效。
  3. 等待旧会话自然到期（绝对上限 30 天；超过空闲超时后也会失效），或在维护窗口执行 `/api/auth/logout` 强制全员重新登录。
  4. 在 Actions 将 `SESSION_SIGNING_KEYS` 改为只剩 `k_new:NEW_KEY_BASE64` 并重新 **Deploy**；旧 `kid` 令牌立即失效。若曾使用单密钥 Secret `SESSION_SIGNING_KEY`，请改用 `SESSION_SIGNING_KEYS` 轮换，并在 Cloudflare 控制台或 `wrangler secret delete SESSION_SIGNING_KEY` 删除旧单密钥，避免以后移除多密钥列表时旧值重新生效。
  5. 回滚：过渡期把旧密钥放回 `SESSION_SIGNING_KEYS` 第一项、新密钥保留为第二项后重新部署，可恢复旧写密钥并保留过渡期新令牌可验证。
- **空闲超时**：会话 Cookie 与 JWT 绝对有效期固定 30 天，另由 `SESSION_IDLE_TIMEOUT_MINUTES`（Variable，5–43200，默认 1440 = 24 小时；非法值部署时拒绝、运行时回退 24 小时）控制空闲超时。每次认证请求按 JWT `iat` 判断空闲时间，超过窗口返回 401；活跃使用时按节流阈值（默认 10 分钟，空闲窗口更短时自动收敛为窗口一半）重新签发 Cookie 并通过响应 `Set-Cookie` 写回（`Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=<剩余绝对有效期>`），刷新 `iat` 但不延长原始绝对到期。CLI Bearer 令牌与 Cloudflare Access 模式不受影响。

## 切换登录方式，保留同一管理员资料

1. 修改 `AUTH_PROVIDER`，补齐目标方式的配置，然后运行 Deploy。
2. 保持 Worker、D1 和加密密钥不变。首次升级只读检查旧库唯一所有者并写入固定工作区状态，不搬迁、不重加密资料。
3. 新库统一使用 `admin`。若旧库实际有多个资料所有者，脚本停止，不会猜测或合并原本隔离的数据。
4. 从 Cloudflare 改 GitHub 时，**先解除入口域名原有的 Access 网关保护**，否则浏览器仍会先看到 Access。脚本发现这种情况会停止，不自动删除安全策略。仅解除登录网关，不要删除 Worker、D1 或 Secret。
5. 反向切换时，Action 会核对或准备有效 Access 应用；只有 Secret 名称但入口配置不完整会明确失败。切换会递增会话代次，旧 provider 的 Cookie 即使切回原方式也不会复活。

GitHub 会话使用 Secure、HttpOnly、SameSite=Lax Cookie，Cookie 与签名令牌绝对有效期均为 30 天（活跃使用按 10 分钟节流滑动刷新活动时间，空闲超过 `SESSION_IDLE_TIMEOUT_MINUTES` 默认 24 小时后拒绝）；OAuth 临时 state/PKCE Cookie 仍为 10 分钟。会话与 step-up 签名优先使用独立的 `SESSION_SIGNING_KEYS`/`SESSION_SIGNING_KEY`（JWT header 带 `kid`，未配置时回退从原加密密钥经 HKDF 派生，旧无 `kid` 令牌兼容验证）；无需用户再管理 `SESSION_SECRET`，撤销或轮换资料密钥不会强制轮换签名密钥。退出会先验证当前身份，再让该实例的全部管理员会话失效并清除本浏览器 Cookie，但不注销 GitHub 网站账号。Access 退出同样记录撤销时间并跳转到 Access 注销。CLI Bearer 令牌与 Cloudflare Access 模式不受会话空闲超时影响；无需新增用户表、设备后台或账号绑定流程。

新建 Cloudflare Access 应用的默认会话期限为 30 天（`720h`）。已有应用不会被普通部署改写，需在 Zero Trust 的 Access 应用设置中调整 Session Duration，并确认 Allow 策略的期限使用应用默认值或同为 30 天。已签发的 GitHub/Access Cookie 不会自动延长，重新登录后才采用新期限；主动退出和会话撤销仍可提前使其失效。

Cloudflare 模式仍可用 `ACCESS_IDP_IDS` 为新 Access 应用选择现成 IdP；这属于 Access 模式，不是原生 `AUTH_PROVIDER=github`。

## Cloudflare 日志与计费

主 Worker 和独立预览 Worker 默认关闭持久化日志、自动调用日志、Traces、Issues 和 Workers Logpush。配置也要求 Cloudflare 从日志和追踪的请求 URL 中移除查询字符串。

### 结构化日志与可选 Observability 开关

代码通过 `src/observability/log.ts` 向 `console` 输出单行 JSON 事件（`event`、`level`、`stage`、`errorKind`、`errorCode`、`retryable`、`hostHash`、`durationMs`、协商算法等固定字段），不依赖第三方服务、不新增外部上报，也不落盘。不开持久化 Observability 时，仍可用 `npx wrangler tail` 实时查看这些 JSON 行；模板默认配置不产生 Workers Logs 存储费用。

**开启（推荐仅在排障期临时开启）**：

- **GitHub Actions**：在仓库 Settings → Secrets and variables → Actions → Variables 新增 `OBSERVABILITY_ENABLED = true`（或 `1`），运行 **Deploy**（需要时再运行 **部署预览 Worker**）。部署脚本会把它写入生成的 `.wrangler.generated.toml`：主 Worker 与预览 Worker 都只开启 `observability.enabled` 与 `observability.logs.enabled`，继续关闭 `invocation_logs`（自动逐请求调用日志）、`traces`、`issues` 与 `logpush`，并保留 `redact_query_string = true`。
- **本地部署**：`OBSERVABILITY_ENABLED=1 npm run deploy`；`npm run deploy:validate` 同时校验该值（只接受 `true`/`false`/`1`/`0`）。
- **手动维护配置**：在对应的 `wrangler*.toml` 中把 `[observability] enabled` 和 `[observability.logs] enabled` 改为 `true`，保持 `invocation_logs = false`、`redact_query_string = true`、`traces/issues enabled = false` 后重新部署。

**关闭**：删除 `OBSERVABILITY_ENABLED` Variable（或设为 `false`/`0`）并重新部署即可恢复默认关闭；手动配置则改回 `false`。已写入 Workers Logs 的历史日志按 Cloudflare 保留策略过期。

**费用与推荐场景**：开启后按 Cloudflare Workers Logs 的写入量/存储量与 Observability 定价计费（见 [Observability 定价](https://developers.cloudflare.com/observability/pricing/)）。结构化日志只记录低噪音的错误与连接生命周期事件，SFTP 成功事件按 1/20 采样，认证失败按 1/5 采样（见下方「采样策略」），不会记录每帧终端输出或文件中继。建议只在排查连接失败、算法协商、SFTP 错误率或 DO 断线原因时临时开启，例如排障窗口 1–2 天；日常运行保持关闭，排障时也可优先用 `npx wrangler tail <Worker名称> --status error`（实时流不写入 Workers Logs）。部署后在 Cloudflare **Manage Account → Billing → Billable Usage** 核对其用量；其他账户数据集和 Workers、DO、D1 等服务仍按各自用量计算。此前保留的遥测到期前仍可能计存储。

### 结构化日志字段与事件

所有字段按白名单输出，值必须是受控枚举/令牌/数字；未知字段直接丢弃。

| 字段 | 含义 |
| --- | --- |
| `event` | 固定事件名（见下表） |
| `level` | `info` / `warn` / `error`（`error` 走 `console.error`，其余走 `console.log`） |
| `stage` | 失败/生命周期阶段：`worker_fetch`、`connection_setup`、`session_message`、`version_exchange`、`kex`、`host_key`、`auth`、`keepalive`、`session`、`ready`、`closed`、`websocket`、`do_restart`、`sftp`、`sftp_attach`、`sftp_http`、`forward`、`audit`、`cli_token`、`rate_limit` |
| `phase` | SSH 客户端协议阶段（`version`/`kex`/`host-confirm`/`auth`/`authenticated`/`closed`） |
| `errorKind` / `errorCode` | 受控错误分类与细分码，例如 `auth`/`auth_failed`、`host_key`/`host_key_rejected`、`kex`/`kex_failed`、`timeout`/`connect_timeout`、`policy`/`target_not_allowed`、`network`/`connect_failed`、`sftp_status`/`status_4`、`timeout`/`sftp_timeout` |
| `retryable` | 是否可重试（SSH 认证/主机密钥/KEX 缺陷为 `false`，其余按分类） |
| `hostHash` | 对已保存主机 `hostId`（或未保存连接的目标标识）做 SHA-256 后截取的 16 位十六进制不可逆哈希；不出现主机名、IP、端口 |
| `durationMs` | 请求/连接/操作耗时（毫秒） |
| `closeCode` / `closeReason` | WebSocket 关闭码与归一化原因：`normal`、`going_away`、`abnormal`、`policy_violation`、`server_error`、`service_restart`、`auth_defect`、`other`、`unknown`；SSH 会话关闭原因含 `idle_timeout`、`remote_closed`、`session_closed`、`connection_failed` 或对应错误码（如 `host_key_rejected`、`keepalive_timeout`） |
| `operation` | 固定操作名（SFTP 操作如 `list`/`download`/`upload`，或审计动作名） |
| `mode` / `authMethod` / `role` | `connect`/`exec`/`sftp`/`forward`、`password`/`publickey`/`agent`、`target`/`jump`/`main`/`sftp`/`process` |
| `kex` / `cipherC2S` / `cipherS2C` / `macC2S` / `macS2C` / `hostKeyAlgorithm` | 握手成功后的协商算法名（非敏感） |
| `statusCode` / `route` | Worker 异常响应状态码与粗粒度路由类别（`api`/`forward`/`asset`，不含路径或查询串） |
| `sampled` | 该事件经过采样（仅记录抽样命中的那一条） |

主要事件：

| 事件 | 触发点 | 级别 |
| --- | --- | --- |
| `ssh.connection_ready` | SSH 握手与认证完成（记录协商算法与耗时） | `info` |
| `ssh.connection_failed` / `ssh.connection_cancelled` | 连接建立失败（SSRF/策略、超时、网络、KEX、主机密钥、认证等）或被取消 | `error` / `info` |
| `ssh.session_closed` | 会话关闭（含空闲超时、远端关闭、失败原因、关闭码与时长） | `info` / `error` |
| `ws.closed` / `ws.transport_error` | DO 侧 WebSocket 断开/传输异常（close code 归一化，含 DO 重启 `1012`） | `info` / `warn` |
| `sftp.operation_failed` | SFTP 操作失败（错误类别/码，不含路径/内容） | `error` / `warn` |
| `sftp.operation_completed` | SFTP 操作成功（采样，用于估算错误率） | `info` |
| `sftp.download_failed` / `sftp.attach_failed` | 浏览器原生下载或 SFTP 附着失败 | `error` |
| `forward.channel_failed` / `forward.stopped` | 端口转发通道失败/主动停止 | `error` / `info` |
| `worker.request_failed` / `worker.request_rejected` | Worker 入口未捕获异常或 4xx/5xx 异常响应 | `error` / `warn` |
| `auth.request_rejected` | 认证/CLI 令牌被拒绝（仅分类，采样） | `warn` |
| `audit.write_failed` / `cli-token.usage_update_failed` / `rate-limit.check_failed` | 既有降级路径改为结构化错误日志 | `error` |

在 Cloudflare **Workers Logs** 中可直接按字段筛选，例如 `event = "ssh.connection_failed"`、`errorKind = "auth"`、`closeReason = "idle_timeout"`，或按 `kex`、`cipherC2S` 聚合算法分布。

**采样策略**：失败事件与连接/会话生命周期事件全部记录；`auth.request_rejected` 每 5 条记录 1 条（`OBSERVABILITY_SAMPLE_EVERY.authFailure = 5`）；`sftp.operation_completed` 每 20 条记录 1 条（`OBSERVABILITY_SAMPLE_EVERY.sftpSuccess = 20`），用于估算成功量与错误率；不记录终端输入输出帧、文件内容、每次窗口调整/心跳或逐请求调用日志。`src/observability/log.ts` 暴露 `OBSERVABILITY_STRUCTURED_LOGS` 总开关常量，设为 `false` 可在紧急情况下完全静默结构化日志（仍不影响业务行为）。

**隐私边界**：日志模块按白名单构造记录，绝不输出密码、口令、私钥、证书、令牌、Cookie、请求头/查询串、命令内容、环境变量、文件路径、主机名/IP/端口、用户名、用户输入或原始错误消息；主机标识只以 `hostHash` 出现，错误只输出受控分类码。既有的审计/限流/令牌降级 `console.error` 也已迁移到同一白名单模块，避免把底层错误对象或 SQL 细节写入日志。日志只进入 Cloudflare 自身观测设施，不发送到任何第三方。

- **Actions 更新**：同步后确认 `Deploy` 成功。已经部署过独立预览 Worker 的实例应运行 **部署预览 Worker**，让旧预览也应用新设置。
- **手动更新**：在实际使用的主站和预览配置中合并新版模板的顶层 `logpush = false` 和整组 `[observability]` 表，保留原有名称、域名和绑定，然后分别重新部署。使用命名环境时也核对其覆盖项。
- **临时排障**：使用 `npx wrangler tail <Worker名称> --status error`，实时流不会写入 Workers Logs。分享前移除完整查询字符串、Cookie、令牌等敏感信息。使用 Cloudflare Access 的实例可在 Access 中查登录记录。[实时日志](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/)

## 排障

- **Deploy 中 Cloudflare API 返回 403**：检查 API Token 的权限、账户范围与有效期；若自行改成普通路由再检查 Zone 范围。浏览器 OAuth 回调返回 403“不是管理员”是另一回事，不需要扩大 Cloudflare Token 权限。
- **找不到唯一账户**：限定 Token 到一个账户，或配置 `CLOUDFLARE_ACCOUNT_ID`。
- **组织读取失败**：先完成 Zero Trust 开通和团队域设置。
- **首次部署缺少邮箱**：在 Run workflow 输入，或设置 `ADMIN_EMAIL`。
- **既有策略被人工修改**：脚本不会覆盖额外 require/exclude 等条件；在控制台维护，或改名后重跑。
- **更换域名后无法登录**：带邮箱重新运行以配置新 hostname 的应用；不要仅改路由而沿用旧 AUD。
- **OTP 未收到**：确认输入邮箱完全匹配 Allow 策略，检查垃圾邮件。GitHub 等其他 IdP 的账户邮箱同样必须匹配授权。
- **GitHub 回调失败**：检查 OAuth App 回调地址是否精确为 `https://实际入口/auth/callback`，Client ID/Secret 是否来自同一 OAuth App；重新从首页登录，不复用旧回调链接。
- **点击登录后、跳到 GitHub 前返回 500**：先同步含 Base64 解码修复的 `main` 并重新 Deploy，保留原 `ENCRYPTION_KEY`；不要授予额外 Access 权限。
- **提示“请从配置的正式入口登录”**：打开 Deploy 摘要的正式入口；核对 `CUSTOM_DOMAIN` 的 Secret/Variable 是否冲突，不要手工覆盖 Worker 的 `APP_ORIGIN`。
- **GitHub 授权返回后仍报 500/502**：检查失败请求是否为 `/auth/callback`、GitHub 连通性、OAuth App 的 Client Secret 与 D1 状态；从首页重新发起流程。不要把 callback URL、Cookie 或 Secret 发给他人。
- **Deploy 的入口验收无法连接**：检查自定义域名是否位于同一 Cloudflare 账户、DNS/证书是否就绪，待就绪后重跑；不要跳过验收或因超时重建数据库。
- **GitHub 拒绝管理员**：`GH_ADMIN` 应填个人用户名，不是邮箱或组织；用该账号重新授权。
- **Deploy 报 `10196`（Workers VPC binding configuration failed）**：主 `CLOUDFLARE_API_TOKEN` 缺少 **连接目录、帐户：管理员**，补上后重跑 Deploy；该权限只与主部署 Token 有关，不是 `MESH_API_TOKEN` 的问题。
- **Mesh 节点安装报 `does not have a Release file`**：目标系统代号（如 `focal`、`bionic`、`bullseye`）已被 Cloudflare 软件源移除；升级到 Ubuntu 22.04+ 或 Debian 12+，不要手动把 apt 源改成 `jammy`。
- **Mesh 节点报 `Unable to connect to the CloudflareWARP daemon` / TOS 提示**：确认 systemd 已启动 `warp-svc`，或使用 `--accept-tos` 接受服务条款；无 systemd 的容器需手动启动 `dbus-daemon` 与 `/bin/warp-svc`。
- **Mesh 节点一直显示「尚未连接」**：确认目标机已执行安装命令、能访问 `pkg.cloudflareclient.com` 与 Cloudflare UDP 2408，并在 Cloudflare Mesh 面板核对节点在线状态与 Mesh IP。
- 手工配置、截图与 Access JWT 排查见 [Zero Trust 指南](docs/ZERO_TRUST.md)。

需要反馈时只提供：出错的步骤、正式入口（如可公开）、失败请求的**路径和 HTTP 状态码**、Deploy 提交 SHA/运行链接、脱敏错误截图。不要提供 API Token、Client Secret、ENCRYPTION_KEY、完整回调查询参数、请求 Cookie 或未经脱敏的整份网络日志。第三方服务故障、账户限制或 DNS 尚未生效时，应先解决对应问题；文档与自动检查不能替代真实授权验收。

## 验收清单

- `npm run check`：类型检查、测试、前端构建与部署 dry-run。
- 空账户 bootstrap 与重复部署：只创建一次应用/OTP/D1，密钥不轮换，不覆盖 GitHub IdP。
- Cloudflare 模式未登录跳 Access；GitHub 模式点击首页「登录」前往 GitHub，未授权账号不可进入。
- 登录后 `/api/auth/me` 与主机列表可用；无令牌、伪造/过期/已撤销 JWT 或 CLI 令牌不可访问主机、票据或 WebSocket。
- GitHub 模式安全面板可创建命名、限定主机与操作、独立有效期的 CLI 令牌；列表与撤销生效，CLI 令牌访问 `/api/cli-tokens` 被拒（403）；受限令牌连接范围外主机、越权操作或使用不匹配模式被拒；撤销后新请求立即被拒；退出登录作废全部 CLI 令牌。
- CLI 0.26.0+ `forward` 与 CLI 0.27.0+ `edgessh-sftp`：验证仅回环监听、SOCKS5 CONNECT-only、受限令牌操作/主机范围、原始 SFTP 子系统透传、拒绝 `-i`/`scp -O`/exec、600 秒时限及不重试/不续传，详见[部署后验收](docs/deploy/verification.md)。
- 网页 HTTP 端口转发：`trusted` 显示同源风险确认；`isolated` 需运行「部署预览 Worker」且主站与预览跨 site；验证最长 1 小时授权、管理页断开后 8 分钟保留、60 秒一次性启动票据，以及不支持 WebSocket/HTTPS 上游。
- 文档与 CLI 自动检查：`npm run test:docs`、`npm run test:cli`；使用已授权真实主机时可运行 `npm run test:cli:ssh` 与 `npm run test:proxy:jump`（默认不在普通测试中连接真实主机）。
- 加密资料跨部署保持可解密；测试不得清空生产 D1。
- 真实 SSH、SFTP 与进程面板必须使用已获授权目标；未提供目标和登录会话时不声称验收完成。
- 文件管理浏览器回归：`npx playwright install chromium` 后运行 `npm run test:browser`，覆盖桌面/375px 手机的入口、目录导航、上传/下载字节、新建/重命名/删除、主机切换、指纹确认与传输期间导航。测试只模拟 API 和 WebSocket，不替代真实服务器验收。
- 线上登录后，从左侧「文件管理」选择授权主机，在专用临时目录验证上传、下载、新建、重命名与删除空目录，再切换到终端确认同一会话仍可用。不得用既有生产文件验证删除或覆盖。
- Mesh 模式（启用 `MESH` 与 `MESH_API_TOKEN` 时）：创建节点 → 在 Debian 12/13 或 Ubuntu 22.04+ 目标机执行生成命令 → 轮询自动回填 Mesh IP → SSH 测试连接与指纹确认 → 保存并打开终端；点击「清理节点」应显示反馈并重置表单，Cloudflare Mesh 面板中节点消失。
