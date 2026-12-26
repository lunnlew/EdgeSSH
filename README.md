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
- **了解边界**：[安全设计](#安全设计) · [信任边界](#信任边界) · [端口转发安全](#端口转发安全)
- **参与开发**：[本地开发](#本地开发) · [项目结构](#项目结构) · [Contributing](#contributing)

</details>

---

## CLI / Agent 调用

本地 Agent 可以通过 CLI 使用现有主机、SSH 和文件功能，支持直连公网、Cloudflare Mesh 与多跳 ProxyJump（最多 4 跳）主机；`AUTH_PROVIDER=github` 通过本机回环浏览器授权签发 CLI 令牌，`AUTH_PROVIDER=cloudflare` 通过 Cloudflare Access 登录。需要先部署本次代码并安装 Node.js 22.12+（Access 模式另需 cloudflared）。

```sh
npm --prefix cli ci
npm install --global ./cli
edgessh login --url https://ssh.example.com
edgessh hosts
edgessh export ./hosts-backup.json
edgessh exec "主机名" --json -- 'uname -a'
edgessh exec "主机名" --agent -- 'uname -a'
edgessh get "主机名" /var/log/app.log ./app.log
edgessh find "主机名" /var/log --name '*.log' --type file --max-depth 3
edgessh put -r "主机名" ./config-dir /opt/app/config-dir
edgessh sync "主机名" push ./config-dir /opt/app/config-dir --dry-run
edgessh sync "主机名" pull /opt/app/config-dir ./config-dir --delete
edgessh forward "主机名" -L 5432:db.internal:5432
edgessh forward "主机名" --socks5 1080
edgessh forward "主机名" -R 8080:127.0.0.1:3000
```

支持交互终端、目录查看、只读递归查找（`find --name/--type/--max-depth`，最多扫描 10,000 项、不跟随符号链接）、只读文本查看（`cat`，≤2 MiB UTF-8 文本，二进制/非法编码拒绝）、上传下载、递归目录传输与增量镜像同步（`sync push/pull`，默认跳过未变化文件，变化覆盖需 `--force`，删除多余需 `--delete`，支持 `--dry-run`）、创建目录（`mkdir -p` 递归创建缺失父目录）、重命名、删除、只读元数据查询（`stat` / `readlink` / `df`）、权限与属主修改（`chmod` / `chown`，CLI 支持 `-r` 递归且不跟随符号链接）和符号链接创建（`symlink`），以及本机 127.0.0.1 上的通用 TCP 转发（`-L` 可重复）、SOCKS5 代理和经 SSH 服务器的反向端口转发（`-R` 可重复，远端监听地址默认 127.0.0.1，支持端口 0 让服务器分配；非回环监听受服务器 GatewayPorts 等策略限制）。ProxyJump 主机由 CLI 自动读取各跳凭据、逐跳确认并分别固化跳板机与目标主机指纹（`--jump-fingerprint` 可显式固定第一跳指纹，后续跳使用已保存指纹、主机证书或 `--accept-new`）。命令执行与文件操作按需连接，完成即断开，设有超时和输出上限；`forward` 在前台运行直到 Ctrl+C 或 `--timeout`，每个会话最多 24 个并发隧道通道与 24 个反向端口注册，目标连接由远端 SSH 服务器按其转发策略发起（Worker 仍只建立到 SSH 服务器的单个出站 TCP 连接）。CLI 可使用 `--agent` 复用本机 SSH agent 认证，私钥始终留在本机；ProxyJump 目标主机可用 agent，跳板机链仍使用已保存的跳板机凭据。`edgessh export/import` 可在本地用口令对被加密的主机库全量备份/恢复（备份文件含解密后的主机凭据与密钥链私钥，必须与口令分开保管）。安装、登录、指纹确认、Agent 用法和资源消耗说明见 [CLI 文档](cli/README.md)。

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
- 搜索与整理主机
- 记录系统类型与服务器所在地
- 从 Dashboard 直接跳进 SSH
- 用密码、上传的 SSH 私钥（可附加 OpenSSH 用户证书）或密钥链中的已有密钥认证
- 在高级设置中配置主机 CA 公钥，自动验证 OpenSSH 主机证书
- 在不同设备间访问同一份工作区

主机资料与连接凭据会先用 **AES-256-GCM** 加密，再写入 D1。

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

- 浏览服务器目录
- 上传与下载（中断自动重试与续传）
- 上传目录、下载目录为 ZIP（保留层级，跳过符号链接）
- 新建文件夹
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

> Port Forwarding 不是一个通用反向代理。WebSocket、HTTPS 上游以及部分复杂 Web 应用,目前还有一些限制。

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

代码片段通过 D1 同步,而不是只存在某一个浏览器里。

---

### 🌍 服务器,也可以从地球上看

EdgeSSH 会根据服务器的公网 IP,估算出大致地理位置,并画在 Dashboard 的地球上。

点一下主机,就能从地图直接跳进对应的服务器。

地球组件用的是轻量的 Canvas 球面投影,没有引入 Three.js 这类较重的 3D Runtime。

> 地理位置仅用于可视化展示,不代表服务器的实时在线状态。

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

给每个 SSH 会话一份独立的生命周期与 WebSocket 状态。

**D1**

存放加密后的主机资料、管理员信息和代码片段。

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

Worker 会解析目标主机并拒绝私人、回环、链路本地等非公网地址，降低 SSRF 和 DNS 重绑定风险；实际建立 TCP 连接时使用的是校验过的 IP，而不是原始主机名。地理定位服务只接收服务器公网 IP，不接收 SSH 用户名、密码、私钥或命令；Mesh 地址不会被送去定位。

**目标地址限制有两个明确的例外，均不改变 Worker 只对公网建立 TCP 连接的原则：**

1. **Cloudflare Mesh 地址 `100.96.0.0/12`**（该段属于 CGNAT `100.64/10`，默认被判为私有）：仅当 Worker 启用了 Workers VPC `MESH` 绑定时才放行，且只接受 IPv4 字面量、不经过公网 DNS 解析，由 `env.MESH.connect()` 直连。可达范围为本 Cloudflare 账户 Mesh 网络内的全部节点与设备（不限于向导创建的节点），端口沿用普通连接的 1–65535 校验（排除 25）。若不需要 Mesh，可不配置 `MESH` 绑定，此时该类地址一律拒绝。详见 [Cloudflare Mesh 私有节点](DEPLOYMENT.md#cloudflare-mesh-私有节点可选)。
2. **公网跳板机后的内网目标（ProxyJump，最多 4 跳）**：Worker 用 `assertPublicTarget()` 校验并只拨号**第一跳公网地址**；后续跳板机与最终目标都必须是私网 IP 字面量或 `.internal` / `.local` / `.localhost` 后缀域名（不能是 Mesh 地址或公网地址），只作为上一层已认证会话的 `direct-tcpip` 通道参数逐级传递，Worker 不解析或直接连接。链中每一跳端口按 1–65535 校验（排除 25），禁止重复 `host:port` 形成回环，最多 4 跳。每一跳与目标都独立完成 SSH KEX、认证、主机指纹/主机证书校验，消息带 1 起始的 `hopIndex`；凭据逐跳加密存储，列表接口不回传，`/api/hosts/{id}/jump-credentials?hop=N` 按需取第 N 跳（0 起始）。链路关闭时反向依次关闭内层会话；任一跳故障或取消会清理整条链路。剩余风险是各跳被允许向内网发起转发，建议逐跳用 `PermitOpen` 白名单收敛。详见 [公网跳板机](DEPLOYMENT.md#公网跳板机proxyjump)。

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

Worker 默认关闭持久化日志、追踪、Issues 和 Workers Logpush。已有独立预览 Worker 需要一起更新，见[日志与计费](DEPLOYMENT.md#cloudflare-日志与计费)。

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

认证配置、API Token 权限、自定义域名、Preview Worker、升级与迁移,都在文档站里有详细说明。

</div>

---

## 当前支持

| 能力 | 支持情况 |
| --- | --- |
| SSH | SSH 2.0 / Shell / PTY / Resize / Keepalive |
| SFTP | SFTP v3 |
| SFTP 元数据 | ✅ 网页 chmod；CLI `stat` / `chmod` / `chown` / `symlink` / `readlink` / `df` 与 `chmod/chown -r` 递归树操作（最多 10,000 项/64 层，不跟随符号链接）；数值 uid/gid；`df` 使用 OpenSSH `statvfs` 扩展，服务器未公告时明确失败 |
| Password | ✅ |
| keyboard-interactive | ✅ 单密码提示自动复用、多轮交互与 MFA（partial success） |
| Ed25519 | ✅ |
| RSA | ✅ |
| ECDSA | ✅ P-256 / P-384 / P-521 |
| OpenSSH User Certificates | ✅ Ed25519 / RSA / ECDSA P-256/P-384/P-521；证书公钥须与私钥匹配 |
| OpenSSH Host Certificates | ✅ 配置 CA 公钥后验证 Ed25519 / ECDSA / RSA SHA-2 证书；校验签名、有效期、主机名与 critical options |
| File Manager | ✅ |
| 断点续传与自动重试 | ✅ 网页与 CLI 上传/下载中断后按已确认偏移自动续传；CLI `get/put` 默认重试 3 次（`--retries`） |
| 目录递归传输 | ✅ 网页上传目录、下载目录为 ZIP；CLI `get/put -r`；单次最多 10,000 项、64 层，跳过符号链接与特殊文件；上传合计 2 GiB、下载合计 64 MiB |
| 目录增量同步（CLI） | ✅ `edgessh sync push/pull`；按大小+秒级 mtime 跳过未变化文件并保留 mtime；默认冲突中止，`--force` 覆盖变化、`--delete` 删除多余、`--dry-run` 仅计划；限制同递归传输 |
| 只读文本查看（CLI） | ✅ `edgessh cat <host> <path>`；复用在线编辑器的文本读取协议，仅接受 ≤2 MiB UTF-8 文本，二进制/非法编码/超限明确报错并提示改用 `get`；默认输出原始字节，`--json` 返回 `{ path, content, size, mtime }` |
| 远程文件查找（CLI） | ✅ `edgessh find [path] --name <glob> --type <kind> --max-depth <n>`；只读递归遍历、不跟随符号链接；最多扫描 10,000 项/64 层，超限或目录截断返回 `truncated: true` |
| 加密备份/恢复（CLI） | ✅ `edgessh export/import <file>`；本地 scrypt + AES-256-GCM 加密全部主机凭据/跳板凭据/密钥链私钥，口令来自环境变量或 `--passphrase-file`；`import --dry-run` 只校验不写入；非事务、最多 200 主机/100 密钥链/32 MiB |
| Recursive Delete | ✅ 单次最多 10,000 项 / 64 层，不跟随符号链接（网页确认与 CLI `rm -r`） |
| Process Monitor | ✅ |
| OS Detection | ✅ |
| Code Snippets | ✅ |
| HTTP Port Forward | ✅ |
| 通用 TCP / SOCKS5 / 反向转发（CLI） | ✅ `edgessh forward -L` / `--socks5` 仅绑定本机 127.0.0.1；`-R` 请求 SSH 服务器监听并经 `forwarded-tcpip` 回到 CLI 固定本地目标；每会话最多 24 个并发通道与 24 个反向端口注册 |
| Multiple Admins | ❌ |
| SCP | ❌ |
| ProxyJump (多跳，最多 4 跳) | ✅ 首跳公网、后续私网，逐跳独立认证与指纹/主机证书校验 |
| SSH Agent | ✅ CLI `--agent` 使用本机 SSH agent 公钥认证（私钥不离开本地）；ProxyJump 目标主机可用（跳板机链仍用已保存凭据）；暂不支持 agent 证书 key 与跳板机 hop 本身使用 agent，RSA 使用 SHA-2 签名 |
| Encrypted Private Keys | ✅ OpenSSH 新格式（bcrypt KDF / AES-CTR·CBC）、PKCS#8（PBES2 + PBKDF2 + AES-CBC） |

加密私钥支持 `-----BEGIN OPENSSH PRIVATE KEY-----` 新格式（bcrypt KDF、aes128/192/256-ctr/cbc）以及 PKCS#8 `BEGIN ENCRYPTED PRIVATE KEY`（PBES2 + PBKDF2-HMAC-SHA1/256/384/512 + AES-128/192/256-CBC），均支持 Ed25519 / RSA / ECDSA；口令与私钥一起以 AES-256-GCM 加密存 D1，认证后即从内存清零；不支持旧式 OpenSSL 加密 PEM（`Proc-Type` / `DEK-Info`）。CLI 可用 `--agent` 通过本机 SSH agent 完成公钥认证：Worker 只接收公钥并由 CLI 本地签名，私钥不发送到服务端；ProxyJump 目标主机可使用 agent（跳板机各跳继续使用已保存凭据），不支持 agent 中的证书 key，代理选择与签名数据范围校验见 CLI 文档。

OpenSSH 用户证书可作为私钥的附加凭据保存在主机或密钥链中，支持 Ed25519、RSA 与 ECDSA P-256/P-384/P-521，证书内嵌公钥必须与私钥匹配；CA 签名、有效期与 principal 由目标服务器校验。

主机证书可在主机高级设置或跳板机配置中填写受信任的「主机 CA 公钥」后启用：客户端优先协商主机证书算法，并校验 CA 签名、有效期、主机名 principal（支持 `*` / `?` 通配）、critical options（拒绝未支持的选项）与 reserved 字段。CA 支持 Ed25519、ECDSA P-256/P-384/P-521 与 RSA SHA-256/SHA-512 签名，明确拒绝 `ssh-rsa` SHA-1 证书签名。首次出现且通过 CA 验证的证书无需指纹确认；已有固定指纹仍以证书内嵌的普通主机公钥计算并强制匹配，证书续期而不更换主机密钥时不会触发指纹变化。验证只在 KEX/Rekey 时执行一次，不增加会话时长。

单一管理员工作区,最多可以保存 **200 台主机**。

SFTP 单文件上传上限为 **2 GiB**（网页与 CLI 均按 64 KiB 分块、最多 512 KiB 在途），下载上限仍为 **64 MiB**。网页与 CLI 的传输中断后会自动重连并从已确认偏移继续：上传先写目标目录下的隐藏临时文件（`.cf-webssh-upload-*`），重连后按远端半文件已落盘大小续传；下载校验文件大小与 mtime 后从已收字节续读，远端文件变化时停止并提示重新发起。CLI `get/put` 默认自动重试 3 次（`--retries 0..10`）；页面刷新或 CLI 进程退出后需要重新发起，被放弃的覆盖上传可能留下 `.cf-webssh-upload-*` 临时文件，确认没有进行中的上传后可手动清理。

目录递归传输：网页文件管理器可「上传目录」按相对路径在远端创建目录并逐文件上传，或将选中的目录「下载」为 `<目录名>.zip`（不压缩的 ZIP，保留空目录条目，跳过符号链接与特殊文件；浏览器文件夹选择不会包含空目录，需要保留空目录请使用 CLI `put -r`）。CLI 使用 `edgessh put -r` / `edgessh get -r`，默认拒绝覆盖已存在的远端文件或已存在的本地目标，显式 `--force` 才覆盖，输出包含 `files` / `directories` / `skipped` / `size` 的 JSON 汇总。递归操作复用同一条 SSH/SFTP 会话并逐文件续传重试，单次最多 10,000 项、64 层，上传合计上限 **2 GiB**、下载合计上限 **64 MiB**（下载 ZIP 在浏览器内存中组装）；中途失败不回滚，已完成的项会保留，远端目录/文件创建和覆盖保护规则与单文件传输一致。

---

## 端口转发安全

EdgeSSH 的 Port Forward 提供两种模式。

### Trusted

直接走 EdgeSSH 主 Worker。

适用于:

> **你自己开发、自己部署、自己信得过的网页。**

这种模式和 EdgeSSH 管理界面共享浏览器 Origin,所以不建议用来打开不可信的站点。

### Isolated

通过独立的 Preview Worker 提供页面。

适用于:

> **没法完全信任的远程 Web 应用。**

Preview Worker 和 EdgeSSH 主界面运行在不同的 Origin 上,能减少被代理页面反过来调用管理 API 的风险。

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
| `npm run typecheck` | TypeScript check |
| `npm test` | Run tests |
| `npm run test:browser` | Browser regression tests |
| `npm run showcase` | Regenerate privacy-safe README screenshots with local Chrome |
| `npm run check` | Full validation |
| `npm run deploy` | Deploy to Cloudflare |

---

## 项目结构

```text
EdgeSSH/
├── .github/workflows/    GitHub Actions deployment
├── frontend/             Web workspace
├── src/
│   ├── accounts/         Authentication & encrypted storage
│   ├── backend/          Sessions, SFTP & system detection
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
