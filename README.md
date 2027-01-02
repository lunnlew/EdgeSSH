<div align="center">

# EdgeSSH · 开源 WebSSH 工作台

<p><strong>浏览器里的 SSH 终端与 SFTP 文件管理，运行在你自己的 Cloudflare 上。</strong></p>

把主机管理、在线终端、文件传输、进程监控与远程 HTTP 服务预览，收进一个个人服务器管理工作台，无需额外维护 SSH 中转服务器。

<p><sub>An open-source, self-hosted WebSSH client on Cloudflare Workers — browser-based SSH terminal, SFTP file manager, and server monitoring.</sub></p>

**Cloudflare-native · Self-hosted · Single-admin · Open source**

<br />

<p>
  <a href="https://workers.cloudflare.com/"><img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&amp;logoColor=white" alt="Cloudflare Workers" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-546E7A" alt="Apache License 2.0" /></a>
  <a href="https://lunnlew.github.io/EdgeSSH/"><img src="https://img.shields.io/badge/Docs-EdgeSSH-0B84F3" alt="EdgeSSH 产品与使用文档" /></a>
</p>

<br />

<p>
  <strong><a href="https://lunnlew.github.io/EdgeSSH/deploy/actions">快速部署</a></strong> ·
  <a href="#功能特性">功能特性</a> ·
  <a href="#安全设计">安全设计</a> ·
  <a href="#本地开发">本地开发</a> ·
  <a href="https://lunnlew.github.io/EdgeSSH/">文档站 →</a>
</p>

<br />

![EdgeSSH WebSSH 工作台：全球主机总览与服务器管理](docs/images/showcase/01-dashboard.png)

<sub>全部演示数据使用文档保留地址与虚构信息，不对应任何真实服务器。</sub>

<br />

**你的服务器 · 你的凭据 · 你的 Cloudflare · 你的 SSH 工作台**

</div>

<details>
<summary><strong>快速导航 · 功能、部署与技术说明</strong></summary>

- **了解产品**：[为什么是 EdgeSSH](#为什么是-edgessh) · [功能特性](#功能特性) · [当前支持](#当前支持)
- **开始使用**：[快速部署](#快速部署) · [认证方式](#认证) · [完整部署指南](https://lunnlew.github.io/EdgeSSH/deploy/actions)
- **了解边界**：[安全设计](#安全设计) · [信任边界](#信任边界) · [端口转发安全](#端口转发安全) · [安全政策与漏洞报告](SECURITY.md) · [威胁模型与安全基线](https://lunnlew.github.io/EdgeSSH/reference/threat-model)
- **参与开发**：[本地开发](#本地开发) · [项目结构](#项目结构) · [Contributing](#contributing)

</details>

---

## CLI / Agent 调用

本地 Agent 可以通过 CLI 使用现有主机、SSH、文件和本地回环转发功能，支持直连公网、Cloudflare Mesh 与多跳 ProxyJump（最多 4 跳）主机；`AUTH_PROVIDER=github` 通过本机回环浏览器授权创建命名、可按主机/操作限制、独立有效期且可撤销的不透明 CLI 令牌（CLI 0.25.0+），CLI 0.26.0+ 提供仅回环监听的 `forward` 本地 TCP/SOCKS5 转发，CLI 0.27.0+ 提供 `edgessh-sftp` 适配器用于 OpenSSH `sftp -S` / 9+ SFTP 模式 `scp -S` 的原始 SFTP 子系统透传，`AUTH_PROVIDER=cloudflare` 通过 Cloudflare Access 登录。需要先部署本次代码并安装 Node.js 22.12+（Access 模式另需 cloudflared）。

```sh
npm --prefix cli ci
npm install --global ./cli
edgessh login --url https://ssh.example.com
edgessh hosts
edgessh export ./hosts-backup.json
edgessh exec "主机名" --json -- 'uname -a'
edgessh exec "主机名" --json-stream -- '长任务命令'
edgessh runbook --command 'systemctl is-active {{params.service}}' --hosts "主机名1,主机名2" --param service=nginx
edgessh runbook deploy-check --hosts "主机名1,主机名2" --param release=2026.12
edgessh exec "主机名" --agent -- 'uname -a'
printf 'hello\n' | edgessh exec "主机名" --stdin -- 'cat'
edgessh get "主机名" /var/log/app.log ./app.log
edgessh get "主机名" /var/log/app.log - | tail -n 100
GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host 主机名' git clone git@github.com:org/repo.git
edgessh forward "主机名" --local 8080:127.0.0.1:80 --socks 1080
edgessh forward save web "主机名" --local 8080:127.0.0.1:80
edgessh forward check web
edgessh completions bash
sftp -S edgessh-sftp 主机名
EDGESSH_HOST=主机名 scp -S edgessh-sftp ./file.txt user@host.example.com:/tmp/file.txt
```

支持交互终端、目录查看、一次性命令与标准输入管道、单文件上传下载（`get ... -` 可直接写标准输出）、Git 智能传输（`git-ssh`）、原生 `sftp`/`scp -S` 适配（`edgessh-sftp`）、本地回环 TCP/SOCKS5 转发（`forward`）、创建目录、重命名和删除。ProxyJump 主机由 CLI 自动读取各跳凭据、逐跳确认并分别固化跳板机与目标主机指纹（`--jump-fingerprint` 可显式固定第一跳指纹，后续跳使用已保存指纹、主机证书或 `--accept-new`）。命令执行与文件操作按需连接，完成即断开，设有超时和输出上限。启用 TOTP 二次验证后，CLI 执行敏感读取需通过 `EDGESSH_STEP_UP_CODE` 提供当前 6 位验证码（只在进程内换 5 分钟令牌，不写入配置）；CLI 可使用 `--agent` 复用本机 SSH agent 认证，私钥始终留在本机；ProxyJump 目标主机可用 agent，跳板机链仍使用已保存的跳板机凭据。`edgessh export/import` 可在本地用口令对被加密的主机库全量备份/恢复（备份文件含解密后的主机凭据与密钥链私钥，必须与口令分开保管），`import` 支持 `--on-conflict create|skip|overwrite|rename` 合并策略与逐项结果/部分失败报告；`exec --json-stream` 以 NDJSON 流式输出开始/输出/结束事件（base64 载荷、背压与确认窗口），`edgessh completions <bash|zsh|fish>` 输出静态补全脚本，`forward save/list/run/check/remove` 管理本地命名转发配置并做主机解析与端口占用健康检查；`edgessh runbook` 在单个 Durable Object 内以有界并发（1..5，默认 4）向最多 20 台主机并行执行单条命令或参数化 YAML/JSON runbook（参数/变量/主机字段替换、顺序与并行步骤、按主机类型/标签条件跳过），按主机聚合 stdout/stderr/退出码/耗时并限制输出体积（默认 64 KiB、最高 256 KiB），危险命令默认拒绝（TOTP 账号走 step-up，否则需 `--confirm-dangerous`），批量与每主机结果、危险命令均写审计且 D1 只聚合写入审计；网页端「备份 / 恢复」也提供同格式的本地加密导出与恢复，并可在写入前仅校验。目录递归传输、权限修改与递归删除由网页文件管理器提供；`get/put` 只复制单个普通文件，新目标按源文件普通权限位经接收端 umask 裁剪，覆盖已有普通文件保留目标权限，不保留 mtime/特殊位（详见 CLI 文档），需要目录或流式处理时可与本地 `tar`/`jq` 或远端现有工具通过管道配合。Git 智能传输通过 `git-ssh` 适配器（`GIT_SSH_COMMAND`/`core.sshCommand`，配 simple 变体）复用有界流式 `exec` 透传 `git-upload-pack`/`git-receive-pack`：每次默认输入最多 64 MiB、stdout+stderr 输出合计最多 64 MiB、时限 600 秒，不重试/不续传，Git URL 的 host/user/port 被忽略而使用所选 EdgeSSH 主机。CLI 0.26.0+ 的 `forward` 在单条 forward 模式 SSH 会话上复用最多 24 个 `direct-tcpip` 通道，提供仅回环监听的本地 TCP（`--local LOCAL_PORT:REMOTE_HOST:REMOTE_PORT`）与 SOCKS5 CONNECT-only（`--socks LOCAL_PORT`）转发，每方向 256 KiB 流控、默认/最长 600 秒，不支持 UDP 或远程 `-R`，服务端不落盘、不写审计、无后台任务；详见 [CLI 文档](cli/README.md)。CLI 0.27.0+ 的 `edgessh-sftp` 作为 OpenSSH `sftp -S` 与 9+ SFTP 模式 `scp -S` 的适配器，复用现有 `sftp` 会话与 `/api/sftp` 附件受控透传原始 SFTP 子系统字节（64 KiB 分块、256 KiB 信用/确认窗口、600 秒硬时限），仅支持 SFTP 子系统，不重试/不续传/不写审计、无后台任务，`EDGESSH_HOST` 可指定已保存主机；详见 [CLI 文档](cli/README.md)。CLI `connect`/`exec --record` 可按会话录制加密输出，`edgessh audit verify` 校验当前账户审计哈希链（`valid=false` 时以 4 退出）。CLI 自身失败按用法/认证/远端/传输分别返回 2/3/4/5，`--json` 错误在 stderr 带 `kind`，详见 [CLI 文档](cli/README.md)。安装、登录、指纹确认、Agent 用法和资源消耗说明也见该文档。

### Remote MCP（AI Agent 集成）

服务端还提供无状态 Remote MCP（`POST /mcp`，Streamable HTTP JSON-RPC 2.0）。支持 MCP 的 AI 客户端可用网页「安全与审计 → CLI 令牌」创建的令牌作为 `Authorization: Bearer <token>` 直接连接，按令牌操作与主机范围调用 `exec`、`ls`/`read`/`get`/`put`、`forward`（保存转发规则）、`hosts` 与 `session` 工具；每次调用写入 `mcp.tool.call` 审计，来源为 `cli:<令牌名称>`。`/mcp` 是独立命名空间，不影响现有 `/api/*`；`exec`/SFTP 在服务端复用 Durable Object 一次性会话，无需本地 CLI，但每次调用按需建立连接，不保持交互终端或活隧道。详见 [Remote MCP 文档](https://lunnlew.github.io/EdgeSSH/usage/mcp)。

```sh
curl -sS https://ssh.example.com/mcp \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $EDGESSH_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## 为什么是 EdgeSSH？

SSH 客户端不少，WebSSH 也算不上新鲜。

EdgeSSH 想解决的是另一件事：

> **能不能不再维护一套 SSH 中转服务器，却依然拥有一个随时能从浏览器打开的个人 SSH 工作台？**

EdgeSSH 把 WebSSH 的连接层、主机管理与工作台界面，一起部署在 Cloudflare 上。

浏览器只负责交互；应用逻辑与认证交给 Cloudflare Worker；每一个 SSH 会话都由独立的 Durable Object 承载，再通过 Cloudflare TCP Sockets 连到你的服务器。

<table>
<tr>

<td width="25%" valign="top">

### ☁️ Cloudflare Native

跑在 Cloudflare Workers 上。

不用再单独维护一台 WebSSH 中转 VPS。

</td>

<td width="25%" valign="top">

### 🧰 SSH Workspace

不只是一个 Terminal。

主机、文件、进程、代码片段和远程服务，都在同一个工作台里。

</td>

<td width="25%" valign="top">

### 🔐 Self-hosted

部署在你自己的 Cloudflare 账户里。

数据库、Worker 和配置，全部由你掌控。

</td>

<td width="25%" valign="top">

### 👤 Single Admin

面向个人服务器管理场景。

没有多租户、没有成员系统，也没有复杂的权限模型。

</td>

</tr>
</table>

<div align="center">

**它不只是塞进浏览器里的一个 Terminal。**

<p><strong>它是部署在 Cloudflare 上的个人 SSH 工作台。</strong></p>

</div>

---

## 功能特性

### 一个地方，管好你所有的服务器

EdgeSSH 把散落各处的服务器连接信息，收进统一的主机库。

在这里你可以：

- 保存、编辑服务器信息
- 搜索与整理主机，收藏常用主机并用 `Ctrl/Cmd+K` 命令面板快速跳转（仅保存在当前浏览器）
- 从本机 `~/.ssh/config` 本地解析 Host/地址/端口/用户/ProxyJump 元数据并预填新增主机表单（配置不上传、不读取私钥）
- 在浏览器内以口令加密导出或恢复主机与密钥链（与 CLI `export/import` 格式互通；加解密均在本地完成）
- 在新标签页打开主机的独立 SSH 会话（`/connect/<主机 ID>` 链接只含主机 ID）
- 记录系统类型与服务器所在地
- 在主机列表和地球视图查看 TCP 端口在线状态（不验证 SSH 登录）
- 可选启用主机健康历史（`HOST_HEALTH_ENABLED`）：每 5 分钟低频率轮转 TCP 探测，按天/周聚合在线率、平均/P95 延迟与离线事件，在主机编辑对话框查看健康趋势图表；连续离线或在线率过低时通过 Webhook 提醒；数据保留 30–90 天并自动清理（默认关闭）
- 从 Dashboard 直接跳进 SSH
- 用密码、上传的 SSH 私钥（可附加 OpenSSH 用户证书）或密钥链中的已有密钥认证
- 在高级设置中配置主机 CA 公钥，自动验证 OpenSSH 主机证书
- 在不同设备间访问同一份工作区
- 安装为桌面 / 主屏应用（PWA）；离线时只加载已缓存的静态界面外壳并提示离线，SSH 会话、API 与云端数据仍需联网

主机资料与连接凭据会先用 **AES-256-GCM** 加密，再写入 D1。

### 安装为应用（PWA）

部署在 HTTPS 域名后，可以从浏览器地址栏或页面右上角的安装图标把 EdgeSSH 安装为独立窗口应用；iPhone / iPad 使用 Safari 分享菜单中的「添加到主屏幕」。Service Worker 只预缓存同源静态外壳（HTML、入口 JS/CSS、manifest、图标与按需同源静态资源），**不缓存** `/api/*`、`/auth/*`、`/cli-auth`、`/_forward/*`、SSH/SFTP/进程 WebSocket、带 `Authorization`/`Range` 或 `Set-Cookie` 的请求；离线打开只显示已缓存界面与离线横幅，不能连接主机或读取云端数据。发布新版本后，已有页面右上角会出现更新图标，点击后才切换并重载，避免后台强切打断会话；`vite` 本地开发页面不会注册 Service Worker。详见[安装为应用（PWA）](docs/usage/pwa.md)。

### Mesh 节点入网（内网 / NAT 主机）

没有公网 IP、位于 NAT 或防火墙后的 Linux 服务器，可以通过 Cloudflare Mesh 加入同一工作台：

1. 在「添加主机」中选择 **Mesh 节点（自动入网）**，填写主机名称与 Mesh 节点标识。
2. 点击「创建 Mesh 节点并生成命令」，把生成的安装命令复制到目标 Linux 服务器执行。
3. 界面每 4 秒轮询节点状态；上线后自动解析 Mesh IP（`100.96.0.0/12`）并填入主机地址，同时读取节点连接器的公网出口 IP（`origin_ip`）用于地理定位；若出口 IP 为私网则仍显示「位置未知」。Mesh IP 本身永远不会发给定位服务。
4. 填写 SSH 凭据、测试连接并加密保存，即可像普通主机一样使用终端与文件管理。
5. 若尚未执行安装命令或想放弃，点击「清理节点」删除 Cloudflare Mesh 节点并重置表单；取消或关闭弹窗也会静默清理未完成的节点。

目标机要求 Debian 12/13 或 Ubuntu 22.04+（≥3 vCPU）。生成命令会先校验 `$VERSION_CODENAME`，不支持的系统（如 Ubuntu 20.04 `focal`）会直接报错退出，不会写入失效的 apt 源。

Worker 通过 Workers VPC 绑定（`MESH`）直接拨号 Mesh IP，不经公网，也不需要 Cloudflare Access TCP 应用。自动创建节点需要额外的 `MESH_API_TOKEN`；未配置时该选项不显示，仍可手动添加已有 Mesh IP 的主机。详见 [Cloudflare Mesh 私有节点](DEPLOYMENT.md#cloudflare-mesh-私有节点可选)。

### 公网跳板机 → 内网主机（ProxyJump，最多 4 跳）

不安装 Mesh 客户端时，可在「连接方式」选择「公网跳板机 → 内网主机」，通过公网 SSH 跳板机（可选最多 3 台上游跳板机，链路最多 4 跳）进入内网：

1. 内网目标填私网 IP 字面量（如 `10.0.0.5`、`192.168.1.20`）或 `.internal` / `.local` / `.localhost` 域名，端口可填任意非 25 的 1–65535 值（例如 `2200`、`2222`）。
2. 第一跳跳板机填公网 IP / 域名及独立的 SSH 端口、用户名、凭据、可选指纹与可选主机 CA 公钥；需要多跳时点「添加下一跳」逐跳填写后续私网跳板机（最多共 4 跳，链中不得重复 `host:port`）。每跳凭据都由 Worker 用 AES-256-GCM 加密后存入 D1，列表与编辑接口只返回 `hasCredential`，凭据按 `hop` 索引读取。
3. Worker 只对第一跳做公网 SSRF 校验并拨号；完成该跳 SSH 握手后，把下一跳（或目标）作为单条 `direct-tcpip` 通道参数交给已认证跳板机，再在其上建立下一跳 SSH 会话，依此类推；**Worker 自身从不 TCP 拨号后续私网地址**，终端、文件管理、进程监控与端口转发都跑在最内层目标 SSH 上。
4. 每跳与目标主机身份独立校验：若未固定指纹且服务器未提供通过 CA 验证的主机证书，浏览器会按第一跳 → 上游跳板机…… → 目标的顺序逐个弹出指纹确认（消息带 1 起始 `hopIndex`），均通过后才发送对应凭据。任一跳确认的指纹不会污染其他跳的信任列表；每跳与目标可各自配置主机 CA 公钥验证主机证书。

每跳跳板机都建议在 `/etc/ssh/sshd_config` 用 `AllowTcpForwarding yes` 配合 `PermitOpen` 限定可转发目标，避免跳板机被当成开放式内网扫描代理；多跳时只需在向导里点「添加下一跳」，后续跳与目标必须是私网地址。详见 [公网跳板机](DEPLOYMENT.md#公网跳板机proxyjump)。

### 密钥链

- 直接粘贴或上传 OpenSSH / PEM / PKCS#8 的 Ed25519 / RSA / ECDSA 私钥（含带口令的加密私钥）；也可点击「生成」将 Ed25519 公私钥填入输入框，确认后保存
- 可选附加 OpenSSH 用户证书（Ed25519 / RSA / ECDSA P-256/P-384/P-521）；保存与连接时自动校验证书内嵌公钥与私钥匹配
- 公钥可填写并校验，也可从私钥自动提取；支持复制公钥和按需下载私钥
- 私钥加密保存在 D1，列表不返回私钥；主机只保存密钥引用，连接时由 Worker 解密
- 同一密钥可用于多台主机，以及终端、文件管理和端口转发；仍被主机引用时不可删除

下载的私钥文件未设口令，请妥善保管。密钥链不会自动把公钥安装到目标服务器。

---

### 🖥️ SSH 在线终端 · Terminal

**打开浏览器，就是进了服务器。**

![EdgeSSH 实时 SSH 终端](docs/images/showcase/02-ssh-terminal.png)

基于 xterm.js 的交互式终端，支持：

- SSH 2.0
- PTY
- 窗口尺寸同步
- Keepalive
- 全屏终端
- UTF-8 / GB18030 / Big5
- 密码认证
- keyboard-interactive（含多轮 / MFA 交互验证）
- OpenSSH / PEM / PKCS#8 私钥认证
- OpenSSH 用户证书认证（`*-cert-v01@openssh.com`，需与私钥匹配）
- OpenSSH 主机证书验证（在高级选项配置主机 CA 公钥）

![EdgeSSH 终端命令工作流](docs/images/showcase/03-terminal-command-workflow.png)

第一次连接某台服务器时，EdgeSSH 会先展示它的 **SHA-256 Host Key Fingerprint**。

只有你确认无误后，才会继续发送 SSH 凭据。

---

### 📁 SFTP 文件管理 · File Manager

**不必为了改一个文件,再多开一个工具。**

![EdgeSSH SFTP 文件管理](docs/images/showcase/05-sftp-file-manager.png)

EdgeSSH 内置了一个基于 SFTP 的文件管理器：

- 浏览服务器目录；按名称筛选当前目录（本地过滤，保留可见选中项与键盘导航）
- 点击表头按名称、大小、类型或修改时间本地排序（目录优先，偏好仅保存在当前浏览器）
- 上传与下载（上传与 CLI 自动重试与续传，网页下载原生流式保存）
- 上传目录、下载目录为 ZIP（保留层级，跳过符号链接）
- 新建文件夹（支持 `a/b/c` 多级路径与绝对路径）
- 修改文件/目录权限（八进制，如 644 / 755）；权限对话框只修改所选路径，不跟随符号链接操作
- 重命名
- 删除文件
- 递归删除目录（不跟随符号链接）
- 键盘导航
- 文件类型图标
- 在线编辑文本文件（代码高亮、Markdown 预览、自动保存）
- 从文件管理器直接跳回 SSH Terminal

选中 js/ts/css/html/json/md 等文本文件即可在弹窗里编辑：CodeMirror 6 与语言包按需加载，Markdown 预览依赖仅在预览时加载。
小文件停止输入 3 秒后自动保存，自动写入至少间隔 10 秒；达到 128K 字符时改为 15 秒防抖、30 秒最小间隔。
Ctrl/Cmd+S 和关闭前的保存不受此间隔限制。保存仍传输整个文件，但不会为每次自动保存重新读取整个目录。
文本按扩展名白名单 + 单文件 2 MiB 限制，读取使用现有 SFTP 连接的 64 KiB 二进制分块，超限与二进制文件仍走下载。
保存前和 rename 前都核对远端 mtime；未能取得新版本时暂停自动保存，不会静默跳过检查后覆盖。
mtime 仅为秒级尽力检测，并非文件锁或原子比较写入，请避免多人同时编辑同一文件。
文件管理器按主机记住上次目录（只存在浏览器本地）。

Terminal 与 File Manager 共用同一个 SSH 会话，切换之间不必重新连接。

---

### 📊 服务器进程监控 · Server Monitor

![EdgeSSH 实时进程监控](docs/images/showcase/04-process-monitor.png)

在 SSH 会话里就能直接看到：

**CPU · Load · Memory · Swap · Processes · OS · Architecture**

不需要跳出工作台,也不需要在服务器上额外装一个 Agent。

---

### 🔌 HTTP 端口转发 · Port Forwarding

服务器上有些服务只监听：

```text
127.0.0.1:3000
```

在 EdgeSSH 里,同样可以打开它。

![EdgeSSH 隔离端口转发预览](docs/images/showcase/07-isolated-web-preview.png)

EdgeSSH 能借助已有的 SSH 会话,访问服务器本地的 HTTP 服务,并在浏览器里给出一个临时预览。

适合这些场景:

**开发服务器 · 本地 Dashboard · 管理面板 · 调试接口**

如果要打开的是一个不太信任的网页,可以改用独立的 Preview Worker,把预览页面和 EdgeSSH 管理界面隔离开来。

> Port Forwarding 不是一个通用反向代理。支持 HTTP/SSE 与同源 WebSocket,但 HTTPS 上游以及部分复杂 Web 应用,目前还有一些限制。

[查看端口转发与安全说明 →](#端口转发安全)

---

### 📝 命令片段库 · Code Snippets

![EdgeSSH 加密同步命令库](docs/images/showcase/06-command-library.png)

把常用命令存下来:

```bash
docker ps
df -h
free -h
journalctl -xe
```

需要的时候:

**搜索 → 填入 Terminal → 检查一遍 → 执行**

代码片段通过 D1 同步,而不是只存在某一个浏览器里。片段可附加 YAML/JSON 格式的参数化 runbook（参数、变量、顺序/并行步骤与按主机类型/标签条件跳过），通过 `POST/PUT /api/runbooks` 保存并可由 CLI `edgessh runbook <name> --hosts ... --param KEY=VALUE` 跨多台主机并行执行。

---

### 🌍 服务器,也可以从地球上看

EdgeSSH 会根据服务器的公网 IP,估算出大致地理位置,并画在 Dashboard 的地球上。

点一下主机,就能从地图直接跳进对应的服务器。

地球组件用的是轻量的 Canvas 球面投影,没有引入 Three.js 这类较重的 3D Runtime。

> 地理位置仅用于可视化展示,不代表服务器的实时在线状态;在线状态由主机列表与地球圆点的 TCP 端口探测独立显示。

---

## 一套工作台,多种服务器管理方式

```text
                         EdgeSSH
                            │
        ┌───────────────────┼───────────────────┐
        │                   │                   │
      Hosts              Workspace           Tools
        │                   │                   │
    Credentials          Terminal          File Manager
      Groups              SFTP             Monitoring
    Locations           Sessions           Snippets
        │                   │             Port Forward
        └───────────────────┼───────────────────┘
                            │
                       Your Servers
```

不管你手上是:

**VPS · Cloud VM · NAS · Home Server · Development Machine**

只要它能通过公网 SSH 访问，或已接入 Cloudflare Mesh，就可以加入 EdgeSSH。

---

## Cloudflare-native

EdgeSSH 不需要你另外部署一套 WebSSH Backend。

```text
Browser
│
│ HTTPS / WebSocket
▼
Cloudflare Worker
│
├── Authentication
├── Host Management
├── Encrypted Storage ──────→ D1
├── Static App / API
│
└── Session Ticket
        │
        ▼
Durable Object
│
├── Cloudflare TCP Socket ─────────→ 公网 SSH Server
└── Workers VPC (MESH) ────────────→ Mesh 节点（100.96.0.0/12）
```

SSH 握手、认证、密钥交换以及 Channel 通信,都在 Worker 一侧完成。

浏览器实际连接的是你的 EdgeSSH Worker,而不是直接跟目标服务器建立 TCP 连接。

### SSH 密钥交换

服务器支持时,EdgeSSH 优先使用 `mlkem768x25519-sha256` 混合后量子密钥交换；旧服务器仍可协商 `curve25519-sha256` 或 `ecdh-sha2-nistp256`。新算法保护的是 Worker 到 SSH 服务器的连接,主机指纹校验与登录方式保持原有流程。配置主机 CA 公钥后,客户端还会在 KEX 中优先列出 OpenSSH 主机证书算法并在握手时完成 CA 校验。

为保持已保存的主机指纹稳定,优先使用原有主机密钥算法。仅当双方没有共同的传统主机密钥算法且运行时支持时,才会选用 `ssh-mldsa44-ed25519` 复合签名。

部署模板已启用 Workers 原生 API 所需的 `webcrypto_modern_algorithms` 兼容性开关。更新代码后重新部署即可,不需要更换 SSH 登录密钥。若运行时未提供原生 ML-KEM,客户端会在协商前省略该算法；已经选中混合算法的握手若失败,会断开连接,不会降级重试。连接启用 strict KEX,并在服务器发起会话内 Rekey 时保持会话：Rekey 期间暂存待发数据,完成双向 NEWKEYS 后继续发送,Rekey 使用的主机密钥必须与初始连接一致。

运行 `npm run test:ssh:kex` 可用临时密钥和本地 OpenSSH 检查真实握手、strict KEX 与服务端发起的 Rekey；需要 Unix、`sshd` 与 `ssh-keygen`,混合算法测试需要 OpenSSH 9.9+ 和支持原生 ML-KEM 的 Node.js。设置 `EDGESSH_TEST_WORKERD=1` 可在本地 Workers 运行时执行同一组握手测试。

### 用到的 Cloudflare 能力

**Workers**

跑起 EdgeSSH 的应用、API 与 SSH 协议逻辑。

**Durable Objects**

给每个 SSH 会话一份独立的生命周期与 WebSocket 状态；`AuditChainDO` 作为每账户单写者为审计哈希链串行分配单条与批量追加的序号与链头。

**D1**

存放加密后的主机资料、管理员信息和代码片段，以及审计/录制元数据与链头。

**R2（已停用）**

不再使用 R2 桶，也不需要 R2 权限；会话录制分片统一写入 D1 `recording_chunks`。依赖 R2 的云端加密备份、后台打包导出与审计归档均已停用。

**TCP Sockets**

从 Cloudflare 网络出发,建立到 SSH Server 的 TCP 连接。

**Workers VPC + Cloudflare Mesh**

通过 `env.MESH.connect()` 从 Worker / Durable Object 直连 Mesh 私有地址（`100.96.0.0/12`），让非公网服务器也能进入控制台；Mesh 节点可由控制台一键创建并输出安装命令。

---

## 认证

EdgeSSH 是一个 **Single-admin Workspace**。

它不是 SaaS 多租户系统,没有成员、组织,也没有角色权限。

目前支持两种登录方式:

<table>
<tr>

<td width="50%" valign="top">

### GitHub OAuth

适合想快速部署的用户。

用指定的 GitHub 账号,作为唯一的管理员身份。

**不需要 Cloudflare Zero Trust。**

</td>

<td width="50%" valign="top">

### Cloudflare Access

适合已经在用 Cloudflare Zero Trust 的用户。

可以用邮箱 OTP,也可以接入已有的 Identity Provider。

</td>

</tr>
</table>

两种方式二选一即可。

切换认证 Provider 不会新建一个用户工作区,也不会重新生成一份主机资料库。

---

## 安全设计

服务器管理工具天生要经手高权限凭据,所以 EdgeSSH 一直在尽量收窄默认的攻击面。

### 加密存储

主机密码、私钥以及相关敏感资料,都会用 **AES-256-GCM** 加密后再存进 D1。

浏览器不会长期保存 SSH 凭据。

### 审计防篡改与会话录制

敏感操作审计记录（含单条与批量执行/危险命令/定时批量）写入每账户单调哈希链（`seq` + `prev_hash` + HMAC-SHA256），由 `AUDIT_CHAIN` Durable Object 单写者串行追加（单条 `/append` 保持单条 `INSERT`，批量 `/append-batch` 一次分配连续序号并在单次 D1 batch 中原子写入）；`edgessh audit verify` 或 `GET /api/audit/verify` 可校验整条链、定位被改写/删除/链头不匹配的记录，并对升级前未上链的 legacy 行报告 `legacy_rows:<n>` 且标记失败/告警（旧行无法回填）。会话录制默认关闭，仅在连接时显式开启，只录制输出流（不录输入、凭据、MFA、命令或环境变量），先尽力脱敏再分片加密存储到 D1（R2 存储路径已停用），受单会话/账户配额与保留期约束；回放页按时间戳复现终端输出。

### Host Key Verification

第一次连接服务器,必须确认 SSH Host Key Fingerprint。

指纹一旦发生变化,会再次要求你确认。

![EdgeSSH SSH 主机指纹确认](docs/images/showcase/08-host-key-verification.png)

### Single-admin

EdgeSSH 不开放注册,也没有多租户的数据隔离逻辑。

整个实例只属于一个管理员工作区。

### Session Isolation

每个 SSH 会话都由 Durable Object 单独管理。

会话入口使用临时票据,辅助连接也会做身份检查。

### SSRF Protection / 目标地址限制

Worker 会解析目标主机并拒绝私人、回环、链路本地等非公网地址，降低 SSRF 和 DNS 重绑定风险；实际建立 TCP 连接时使用的是校验过的 IP，而不是原始主机名。在线状态探测复用同一套公网目标校验，只做短时 TCP 连接后立即关闭，不读取或发送凭据，也不进行 SSH 握手；ProxyJump 仅探测第一跳公网入口。地理定位服务只接收服务器公网 IP，不接收 SSH 用户名、密码、私钥或命令；Mesh 地址不会被送去定位。

**目标地址限制有若干明确的受控例外，均不改变 Worker 默认只对公网建立 TCP 连接的原则：**

1. **Cloudflare Mesh 地址 `100.96.0.0/12`**（该段属于 CGNAT `100.64/10`，默认被判为私有）：仅当 Worker 启用了 Workers VPC `MESH` 绑定时才放行，且只接受 IPv4 字面量、不经过公网 DNS 解析，由 `env.MESH.connect()` 直连。可达范围为本 Cloudflare 账户 Mesh 网络内的全部节点与设备（不限于向导创建的节点），端口沿用普通连接的 1–65535 校验（排除 25）。若不需要 Mesh，可不配置 `MESH` 绑定，此时该类地址一律拒绝。详见 [Cloudflare Mesh 私有节点](DEPLOYMENT.md#cloudflare-mesh-私有节点可选)。
2. **公网跳板机后的内网目标（ProxyJump，最多 4 跳）**：Worker 用 `assertPublicTarget()` 校验并只拨号**第一跳公网地址**；后续跳板机与最终目标都必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 后缀域名（不能是 Mesh 地址或公网地址），只作为上一层已认证会话的 `direct-tcpip` 通道参数逐级传递，Worker 不解析或直接连接。链中每一跳端口按 1–65535 校验（排除 25），禁止重复 `host:port` 形成回环，最多 4 跳。每一跳与目标都独立完成 SSH KEX、认证、主机指纹/主机证书校验，消息带 1 起始的 `hopIndex`；凭据逐跳加密存储，列表接口不回传，`/api/hosts/{id}/jump-credentials?hop=N` 按需取第 N 跳（0 起始）。链路关闭时反向依次关闭内层会话；任一跳故障或取消会清理整条链路。剩余风险是各跳被允许向内网发起转发，建议逐跳用 `PermitOpen` 白名单收敛。详见 [公网跳板机](DEPLOYMENT.md#公网跳板机proxyjump)。
3. **CLI 本地转发（`forward`，CLI 0.26.0+）**：CLI 只监听本机回环地址；每个本地连接经当前已认证 SSH 会话的 `direct-tcpip` 通道交给远端 SSH 服务器解析并连接目标，Worker 不直接拨号这些目标。可达范围由远端 SSH 的 `AllowTcpForwarding` / `PermitOpen` 与网络权限决定；SOCKS5 仅支持无认证 CONNECT，不支持 UDP、远程 `-R` 或非回环监听，最多 24 个并发通道，无后台任务与审计。
4. **CLI 原生 SFTP 适配（`edgessh-sftp`，CLI 0.27.0+）**：复用现有 `sftp` 会话透传原始 SFTP 子系统，不改变 SSH 目标地址校验，也不解析 SFTP 操作或路径；仅支持 OpenSSH `sftp -S` 与 9+ SFTP 模式 `scp -S`，拒绝 `-i`、旧式 scp `-O` 与 exec，单次硬时限 600 秒，不重试/不续传/不写审计。

地理定位服务只接收公网 IP：Mesh 主机使用连接器 `origin_ip`，跳板机主机使用跳板机公网地址，私网目标地址永不外发。

---

### 信任边界

EdgeSSH **不是一个端到端加密的 SSH Gateway**。

Worker 本身就是真正的 SSH Client,建立连接时必然要处理 SSH 凭据和会话数据。

所以:

> **请只把 EdgeSSH 部署在你自己信任、自己掌控的 Cloudflare 账户里。**

同时建议给服务器上的 SSH 用户,配置刚好够用的最小权限。

---

## 快速部署

最推荐的方式是:

### 01 · Fork

把 EdgeSSH Fork 到你自己的 GitHub 账号下。

### 02 · 选择认证方式

GitHub OAuth:

```text
AUTH_PROVIDER=github          # Variable
GH_CLIENT_ID=<Client ID>      # Variable
GH_CLIENT_SECRET=<Secret>     # Secret
GH_ADMIN=<GitHub 用户名>      # Variable
```

首次部署请按 [GitHub OAuth 五步完整教程](DEPLOYMENT.md#github-模式准备)操作：创建的是 **OAuth App**，Client ID 放 Variable，Client Secret 放 Secret，回调必须是正式入口加 `/auth/callback`。无需 Zero Trust、Access 权限或额外 GitHub PAT。

**旧版点击登录报“服务暂时不可用”**：请同步含 2026-10-07 Base64 解码修复的代码，再对最新 `main` 运行 Deploy。保留原 Worker、D1 和 `ENCRYPTION_KEY`；不是靠扩大 Token 权限或换密钥解决。新版 Deploy 会自动检查 GitHub 登录入口与工作区状态。

或者 Cloudflare Access:

```text
AUTH_PROVIDER=cloudflare      # Variable,默认值
ADMIN_EMAIL=<管理员邮箱>       # Variable
```

从旧版升级时,请将 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_ADMIN`、`GITHUB_ADMIN_ID`
分别迁移为 `GH_CLIENT_ID`、`GH_CLIENT_SECRET`、`GH_ADMIN`、`GH_ADMIN_ID`。GitHub 保留 `GITHUB_`
前缀,旧名称无法作为 Actions Variable 或 Secret 使用。

### 03 · 添加 Cloudflare Token

无论选择哪种认证方式,都要在 GitHub Actions Secrets 里加入 `CLOUDFLARE_API_TOKEN`。

如果还需要把内网 / NAT 主机通过 Mesh 加入控制台，另加 `MESH_API_TOKEN`（Secret）与 `CLOUDFLARE_ACCOUNT_ID`（Variable），并给主 Token 补上 Workers VPC 所需权限；见 [Cloudflare Mesh 私有节点](DEPLOYMENT.md#cloudflare-mesh-私有节点可选)。

### 04 · Run workflow

运行 `Deploy` Workflow。

Worker 默认关闭持久化日志、追踪、Issues 和 Workers Logpush；排障期可在 Actions Variable 设置 `OBSERVABILITY_ENABLED=true` 临时开启结构化日志持久化（只含脱敏字段与采样事件），详见[日志与计费](DEPLOYMENT.md#cloudflare-日志与计费)。已有独立预览 Worker 需要一起更新。

需要网页 HTTP 端口转发的 isolated 模式时，再按[独立预览 Worker 与端口转发](DEPLOYMENT.md#独立预览-worker-与端口转发)运行 Actions「部署预览 Worker」；普通 `Deploy` 不会创建或更新预览 Worker。

剩下的交给 EdgeSSH 自动完成:

**Worker → Durable Object → D1 → Migration → Secrets → Deployment**

不用你手动去复制:

```text
D1 Database ID
Access AUD
Team Domain
Random Encryption Key
```

<div align="center">

### [查看完整部署指南 →](https://lunnlew.github.io/EdgeSSH/deploy/actions)

认证配置、API Token 权限、自定义域名、Preview Worker、升级与迁移,都在文档站里有详细说明。REST/WebSocket/Remote MCP 接口见[API 参考](https://lunnlew.github.io/EdgeSSH/api/)与 `docs/api/openapi.yaml`（OpenAPI 3.1，`npm run docs:openapi` 生成、`npm run docs:openapi:check` 校验）。

</div>

---

## 当前支持

| 能力 | 支持情况 |
| --- | --- |
| SSH | SSH 2.0 / Shell / PTY / Resize / Keepalive |
| SFTP | SFTP v3 |
| SFTP 权限 | ✅ 网页文件管理器 `chmod` 权限修改（3–4 位八进制权限，000–7777） |
| 命令执行（CLI `exec`） | ✅ CLI 0.22.0+：不申请 PTY；命令为单个参数，UTF-8 ≤4096 字节且可多行；stdin 默认立即 EOF，`--stdin`/`--stdin-file` 默认 16 MiB、`--max-stdin` 最高 64 MiB；输出默认 1 MiB、`--max-output` 最高 64 MiB（服务端硬上限 64 MiB）；可重复 `--env`（最多 32 项、单值 4096 字节、合计 8192 字节）；原始二进制帧与 512 KiB 输出确认流控；不写审计 |
| 批量多主机执行与 Runbook | ✅ `POST /api/batch/exec` 与 CLI `edgessh runbook`：单 DO 内有界并发（1..5，默认 4）向最多 20 台主机并行执行单条命令或参数化 YAML/JSON runbook（参数/变量/主机字段替换、顺序/并行步骤、按主机类型/标签条件跳过）；单命令超时默认 30 秒/最高 300 秒、总超时默认 120 秒/最高 600 秒；每主机输出默认 64 KiB/最高 256 KiB（超限截断）；危险命令默认拒绝（TOTP 走 step-up，否则需显式确认）；`exec` 令牌权限与主机范围；批量/每主机/危险命令审计聚合写入，D1 不存每主机输出 |
| Password | ✅ |
| keyboard-interactive | ✅ 单密码提示自动复用、多轮交互与 MFA（partial success） |
| Ed25519 | ✅ |
| RSA | ✅ |
| ECDSA | ✅ P-256 / P-384 / P-521 |
| OpenSSH User Certificates | ✅ Ed25519 / RSA / ECDSA P-256/P-384/P-521；证书公钥须与私钥匹配 |
| OpenSSH Host Certificates | ✅ 配置 CA 公钥后验证 Ed25519 / ECDSA / RSA SHA-2 证书；校验签名、有效期、主机名与 critical options |
| 文件列表排序 | ✅ 点击表头按名称/大小/类型/修改时间排序（目录优先、再次点击切换方向）；只重排本地条目、不增加 SFTP 请求；偏好仅存浏览器 `localStorage` |
| 终端搜索与字号 | ✅ 本地搜索当前缓冲区与滚动历史、匹配计数、大小写切换、`Ctrl+Shift+F`/`Cmd+F`；10–24 px 字号仅保存在浏览器，不增加 Worker / D1 请求 |
| File Manager | ✅ |
| 断点续传与自动重试 | ✅ 网页上传与 CLI `get/put` 中断后按已确认偏移自动续传；CLI `get/put` 默认重试 3 次（`--retries`）；网页下载由浏览器原生流直接保存，断线后需重新发起 |
| 目录递归传输（网页） | ✅ 网页文件管理器上传目录、目录由服务端流式打包为 ZIP 下载；单次最多 10,000 项、64 层，跳过符号链接与特殊文件；上传合计 2 GiB、下载合计 64 MiB |
| 加密备份/恢复 | ✅ CLI `export/import <file>` 与网页端「备份 / 恢复」格式互通；本地 scrypt + AES-256-GCM 加密全部主机凭据/跳板凭据/密钥链私钥；网页端口令不发给服务端、可仅校验，CLI 支持 `--dry-run` 与 `--on-conflict create|skip|overwrite|rename`（逐项结果、部分失败报告）；非事务、最多 200 主机/100 密钥链/32 MiB |
| 安全与审计 | ✅ 可选 TOTP（RFC 6238，6 位/30 秒）、Passkey（WebAuthn，ES256/RS256/EdDSA）与 10 个一次性恢复码二次验证：查看主机/跳板机凭据、导出私钥、删除主机或密钥、修改主机连接目标/凭据/信任配置时要求动态验证码、Passkey 或恢复码（每个验证码/恢复码仅能成功使用一次，Passkey signCount 递增防重放），通过后 5 分钟内免重复输入；注册 Passkey 后 GitHub 网页登录需额外二次验证，无 Passkey 时回退普通登录；恢复码仅存哈希、用后作废，耗尽后可重新生成；连续 5 次错误锁定 5 分钟；CLI 令牌（GitHub 模式）命名、按主机/操作（含 `credentials` 读取主机/跳板机密钥与密码，新令牌需显式勾选，旧令牌经 `0028_cli_token_credentials.sql` 回填）限制、1–365 天独立有效期、可随时撤销，单账号最多 50 个，入口一次 D1 校验并展示最后使用时间（最多每 60 秒条件更新一次），创建/撤销写入审计；Cloudflare 模式固定校验部署的管理员邮箱；每账号保留最近 200 条敏感操作审计（仅操作/目标/时间，不含凭据、命令或 IP）；新审计记录（含批量执行、危险命令与定时批量）写入每账户 HMAC-SHA256 哈希链（DO `AUDIT_CHAIN` 单写者串行 + 原子批量 + D1 链头），`GET /api/audit/verify` 与 `edgessh audit verify` 可检测字段改写、删除与链头篡改，并报告未上链 legacy 行（`valid=false`、`reason: legacy_rows:<n>`） |
| 会话录制与回放 | ✅ 可选、按会话开启（网页勾选「录制会话」或 CLI `connect`/`exec --record`，仅终端/exec）；只录输出不录输入/凭据，输出尽力脱敏后按约 8 KiB 分片用 AES-256-GCM 增量加密，统一存储到 D1 `recording_chunks`（R2 路径已停用）；单会话默认 1 MiB（D1 上限 256 KiB）、账户默认 16 MiB、保留默认 7 天，列表/读取时惰性清理；`/api/recordings`、`/api/recording/<id>` 按账户/CLI 主机范围授权；网页 `/recordings` 复用 xterm 按时间戳回放（播放/暂停/倍速） |
| 主机新标签页打开 | ✅ 主机行链接使用 `/connect/<ID>` 在新标签页进独立会话；只含主机 ID，连接开始后地址栏替换为 `/workspace`，主机不存在时只提示 |
| Recursive Delete | ✅ 网页文件管理器确认后递归删除，单次最多 10,000 项 / 64 层，不跟随符号链接 |
| Process Monitor | ✅ 支持进程快照与结束进程，并可查看/跟随选定进程日志（`journalctl _PID` 或 `/var/log/` 下受限 `tail -F`，默认 200 行/上限 2000 行，流式分块、暂停/继续/停止、写 `process.logs` 审计） |
| OS Detection | ✅ |
| 在线状态 | ✅ 列表与地球圆点同步显示 TCP 端口探测状态；无凭据、无 SSH 握手；ProxyJump 仅第一跳入口，Mesh 经 VPC 绑定 |
| 离线提醒 | ✅ 可选浏览器本地通知：复用首页现有按需探测，连续两次离线才提醒、恢复时也提醒；偏好仅存 `localStorage`；无 Cron、DO alarm、Web Push 或额外 D1 写入（独立的服务端 Web Push 告警见下） |
| Web Push 告警（PWA） | ✅ 可选：配置 VAPID 密钥后，已安装 PWA 可在安全面板订阅系统推送，随现有 Cron 告警（离线、证书临期、异常汇总）与定时任务通知发送；载荷仅含计数与主机哈希，每账号最多 5 个订阅，404/410 自动清理；支持桌面 Chrome/Firefox、Android 安装态与 iOS 16.4+ 安装 PWA |
| 主机健康历史 | ✅ 可选（`HOST_HEALTH_ENABLED`，默认关闭）：Cron 每 5 分钟轮转探测最多 8 台主机（默认，可配 1–20），复用现有 TCP 探测（不建 SSH 会话、不读凭据）；`HostHealthDO` 聚合在线率/延迟直方图/离线事件并默认每 60 分钟批量落 D1，不逐请求写库；`GET /api/host-health/<hostId>?range=24h\|7d\|30d\|90d` 查询，主机编辑对话框内以轻量 SVG 展示趋势与离线事件；连续离线 N 次、在线率低于阈值及恢复经 HTTPS Webhook 提醒（仅主机哈希与计数）；保留 30–90 天（默认 90），每 24 小时分批清理 |
| 收藏与命令面板 | ✅ 浏览器本地收藏与最近连接；`Ctrl/Cmd+K` 搜索主机和快捷操作；不额外请求 Worker 或 D1 |
| SSH 配置导入 | ✅ 新增主机时浏览器本地解析 `~/.ssh/config`（`Host`/`HostName`/`User`/`Port`/`ProxyJump`/`IdentityFile` 预览）；不上传配置、不读取私钥、不额外请求 Worker / D1 |
| Code Snippets | ✅ |
| HTTP Port Forward | ✅ Trusted（主 Worker 同源 `/_forward/<session>/`，界面显示风险确认，不是沙箱）与 Isolated（独立预览 Worker，需运行 Actions「部署预览 Worker」且主站与预览跨 site）；支持 HTTP/SSE 与同源 WebSocket（无 HTTPS 上游），上传 16 MiB、CSS 重写 2 MiB、最多 24 个并发通道、普通 HTTP 通道闲置 60 秒；授权仅存 DO 内存，最长 1 小时，管理页断开后保留 8 分钟；Isolated 同一预览 origin 内不同目标站点不互相隔离 |
| Multiple Admins | ❌ |
| SCP | ❌ 旧式 SCP 协议（`scp -O` / 通用 scp 协议）不支持；OpenSSH 9+ 的 SFTP 模式 `scp -S` 请使用 `edgessh-sftp` |
| 原生 sftp / scp -S 适配 | ✅ CLI 0.27.0+ `edgessh-sftp` 供 OpenSSH `sftp -S` 与 9+ SFTP 模式 `scp -S` 使用，复用现有 `sftp` 会话与 `/api/sftp` 附件透传原始 SFTP 子系统（64 KiB 分块、256 KiB 窗口、600 秒硬时限）；拒绝 `-i`/`scp -O`/exec，不重试/不续传/无审计与后台任务 |
| ProxyJump (多跳，最多 4 跳) | ✅ 首跳公网、后续私网，逐跳独立认证与指纹/主机证书校验 |
| SSH Agent | ✅ CLI `--agent` 使用本机 SSH agent 公钥认证（私钥不离开本地）；ProxyJump 目标主机可用（跳板机链仍用已保存凭据）；暂不支持 agent 证书 key 与跳板机 hop 本身使用 agent，RSA 使用 SHA-2 签名 |
| Git 智能传输 | ✅ CLI 0.24.0+ `git-ssh` 作为 `GIT_SSH_COMMAND`/`core.sshCommand` 适配器（配 simple 变体）经有界流式 `exec` 透传 `git-upload-pack`/`git-receive-pack`；默认输入 64 MiB、stdout+stderr 输出合计 64 MiB、600 秒，不重试/不续传，不支持 Git LFS SSH 鉴权或任意远端命令 |
| 本地端口转发（CLI） | ✅ CLI 0.26.0+ `forward` 仅监听回环地址（默认 `127.0.0.1`，可选 `::1`/`localhost`），支持 TCP `--local` 与 SOCKS5 CONNECT-only `--socks`；单条 forward SSH 会话复用最多 24 个 `direct-tcpip` 通道，每方向 256 KiB 流控、单帧 64 KiB，默认/最长 600 秒；无 UDP、无远程 `-R`、无后台任务/审计；`save/list/run/check/remove` 本地命名配置与端口/主机健康检查 |
| Encrypted Private Keys | ✅ OpenSSH 新格式（bcrypt KDF / AES-CTR·CBC）、PKCS#8（PBES2 + PBKDF2 + AES-CBC） |
| 界面语言 | ✅ 中文 / English 双语界面：顶栏语言按钮切换，偏好保存在浏览器 `localStorage`；前端硬编码中文由 AST 审计脚本与 `tests/i18n-drift.test.ts` 持续校验（0 个未覆盖用户可见文案） |

加密私钥支持 `-----BEGIN OPENSSH PRIVATE KEY-----` 新格式（bcrypt KDF、aes128/192/256-ctr/cbc）以及 PKCS#8 `BEGIN ENCRYPTED PRIVATE KEY`（PBES2 + PBKDF2-HMAC-SHA1/256/384/512 + AES-128/192/256-CBC），均支持 Ed25519 / RSA / ECDSA；口令与私钥一起以 AES-256-GCM 加密存 D1，认证后即从内存清零；不支持旧式 OpenSSL 加密 PEM（`Proc-Type` / `DEK-Info`）。CLI 可用 `--agent` 通过本机 SSH agent 完成公钥认证：Worker 只接收公钥并由 CLI 本地签名，私钥不发送到服务端；ProxyJump 目标主机可使用 agent（跳板机各跳继续使用已保存凭据），不支持 agent 中的证书 key，代理选择与签名数据范围校验见 CLI 文档。

OpenSSH 用户证书可作为私钥的附加凭据保存在主机或密钥链中，支持 Ed25519、RSA 与 ECDSA P-256/P-384/P-521，证书内嵌公钥必须与私钥匹配；CA 签名、有效期与 principal 由目标服务器校验。

主机证书可在主机高级设置或跳板机配置中填写受信任的「主机 CA 公钥」后启用：客户端优先协商主机证书算法，并校验 CA 签名、有效期、主机名 principal（支持 `*` / `?` 通配）、critical options（拒绝未支持的选项）与 reserved 字段。CA 支持 Ed25519、ECDSA P-256/P-384/P-521 与 RSA SHA-256/SHA-512 签名，明确拒绝 `ssh-rsa` SHA-1 证书签名。首次出现且通过 CA 验证的证书无需指纹确认；已有固定指纹仍以证书内嵌的普通主机公钥计算并强制匹配，证书续期而不更换主机密钥时不会触发指纹变化。验证只在 KEX/Rekey 时执行一次，不增加会话时长。

单一管理员工作区,最多可以保存 **200 台主机**。

SFTP 单文件上传与下载上限均为 **2 GiB**（网页与 CLI 均按 64 KiB 分块；上传最多 512 KiB 在途，下载服务端最多 8 块/512 KiB 有界预读），目录 ZIP 下载单独限制合计 **64 MiB**。网页上传与 CLI `get/put` 在传输中断后会自动重连并从已确认偏移继续：上传先写目标目录下的隐藏临时文件（`.cf-webssh-upload-*`），重连后按远端半文件已落盘大小续传；CLI 下载校验文件大小与 mtime 后从已收字节续读，远端文件变化时停止并提示重新发起。网页下载通过同源 `/api/sftp-download` 响应流直接交给浏览器原生保存，页面不缓存文件字块；SFTP 断线会中止当前网页下载并提示重新发起，不能续传。CLI `get/put` 默认自动重试 3 次（`--retries 0..10`）；页面刷新或 CLI 进程退出后需要重新发起，被放弃的覆盖上传可能留下 `.cf-webssh-upload-*` 临时文件，确认没有进行中的上传后可手动清理。CLI 单文件传输的权限与元数据语义：新建目标使用源普通权限位（0777，剥离特殊位）并按接收端 umask 裁剪，覆盖已有普通文件保留目标原权限（含已有特殊位）；不复制 mtime（与未启用 `-p`/`-t` 的 scp/rsync 默认一致）、属主、ACL 或 xattr，size/mtime 仅用于续传冲突检测。`get` 只接受远端普通文件并跟随源符号链接；`get --force` 替换本地目标符号链接本身而不写入原链接目标（类似 rsync，与 scp/cp 默认不同）；`put` 拒绝把符号链接、目录或特殊文件作为远端覆盖目标，本地目录或特殊文件在传输前明确拒绝。权限设置失败会明确报错，不静默降级。

目录递归传输（网页文件管理器）：可「上传目录」按相对路径在远端创建目录并逐文件上传，或将选中的目录「下载」为 `<目录名>.zip`（由服务端递归扫描并流式生成不压缩的 ZIP 响应，保留空目录条目，跳过符号链接与特殊文件，浏览器原生下载直接写盘；浏览器文件夹选择不会包含空目录，因此无法通过文件夹选择创建空目录）。单次最多 10,000 项、64 层，上传合计上限 **2 GiB**、下载合计上限 **64 MiB**；递归上传默认拒绝覆盖已存在的远端文件，显式确认后才覆盖；递归下载断线后需重新发起；中途失败不回滚，已完成的项会保留，远端目录/文件创建和覆盖保护规则与单文件传输一致。

---

## 端口转发安全

EdgeSSH 的 Port Forward 提供两种模式。

> CLI 0.26.0+ 的 `edgessh forward` 是独立的本机回环 TCP/SOCKS5 转发：只监听 `127.0.0.1`/`::1`/`localhost`，SOCKS5 仅 CONNECT，最多 24 个并发连接、默认/最长 600 秒，不支持 UDP 或远程 `-R`；目标由远端 SSH 服务器连接并受其转发策略约束，详见 [CLI 文档](cli/README.md)。

### Trusted

直接走 EdgeSSH 主 Worker。

适用于:

> **你自己开发、自己部署、自己信得过的网页。**

这种模式和 EdgeSSH 管理界面共享浏览器 Origin,所以不建议用来打开不可信的站点。

### Isolated

通过独立的 Preview Worker 提供页面。

适用于:

> **没法完全信任的远程 Web 应用。**

Preview Worker 和 EdgeSSH 主界面运行在不同的 Origin 上,能减少被代理页面反过来调用管理 API 的风险。部署和跨 site 要求见 [DEPLOYMENT.md](DEPLOYMENT.md#独立预览-worker-与端口转发)；未部署预览 Worker 时 isolated 会明确拒绝连接，不会回退到 trusted。同一预览 origin 内同时打开不同目标站点不相互隔离，切换前先关闭旧预览窗口。

两种模式都只在 Durable Object 内存中保存转发授权：最长 1 小时，管理页断开后保留 8 分钟；isolated 启动票据 60 秒内一次性兑换，兑换后的授权 Cookie 为 HttpOnly、Secure、SameSite=Strict、Path=/。转发支持 HTTP/SSE 与同源 WebSocket，仍拒绝 CONNECT、Service Worker 与非 WebSocket 的 Upgrade，且无 HTTPS 上游；响应头会做同源改写与过滤，不承诺任意网站透明代理。

完整的安全模型、生命周期、Cookie 处理和当前的代理兼容范围,请看:

**[EdgeSSH 文档站 →](https://lunnlew.github.io/EdgeSSH/)**

---

## 本地开发

Requirements:

```text
Node.js >= 22.12
npm
Cloudflare Wrangler
```

Clone:

```bash
git clone https://github.com/lunnlew/EdgeSSH.git
cd EdgeSSH

npm ci
cp .env.example .dev.vars
npx wrangler d1 migrations apply DB --local
npm run dev
```

前端开发:

```bash
npm run dev:web
```

### 常用命令

| Command | Description |
| --- | --- |
| `npm run dev` | Build frontend and start local Worker |
| `npm run dev:web` | Start Vite frontend |
| `npm run build:web` | Build frontend |
| `npm run icons:pwa` | Regenerate PWA PNG icons from the favicon geometry |
| `npm run preview:web` | Preview the production frontend build locally |
| `npm run typecheck` | TypeScript check |
| `npm test` | Run tests |
| `npm run test:browser` | Browser regression tests |
| `npm run test:cli` | Run CLI unit tests |
| `npm run test:cli:ssh` | Run CLI tests against a real SSH host |
| `npm run test:proxy:jump` | Run ProxyJump integration tests |
| `npm run docs:dev` | Start VitePress docs locally |
| `npm run test:docs` | Build docs and verify static HTML, sitemap and metadata |
| `npm run deploy:validate` | Validate deployment configuration |
| `npm run showcase` | Regenerate privacy-safe README screenshots with local Chrome |
| `npm run check` | Typecheck, unit tests and Wrangler dry-run |
| `npm run deploy` | Deploy to Cloudflare |

---

## 项目结构

```text
EdgeSSH/
├── .github/workflows/    GitHub Actions deployment
├── cli/                  npm CLI and edgessh-sftp adapter
├── docs/                 VitePress documentation source
├── frontend/             Web workspace
├── src/
│   ├── accounts/         Authentication & encrypted storage
│   ├── backend/          Sessions, SFTP & system detection
│   ├── forwarding/       HTTP port forwarding routes
│   ├── mcp/              Remote MCP endpoint (/mcp) tools & JSON-RPC
│   ├── ssh/              SSH protocol implementation
│   └── worker.ts         Worker entry
├── migrations/           D1 migrations
├── tests/                Tests
├── DEPLOYMENT.md         Deployment documentation
└── wrangler.toml         Cloudflare configuration
```

---

## 上游项目

EdgeSSH 基于:

### [Worker Web SSH / CF-Workers-WebSSH](https://github.com/cmliu/CF-Workers-WebSSH)

持续开发而来。

在原有的 Cloudflare WebSSH 能力之上,EdgeSSH 又加上了:

**Host Management · Encrypted Storage · File Manager · Monitoring · GitHub OAuth · Port Forwarding · Code Snippets · Globe Visualization**

感谢原作者 **CM / cmliu** 打下的这份开源基础。

---

## 特别致谢

特别感谢 [Linux.do 社区](https://linux.do/) 对 EdgeSSH 推广的支持，让 EdgeSSH 有机会在社区内发帖分享与交流。

---

## Contributing

欢迎提交:

**Issues · Bug Reports · Pull Requests · Documentation Improvements**

提交代码前,请先跑一遍:

```bash
npm run check
```

涉及 SSH、SFTP 或 Port Forward 的改动,请用你自己拥有授权的服务器来测试。

提交 Issue 时,有一件事拜托一定注意:

> **请不要上传密码、SSH 私钥、Access Token,或是包含敏感信息的日志。**

---

## Acknowledgements

- [cmliu/CF-Workers-WebSSH](https://github.com/cmliu/CF-Workers-WebSSH) — EdgeSSH 的直接上游
- [huashengdun/webssh](https://github.com/huashengdun/webssh) — WebSSH 与前端 API 参考
- [newbietan/CloudSSH](https://github.com/newbietan/CloudSSH) — Cloudflare Workers SSH 实现参考
- [crazypeace/huashengdun-webssh](https://github.com/crazypeace/huashengdun-webssh) — WebSSH 二次开发参考

---

## License

EdgeSSH is licensed under the [Apache License 2.0](LICENSE).

使用、修改与分发时,请保留适用的许可证与版权声明。

---

<div align="center">

<p><strong>EdgeSSH · 你的个人 WebSSH 工作台</strong></p>

<p>SSH infrastructure doesn't need another server to manage it.</p>

**Your servers · Your credentials · Your Cloudflare · Your workspace**

<br />

**[Deploy EdgeSSH →](https://lunnlew.github.io/EdgeSSH/deploy/actions)** · [📚 完整文档](https://lunnlew.github.io/EdgeSSH/)

</div>
