# EdgeSSH CLI

让 Codex 等本地 Agent 复用 EdgeSSH 的主机、凭据和 SSH/SFTP 通道，支持直连公网、Cloudflare Mesh 以及「公网跳板机 → 内网主机」多跳 ProxyJump（最多 4 跳），并可在本机 127.0.0.1 上提供 TCP 转发与 SOCKS5 代理。需要 Node.js 22.12+；仅 Cloudflare Access 登录模式另需官方 [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)。

## 安装与登录

服务端须先更新到支持大文件上传、传输续传、目录递归传输/增量同步、SFTP 元数据与递归权限修改、通用 TCP 隧道/反向转发（`tunnel` 模式）与 CLI SSH Agent 认证的版本，再安装 CLI 0.13.0 或更新版本。旧 CLI 0.1.0 仍限制 64 MiB；CLI 0.2.0 支持 2 GiB 但只有单次传输，CLI 0.3.0 支持中断重试与续传，CLI 0.4.0 支持目录递归 `get/put -r`，CLI 0.5.0 新增 `forward -L / --socks5`，CLI 0.6.0 新增 `stat/chmod/chown/symlink/readlink/df`，CLI 0.7.0 新增 `forward -R` 反向端口转发，CLI 0.8.0 新增目录增量 `sync push/pull`，CLI 0.9.0 新增 `--agent` 本机 SSH agent 公钥认证，CLI 0.10.0 新增只读远程查找 `find`，CLI 0.11.0 新增递归 `chmod -r` / `chown -r`，CLI 0.12.0 支持 ProxyJump 目标使用 `--agent`，CLI 0.13.0 新增本地加密的 `export` / `import` 主机库备份恢复，CLI 0.14.0 新增递归建目录 `mkdir -p`，CLI 0.15.0 新增只读文本查看 `cat`：

```sh
npm install --global @aozorae/edgessh
edgessh login --url https://ssh.example.com
edgessh hosts
```

不全局安装时，用 `npx --yes @aozorae/edgessh <命令>` 替代 `edgessh <命令>`。源码开发仍可在仓库根目录执行 `npm --prefix cli ci` 后用 `node cli/bin.mjs`，或执行 `npm install --global ./cli` 从本地安装。

`login` 调用 `cloudflared access login`，自动打开系统浏览器。用户完成原来的 Access 登录后，cloudflared 安全接收并缓存应用令牌。后续命令通过 `cloudflared access token` 获取缓存令牌，同时携带同源 `Origin`、Access header/cookie 访问现有接口。令牌不会输出到 CLI 的标准输出，也不会复制到 CLI 配置。

这是 Access 的官方用户登录流程：[Cloudflare 文档](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/)。不需要 Service Token、额外回调服务或 Access Bypass。Access 应用应覆盖 EdgeSSH 整个域名，保护 `/api/*` 和 WebSocket。

GitHub OAuth 模式（`AUTH_PROVIDER=github`）由 CLI 自动识别 `/api/health` 的 `authProvider`：`edgessh login` 在本机回环端口启动一次性回调，打印并在支持的系统上打开 `${origin}/cli-auth?redirect=...&state=...`；管理员在已登录的浏览器完成授权后，回环回调收到 CLI 专属 JWT（独立签名用途，30 天有效，退出登录即随工作区 `authRevision` 一并撤销）。令牌保存在 CLI 配置（0600），不会打印到标准输出。非交互环境可在浏览器打开 `${origin}/api/cli-token` 获取令牌后执行 `edgessh login --url <site> --token <JWT>`，或直接设置 `EDGESSH_TOKEN`。`/cli-auth` 只接受 `127.0.0.1` / `localhost` 的 `/callback` 重定向与随机 `state`，不开放任意跳转。

令牌到期时命令直接报错，用户重新执行 `edgessh login`。Agent 调用普通命令不会自动弹浏览器、重试登录或重复执行远端命令；`get/put/sync` 的网络中断续传只在同一条文件传输命令内进行。

需要 HTTP(S) 环境代理时，使用 Node.js 24.5+，设置 `HTTPS_PROXY`（以及按需设置 `HTTP_PROXY`、`NO_PROXY`），再启用 `NODE_USE_ENV_PROXY=1`。也可从源码运行 `node --use-env-proxy cli/bin.mjs <命令>`；HTTP 和 WebSocket 均沿用 Node 全局代理，不会自行改变系统网络配置。只使用可信代理。

## 常用命令

主机参数可以是完整 ID 或唯一的主机名；重名时必须使用 ID。

```sh
edgessh hosts
edgessh export ./hosts-backup.json
EDGESSH_BACKUP_PASSPHRASE='…' edgessh import ./hosts-backup.json --dry-run
edgessh status
edgessh exec "日本服务器" --json -- 'uname -a; df -h'
edgessh exec "日本服务器" --agent -- 'uname -a'
edgessh exec "日本服务器" -- 'systemctl status nginx'
edgessh connect "日本服务器"
edgessh ls "日本服务器" /var/log
edgessh find "日本服务器" /var/log --name '*.log' --type file --max-depth 3
edgessh get "日本服务器" /var/log/nginx/error.log ./error.log
edgessh cat "日本服务器" /etc/nginx/nginx.conf
edgessh put "日本服务器" ./config.json /opt/app/config.json --force
edgessh put -r "日本服务器" ./config-dir /opt/app/config-dir
edgessh get -r "日本服务器" /opt/app/config-dir ./config-dir
edgessh sync "日本服务器" push ./config-dir /opt/app/config-dir --dry-run
edgessh sync "日本服务器" push ./config-dir /opt/app/config-dir --force
edgessh sync "日本服务器" pull /opt/app/config-dir ./config-dir --delete
edgessh forward "日本服务器" -L 5432:10.0.0.5:5432
edgessh forward "日本服务器" -L 15432:10.0.0.5:5432 --socks5 1080
edgessh forward "日本服务器" -R 8080:127.0.0.1:3000
edgessh forward "日本服务器" -R 127.0.0.1:0:127.0.0.1:3000 --json
edgessh mkdir "日本服务器" /opt/app/new-directory
edgessh mkdir -p "日本服务器" /opt/app/releases/2026-12
edgessh mv "日本服务器" /tmp/old.txt /tmp/new.txt
edgessh stat "日本服务器" /opt/app/config.json
edgessh chmod "日本服务器" 640 /opt/app/config.json
edgessh chmod "日本服务器" 750 /opt/app/config-dir --recursive
edgessh chown "日本服务器" 1000:1000 /opt/app/config.json
edgessh chown "日本服务器" 1000:1000 /opt/app/config-dir --recursive
edgessh symlink "日本服务器" /opt/app/config.json /opt/app/config-link.json
edgessh readlink "日本服务器" /opt/app/config-link.json
edgessh df "日本服务器" /opt/app
edgessh rm "日本服务器" /tmp/new.txt
edgessh rm -r "日本服务器" /opt/app/old-directory
edgessh rmdir "日本服务器" /opt/app/new-directory
```

`exec` 的命令是一个完整参数；在 Shell 中用引号包裹，用 `--` 隔开 CLI 选项。按 SSH 服务器默认 Shell 解释，不在本地执行。`exec` 不申请 PTY，stdin 立即 EOF，适合一次性 Agent 调用；需要多条依赖当前目录或变量的命令时放在同一次调用内。`connect` 提供前台交互终端，`Ctrl+]` 退出，`Ctrl+C` 发送给远端。它只在交互式终端中可用。服务器要求 keyboard-interactive / MFA 交互验证时，`connect` 会在终端中逐轮提示输入（不回显的字段不会写入终端输出）；`exec` / SFTP / `forward` 等非交互操作会明确失败并提示改用 `connect` 或网页终端。

## 加密备份与恢复（export/import）

```sh
export EDGESSH_BACKUP_PASSPHRASE='a-long-unique-passphrase'
edgessh export ./hosts-backup.json
edgessh import ./hosts-backup.json --dry-run
edgessh import ./hosts-backup.json
```

- `export <file>` 通过现有 API 读取当前工作区的全部主机（含凭据）、每跳跳板机凭据与全部密钥链私钥，在本地用口令派生密钥后加密写入备份文件；文件已存在时必须 `--force` 才覆盖。输入/输出文件上限 32 MiB、最多 200 台主机/100 个密钥链条目。备份文件 JSON envelope 含 `format:"edgessh-backup"`, `version:1`，KDF 固定 `scrypt(N=32768,r=8,p=1,salt)`，使用 `AES-256-GCM`（随机 12 字节 IV、AAD `edgessh-backup:v1`）认证加密，主文件在 POSIX 上以 0600 权限原子落位。
- 口令必须 12..1024 字节（不含 NUL），通过环境变量 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file <file>` 提供（文件只去掉末尾一个换行，优先于环境变量）；**不会发送到服务端或写入备份文件**。备份包含所有明文凭据/私钥（仅本地加密），请与口令分开保存、限制文件访问；弱口令可被离线暴力破解。
- `import <file>` 验证格式/KDF/密文认证、主机/跳板字段与 keychain 引用后，先通过现有 `/api/keychain` 重新创建密钥链（记录旧 ID → 新 ID），再通过 `/api/hosts` 创建主机并重映射 `keychainId`（包括嵌套跳板机链）。`--dry-run` 只做解密/结构/引用校验并输出数量，不写入任何主机或密钥。导入不覆盖已有主机，不修改已有主机；不是事务，中途 API/额度错误可能留下已创建的部分密钥或主机，需要人工核对。恢复时服务端仍会用 D1 的 `ENCRYPTION_KEY` 重新加密保存。
- `export`/`import` 不建立 SSH 会话、不消耗 Durable Object，只产生主机/凭据/密钥链 API 请求；输出始终是 JSON 汇总 `{ file, hosts, keychain }`（export 另含 `createdAt`，import 另含 `dryRun`）。`--agent`、SFTP/转发等选项不适用于备份命令；网页端暂无导入导出界面。

## 加密备份的安全边界

备份文件**不是**端到端 SSH 会话记录，而是管理员凭据的全量副本：一旦文件与口令同时泄露，攻击者可获得全部主机与密钥链私钥。只在受控目录生成/存放备份，使用强随机口令并单独保管，传输后及时清理临时副本；不要提交到代码仓库或粘贴进对话。导入前建议先 `--dry-run` 并在测试工作区验证。CLI 只通过现有受认证 API 读写，不把口令发送到 Worker，也不绕过服务端主机/密钥校验与 200 主机/100 密钥/密钥链使用限制。

## 远程文件查找（find）

```sh
edgessh find HOST_ID /var/log --name '*.log' --type file --max-depth 3
edgessh find HOST_ID /opt/app --name 'config*' --type any
```

- 只读递归遍历远端目录（默认从 `.` 开始），复用 SFTP `sftp_list`；不读取文件内容、不跟随符号链接。结果固定为 JSON：`{ path, entries: [{ path, name, type, size, mtime, permissions, permissionsRaw }], scanned, skipped, truncated, filters: { name, type, maxDepth } }`。
- `--name <glob>` 按**文件名（不含路径）大小写敏感**匹配，仅支持 `*` 与 `?` 通配及字面特殊字符；模式最长 128 字节。`--type any|file|directory|symlink|other` 过滤类型（默认 `any`）。`--max-depth 1..64` 限制遍历深度（默认 64；`1` 只列起点目录的直接子项）。
- 最多扫描 10,000 项；超过上限或某层目录列表被服务器截断（>2000 项）时停止并返回已扫描部分，`truncated: true`。符号链接/特殊项在匹配时仍出现在 `entries` 中，但不会递归进入；`skipped` 统计未跟随的此类项。
- 复用单条 SSH/SFTP 会话并在读取目录时按现有重试策略重试（`--retries 0..10`）；默认超时 21600 秒，最多 86400 秒。查找仅产生小型列表/JSON 消息，不改变远端任何内容，也不建立额外 SSH/DO 会话。

## SSH Agent 认证（--agent）

```sh
edgessh exec HOST_ID --agent --json -- 'uname -a'
edgessh get HOST_ID --agent --agent-key 'SHA256:...' /var/log/app.log ./app.log
edgessh connect HOST_ID --agent --agent-socket /run/user/1000/ssh-agent.sock
```

- `--agent` 使用本机 SSH agent 完成 `publickey` 认证，私钥始终留在本机；默认读取 `$SSH_AUTH_SOCK`，Windows 回退到 `\\.\pipe\openssh-ssh-agent`，可用 `--agent-socket <path>` 指定。agent 只有一个受支持原始 key 时自动选择；多个时必须用 `--agent-key <SHA256指纹|comment|base64公钥>` 指定，否则报错并列出指纹（避免误用）。
- 支持 Ed25519、RSA（请求 `rsa-sha2-256`/`rsa-sha2-512`，拒绝旧 `ssh-rsa` SHA-1 签名）和 ECDSA P-256/P-384/P-521 原始 key；agent 中的证书 key 与其他类型被忽略。Worker 只收到公钥 blob 和签名结果；CLI 会校验待签数据必须是当前用户名、所选公钥、`ssh-connection` 与所选算法构成的 `publickey` 认证请求才调用 agent，避免成为任意签名 oracle。
- `--agent` 跳过读取目标主机保存的密码/私钥凭据（目标 `/api/hosts/:id/credentials` 不下发也不发送），不修改主机记录；可用于 `exec`、`connect`、文件/同步/转发等命令。ProxyJump 主机链仍按各跳配置读取并使用已保存的 jump 凭据，只有目标主机使用 `--agent`；跳板机 hop 本身暂不支持 agent，网页端不支持 agent。需要 MFA/keyboard-interactive 时用交互式 `connect --agent`；非交互命令会明确失败。
- Agent 往返仅发生在认证阶段，每次签名请求 60 秒超时、签名数据/响应大小受限；认证完成后 Worker 清除公钥引用。Agent 自身解锁/确认由本机 SSH agent 管理。

## 目录增量同步（sync）

```sh
edgessh sync HOST_ID push ./site /var/www/site --dry-run
edgessh sync HOST_ID push ./site /var/www/site --force --delete
edgessh sync HOST_ID pull /var/www/site ./site --force
```

- `sync push <localDir> <remoteDir>` 将本地目录镜像到远端，`sync pull <remoteDir> <localDir>` 反向镜像；目录递归，跳过符号链接与特殊文件，单次最多 10,000 项、64 层。push 的本地目录总量上限 2 GiB，pull 的远端目录总量上限 64 MiB（与 `get/put -r` 一致）。
- 先完整扫描两侧再执行，按**文件大小 + 秒级 mtime**判断未变化并跳过；新文件直接新增；目标文件不同默认中止并报告 conflict，显式 `--force` 才覆盖变化文件；`--delete` 删除目标侧多余文件/目录（破坏性，需完整确认）。类型不一致（文件 vs 目录）或特殊/符号链接冲突始终中止，需手动处理；只有 `--dry-run` 会输出计划 `conflicts` 而不中止，实际运行存在任何冲突时不会写入或删除任何内容。
- 上传完成后通过 `sftp_settime` 将远端 mtime 设置为本地源文件时间；下载完成后用相同时间设置本地 mtime，以便下次同步跳过未变化文件；秒级精度内同大小同秒的修改可能被误判为未变化，重要发布前请用 `--force` 或校验哈希。push 覆盖变化文件同样需要服务器支持 `posix-rename@openssh.com`（OpenSSH），否则安全拒绝；同步操作复用单条 SSH/SFTP 会话并在中断时按当前文件续传/重试（`--retries 0..10`），默认超时 21600 秒，最多 86400 秒。
- JSON 汇总字段：`direction, dryRun, path, source, destination, files, directories, skipped, added, updated, unchanged, deleted, size, conflictCount, conflicts`（`files`/`directories` 为源树文件/目录总数，`size` 为实际/计划的传输字节数，`deleted` 为删除文件+目录数，`conflicts` 最多列 100 项）。同步不是事务，中途失败或 `--delete` 不会回滚已完成的项，需要人工核对；`--force` 只控制覆盖变化文件，`--delete` 只控制目标侧多余项，二者独立。

## SFTP 元数据与链接

```sh
edgessh stat HOST_ID /tmp/file            # 默认 lstat，不跟随符号链接；符号链接会返回 target
edgessh stat HOST_ID /tmp/file --follow   # 读取符号链接指向目标本身的属性
edgessh chmod HOST_ID 644 /tmp/file       # 1-4 位八进制权限（0..7777）
edgessh chmod HOST_ID 750 /tmp/tree -r     # 递归应用到目录树（单条服务端请求）
edgessh chown HOST_ID 1000:1000 /tmp/file # 数值 uid 或 uid:gid；省略一侧时服务端补全另一侧
edgessh chown HOST_ID 1000:1000 /tmp/tree -r
edgessh symlink HOST_ID /tmp/file /tmp/link
edgessh readlink HOST_ID /tmp/link
edgessh df HOST_ID /tmp                   # OpenSSH statvfs 扩展；未公告时明确失败
```

- `--recursive/-r` 用于 `chmod`/`chown` 时，服务端先完整遍历目标目录（不跟随符号链接），再按“文件 → 子目录由深到浅 → 目标根目录”的顺序应用 SETSTAT；单次最多 10,000 项、64 层，超限或遇到符号链接根路径会拒绝且不修改任何内容（仍不是事务，应用阶段中途错误可能已修改部分项）。结果 JSON 额外带 `recursive:true`, `files`, `directories`, `skipped`（符号链接/特殊项不跟随并计入 `skipped`）。目录权限请确保保留执行位（例如 `750`/`755`/`700`），否则后续遍历可能被远端系统拒绝；网页文件管理器目前只支持单路径 `chmod`。
- 元数据操作通过已经在用的 SFTP 会话发送小型控制消息，不建立额外 SSH/DO 会话；结果仍为 JSON。
- `stat` 默认返回链接本身信息（`fileType: "symlink"` 时附带 `target`），`--follow` 使用 `stat` 跟随；`chmod` 使用 SFTP `SETSTAT`，仅接受 0..07777 的权限位；`chown` 只接受数值数字 ID（0..4294967295），不解析用户名，也不执行远端 `chown` 命令。
- `symlink` 只创建符号链接本身，不跟随、不自动创建父目录；目标与链接路径都限制 4096 字节并拒绝 NUL；OpenSSH 与非 OpenSSH 服务器的 SFTP SYMLINK 参数顺序差异已自动处理。现有递归上传、下载、删除仍跳过符号链接。
- `df` 仅在 SFTP VERSION 公告 OpenSSH `statvfs@openssh.com` v2 扩展时发送；uint64 超出 JS 安全整数范围时以字符串返回。实际权限、属主和链接创建仍由远端 SSH 账号/文件系统决定；网页文件管理器仅提供 `chmod` 权限对话框，不提供 chown/symlink/readlink/df 图形界面。

## 通用 TCP 转发与 SOCKS5

```sh
edgessh forward HOST_ID -L 5432:db.internal:5432
edgessh forward HOST_ID -L 15432:10.0.0.5:5432 -L 16379:10.0.0.6:6379 --socks5 1080 --json
edgessh forward HOST_ID -R 8080:127.0.0.1:3000
edgessh forward HOST_ID -R 127.0.0.1:0:127.0.0.1:3000 --json
```

- `-L/--local <localPort>:<targetHost>:<targetPort>` 可重复指定目标（域名、IPv4 或 `[IPv6]`，端口 1..65535）；`--socks5 <port>` 启动本地 SOCKS5 代理（仅无认证 CONNECT，地址类型支持 IPv4 / 域名 / IPv6，不支持 BIND 或 UDP）。
- `-R/--remote [bindAddress:]remotePort:localHost:localPort` 可重复指定反向转发：通过 SSH `tcpip-forward` 请求让远端 SSH 服务器监听 `bindAddress`（默认 `127.0.0.1`；IPv6 加方括号）上的 `remotePort`（可为 `0` 让服务器分配并返回实际端口），入站连接经 `forwarded-tcpip` 通道回到 CLI 固定的本地 `localHost:localPort`。远端是否允许非回环绑定/转发受服务器 `AllowTcpForwarding`、`PermitListen`、`GatewayPorts` 等策略限制；非回环绑定可能把本地服务暴露给远端网络，只在可信服务器和明确授权的目标上使用。
- `-L`/SOCKS5 的本地监听**只绑定 `127.0.0.1`**；命令前台运行，Ctrl+C / SIGTERM 或 `--timeout`（默认 21600 秒，最多 86400 秒）停止。`--json` 启动后输出一行 `{"local":[{"address","port","targetHost","targetPort"}],"socks5":{"address","port"}|null,"remote":[{"address","port","localHost","localPort"}]}` 并保持运行，之后不再输出其他内容。
- 每个 SSH 会话最多 24 个并发隧道通道、24 个反向转发端口注册，双向各 1 MiB 窗口流控（反向转发服务端另用 256 KiB SSH 接收窗口背压）；目标连接由远端 SSH 服务器通过 `direct-tcpip` 或 `forwarded-tcpip` 发起并受其转发策略约束，Worker 仍只建立到 SSH 服务器的单个出站 TCP 连接、不额外对隧道目标做公网/私网 SSRF 校验（仅已认证管理员 CLI 可用，目标主机/端口格式仍校验）。
- 转发期间（含 `-R` 远端监听期间）整个 SSH/Durable Object 会话持续活跃，会计入 Workers Free duration 配额；断线、超时或 Ctrl+C 会关闭本地监听、远端注册随 SSH 连接关闭并由服务器回收，不自动重连、不留下后台 daemon。

`--json` 的执行结果示例：

```json
{"stdout":"Linux\n","stderr":"","exitCode":0,"signal":null}
```

CLI 进程退出码跟随远端命令（0..255）；SSH 未提供退出码、收到退出信号或超出该范围时进程返回 255。JSON 中保留远端数值以供诊断。CLI/认证/超时/输出限制错误返回 1，错误写到 stderr；`--json` 时 stderr 为 `{"error":"..."}`。SIGINT/SIGTERM 返回 130/143。主机列表、文件列表和文件操作结果始终是 JSON。

## 主机指纹和本地状态

CLI 优先使用显式 `--fingerprint`、本地保存的指纹、网页已保存的指纹。首次未知指纹会报错并显示实际指纹；核对后指定：

```sh
edgessh exec "日本服务器" --fingerprint 'SHA256:这里替换为核实后的指纹' -- 'uname -a'
```

也可以明确选择首次信任：

```sh
edgessh exec "日本服务器" --accept-new -- 'uname -a'
```

接受后会保存指纹；`--accept-new` 不接受已知主机的指纹变化。已知指纹变化需要先核实，再显式传入新指纹。支持网页保存的密码、OpenSSH / PEM / PKCS#8 私钥、可选 OpenSSH 用户证书和密钥链引用，沿用现有凭据解密和 SSH 认证逻辑；不会在主机列表中输出秘密，也不会把 SSH 凭据写入本地。

如果网页主机或跳板机配置了「主机 CA 公钥」，CLI 会自动携带该 CA 并优先验证服务器提供的 OpenSSH 主机证书。通过 CA 验证的首次连接无需 `--accept-new`，也不会自动写入本地 `knownHosts` 固定指纹；已存在的固定指纹仍必须与证书内嵌主机公钥的指纹一致，变化时照常拒绝。

**Mesh 与多跳 ProxyJump**：Mesh 主机（`100.96.0.0/12`）由 Worker 的 `env.MESH.connect()` 拨号，CLI 无需额外参数。ProxyJump 主机（`edgessh hosts` 的 `jump` 链，最多 4 跳）会调用 `/api/hosts/{id}/credentials` 与逐跳 `/api/hosts/{id}/jump-credentials?hop=N`（第一跳不带查询参数），在 connect 报文附带嵌套 `jump` 配置；每一跳与目标各自独立做 SSH 主机密钥/主机证书确认，第一跳指纹以 `${origin}|jump|${host}:${port}` 固化，后续跳以 `${origin}|jump2|${host}:${port}`、`jump3` 等固化，目标以 `${origin}|${host}:${port}` 固化。可用 `--jump-fingerprint` 显式固定第一跳指纹，后续跳使用已保存指纹、主机 CA 或 `--accept-new`：

```sh
edgessh hosts
edgessh exec "内网 NAS" --jump-fingerprint 'SHA256:跳板机指纹' --fingerprint 'SHA256:目标指纹' -- 'hostname'
```

CLI 配置默认位于 `$XDG_CONFIG_HOME/edgessh/config.json`，未设置时为 `~/.config/edgessh/config.json`，仅保存站点、按 origin 隔离的登录令牌和主机/跳板机指纹，文件权限为 0600（Unix）。可用 `EDGESSH_CONFIG` 指定路径。

`edgessh logout` 清除 CLI 站点、令牌和指纹配置，**不删除 cloudflared 的共享令牌缓存，也不撤销已签发的 Access 令牌**。GitHub 模式下要立即撤销 CLI 令牌，在网页执行退出登录（提升 `authRevision`，同时作废浏览器与 CLI 令牌）。

自动化环境可通过 `EDGESSH_ACCESS_TOKEN`（Access 模式）或 `EDGESSH_TOKEN`（GitHub 模式）注入有效 JWT；它们只在进程内使用。CLI 和网页进入同一个管理员工作区，拥有相同的远端权限。

## 资源消耗与连接释放

- CLI 是本地程序，不调用模型 API，不常驻、不轮询主机；除 `get/put/sync` 在连接中断后自动重连续传外，不自动重连。
- `hosts` 只调用现有主机列表 API，不建立 SSH 连接。该接口原有的缺失地理信息回填逻辑保持不变。
- 一次远端操作通常调用主机列表、凭据读取、会话票据三个 HTTP 接口，再创建一个 SSH WebSocket / Durable Object。SFTP 在同一 SSH TCP 连接上附加一个文件 WebSocket 和 SFTP 子通道。
- `exec` 和 SFTP 模式不打开 PTY、Shell、系统信息探测或进程监控。交互式 `connect` 沿用网页终端行为。
- 成功、错误、超时、SIGINT/SIGTERM 都会关闭本地 WebSocket，复用 Durable Object 原有的关闭清理释放 SSH TCP。SSH 命令结束也会主动关闭服务端会话。
- `exec` 默认最长 60 秒，交互和其他命令默认 600 秒，均可用 `--timeout 1..600` 调整。`get/put/sync/find` 与 `forward` 默认 6 小时（21600 秒，`get/put/sync` 含重试与续传、`find` 重试目录读取），可用 `--timeout 1..86400` 调整，包含认证与建连时间。服务端同样执行会话期限，客户端强制退出或断网时也有最长存活边界。SSH 的握手、加密、传输依然消耗 Workers/DO 资源；大文件、密集命令、长时间 `forward` 和长期交互不会免费。
- CLI 默认最多接收 1 MiB 命令输出，`--max-output` 可调整到 16 MiB；服务端另有 16 MiB 硬上限。超限会报错并断开，不把截断结果标成成功。Agent 应优先用 `tail`、`head` 等缩小输出。
- 上传单文件最多 2 GiB，下载最多 64 MiB。上传按 64 KiB 流式读取，服务端协商后最多 8 块（512 KiB）在途，只有收到全部写入确认才提交成功，不按文件体积预分配内存；上传先写目标目录下的隐藏临时文件（`.cf-webssh-upload-*`）再落位。下载成功后才原子落到目标路径，失败删除 `.part` 临时文件。上传下载默认拒绝覆盖，显式 `--force` 才允许。
- `get/put/sync/find` 在连接中断后会自动重建 SSH/SFTP 会话并重试：上传从远端半文件已落盘大小继续，下载从本地已收字节偏移继续并校验远端文件大小与 mtime，`find` 重试当前目录读取；默认重试 3 次，可用 `--retries 0..10` 调整（退避 0.5/1/2/4 秒）。认证失败或服务端明确拒绝（权限、目标已存在、大小/mtime 冲突、超限）不会重试。
- `cat <host> <path>`（CLI 0.15.0+）通过服务端既有的 `sftp_read_text` 消息（在线编辑器同款）只读输出远端 UTF-8 文本，不创建本地临时文件、不打开 PTY/Shell，复用单条 SSH/SFTP 会话；上限 2 MiB，前 8 KiB 含 NUL 字节的二进制文件、非法 UTF-8 与超限文件均明确报错并提示改用 `get`（单文件下载上限 64 MiB）；默认把文件原始字节写到 stdout（不追加换行），`--json` 输出 `{ path, content, size, mtime }`。默认超时 600 秒，路径同样受 4096 字节与 NUL 校验。
- `mkdir -p`（`--parents`，CLI 0.14.0+）复用服务端既有的 `sftp_mkdirp` 控制消息逐级创建缺失父目录：已存在的目录跳过，任一级组件是普通文件或符号链接时明确报错，路径含 `..` 段直接拒绝；`--parents` 只能用于 `mkdir`。每级目录最多一次 `mkdir` 与冲突时的 `lstat`，请求计入 Worker/DO 配额；旧服务端若未更新到支持 `sftp_mkdirp` 的版本会明确报错，普通 `mkdir` 不受影响。
- `get/put -r`（`--recursive`）递归传输目录：`put -r <本地目录> <远端目录>` 用 `sftp_mkdirp` 创建远端目录树并逐文件上传；`get -r <远端目录> <本地目录>` 创建本地目录树并逐文件下载。单次最多 10,000 项、64 层，上传合计最多 2 GiB、下载合计最多 64 MiB，跳过符号链接与特殊文件并在 JSON 结果中返回 `{ path, files, directories, skipped, size }`。递归操作复用同一条 SSH/SFTP 会话并逐文件续传重试（重试次数按当前文件计算），不是事务，中途失败不回滚已完成项；默认拒绝覆盖已存在的远端文件或本地目标，显式 `--force` 才覆盖。
- `stat/chmod/chown/symlink/readlink/df` 复用单次 SFTP 会话完成小型元数据操作，默认超时 600 秒；不打开 PTY/Shell/监控，不新增 Durable Object 或出站 TCP；`stat` 的 `--follow` 仅在指定时跟随链接，递归遍历仍永不跟随符号链接。SFTP 元数据请求同样计入 Worker/DO 请求配额，但不读取或传输文件内容。
- `sync push/pull` 先读取目标树做计划（`sftp_list`/`sftp_stat` 等小请求），只为新增/变化文件发起上传或下载；`--dry-run` 不写入；`--force` 覆盖变化文件；`--delete` 删除多余项且需显式确认。push 的本地树按 2 GiB、pull 的远端树按 64 MiB 限制；单次最多 10,000 项、64 层，跳过符号链接与特殊文件；同步不是批量双向合并/差异合并工具，不保存历史基线，也不做内容哈希校验，按大小 + 秒级 mtime 判断。
- `--agent` 不读取或上传目标私钥；只向 Worker/网络发送目标公钥 blob，并由本机 agent 对目标 `publickey` 用户认证数据签名（ProxyJump 跳板机仍使用已保存凭据）。Agent 连接仅存在于本机 CLI 进程期间；不建立额外 SSH/DO 会话，不增加 Workers 配额系数；跳板机 hop 暂不支持 agent。
- `export/import` 使用本地 `scrypt` + `AES-256-GCM` 加密/解密备份，输出文件权限尽量设为 0600；口令只从 `EDGESSH_BACKUP_PASSPHRASE` 或 `--passphrase-file` 读取，不进入命令行参数、配置或网络请求；导入 dry-run 不发写入请求。备份包含所有主机与密钥链凭据，访问文件即等同访问这些秘密。
- `find` 只读遍历远端目录树：每次 `sftp_list` 都是普通 SFTP 请求，单次最多扫描 10,000 项/64 层，输出超大时返回 `truncated: true` 的部分结果；不下载文件内容、不修改远端、不跟随符号链接。`--name` 仅按 basename 的通配匹配，`--type`/`--max-depth` 可缩小扫描范围，仍计入 Worker/DO 请求配额。

```sh
edgessh put HOST_ID ./backup.tar /tmp/backup.tar
edgessh put HOST_ID ./backup.tar /tmp/backup.tar --timeout 86400
```

`get/put/sync` 在同一命令内自动重连续传；本地进程被强制终止、超时放弃或断网期间页面/进程退出的，本地进度会丢失，需要重新发起。取消或强制退出后先检查远端状态，断网可能留下半文件或覆盖上传的 `.cf-webssh-upload-*` 临时文件，确认没有进行中的上传后再清理，不能视为自动回滚。递归 `get/put -r` 与 `sync` 中途失败也不会回滚已创建/已传输/已删除的文件，需要人工核对；浏览器文件夹选择不包含空目录，需要保留空目录时使用 CLI `put -r`。传输仍受远端磁盘、权限及 SSH 服务端策略约束；传输期间服务器发起会话内 rekey 时会自动完成重新密钥交换并继续。

上传覆盖要求服务器支持 `posix-rename@openssh.com` v1（OpenSSH 支持）。不支持时会报错并清理上传临时文件，保留原目标，不会先删除原文件；非覆盖上传在落位前会再次确认目标不存在，避免覆盖其他进程刚创建的文件。

这些上限限制 EdgeSSH 连接的存活时间，不保证终止远端通过 `nohup`、`systemd` 或其他方式脱离 SSH 的进程。此类远端任务由用户通过后续命令管理。

## 给 Agent 的使用约定

在 Agent 项目指令中加入：

> 通过 `edgessh hosts` 获取主机 ID，使用 `edgessh exec <id> --json -- '<command>'` 执行命令，使用 `ls/find/get/put/sync` 处理文件。先缩小输出范围，按需查询。认证失效时提示用户手动执行 `edgessh login --url <site>`。未知指纹（含跳板机指纹）交给用户确认，不自行使用 `--accept-new`。不要读取或展示本地 Access / CLI 令牌。修改和删除远端内容遵循用户当前授权范围。

CLI 本身不带 MCP Server，也不内置 AI。Agent 使用它已有的本地命令执行工具调用即可。

## 开发与测试

```sh
npm ci
npm --prefix cli ci
npm run typecheck
npm test
npm run test:cli
npm run test:cli:ssh
npm run build:web
npx wrangler deploy --dry-run
```

`test:cli:ssh` 在 Unix 上使用临时密钥、独立的 ssh2 SSH/SFTP 服务器与真实 EdgeSSH `SSHSession`，验证命令输出/退出码、二进制文件往返、覆盖保护、指纹、超时、SIGTERM、输出上限和 TCP 释放。需要系统有 `ssh-keygen`，不需要 root。HTTP/Access 网关在测试中模拟；实际域名上的 Cloudflare Access 浏览器登录仍需部署后人工验收。

生产仅新增 `ws` 一个 CLI 依赖；`ssh2` 只用于开发测试，不进入 Worker 或 CLI 生产安装。后端在现有 `connect` 消息的 `authMethod`（新增 `agent` + `agentPublicKey`）和 `mode: exec|sftp|tunnel`、`command`、`timeoutMs` 与 `exec_output`/`exec_result` 响应基础上，扩展 `agent_sign`/`agent_sign_response` 认证控制消息、SFTP 控制消息（续传字段、`sftp_mkdirp`、`sftp_stat/chmod/chown/settime/symlink/readlink/statvfs` 等）与 `tunnel` 模式的 JSON 控制帧（含 `tcp_reverse_open/opened/ready/connection/error`、`forwarded-tcpip` 入站通道）/二进制 TCP 数据帧，不新增 D1 表或 API 路由；网页原有连接消息继续兼容。网页目录下载在浏览器内生成无压缩 ZIP。
