---
description: 安装 EdgeSSH Agent CLI，通过 GitHub OAuth 或 Cloudflare Access 登录，让本地 AI Agent 安全地执行远端命令、传输文件并完成多步骤任务。
---

# Agent CLI

EdgeSSH CLI 让本地 AI Agent 通过现有 EdgeSSH 工作区执行 SSH 命令、SFTP 文件操作、本机 TCP/SOCKS5 转发与反向端口转发，复用网页已保存的主机与凭据。CLI 不内置 AI，也不是 MCP Server；Codex、Claude Code 等能执行本地命令的 Agent 可以直接调用它。

## 使用前准备

| 条件 | 要求 |
| --- | --- |
| EdgeSSH 服务端 | 本仓库 `main` 已包含 2 GiB 上传、GitHub OAuth CLI、Mesh 与多跳 ProxyJump、目录递归传输/增量同步、通用 TCP / SOCKS5 隧道、SFTP 元数据操作、反向端口转发（`forwarded-tcpip`）和 SSH Agent 认证支持 |
| 登录方式 | **GitHub OAuth**（推荐，无需 cloudflared）或 **Cloudflare Access** |
| 本地运行时 | Node.js 22.12 或更新版本，npm 随 Node.js 安装 |
| Access 客户端 | 仅 Cloudflare Access 模式需要官方 [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) |
| 主机 | 已在网页保存可用的 SSH 主机和凭据，并核实主机指纹 |

::: warning 权限与授权
CLI 与网页进入同一个管理员工作区，拥有相同的远端权限，不是只读沙箱。先约定允许操作的主机、目录和命令范围；覆盖文件、修改配置、重启服务和删除数据前需获得相应授权并做好备份。
:::

网站左侧的 **Agent CLI** 页面提供当前站点专属的登录命令、可复制的 Agent 指令及本页链接。接入时使用你自己的站点，不要照搬他人的域名。

## 安装与认证

### 1. 安装 npm 包

官方包为 [@aozorae/edgessh](https://www.npmjs.com/package/@aozorae/edgessh)，安装后命令名为 `edgessh`。

```sh
npm install --global @aozorae/edgessh
```

不希望全局安装时，用 `npx --yes @aozorae/edgessh <命令>` 替代 `edgessh <命令>`。若 npm 上的发布版本落后于本仓库功能，可直接使用本仓库 `cli/` 目录：`node cli/bin.mjs <命令>`。

### 2. 由用户完成登录

将下列域名换成你的 EdgeSSH 正式入口，只填写 origin，不加路径、查询参数或令牌：

```sh
edgessh login --url https://ssh.example.com
edgessh status
edgessh hosts
```

- **GitHub OAuth 模式**：`login` 自动识别 `/api/health` 的 `authProvider: "github"`，打开本机浏览器完成 GitHub 授权，再经 `/cli-auth` 仅回调 `http://127.0.0.1:<随机端口>/callback`（带随机 `state`）签发 30 天有效的 CLI 专属 JWT，按站点 origin 保存在本地配置中。无需 Service Token、Access Bypass 或 cloudflared。非交互环境可由已登录浏览器访问 `/api/cli-token` 获取令牌，再执行 `edgessh login --url ... --token <JWT>` 或设置环境变量 `EDGESSH_TOKEN`。
- **Cloudflare Access 模式**：`login` 调用 `cloudflared access login`，打开系统默认浏览器。用户完成与网页相同的 Access 验证后，cloudflared 接收并缓存应用令牌。浏览器已有登录状态不等于 CLI 已认证，仍需执行这一步。

后续普通命令使用缓存令牌，不弹浏览器、不自动重新登录、不自动重试远端命令；`get/put` 的文件传输在连接中断时自动重连续传（见[大文件上传](#大文件上传)）。认证过期时由用户重新执行 `login`。不要把浏览器 Cookie、CLI 令牌或 Access 令牌贴进 Agent 对话。

`status` 返回当前站点、登录身份与 provider；`hosts` 返回主机元数据，不输出密码或私钥。两者成功后即可接入 Agent。

### 3. 加入 Agent 项目指令

将下面的站点替换为实际入口，再加入 Agent 的项目指令文件或当前任务约定：

```text
通过 EdgeSSH CLI 访问 https://ssh.example.com 的工作区。
先执行 edgessh hosts 获取主机 ID；使用 edgessh exec HOST_ID --json -- 'command' 执行远端命令。
用 edgessh ls/get/put 处理文件，按需缩小输出并检查退出码。
认证失效时请用户手动运行 edgessh login --url https://ssh.example.com，不自动重新登录。
未知或变化的主机指纹交给用户核实，不自行使用 --accept-new。
不读取、展示或复制本地 Access 令牌、CLI 令牌及 SSH 私钥。
只修改已授权的路径，覆盖前备份，修改后核验，结束后清理本次测试文件。
不要自动重试远端命令；失败后先核对实际状态，避免重复写入或重复执行。
```

CLI 在执行它的同一台机器上运行；远端或云端 Agent 不能直接使用你本机的 cloudflared 缓存或 CLI 令牌。需要在该执行环境单独配置并认证，不能把个人令牌提交到仓库。

### 4. Mesh 与多跳 ProxyJump 主机

CLI 复用网页保存的 `host.jump` 与 Mesh 配置，无需额外参数：

- **Mesh 主机**：Worker 通过 `env.MESH.connect()` 直连 `100.96.0.0/12`，CLI 协议不变。
- **多跳 ProxyJump 主机**：CLI 读取 `host.jump` 链并逐跳调用 `/api/hosts/{id}/jump-credentials?hop=N`（第一跳不带查询参数），在 connect 报文中携带嵌套 `jump`（最多 4 跳）。每跳与目标主机密钥按 `hop` 与 1 起始 `hopIndex` 分别确认与固化：第一跳写入 `${origin}|jump|${host}:${port}`，后续跳写入 `${origin}|jump2|${host}:${port}`、`jump3` 等。可用 `--jump-fingerprint` 显式固定第一跳指纹；后续跳使用主机配置里已保存的指纹、主机证书或 `--accept-new`，避免首连交互确认。

## 常用操作

主机参数可用完整 ID 或唯一名称；同名主机必须用 ID。以下 `HOST_ID` 均需替换。路径有空格时使用引号。

### 命令执行与结构化结果

```sh
edgessh exec HOST_ID --json -- 'uname -a; df -h'
edgessh exec HOST_ID --json --timeout 120 --max-output 2097152 -- 'tail -n 200 /var/log/app.log'
```

`--` 后是**一个完整命令参数**，按远端用户默认 Shell 解释，不在本地执行。每次 `exec` 都是新的 SSH 连接，不保留上次的 `cd`、变量或 Shell 状态。依赖同一上下文的步骤放进同一个命令，例如 `cd /opt/app && ./check.sh`。

`exec` 不申请 PTY，stdin 立即 EOF，适合 Agent 非交互调用。命令必须为单行，UTF-8 编码后最多 4096 字节，不接受 NUL、回车或换行；多行或较长的脚本先通过 `put` 上传，再执行脚本文件。不适用于需要输入密码、确认或持续从 stdin 读取内容的程序。服务器要求 keyboard-interactive / MFA 交互验证时，`exec` / SFTP 会明确失败，不会等待输入；请让用户在真实终端运行交互式 `edgessh connect HOST_ID`（`Ctrl+]` 退出）或在网页终端完成验证。

```json
{"stdout":"Linux\n","stderr":"","exitCode":0,"signal":null}
```

- CLI 进程退出码跟随远端命令（0..255）；缺失 SSH 退出码或收到远端信号时返回 255。
- CLI、认证、超时和输出上限错误返回 1；`--json` 时 stderr 为 `{"error":"..."}`。
- `--json` 需要等命令结束后输出完整结果；不用 `--json` 时 stdout/stderr 流式输出。
- SIGINT/SIGTERM 返回 130/143，并关闭本地连接。

### 远程查找（find）

CLI **0.10.0+** 支持只读递归查找远端文件（复用既有 SFTP 列表，不需要额外服务端协议）：

```sh
edgessh find HOST_ID /var/log --name '*.log' --type file --max-depth 3
edgessh find HOST_ID /opt/app --name 'config*'
```

- 只读遍历目录，不读取文件内容、不修改远端、不跟随符号链接；符号链接/特殊项匹配时仍出现在 `entries` 中（`type` 为 `symlink`/`other`），但不递归进入；`skipped` 统计未跟随项。
- `--name <glob>` 按 basename 做大小写敏感匹配，仅支持 `*`/`?` 与字面特殊字符，模式 ≤128 字节；`--type any|file|directory|symlink|other`；`--max-depth` 1..64（默认 64，1 只列起点目录直接子项）。
- 最多扫描 10,000 项/64 层；超过上限或目录列表被服务器截断（>2000 项）时停止并返回部分结果，`truncated: true`。结果 JSON：`{ path, entries: [{ path, name, type, size, mtime, permissions, permissionsRaw }], scanned, skipped, truncated, filters }`。
- 复用单条 SSH/SFTP 会话与现有重试；默认超时 21600 秒（最多 86400 秒）；只产生小型只读 SFTP/JSON 请求，计入 Worker/DO 请求配额（大目录建议用 `--max-depth`/`--type`/`--name` 缩小范围）。

### 主机库加密备份（export/import）

CLI **0.13.0+** 支持通过现有受认证 API 做本地加密的全量主机/凭据/密钥链备份与恢复：

```sh
export EDGESSH_BACKUP_PASSPHRASE='a-long-unique-passphrase'
edgessh export ./hosts-backup.json
edgessh import ./hosts-backup.json --dry-run
edgessh import ./hosts-backup.json
```

- `export <file>` 导出全部主机（含凭据）、每跳跳板机凭据和全部密钥链私钥；本地用口令 `scrypt(N=32768,r=8,p=1)` + `AES-256-GCM` 加密后写入 `format:"edgessh-backup", version:1` JSON（POSIX 0600；已存在需 `--force`）。文件 ≤32 MiB、最多 200 主机/100 密钥链；备份文件含全部敏感凭据，必须与口令分开保存。
- 口令必须 12..1024 字节且不能含 NUL，通过 `EDGESSH_BACKUP_PASSPHRASE` 环境变量或 `--passphrase-file <file>`（优先、去末尾一个换行）提供；不会发送给服务端或写入文件。不要放进命令行参数或提交到仓库。
- `import <file>` 解密并校验 envelope/KDF/密文认证/字段/密钥链引用；`--dry-run` 只校验并输出数量，不写入。实际导入先重建密钥链并把主机/跳板链的 `keychainId` 重映射到新 ID，再创建主机（不覆盖已有主机）；不是事务，中途 API/额度错误可能留下部分新密钥/主机。服务端会重新校验并加密存储；不导出 CLI 令牌/cookie，也不建立 SSH/DO 会话，只计入 API 请求配额；网页端暂无导入导出界面。

### SSH Agent 认证（--agent）

CLI **0.9.0+** 和配套服务端支持用本机 SSH agent 完成公钥认证，私钥不发送给 EdgeSSH：

```sh
edgessh exec HOST_ID --agent --json -- 'uname -a'
edgessh get HOST_ID --agent --agent-key 'SHA256:...' /var/log/app.log ./app.log
edgessh exec HOST_ID --agent --agent-socket /run/user/1000/ssh-agent.sock -- 'hostname'
```

- `--agent` 默认连接 `$SSH_AUTH_SOCK`（Windows 使用 `\\.\pipe\openssh-ssh-agent`）；可用 `--agent-socket <path>` 指定其他 agent 路径。agent 中只有 1 个受支持原始 key 时自动使用，多个时必须用 `--agent-key <SHA256指纹|comment|base64公钥>` 选定，避免误用。
- 支持 Ed25519、RSA（`rsa-sha2-256`/`rsa-sha2-512`，拒绝旧 `ssh-rsa` SHA-1 签名）和 ECDSA P-256/P-384/P-521 原始 key；agent 中的证书 key 与其他类型会被忽略。Worker 只发送待签名的 `publickey` 认证数据，CLI 会核对其中的用户名、服务、算法和公钥必须与当前连接/所选 key 一致后，才调用本机 agent 签名。
- 使用 `--agent` 时该次连接**不读取/不发送**目标主机保存的密码或私钥凭据；也不写入主机记录。`--agent` 可用于 exec/connect/文件/同步/转发等主机命令；CLI **0.12.0+** 支持 ProxyJump 目标主机使用 agent，此时跳板机链仍按各跳配置读取并使用已保存的跳板机凭据（跳板机 hop 本身不支持 agent）。网页终端不支持 agent；需要交互 MFA 时使用 `edgessh connect --agent`（非交互命令会明确失败）。Web 端仍只支持密码或保存的私钥；agent 解锁/确认由本机 SSH agent 处理。

### 文件管理

```sh
edgessh ls HOST_ID /var/log
edgessh find HOST_ID /var/log --name '*.log' --type file --max-depth 3
edgessh get HOST_ID /var/log/app.log ./app.log
edgessh cat HOST_ID /etc/nginx/nginx.conf
edgessh cat HOST_ID /etc/nginx/nginx.conf --json
edgessh mkdir HOST_ID /tmp/my-agent-task
edgessh mkdir -p HOST_ID /tmp/my-agent-task/releases/2026-12
edgessh put HOST_ID ./config.json /tmp/my-agent-task/config.json
edgessh put -r HOST_ID ./config-dir /tmp/my-agent-task/config-dir
edgessh get -r HOST_ID /tmp/my-agent-task/config-dir ./config-dir
edgessh sync HOST_ID push ./config-dir /tmp/my-agent-task/config-dir --dry-run
edgessh sync HOST_ID pull /tmp/my-agent-task/config-dir ./config-dir --force --delete
edgessh mv HOST_ID /tmp/my-agent-task/config.json /tmp/my-agent-task/config.saved.json
edgessh stat HOST_ID /tmp/my-agent-task/config.json
edgessh chmod HOST_ID 640 /tmp/my-agent-task/config.json
edgessh chown HOST_ID 1000:1000 /tmp/my-agent-task/config.json
edgessh symlink HOST_ID /tmp/my-agent-task/config.json /tmp/my-agent-task/config-link.json
edgessh readlink HOST_ID /tmp/my-agent-task/config-link.json
edgessh df HOST_ID /tmp/my-agent-task
edgessh rm HOST_ID /tmp/my-agent-task/config.saved.json
edgessh rm -r HOST_ID /tmp/my-agent-task
```

`get/put` 默认传输单个文件；加 `-r`（或 `--recursive`）后递归传输目录：`put -r <本地目录> <远端目录>` 创建远端目录树并逐文件上传，`get -r <远端目录> <本地目录>` 创建本地目录树并逐文件下载。递归操作会跳过符号链接与特殊文件并在结果的 `skipped` 中计数，不是批量同步或差异比较工具；单次最多 10,000 项、64 层，上传合计上限 2 GiB、下载合计上限 64 MiB，结果 JSON 返回 `{ path, files, directories, skipped, size }`。递归操作复用同一条 SSH/SFTP 会话并逐文件续传重试；中途失败不回滚，已完成项会保留，需要人工检查。文件操作结果为 JSON。`cat <host> <path>`（CLI **0.15.0+**）只读输出远端 UTF-8 文本文件，复用在线编辑器的 `sftp_read_text` 消息：单文件上限 **2 MiB**，前 8 KiB 含 NUL 字节的二进制文件、非法 UTF-8 文本与超限文件都会明确报错并提示改用 `get`；默认原样写出文件字节到 stdout（不追加换行），`--json` 输出 `{ path, content, size, mtime }`（不包含底层字节缓存）；不创建本地临时文件、不打开 Shell/PTY，路径同样受 4096 字节与 NUL 校验；二进制或更大的文件请用 `get` 下载（上限 64 MiB）。`mkdir` 默认只创建最后一级目录，目标已存在时报错；加 `-p`（或 `--parents`，CLI **0.14.0+**）递归创建缺失父目录，已存在目录可继续，任一级组件是普通文件或符号链接时明确报错，路径含 `..` 段直接拒绝；该选项复用服务端既有的 `sftp_mkdirp` 控制消息，只能用于 `mkdir`。`rmdir` 只删除空目录，`rm -r`（或 `--recursive`）递归删除目录及其内容；递归删除会先完整遍历再开始删除，单次最多 10,000 项、64 层且不跟随符号链接，超限时不删除任何内容。`mv` 不覆盖已存在的目标。

上传与下载**默认拒绝覆盖**。确认目标内容已备份后，显式传 `--force` 才覆盖：

```sh
edgessh put HOST_ID ./config.json /tmp/my-agent-task/config.json --force
edgessh get HOST_ID /tmp/my-agent-task/config.json ./config.json --force
```

覆盖上传使用隐藏临时文件（`.cf-webssh-upload-*`）和 OpenSSH `posix-rename@openssh.com` v1 原子落位；服务器不支持时拒绝覆盖并保留原文件，不先删除目标。非覆盖上传同样先写隐藏临时文件，落位前确认目标仍不存在，再以 SFTP v3 RENAME 落位。下载完成并核对长度后才落到目标文件，失败清理本地 `.part` 文件。递归上传默认拒绝覆盖已存在的远端文件，递归下载默认拒绝已存在的本地目标目录；两者都只显式 `--force` 才覆盖，`--force` 对递归操作同样生效。连接中断时同一 `get/put` 命令会自动重连续传，具体偏移与重试上限见下节。

### 目录增量同步（sync）

CLI **0.8.0+** 和配套服务端支持在递归传输基础上做单向镜像同步（需要服务端 `sftp_settime` 控制消息）：

```sh
edgessh sync HOST_ID push ./site /var/www/site --dry-run
edgessh sync HOST_ID push ./site /var/www/site --force
edgessh sync HOST_ID pull /var/www/site ./site --delete
```

- `push <localDir> <remoteDir>` 本地→远端，`pull <remoteDir> <localDir>` 远端→本地；先完整扫描两侧，按文件大小 + **秒级 mtime** 判断：未变化跳过，缺失新增，变化文件默认中止并报告 `conflicts`，显式 `--force` 才覆盖；`--delete` 才删除目标侧多余文件/目录；`--dry-run` 只输出计划、不写不删。
- 文件/目录类型不一致或涉及符号链接/特殊项的冲突始终中止；实际运行有任意冲突时不写入或删除任何内容。请求体依次完成上传/下载后用 `sftp_settime` 或本地 `utimes` 同步 mtime，下次即可跳过；秒级精度内同大小同秒修改可能漏检，重要发布建议 `--force` 或额外校验。push 覆盖变化文件同样要求服务器支持 `posix-rename@openssh.com`（OpenSSH），否则安全拒绝。
- 递归跳过符号链接与特殊文件，单次最多 10,000 项、64 层；push 本地源目录总计 ≤2 GiB，pull 远端源目录总计 ≤64 MiB；结果 JSON 含 `direction, dryRun, path, source, destination, files, directories, skipped, added, updated, unchanged, deleted, size, conflictCount, conflicts`。复用单条 SSH/SFTP 会话，当前文件中断时续传/重试（`--retries 0..10`），默认超时 21600 秒（最多 86400 秒）；不是事务，失败或 `--delete` 不回滚已完成项；网页端不提供增量同步界面。

### SFTP 元数据与符号链接

CLI **0.6.0+** 和配套服务端支持在现有 SFTP 会话上进行只读元数据查询与受控修改：

```sh
edgessh stat HOST_ID /tmp/file             # 默认 lstat；符号链接附带 target
edgessh stat HOST_ID /tmp/file --follow    # 跟随符号链接读取目标属性
edgessh chmod HOST_ID 644 /tmp/file        # 3-4 位八进制（000–7777）
edgessh chmod HOST_ID 750 /tmp/tree --recursive  # 服务端递归应用到目录树
edgessh chown HOST_ID 1000:1000 /tmp/file  # 数值 uid 或 uid:gid
edgessh chown HOST_ID 1000:1000 /tmp/tree --recursive
edgessh symlink HOST_ID /tmp/file /tmp/link
edgessh readlink HOST_ID /tmp/link
edgessh df HOST_ID /tmp                    # 依赖 OpenSSH statvfs 扩展
```

- `chmod --recursive` / `chown --recursive`（CLI **0.11.0+**）由服务端在单条 SFTP 请求内遍历目标目录：不跟随符号链接，符号链接/特殊项跳过并计入 `skipped`；符号链接根直接拒绝；最多 10,000 项/64 层，超限不修改；按文件→子目录由深到浅→根目录顺序应用，结果 JSON 增加 `recursive:true, files, directories, skipped`（`directories` 含根目录）。chown 递归省略一侧时逐项 lstat 补全另一侧；不是事务，执行阶段错误可能留下部分修改项；目录模式需保留执行位（如 750/755/700），网页仍只支持单路径权限修改。
- `stat` 默认使用 `lstat`，不跟随符号链接；`--follow` 才会读取目标属性。`chmod` 只接受 0..7777 的八进制权限位；`chown` 只接受数值 uid/gid（0..4294967295），不解析用户名，也不执行远端命令。省略 uid 或 gid 时会从远端当前属性补全另一侧后一起发送。
- `symlink` 只创建链接本身、不跟随、不自动创建父目录；目标与链接路径限制 4096 字节并拒绝 NUL；兼容 OpenSSH 反向的 SYMLINK 参数顺序。`readlink` 返回目标字符串。
- `df` 仅在 SFTP VERSION 公告 OpenSSH `statvfs@openssh.com` v2 扩展时发送 EXTENDED 请求，服务器未公告时明确失败；uint64 超出 JS 安全整数范围时以字符串返回。
- 这些操作只产生小型 SFTP/JSON 控制消息，复用单次 SSH/SFTP 会话，不建立额外出站连接或 Durable Object，默认超时 600 秒；实际权限与链接创建仍由远端 SSH 账号和文件系统决定。网页文件管理器只提供 `chmod` 权限对话框；递归上传/下载/删除继续跳过符号链接。

### 通用 TCP 转发与 SOCKS5

CLI **0.5.0+** 和配套更新的服务端支持把本机 TCP 连接通过所选主机的 SSH `direct-tcpip` 转发到该服务器网络可达的目标（例如数据库隧道或本地 SOCKS5 代理）；CLI **0.7.0+** 和配套服务端还支持 `-R` 反向端口转发：

```sh
edgessh forward HOST_ID -L 5432:db.internal:5432
edgessh forward HOST_ID -L 15432:10.0.0.5:5432 -L 16379:10.0.0.6:6379 --socks5 1080
edgessh forward HOST_ID --socks5 1080 --timeout 86400
edgessh forward HOST_ID -R 8080:127.0.0.1:3000
edgessh forward HOST_ID -R 127.0.0.1:0:127.0.0.1:3000 --json
```

- `-L <localPort>:<targetHost>:<targetPort>`（或 `--local`）可重复指定；目标主机支持域名、IPv4 和带方括号的 IPv6 字面量（如 `[::1]`），端口为 1..65535。
- `--socks5 <port>` 启动本地 SOCKS5 代理，仅支持无认证的 CONNECT（不支持 BIND 或 UDP ASSOCIATE），地址类型支持 IPv4、域名与 IPv6。
- `-R [bindAddress:]remotePort:localHost:localPort`（或 `--remote`）可重复指定：通过 SSH `tcpip-forward` 请求让远端 SSH 服务器监听 `bindAddress`（默认 `127.0.0.1`，IPv6 加方括号）上的 `remotePort`（可为 `0` 由服务器分配并返回实际端口）；服务器收到连接后通过 `forwarded-tcpip` 通道送回 Worker，Worker 只桥接到 CLI 为该注册预先配置的固定本地目标 `localHost:localPort`，不会把 CLI 当任意代理。远端是否允许非回环绑定或访问受 `AllowTcpForwarding` / `PermitListen` / `GatewayPorts` 等限制；非回环绑定可能把本机服务暴露给远端网络，只在可信服务器上使用。
- `-L` 与 SOCKS5 本地监听**只绑定 `127.0.0.1`**，`-R` 不会在 CLI 本地新增监听；`forward` 在前台运行，Ctrl+C / SIGTERM 或 `--timeout`（默认 21600 秒，最多 86400 秒）停止。`--json` 启动后会在 stdout 输出一行 `{"local":[{"address","port","targetHost","targetPort"}],"socks5":{"address","port"}|null,"remote":[{"address","port","localHost","localPort"}]}` 并保持运行。
- 每个 SSH 会话最多 **24** 个并发隧道通道和 **24** 个反向端口注册，每个方向有 1 MiB 窗口与 ACK 流控（反向通道服务端另用 256 KiB SSH 接收窗口背压）；Worker 仍只建立到 SSH 服务器的**单个出站 TCP 连接**，`direct-tcpip` / `forwarded-tcpip` 目标连接由远端 SSH 服务器发起并受其转发策略约束（Worker 不对隧道目标做公网/私网 SSRF 校验）。转发及 `-R` 监听期间整个 Durable Object 会话持续活跃，会计入 Workers Free 的 duration 配额；断线、超时或 Ctrl+C 会关闭本地监听与已建立连接，远端监听随 SSH 连接关闭由服务器回收，不会在后台重连或保留 daemon。

### 大文件上传

CLI **0.2.0+** 和更新后的网页都支持单文件 **2 GiB** 上传；服务端也需更新到配套版本。旧 CLI 0.1.0 仍限制 64 MiB，新 CLI 的长传输期限不兼容旧服务端。传输中断自动重试与续传需要 CLI **0.3.0+** 和配套服务端；递归目录传输（`get/put -r`）需要 CLI **0.4.0+** 和配套服务端（新增 `sftp_mkdirp` 控制消息，`mkdir -p` 也从 CLI 0.14.0 起复用该消息）；旧 CLI 仍可单次单文件传输。先更新服务端，再升级 CLI：

```sh
npm install --global @aozorae/edgessh
edgessh put HOST_ID ./backup.tar /tmp/backup.tar
edgessh put HOST_ID ./backup.tar /tmp/backup.tar --timeout 86400
```

网页端在文件管理中选择目标目录后上传即可，无需把文件整体载入内存。两端都按 64 KiB 分块，最多 8 块（512 KiB）在途；进度以远端确认写入的字节为准，全部确认后才提交。

`get/put` 默认时限为 **6 小时**，可用 `--timeout` 调到最多 **24 小时**，包含认证、建连、自动重试和续传时间；递归 `get/put -r` 的时限覆盖整条命令内所有文件。`get/put` 遇到连接中断（WebSocket/SFTP 断开、SSH 会话重建）时自动重新建立会话并续传：上传按远端半文件已落盘大小继续，下载按本地已接收字节偏移继续并校验远端文件大小与 mtime；默认最多重试 **3** 次（`--retries 0..10`，退避 0.5/1/2/4 秒），递归传输按当前文件的尝试次数计数。认证失败、服务端明确拒绝（权限、目标已存在、大小/mtime 冲突、超过限制）不会重试。网页刷新、CLI 进程退出或本地进度丢失后需要重新发起；取消或强制退出要先检查远端状态，可能残留 `.cf-webssh-upload-*` 临时文件。下载上限仍为 **64 MiB**，与上传上限不同；目录递归下载单次总大小也限制为 **64 MiB**，更大的目录请使用服务器已有工具或分批传输。

2 GiB 是应用的单文件限制，不绕过远端磁盘、权限及 SSH 策略；传输期间如果服务器发起会话内 rekey，连接会自动完成重新密钥交换并继续传输。

## 多步骤任务示例

以下是给 Agent 的任务约定示例，不会自动执行，也不代表 CLI 自带发布事务或回滚引擎：

```text
在已授权主机的 /tmp 下创建本次唯一测试目录，不改现有服务。
1. 先只读检查可用工具、空间与权限。
2. 上传脚本、配置和样例文件，逐个校验 SHA-256。
3. 用 exec 在该目录运行检查脚本，验证 stdout、stderr 和退出码。
4. 备份配置，上传新配置，再验证；若校验失败，显式恢复备份并复验。
5. 将本次产物归档，通过 get 下载，在本地验证归档内容与哈希。
6. 删除本次独立目录与临时文件，确认路径已不存在，汇报结果。
中途出现超时或网络错误时先检查远端实际状态，不自动重放写操作；只有 `get/put` 的文件传输层会在同一命令内自动续传。
```

建议使用 `set -eu`、`&&` 和明确的工作目录组织 POSIX Shell 任务。不要把不可信内容直接拼入命令；复杂数据先上传文件，再由远端脚本按结构化格式读取。PowerShell 与 POSIX Shell 的本地变量/引号规则不同，复杂脚本优先用文件传输。

## 指纹、凭据与本地状态

CLI 按“显式 `--fingerprint` → 本地已保存指纹 → 网页保存指纹”选择预期值。首次未知指纹会报错并给出实际值，应通过可信渠道核对后再执行：

```sh
edgessh exec HOST_ID --fingerprint 'SHA256:替换为已核实的指纹' --json -- 'uname -a'
```

`--accept-new` 仅用于用户明确选择首次信任，不接受已知指纹变化，Agent 不应自行开启。主机指纹变化需重新核实，不能以“让命令成功”为由跳过验证。

支持网页保存的密码、OpenSSH / PEM / PKCS#8 私钥、可选 OpenSSH 用户证书与密钥链引用；主机或跳板机保存的主机 CA 公钥也会自动用于验证 OpenSSH 主机证书（通过 CA 验证的首次连接无需 `--accept-new`，且不会自动写入本地固定指纹）。主机凭据仍经 Worker 解密并用于 SSH 认证，不落 CLI 配置；这不是端到端加密，安全边界见[架构与安全边界](../reference/security)。

配置默认在 `$XDG_CONFIG_HOME/edgessh/config.json`，未设置时为 `~/.config/edgessh/config.json`，仅保存站点和主机指纹（按站点 origin、目标主机及每一跳跳板机分别固化）；可用 `EDGESSH_CONFIG` 指定独立配置。GitHub CLI JWT 与 Access JWT 都不保存在该配置中：前者按 origin 存于独立的令牌文件，后者由 cloudflared 缓存。

`edgessh logout` 仅清理 CLI 的站点和指纹配置，**不删除 cloudflared 共享缓存，也不撤销已签发令牌**。需要立即撤销时，使用 Cloudflare Access 会话撤销，或网页的退出功能（会提升 `authRevision`，同时撤销网页与 CLI 会话）。

## 限制与资源

| 项目 | 行为 |
| --- | --- |
| 认证 | GitHub OAuth（回环浏览器登录 / `--token` / `EDGESSH_TOKEN`）或 Cloudflare Access；`--agent` / `--agent-socket` / `--agent-key` 使用本机 SSH agent 公钥认证（ProxyJump 目标主机可用、跳板机 hop 仍用已保存凭据；网页端不支持） |
| 时限 | exec 默认 60 秒，交互/其他默认 600 秒，最多 600 秒；get/put/sync/find/forward 默认 21600 秒（get/put/sync 含重试与续传），最多 86400 秒；元数据操作默认 600 秒 |
| 命令长度 | 单行且 UTF-8 最多 4096 字节；较长或多行脚本先上传再执行 |
| 命令输出 | 默认 1 MiB；`--max-output` 最多 16 MiB，超限报错而非成功截断 |
| 文件大小 | 上传单文件或目录合计最多 2 GiB，下载单文件或目录合计最多 64 MiB；`cat` 只读 UTF-8 文本，上限 2 MiB；64 KiB 分块，上传最多 512 KiB 在途；支持单文件断点续传、自动重试（`--retries`）与递归 `get/put -r`（单次最多 10,000 项/64 层，跳过符号链接与特殊文件），无批量同步 |
| 连接 | 每个操作建立独立 SSH，SFTP 复用该连接；递归 `get/put -r`、`sync push/pull` 与只读 `find` 复用同一 SSH/SFTP 会话；`forward` 在前台保持单个 SSH 会话并复用其 `direct-tcpip` / `forwarded-tcpip` 通道（最多 24 个并发通道与 24 个反向端口注册），成功/失败后释放 |
| 端口转发 | `forward -L` / `--socks5` 仅绑定 `127.0.0.1`；`-R` 由 SSH 服务器在远端监听并桥接到固定本地目标（默认绑定 `127.0.0.1`，受服务器策略限制）；转发及 `-R` 监听期间持续占用 DO duration，不自动重连、无后台 daemon、无单独解绑命令 |
| 后台任务 | 断开 SSH 不保证终止 `nohup`、systemd 等脱离会话的进程 |
| 使用成本 | CLI 不调用模型 API；SSH 握手、加密、流量及 DO 仍消耗 Cloudflare 资源 |

## 常见问题

### 提示 cloudflared 不存在

仅在 `AUTH_PROVIDER=cloudflare` 时需要：安装[官方客户端](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)，确认它在 Agent 进程的 PATH 中。新装后可能需要重新打开终端或 Agent。GitHub OAuth 站点无需 cloudflared。

### 网页能登录，但 CLI 认证失败

确认使用同一正式 origin，并手动执行 `edgessh login --url ...`。GitHub OAuth 模式由 `/api/health` 自动识别；若在非交互环境，可先由已登录浏览器访问 `/api/cli-token` 获取 CLI JWT，再通过 `--token` 或 `EDGESSH_TOKEN` 传入。Cloudflare Access 模式需确认 Access 应用覆盖整个域名及 `/api/*` 和 WebSocket；不要为修复 CLI 而放开 Bypass。

### 使用代理时 HTTP 成功、WebSocket 失败

使用 Node.js 24.5+，显式启用 Node 环境代理支持，HTTP 和 WebSocket 会共同使用全局 Agent。代理必须可信，按需配置 `NO_PROXY`。

::: code-group
```sh [POSIX Shell]
export HTTPS_PROXY=http://127.0.0.1:7897
export HTTP_PROXY=http://127.0.0.1:7897
export NODE_USE_ENV_PROXY=1
edgessh status
```

```powershell [PowerShell]
$env:HTTPS_PROXY = 'http://127.0.0.1:7897'
$env:HTTP_PROXY = 'http://127.0.0.1:7897'
$env:NODE_USE_ENV_PROXY = '1'
edgessh status
```
:::

### 超时或输出超限

用 `tail/head` 缩小输出，或在限制内提高 `--timeout/--max-output`。操作失败后核对文件、进程和命令的实际状态；连接被关闭不代表远端副作用已回滚。

## 开发者生产验收

最新应用源码提供显式运行的复杂场景测试，不在普通单测中连接真实主机：

```sh
npm run test:cli:production -- --origin https://ssh.example.com --host HOST_ID
```

需先完成该执行环境的 Access 登录与指纹核实。目标应有 `python3`、`tar`、`sha256sum` 及可写 `/tmp`；本地需 `tar`。可重复指定 `--host` 测试多台主机，用 `--cli /path/to/bin.mjs` 指向已安装 npm 包的入口。

测试会在每台主机创建唯一 `/tmp/edgessh-agent-scenario-UUID` 目录，验证多文件发布、二进制往返、特殊路径、配置更新与回滚、并发命令、归档还原及失败处理，最后清理并确认目录不存在。它不会修改现有服务或主机记录，但会消耗 SSH/Cloudflare 资源。只在已获授权的主机执行；如输出 `CLEANUP REQUIRED`，按提示的精确路径核查，不能将测试视为已完成清理。
