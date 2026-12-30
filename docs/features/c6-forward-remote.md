# CLI 远程端口转发 -R（tcpip-forward）（C6）

`edgessh forward` 此前只支持本地转发（`--local`/`--socks`），「暂不支持」清单中价值最高的反向隧道缺口由本能力补齐：`edgessh forward --remote 8080:127.0.0.1:80` 让远端 SSH 服务器监听 8080，连入流量经 DO/CLI 桥回本机回环目标，用于「把内网端口暴露给远端」或临时反向代理场景（`ssh -R` 等价）。

## 命令行

```sh
# 远端 sshd 监听 8080，访问远端 127.0.0.1:8080 即到达本机 127.0.0.1:80
edgessh forward HOST_ID --remote 8080:127.0.0.1:80
# 显式远端绑定地址（需 sshd GatewayPorts 允许）、动态端口与内网目标
edgessh forward HOST_ID --remote "[0.0.0.0]:8443:192.168.1.10:8443" --remote 0:127.0.0.1:3000
# 可与 --local / --socks 组合；反向目标只允许回环/内网地址
edgessh forward HOST_ID --local 5432:db.internal:5432 --remote 9000:127.0.0.1:9000
```

- `--remote [BIND_ADDR:]REMOTE_PORT:LOCAL_HOST:LOCAL_PORT` 可重复；`BIND_ADDR` 默认 `127.0.0.1`，可选 `[0.0.0.0]`/`[*]`/`[::1]`/`[localhost]`（方括号内，是否放行由 sshd `GatewayPorts` 决定）；`REMOTE_PORT` 为 0 时由服务器分配并在 stderr 就绪行回显；目标（`LOCAL_HOST:LOCAL_PORT`）只允许 `localhost`、`127.0.0.0/8`、`::1`、`10/8`、`172.16/12`、`192.168/16`、`fc00::/7`，CLI 与 DO 双侧校验。
- 会话就绪后逐条发送绑定请求；绑定被 sshd 拒绝（端口占用、`AllowTcpForwarding no`、`PermitListen`/`GatewayPorts` 策略）或 20 秒未确认时整个运行以 `[remote]` 4 失败，不静默降级。
- 退出/断线/超时时尽力发送 `cancel-tcpip-forward`；SSH 连接关闭后 sshd 自动释放全部监听端口。
- `forward save/run/check` 支持 `--remote`：保存到本地 `forwards` 配置；`check` 校验目标回环/内网、端口范围与绑定地址（输出 `name: "remote"` 检查项），不建立 SSH 会话。

## 协议与数据面

- 绑定：`SSH_MSG_GLOBAL_REQUEST "tcpip-forward"`（want-reply）；`SSH_MSG_REQUEST_SUCCESS` 成功（端口 0 时附带分配端口的 uint32），`SSH_MSG_REQUEST_FAILURE` 拒绝。全局请求回复由 `SSHClient` 的按序 FIFO 结算（与 keepalive 共用队列，RFC 4254 保证回复顺序），会话关闭时全部以失败结算，避免绑定请求悬挂。
- 连入：sshd 打开 `forwarded-tcpip` 通道（连接地址/端口 + 发起方地址/端口）。DO 在 forward 模式且已就绪时按连接端口匹配绑定，回复 `OPEN_CONFIRMATION`（本端窗口 2 MiB / 单包 32 KiB），并把绑定配置的本机目标、发起方信息与 256 KiB 初始信用通知 CLI（`remote_forward_open`）。
- 通道号空间分区：CLI 本地转发通道沿用 `1..2^30-1`，反向通道由 DO 从 `2^30..2^31-1` 分配，双向互不冲突，无需额外握手。
- 桥接：CLI 连接本机目标后复用与 `-L` 完全一致的数据面——二进制帧 `[u32 通道号][数据]`、`forward_ack`/`forward_credit` 累计流控、`forward_eof` 半关闭、`forward_close` 清理；两端目标连接失败/超时（20 秒）由 CLI 回发 `forward_close` 释放 SSH 通道。
- 限制复用：本地与反向合计最多 24 个并发通道、每方向 256 KiB 确认窗口、单帧 64 KiB；反向方向按连接端口匹配绑定，未匹配的连入以 `administratively prohibited` 拒绝。

## 安全边界

- 远端绑定端口受 sshd 约束：`AllowTcpForwarding`（默认 yes 可关）、`PermitListen`（限制可监听的端口）、`GatewayPorts`（默认 no，只允许回环绑定）；绑定失败立即报错，不绕过远端策略。
- 反向目标只允许回环/内网地址（CLI 解析时拒绝公网目标；DO 收到绑定请求时二次校验，`remote_forward_open` 到达 CLI 时再校验一次），防止隧道被用作外网跳板。
- 不落盘、不写审计、不创建后台任务/Cron/DO alarm，与现有 `forward --local` 一致；绑定/通道状态仅存于 DO 与 CLI 进程内存，会话结束即释放。

## 实现位置

- 报文：`src/ssh/channel-wire.ts`（`tcpip-forward` / `cancel-tcpip-forward` 请求、`forwarded-tcpip` 解析、`OPEN_CONFIRMATION` / `OPEN_FAILURE` 构造）、`src/ssh/channel.ts`（`SSHChannel.acceptRemoteOpen` / `buildOpenConfirmation`）；
- 客户端：`src/ssh/client.ts`（按序全局请求回复队列与 `sendGlobalRequest`，keepalive 复用同一队列）；
- 会话与桥：`src/forwarding/channel.ts`（`ForwardChannel` 采纳服务器打开的通道）、`src/backend/forward-bridge.ts`（绑定表、反向通道、`handleForwardedOpen`、`remote_forward_bind/unbind` 控制消息）、`src/backend/session.ts` 与 `src/backend/channel-dispatch.ts`（服务器 `CHANNEL_OPEN` 分派与非 forward 会话的通用拒绝）；
- CLI：`cli/lib/forward.mjs`（`--remote` 解析/校验、绑定与反向通道运行时、`check` 校验项）、`cli/bin.mjs`（选项、帮助与校验）；
- 测试：`tests/forward-bridge.test.ts`、`tests/ssh-forward-wire.test.ts`（单元），`cli/test/forward.test.mjs`、`cli/test/forward-profiles.test.mjs`（CLI 运行时与配置），`tests/forward-remote.integration.mjs`（真实 OpenSSH sshd：绑定→连入→桥回目标→EOF/关闭→绑定释放，及 `AllowTcpForwarding no` 拒绝路径）；
- 文档：`docs/usage/agent-cli.md`、`docs/reference/limits.md`（-R 自「暂不支持」移入支持）。
