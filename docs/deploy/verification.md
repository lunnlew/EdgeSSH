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
8. （可选）上传过程中短暂断网后恢复，确认网页上传与 CLI `get/put` 能自动重连续传；浏览器原生下载无法续传，断线后应提示重新发起且不产生损坏文件。CLI 下载续传时若远端文件在此期间被修改，应以明确错误停止而非拼接出损坏文件。
9. 在网页端上传一个包含子目录的小文件夹，确认上传目录保留层级；选择该目录下载，确认得到 `<目录名>.zip` 并跳过符号链接；再次上传同名文件确认默认拒绝覆盖，确认后才覆盖。
10. 验证网页多级新建文件夹与筛选：新建 `nested/a/b`（以及 `/root/...` 形式绝对路径）确认目录树创建且多级请求走 `sftp_mkdirp`；输入 `nested/../../escape` 应显示路径错误且不发出创建请求。在当前目录输入名称筛选，确认大小写不敏感、可见选中项保留、列表键盘导航只经过筛选结果、无匹配时显示「没有匹配的项目」，刷新保留筛选、切换目录清空；英文界面下占位与空结果/状态文案同步为英文。
11. 在测试文件中验证权限：网页选中文件打开「权限」输入 `600` 或 `640`，确认列表权限更新且文件模式符合预期。
12. 运行 `edgessh get HOST_ID /remote/file -`（可接 `sha256sum` 等本地工具），确认 stdout 只有文件原始字节、不创建本地 `.part`/目标文件、stderr 不混入数据；`--json` 与 `--force` 应明确报错；下游管道提前关闭时应失败并可重试获取。
13. 验证 CLI 单文件权限与类型规则：把本地源文件设为 `751` 后 `put` 到测试目录，确认远端新文件权限为 `751` 与远端 umask 的组合且特殊位不传播；修改远端文件权限后 `get` 到新本地文件，确认按本机 umask 裁剪；修改本地已有文件权限后执行 `get --force`，确认原权限保留；对目录执行 `get`/`put` 应明确报错而非递归；`put --force` 指向远端符号链接应拒绝且不修改链接指向文件。
14. 性能回归：准备含上千个文件的测试目录，独立文件页和工作台表格只保留视口附近的 DOM 行，滚动与首尾键盘导航正常，筛选输入短暂停顿后生效；切换路径并展开目录树时同一目录不应连续重复请求 `sftp_list`。对几十 MiB 测试文件执行上传/下载（可用 CLI `put`/`get` 与网页各测一次），确认吞吐随延迟改善、进度与完成大小一致；网页下载由浏览器原生 HTTP 流直接写盘，目录下载由服务端流式打包 ZIP；在含多个同级文件的测试目录执行递归删除，确认内容全部移除且中途无残留。

不要使用生产关键目录做首次测试。当前单文件上传与下载上限均为 2 GiB，目录打包 ZIP 下载合计上限单独为 64 MiB；单次下载服务端最长 24 小时，同一 SFTP 会话同一时间只允许一个下载/在线文本读取任务。网页递归删除与网页递归传输单次最多处理 10,000 项、64 层，递归传输上传合计 2 GiB、目录 ZIP 下载合计 64 MiB，且不跟随符号链接。续传失败后检查目标目录是否残留 `.cf-webssh-upload-*` 临时文件；浏览器目录选择不包含空目录。用 CLI 与网页分别尝试下载超过 64 MiB 的单文件（若测试环境允许构造）应成功流式写盘，而包含超过 64 MiB 内容的目录 ZIP 下载应明确拒绝；同一 SFTP 会话在前一个下载进行中发起第二个下载应收到“另一个下载进行中”类错误。

## 7. 端口转发

- 网页端口转发在已授权主机上访问测试回环 HTTP 服务：Trusted 首次显示同源风险警告并要求确认，连接期间禁用模式切换；离开管理页或刷新后 8 分钟内重新进入可恢复预览或停止，超过最长 1 小时授权失效。确认支持 HTTP/SSE 与同源 WebSocket（页面内 `ws://` 连接至同一回环服务）：Trusted 与 Isolated 模式均可完成文本与二进制消息双向收发、子协议协商（只选择浏览器请求的协议）、关闭帧与断开清理；跨站 Origin、缺失 Origin 的 WebSocket 握手返回 403，`CONNECT`、Service Worker 与非 WebSocket 的 Upgrade 仍被拒绝；单条消息超过 4 MiB 或待写队列超过 8 MiB 连接以 1009 关闭，停止转发、SSH 断线或授权过期时活动连接以 1001 关闭，普通 HTTP 上传超过 16 MiB、CSS 重写超过 2 MiB 等超限行为明确失败。确认 HTTPS/TLS 上游不支持（界面与文档明确提示仅 HTTP 上游；远端仅监听 HTTPS 时改为转发其 HTTP 端口或使用 CLI `forward` 本地隧道）。
- 验证 Isolated：未运行「部署预览 Worker」时明确拒绝且不回退 Trusted；部署后确认主站与预览跨 site，启动票据 60 秒内只能兑换一次，转发 Cookie 为 HttpOnly、Secure、SameSite=Strict、Path=/；核对同一预览 origin 内不同目标站点不相互隔离的使用限制。
- CLI 0.26.0+ `edgessh forward HOST_ID --local 8080:127.0.0.1:<port> --socks 1080`：确认只监听回环地址、TCP 与 SOCKS5 CONNECT-only 可用，本地端口 `0` 可临时分配；BIND/UDP ASSOCIATE 返回 `0x07`，无支持方法返回 `0xFF`；非回环 `--bind`、UDP、`--json`/`--force`/`--env` 等被拒绝；`--timeout`（默认及最长 600 秒）或 Ctrl+C 后本地监听与连接均释放。远端 sshd 禁止转发或 `PermitOpen` 未放行时应明确失败，而不是绕过远端策略。受限 CLI 令牌需要 `connect` 操作并允许所选主机。
- CLI 0.28.0+ `edgessh forward HOST_ID --remote 8080:127.0.0.1:<port>`（反向隧道，`ssh -R` 等价）：确认远端 sshd 监听 8080，访问远端 `127.0.0.1:8080` 即到达本机回环目标；可与 `--local`/`--socks` 组合，本地与反向合计受 24 通道上限约束；远端端口 `0` 由服务器分配并在 stderr 就绪行回显；`--remote` 目标仅限回环/内网地址，公网目标被 CLI 与 DO 双侧拒绝；绑定被 sshd 拒绝（`AllowTcpForwarding no`、`PermitListen` 不放行、`GatewayPorts no` 拒绝非回环绑定）或 20 秒未确认时整个运行以 `[remote]` 4 明确失败；退出、断线或超时后 sshd 释放全部监听端口。集成验证运行 `npm run test:forward:remote`（真实 OpenSSH sshd：绑定→连入→桥回目标→EOF/关闭→绑定释放，及 `AllowTcpForwarding no` 拒绝路径）。

## 8. 进程与系统信息

- 能显示 CPU、负载、内存与 Swap。
- 能加载进程列表。
- 能识别常见 Linux 发行版、版本与架构。
- 辅助面板失败时，主终端会话仍能明确显示错误，不泄露内部堆栈。

## 9. 加密备份与恢复（CLI）

- 在临时工作区设置 `EDGESSH_BACKUP_PASSPHRASE`（至少 12 字节）或写入口令文件，执行 `edgessh export ./backup.json`；确认备份文件为 `format:"edgessh-backup"` JSON、不包含明文主机密码/私钥、POSIX 权限为 0600；再次导出无 `--force` 应拒绝覆盖。
- 在空的测试工作区（或先确认不会与已有主机混淆）执行 `edgessh import ./backup.json --dry-run`，确认只输出去重前的数量且不创建任何主机/密钥；去掉 `--dry-run` 后导入成功、主机数与密钥链数一致，并确认 keychain 引用已重映射到新 ID。使用错误口令/被篡改的备份文件时应明确失败且不写入。
- 恢复完成后删除备份文件并清理测试主机/密钥链；不要将真实备份文件或口令提交到仓库或粘贴进对话。导入不是事务，测试中若中途失败需人工核对已创建的部分项。

## 10. CLI exec 标准输入

- 运行 `printf 'hello\n' | edgessh exec HOST_ID --json --stdin -- 'cat'`，确认返回 `stdout:"hello\n"` 且退出码为 0；不传 `--stdin` 时默认是空 stdin（立即 EOF）。
- 准备一个二进制测试文件，使用 `edgessh exec HOST_ID --json --stdin-file ./input.bin -- 'sha256sum'`，确认远端哈希与本地一致；`--stdin` 与 `--stdin-file` 同时使用或用于非 `exec` 命令时应报错。
- 远端命令提前退出（如 `head -c 4`）时不应卡住读取本地输入；超过默认 16 MiB 的输入应明确失败而不是截断后成功；传入 `--max-stdin 18000000` 时 17 MiB 输入应成功，超过配置值或 64 MiB 硬上限应失败。
- 使用 `--env FOO=bar --env EMPTY=` 验证多行命令 `printf one\nprintf two`，确认输出为 `onetwo`；远端 sshd 未放行对应变量时变量为空属于服务器策略，不应导致协议错误。
- 用 `--max-output 18000000` 执行输出超过 16 MiB 的命令（如 `head -c 16777217 /dev/zero`），确认输出完整、退出码 0 且内存不随输出体积增长；超过 `--max-output` 或 64 MiB 硬上限时应报错并以 `remote` 类别退出。
- 在目标主机准备一个测试 bare Git 仓库（含二进制文件与一次提交）。运行 `GIT_SSH_VARIANT=simple GIT_SSH_COMMAND='edgessh git-ssh --host HOST_ID' git clone git@example.invalid:/path/to/test.git ./test-clone` 或 `git ls-remote`，确认仓库与本地产物一致、二进制字节未损坏且退出码 0；再在仓库中追加提交并用相同环境 `git push`，确认 `git-receive-pack` 成功。注意 URL 中的 host/user/port 仅作占位，实际连接、指纹和凭据来自 `HOST_ID`；首次未知主机可用 `--accept-new` 或先固定指纹。
- 验证 `git-ssh` 边界：`git-ssh --json`、`--stdin`、非 `git-upload-pack`/`git-receive-pack` 命令（或 `git push --receive-pack='sh -c id'`）应在连接前以 `usage`（2）失败；超过配置的 `--max-stdin`/`--max-output` 或 600 秒超时应中止且 `git-ssh` 不自动重试；传输结束后确认没有残留 SSH socket/WebSocket，且不因 Git 传输新增任何 Worker/DO 端点和审计记录。

## 11. CLI 错误分类与输出

- 运行无效选项（如 `edgessh exec HOST_ID --stdin --stdin-file x -- true`），确认退出码为 `2`、stderr 以 `edgessh: [usage]` 开头；加 `--json` 时 stderr 为 `{"error":"...","kind":"usage"}`。
- 使用未知/变化的主机指纹或触发登录失效，确认退出码为 `3`、类别为 `auth`；在无 TTY 环境对需要 MFA 的主机执行 `exec` 应直接失败，不等待输入。
- 使用不存在的远端文件执行 `get` 或本地覆盖冲突执行 `put`，确认退出码为 `5`、类别为 `transfer` 且 stdout 保持为空；`get ... -` 只写文件字节，不混入 JSON 错误。
- 运行超时或触发 `--max-output` 的 `exec --json`，确认退出码为 `4`、类别为 `remote` 且 stdout 为空；正常远端退出码（例如 `exit 7`）仍为 `7` 并输出结果对象。
- 确认错误、传输重试提示和登录浏览器 URL 只出现在 stderr；需要交互认证时使用 `connect`。

## 12. 工具协作与行为边界

- 验证现有远端工具仍可经 `exec` 使用：运行 `edgessh exec HOST_ID -- 'mkdir -p /tmp/edgessh-tools/a/b && chmod 700 /tmp/edgessh-tools/a/b'`，确认多级目录权限符合预期。
- 验证归档管道：把一个小目录用 `tar czf - -C ./dir . | edgessh exec HOST_ID --stdin -- 'tar xzf - -C /tmp/edgessh-tools'` 上传，核对远端文件与 SHA-256；再用 `edgessh exec HOST_ID -- 'tar czf - -C /tmp/edgessh-tools .' > exported.tgz`（不要加 `--json`）下载，确认本地可解包且内容一致。EdgeSSH 只传字节，不解析目录或元数据。
- 核对有意差异：不传 `--stdin` 的 `exec` 标准输入立即 EOF（类似 `ssh -n`）；`get/put` 对目录或特殊文件明确拒绝，默认拒绝覆盖，不保留 mtime/属主/ACL/xattr；网页递归上传/下载不删除目标中多余文件，不等价于 `rsync` 同步。需要 `-r`、`--delete`、权限或时间戳策略时，使用 `tar`/`touch`/`chmod` 或远端已有命令组合。

## 13. CLI 令牌治理与原生 SFTP 适配

- GitHub 模式在网页「安全与审计 → CLI 令牌」创建令牌：验证名称、主机范围、操作（`read`/`connect`/`exec`/`sftp`/`credentials`/`manage`）与 1–365 天有效期；`manage` 仅能选择全部主机；单账号最多 50 个有效令牌。用受限令牌验证允许的主机/操作成功，范围外主机、缺少操作或模式不匹配被拒；仅含 `connect`/`exec`/`sftp` 的令牌调用 `/api/hosts/:id/credentials` 与 `/jump-credentials` 返回 403，但可经 `POST /api/connect` 单次完成连接（响应不含凭据、启用 MFA 时要求 step-up 并保留 `host.credentials.read`/`host.jump_credentials.read`/`session.create` 审计）；显式 `credentials` 令牌在主机范围内成功、范围外返回 404，`manage` 与浏览器登录默认全动作令牌允许；升级前旧令牌经 `0028_cli_token_credentials.sql` 回填后仍可读取凭据。CLI bearer 访问 `/api/cli-tokens`、`/api/auth/logout` 与 `DELETE /api/auth/session` 返回 403；撤销后下一次请求立即被拒；网页退出登录后该账号全部 CLI 令牌失效；CLI 0.24.0 及更早的签名 JWT 被拒；`GET /api/cli-token` 不再签发令牌。
- GitHub 模式在两个浏览器会话中登录，于其中一个「安全与审计 → 当前会话 → 退出此设备」（或带同源 `Origin` 的 `DELETE /api/auth/session`）：确认该会话 Cookie 被清除且后续请求返回 401（提示已吊销），另一浏览器会话与 CLI 令牌仍有效，`auth_revision` 未变化；跨站 `Origin` / 无 `Origin` 的 DELETE 被 403 拒绝，`GET /api/auth/session` 返回 405；退出登录仍清除全部浏览器会话并作废 CLI 令牌；旧版无 `jti` 会话可继续访问但单独吊销返回 409。
- **已建立连接即时断连**：在同一浏览器会话保持一个已连上的 SSH 终端，于另一个已登录会话执行「退出此设备」吊销该会话；确认该终端在 30–60 秒内被服务端主动断开（关闭码 `4401` / `session_revoked`，不触发自动重连），重新发起连接被拒并提示重新登录；另一未吊销会话的连接不受影响。无活跃连接时不产生空转检查；D1 不可用时新连接与辅助通道附着被拒（fail-closed）。
- **二次验证令牌绑定与单次使用**：启用 TOTP 后，在浏览器会话 A 获取 `X-Step-Up-Token` 并成功完成一次敏感操作（如读取主机凭据）；确认同一令牌第二次用于任一敏感操作返回 403 `step_up_reused`，在会话 B 使用会话 A 签发的令牌返回 403 `step_up_required`（sid 不匹配）；无 `jti` 的旧 Cookie / CLI 令牌路径仍可签发与使用一次。5 分钟过期后令牌失效，重新签发后可用。如配置 `SESSION_SIGNING_KEYS`，解码令牌 header 应带 `kid`，旧无 `kid` 令牌仍可验证；从列表移除旧密钥并重新部署后旧 `kid` 令牌被拒。
- **会话空闲超时与签名密钥轮换（S5）**：GitHub 模式登录后检查会话 JWT 含 `iat`/`exp` 且绝对到期 30 天；静置超过 `SESSION_IDLE_TIMEOUT_MINUTES`（默认 24 小时）后 `/api/auth/me` 返回 401；活跃使用达到 10 分钟阈值时响应带 `Set-Cookie` 刷新且 `Max-Age` 递减、原 `exp` 不变。配置 `SESSION_SIGNING_KEYS=newkid:NEW,oldkid:OLD` 部署后新登录 Cookie header `kid=newkid`，旧 Cookie 仍可访问；改为只含 `newkid` 后旧 Cookie 立即 401。CLI Bearer 令牌不受空闲超时影响。
- 在测试主机安装 OpenSSH，验证 `sftp -S edgessh-sftp HOST_ID` 与 OpenSSH 9+ 的 `scp -S edgessh-sftp` 能经现有 `sftp` 会话读写测试文件；目标主机名不匹配时用 `EDGESSH_HOST=HOST_ID` 指定；OpenSSH 传入的 `user@host`、端口与 `-o` 不改变 EdgeSSH 主机选择。
- 验证 `edgessh-sftp` 拒绝 `-i`、旧式 `scp -O`、exec/其它子系统与未知参数（`usage` 退出码 2）；超过 600 秒、断线或 Ctrl+C 时关闭通道与会话；不自动重试、不续传；受限令牌缺少 `sftp` 操作或主机范围不符时被拒。
- 确认 CLI 与服务端版本不匹配或使用旧签名令牌时给出明确认证/协议错误，不静默降级。

## 14. Remote MCP 传输与发现元数据（C3）

- 未登录请求 `GET https://<正式入口>/.well-known/oauth-protected-resource`（以及 `/.well-known/oauth-protected-resource/mcp`）返回 200 JSON，`resource` 为 `https://<正式入口>/mcp`、`bearer_methods_supported` 含 `header`、`authorization_servers` 为空数组、`scopes_supported` 为 CLI 令牌操作名，且带安全响应头与 `Cache-Control: no-store`；响应不包含任何账号、令牌或密钥。
- 未携带令牌 `POST /mcp` 返回 401，`WWW-Authenticate` 为 `Bearer realm="edgessh-mcp", resource_metadata="https://<正式入口>/.well-known/oauth-protected-resource"`；Cloudflare Access 模式同样返回 401。
- 使用 GitHub 模式创建的 CLI 令牌：`Accept: application/json` 或省略 Accept 返回 JSON；`Accept: text/event-stream` 返回 `Content-Type: text/event-stream` 与单条 `event: message` + `data: {...}` 事件后结束；`Accept: text/plain` 返回 406；`notifications/initialized` 在两种 Accept 下都返回 202 空响应体。
- `MCP-Protocol-Version` 传 `2025-06-18` 时响应头回显；传非法值返回 400；`GET /mcp` 与 `DELETE /mcp` 返回 405 + `Allow: POST`。
- 用只读 CLI 令牌验证 `snippets` 列表/按 id 读取（超长内容有 `truncated` 标记、不初始化默认片段库）与 `keychain` 元数据概览（不返回私钥/口令，公钥/证书超限有截断标记）；确认审计只记录 `mcp.tool.call` 与工具名。

## 15. 清理测试数据

删除本次创建的临时主机记录和目标服务器上的测试文件。不要清空整个 D1，也不要删除 `d1_migrations` 表。

完成所有检查后，才可以把部署标记为可正常使用。
