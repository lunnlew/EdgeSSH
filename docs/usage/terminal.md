# 终端与主机指纹

EdgeSSH 在 Worker 内完成 SSH 2.0 握手、密钥交换、认证和通道管理。浏览器通过 WebSocket 与当前 Durable Object 会话通信。

## 首次连接

选择主机后，EdgeSSH 会建立 SSH 传输并展示服务器指纹。首次连接必须从可信渠道核对 SHA-256 指纹：

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
```

命令需要在目标服务器或可信控制台中运行。不同密钥类型可能使用不同文件名。

确认指纹后，EdgeSSH 才会继续发送 SSH 凭据。已保存的指纹会参与后续连接检查。

## 指纹发生变化

不要直接接受变化。常见原因包括：

- 服务器重装或重新生成 Host Key。
- 域名解析到了另一台主机。
- 负载均衡后端没有统一主机密钥。
- 连接遭到中间人拦截。

先通过云厂商控制台或服务器本地核实，再在主机记录中更新指纹。

## 终端操作

工作台支持：

- 交互式 Shell 与 PTY。
- 浏览器尺寸变化时同步终端行列。
- 全屏模式。
- 当前会话日志。
- UTF-8、GB18030 与 Big5 解码。
- 当前缓冲区搜索（含滚动历史）：点击「搜索」或按 `Ctrl+Shift+F`（macOS 为 `Cmd+F`），支持匹配计数、`Enter` / `Shift+Enter` 跳转、区分大小写和 `Esc` 关闭；高亮最多显示 1,000 个匹配。搜索只读取浏览器内的终端缓冲区，不会向远端发送输入，也不产生 Worker / D1 / Durable Object 请求。
- 终端字号：快捷键工具栏中的 `A-` / `A+` 在 10–24 px 之间调整，按当前字号按钮恢复默认 13 px；字号仅保存在当前浏览器 `localStorage`，刷新后保留，不写入云端。

如果中文乱码，先确认服务器 Locale，再切换 EdgeSSH 的终端编码。编码设置只影响浏览器怎样解释字节，不会修改远端系统 Locale。

## 会话录制与导出

连接时在高级选项勾选「录制会话」（或 CLI `connect`/`exec --record`）可开启旁路输出录制：只保存脱敏后的终端/stdout/stderr 输出，不记录输入、凭据、MFA 回答、exec 命令/stdin/环境变量。录制在「录制回放」页（`/recordings`）按时间戳回放，支持 1×/2×/4× 倍速与截断/脱敏提示。

回放页的「导出 .cast」按钮或 CLI `edgessh record export <id> -o session.cast` 可把录制导出为标准 asciicast v2 文件（`.cast`，可被 asciinema player 离线回放）。导出与回放使用相同权限（当前账号或 CLI `read` 令牌并按主机范围过滤，跨账号/过期/不存在返回 404、越权返回 403）；启用 MFA 时需要二次验证（网页自动弹出 step-up 对话框，CLI 使用 `EDGESSH_STEP_UP_CODE`），成功导出会写入 `recording.export` 审计。导出文件仅包含已尽力脱敏的输出，不含输入内容；导出后请按敏感运维资料保管。

录制与云端备份会占用 R2 用量；「运维状态中心」`/ops` 页的「存储水位」区只读展示当前账号 D1 估算用量与 `RECORDINGS` / `BACKUPS` 两桶对象数、字节数及 Free 配额占比（80% 阈值提示），口径与有界计数/60 秒缓存说明见[支持范围与限制](/reference/limits)。

## 认证方式

支持密码、keyboard-interactive（含多轮交互与 MFA，例如密码后再输入动态验证码）、以及 OpenSSH 新格式与 PEM / PKCS#8 私钥（含带口令的加密私钥，Ed25519 / RSA / ECDSA），并可附加 OpenSSH 用户证书（需与私钥匹配）。在高级选项中填写受信任的「主机 CA 公钥」后，KEX 会优先验证 OpenSSH 主机证书（CA 签名、有效期、主机名 principal 与 critical options）；证书通过验证后无需首次指纹确认，已固定指纹仍必须匹配。服务器要求额外验证时会弹出交互对话框；单密码提示在不含上下文时自动复用已保存密码，其余提示必须由用户输入。连接测试与端口转发使用同一交互对话框；网页终端不支持 SSH Agent，CLI 可通过 `--agent` 使用本机 SSH Agent（私钥不离开本机）。

交互终端在连续 30 分钟无输入、无 PTY 输出且无窗口变化时会由服务端自动断开，以控制 Workers Free 配额；心跳不计入活动，CLI `exec` / SFTP / `forward` / `edgessh-sftp` 等非交互会话不受此限制，各自按操作时限结束。

## 退出会话

从工作台返回主机总览会断开当前 SSH 会话。不要把浏览器标签页长期当作后台任务运行器；需要持续执行的命令应在服务器端使用 `tmux`、`screen` 或 systemd 等工具托管。
