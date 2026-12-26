# 部署后验收

把“网页能打开”当作开始，而不是结束。下面的检查从身份边界到真实 SSH 功能逐步推进，便于在出现问题时定位到正确层级。

## 1. 所选登录入口

- Cloudflare 模式：未登录时先出现 Access，不在 Allow 策略内的邮箱不能进入。
- GitHub 模式：首页点击「登录」前往 GitHub，非 `GH_ADMIN` 账号被拒绝；不应再出现 Access。
- 管理员登录后能读取主机列表；未登录请求主机/会话 API 被拒绝。
- 使用 Action 摘要给出的入口，既可以是 workers.dev，也可以是自定义域名。

## 2. 账号 API

登录后直接访问：

```text
https://ssh.example.com/api/auth/me
```

把域名替换为实际入口。应返回当前管理员信息与所选 provider，而不是 401、503 或 HTML 登录页。

若返回 503，检查当前模式的必需配置和 Deploy 结果。GitHub 模式检查 OAuth App 与管理员，Cloudflare 模式检查对应 Access 应用。

测试切换模式时，确认使用同一 Worker/D1/密钥后，原主机仍可读取及连接，不要新建空库冒充迁移成功。

## 3. 主机资料

创建一台测试主机，建议填写：

- 一个清晰的显示名称。
- 公网地址与 SSH 端口。
- 低权限测试用户名。
- 测试分组。
- 密码或受支持的私钥（OpenSSH / PEM / PKCS#8）；若目标只信任 CA，请同时填写与私钥匹配的 OpenSSH 用户证书。

保存后刷新页面，确认记录仍然存在。再编辑非凭据字段，确认留空不会意外清除原凭据。

<ScreenshotPlaceholder
  title="部署完成后的主机总览"
  description="请使用保留地址或完全脱敏的测试主机截图。隐藏真实 IP、用户名、分组、城市和任何可识别基础设施的信息。"
  filename="10-edgessh-host-list.png"
  src="/images/edgessh-dashboard-demo.png"
  alt="使用演示主机数据的 EdgeSSH 主机总览"
  caption="EdgeSSH 主机总览演示；画面使用文档保留地址，不代表真实生产主机。"
/>

## 4. 首次连接与指纹

首次连接时，EdgeSSH 会展示服务器 SHA-256 指纹。不要直接确认：

1. 从服务器控制台或可信渠道取得真实主机指纹。
2. 逐字比较 EdgeSSH 显示值。
3. 一致后再确认并发送 SSH 凭据。

指纹不一致可能意味着服务器重装、地址指向了另一台机器，或连接遭到拦截。先查明原因，不要通过删除指纹来绕过。

若验证 CLI SSH Agent 认证：在本机启动 `ssh-agent` 并加载测试密钥（`ssh-add`），运行 `edgessh exec HOST_ID --agent --json -- 'true'`；如有多个身份，先用 `ssh-add -l` 取得指纹并传 `--agent-key <SHA256:...>`。确认认证成功且本地配置/服务端未出现私钥内容；测试没有可用 agent 时应明确报错。ProxyJump 目标主机可用 `--agent` 验证目标公钥认证，同时跳板机仍按其已保存凭据连接。

## 5. 终端

- Shell 可以正常交互并显示中文。
- 调整浏览器大小后，终端列数与行数同步。
- 全屏进入与退出正常。
- 返回主机总览后，会话按预期断开。
- 目标使用 GB18030 或 Big5 时，切换对应终端编码验证显示。

## 6. SFTP

使用专门的测试目录验收：

1. 浏览目录。
2. 新建子目录。
3. 上传一个小文件。
4. 下载并比较文件内容。
5. 重命名文件。
6. 删除文件与空目录。
7. 在测试目录中创建一个包含子目录和文件的非空目录，确认递归删除成功。
8. （可选）上传/下载过程中短暂断网后恢复，确认网页与 CLI 能自动重连续传；若远端文件在此期间被修改，应以明确错误停止而非拼接出损坏文件。
9. 上传一个包含子目录的小文件夹，确认网页与 CLI `put -r` 保留层级；选择该目录下载，确认得到 `<目录名>.zip` 并跳过符号链接；再次上传同名文件确认默认拒绝覆盖，显式 `--force` 或确认后才覆盖。
10. 在测试文件中验证权限：网页选中文件打开「权限」输入 `600` 或 `640`，确认列表权限更新且文件模式符合预期；CLI 使用 `chmod`、`stat` 检查，`symlink`/`readlink` 与 `stat --follow` 验证链接操作；使用当前账号的数值 uid/gid 测试 `chown`（如无权限应明确报错）。在 OpenSSH 服务器上可选执行 `edgessh df HOST_ID <测试目录>` 验证 statvfs 扩展；非 OpenSSH 服务器应明确提示不支持。另在含子目录与符号链接的测试树执行 `edgessh chmod HOST_ID 750 <目录> --recursive`，确认返回 `recursive:true` 与 `files/directories/skipped` 计数、子目录和根目录权限更新、符号链接目标未被修改；再执行 `chown HOST_ID <当前uid>:<gid> <目录> --recursive` 验证属主操作。
11. 在临时本地目录与远端测试目录间验证 `edgessh sync HOST_ID push ./dir /tmp/sync-test --dry-run` 不创建远端文件、实际 push 后再次 dry-run 显示全部 unchanged；修改本地文件后再 push（无 `--force`）应中止且不改远端，加 `--force` 才更新；创建远端多余文件/目录后用 `--delete` 验证仅多余项被移除。OpenSSH 服务器可验证 mtime 保留；`pull` 验证同样流程，并确认 `pull` 冲突与本地多余项删除生效。
12. 在包含子目录和符号链接的远端测试目录执行 `edgessh find HOST_ID <目录> --name '*.txt' --type file --max-depth 2`，确认结果只含匹配文件且不递归进入符号链接目录；`--max-depth 1` 只列出直接子项，`--type directory`/`--type symlink` 按类型过滤；超限或服务器截断目录列表时检查 `truncated: true`。
13. 验证 `edgessh mkdir -p HOST_ID <测试目录>/a/b/c` 一次创建多级目录，并对已存在目录重复执行同样命令确认成功；将路径中的一级替换为普通文件或符号链接，确认返回冲突错误且不跟随链接创建目录；对 `ls` 等非 `mkdir` 命令传 `-p` 应明确报错。
14. 在远端测试目录放入一个 UTF-8 文本文件，执行 `edgessh cat HOST_ID <文件>` 确认 stdout 与文件内容完全一致（不追加换行），加 `--json` 确认返回 `{ path, content, size, mtime }` 且不含额外字段；再放入二进制文件（含 NUL 字节）、非法 UTF-8 文件与超过 2 MiB 的文本，确认三者均明确报错并提示改用 `get`，本地不产生临时文件。

不要使用生产关键目录做首次测试。当前单文件上传上限为 2 GiB，下载上限为 64 MiB；递归删除与递归传输单次最多处理 10,000 项、64 层，递归传输上传合计 2 GiB、下载合计 64 MiB，且不跟随符号链接。续传失败后检查目标目录是否残留 `.cf-webssh-upload-*` 临时文件；浏览器目录选择不包含空目录。

## 7. 端口转发与 CLI 隧道

- 网页 HTTP 端口转发可在已授权主机上访问测试用的回环 HTTP 服务（Trusted 模式会显示同源风险确认；Isolated 需要单独部署预览 Worker）。
- 在已授权的测试主机旁启动一个临时 TCP 回显服务，运行 `edgessh forward HOST_ID -L <本地端口>:127.0.0.1:<测试端口> --json`，确认输出中的监听地址为 `127.0.0.1`、本地连接可收发数据；再通过 `--socks5 <端口>` 验证 SOCKS5 CONNECT 可达该测试服务。
- 反向转发：启动本机测试 TCP 回显服务，运行 `edgessh forward HOST_ID -R 127.0.0.1:0:127.0.0.1:<测试端口> --json`，确认启动输出的 `remote[].port` 是 SSH 服务器上实际绑定的端口；从 SSH 服务器本机连接该端口，确认流量经 `forwarded-tcpip` 回到 CLI 的本地回显服务。不要对公网暴露非回环绑定；验证结束后确认 Ctrl+C / `--timeout` 会关闭连接且服务器监听随会话释放。
- 确认 Ctrl+C 或 `--timeout` 会关闭本地监听与连接；不要将本地监听暴露到非回环地址。隧道目标由远端 SSH 服务器发起，应使用已授权且允许转发的账号与目标，遵守其 `AllowTcpForwarding` / `PermitOpen` 策略；转发期间会占用 Workers Free 的 Durable Object 活跃时长。

## 8. 进程与系统信息

- 能显示 CPU、负载、内存与 Swap。
- 能加载进程列表。
- 能识别常见 Linux 发行版、版本与架构。
- 辅助面板失败时，主终端会话仍能明确显示错误，不泄露内部堆栈。

## 9. 加密备份与恢复（CLI）

- 在临时工作区设置 `EDGESSH_BACKUP_PASSPHRASE`（至少 12 字节）或写入口令文件，执行 `edgessh export ./backup.json`；确认备份文件为 `format:"edgessh-backup"` JSON、不包含明文主机密码/私钥、POSIX 权限为 0600；再次导出无 `--force` 应拒绝覆盖。
- 在空的测试工作区（或先确认不会与已有主机混淆）执行 `edgessh import ./backup.json --dry-run`，确认只输出去重前的数量且不创建任何主机/密钥；去掉 `--dry-run` 后导入成功、主机数与密钥链数一致，并确认 keychain 引用已重映射到新 ID。使用错误口令/被篡改的备份文件时应明确失败且不写入。
- 恢复完成后删除备份文件并清理测试主机/密钥链；不要将真实备份文件或口令提交到仓库或粘贴进对话。导入不是事务，测试中若中途失败需人工核对已创建的部分项。

## 10. 清理测试数据

删除本次创建的临时主机记录和目标服务器上的测试文件。不要清空整个 D1，也不要删除 `d1_migrations` 表。

完成所有检查后，才可以把部署标记为可正常使用。
