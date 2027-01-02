# 进程日志跟随（C10）

进程面板在原有 `top` 快照与结束进程（`process_kill`）之外，增加受限的日志读取与跟随（`tail -f` 等价）能力。实现位于 `src/backend/process-logs-command.ts`、`src/backend/process-logs.ts` 与 `src/backend/process-controller.ts`，前端面板位于 `frontend/src/features/processes/process-logs-panel.ts` / `logs-model.ts`。

## 协议（`/api/processes` WebSocket）

日志复用已附着的进程监控 WebSocket，不新增 HTTP 路由。客户端发送：

```json
{
  "type": "process_logs",
  "requestId": "8f1f…",
  "pid": 1234,
  "lines": 200,
  "follow": true,
  "source": "auto",
  "path": "/var/log/syslog"
}
```

- `requestId`：1–64 个安全字符（`A-Za-z0-9._:-`），用于匹配响应。
- `pid`：安全整数 `1..2147483647`；journal 来源固定使用 `journalctl _PID=<pid>`，不接受任意 unit 或 shell 片段。
- `lines`：默认 200，范围 1–2000。
- `follow`：默认 `false`；`true` 时 journal 使用 `journalctl -f`，文件使用 `tail -F`。
- `source`：`auto`（默认；优先 journalctl，缺失时若提供 `path` 则回退到日志文件）/ `journal` / `file`。
- `path`：`source=file` 时必填。只允许 `/var/log/` 下的普通字符路径（`A-Za-z0-9._/-`），拒绝 `..`、`.`、空段、控制字符与 shell 元字符；远端命令还会用 `readlink -f` 解析符号链接后再次断言结果仍在 `/var/log/` 内。

停止：`{ "type": "process_logs_stop", "requestId": "…" }`。

服务端消息：

| 类型 | 字段 |
| --- | --- |
| `process_logs_start` | `requestId`, `pid`, `source`, `target`, `follow` |
| `process_logs_chunk` | `requestId`, `data`, `truncated?` |
| `process_logs_end` | `requestId`, `reason`（`complete` / `stopped` / `closed` / `limit`） |
| `process_logs_error` | `requestId`, `code`, `message` |

错误码：`invalid_request`、`path_not_allowed`、`tool_missing`、`not_found`、`permission_denied`、`limit`、`timeout`、`internal`。远端 stderr 只映射为受控错误码（通过内部标记与常见错误文案），不把原始 stderr 或日志内容回传审计。

## 远端命令与安全限制

- journal：`LC_ALL=C journalctl -n <lines> --no-pager -o short-iso _PID=<pid> [-f]`。
- 文件：`sh -c` 内运行 `readlink -f` 路径校验、`tail` 存在性检查，然后 `exec tail -n <lines> -f|-F -- "$r"`；路径经白名单校验并单引号包裹，命令不拼接任意用户输入。
- `auto` 无 `path` 时先探测 `journalctl`，缺失返回 `tool_missing`；有 `path` 时 journalctl 缺失回退到受限 `tail`。
- 每个日志请求使用独立 SSH exec 通道；停止、达到上限或监控 WebSocket 断开时关闭通道（远端进程收到挂断并终止），未确认的通道等待服务器回包后再清理，避免 `unknown recipient`。
- 不读取进程环境变量、命令行或凭据；不把日志内容写入 D1 或任何存储（仅内存分块流式转发）。

## 资源上限

| 限制 | 值 |
| --- | --- |
| 默认 / 最大行数 | 200 / 2000 |
| 单块字符数 | 4096（UTF-8 安全切分，不拆分代理对） |
| 单流速率 | 64 KiB/s（固定 1 秒窗口；超出部分丢弃并在分块标记 `truncated`） |
| 单流总字节 | 1 MiB（超出发送 `process_logs_end: limit` 并终止） |
| 单流最长时长 | 10 分钟 |
| 并发日志流 | 每会话最多 4 条 |

## 权限与审计

- 沿用 `/api/processes` 的附着与操作权限：浏览器会话或 `manage` CLI 令牌（`assertCliTokenAction(cliToken, 'manage')`）；附着入口与已建立连接同样受会话吊销/令牌撤销检查约束。
- 每次成功打开日志流写入 `process.logs` 审计（`targetType: process_logs`，`targetId` 为 `host:<hostId|->;pid:<pid>;<target>` 的 128 字符以内摘要，不含日志内容）。
- 限流沿用 S10 的 `ws-upgrade` 规则（`/api/processes` 附着，IP + 账号 60 次/分钟）；日志流继续受会话内上限约束，不需要新的 HTTP 限流规则。

## 前端

进程表每行新增「查看日志」按钮，打开抽屉式对话框：

- 来源（自动 / journald / 日志文件）、路径、行数、跟随开关与开始按钮。
- 暂停/继续（暂停期间缓冲新分块，继续时合并）、清空、停止、关闭。
- 状态栏显示正在读取的来源、暂停与截断标记；错误区按错误码显示中英文提示（权限、工具缺失、目录不允许等）。
- 前端缓冲区有独立 256K 字符上限；演示模式不建立 SSH 会话，进程面板/日志抽屉保持静态可用且不会报错。

## 相关测试

- `tests/process-logs.test.ts`：请求校验、路径穿越/符号链接路径拒绝、命令构造、UTF-8 分块与速率/总字节上限、错误映射、停止与断开清理、并发上限、超时、会话接线与审计/权限检查。
- `tests/process-logs-model.test.ts`：前端会话状态机、暂停/清空/停止、截断与错误提示、对话框行为。

## CLI 入口（D5）

- `edgessh processes [snapshot] <host> [--json] [--watch]` 与 `edgessh logs <host> <pid> [--lines N] [--follow] [--source auto|journal|file] [--path P] [--json]` 复用 `POST /api/connect` 的 `mode=connect`（`connect` 动作）与 `process_attach` 下发的 `/api/processes` 附件 WebSocket（服务端要求 `manage` 动作）；只发送 `process_start`、`process_logs` 与 `process_logs_stop`，不提供 `process_kill` 等写操作。`logs --json` 输出 NDJSON `start`/`chunk`/`end` 事件；`--follow` 下 Ctrl+C/SIGTERM 先发送 `process_logs_stop` 再干净退出；错误码 `invalid_request`/`path_not_allowed` 映射 `usage` 2，其余服务端日志错误映射 `remote` 4。
