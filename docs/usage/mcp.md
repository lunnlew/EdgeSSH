---
description: 通过 EdgeSSH Worker 的 /mcp Remote MCP 端点，用 CLI 令牌让 AI Agent 批量执行命令（runbook），并查询执行历史、定时任务、运维状态、备份状态、主机健康、会话录制与审计日志。
---

# Remote MCP（AI Agent 集成）

EdgeSSH 在 Worker 上提供无状态的 **Remote MCP**（Streamable HTTP，JSON-RPC 2.0）端点 `POST /mcp`。支持 MCP 的 AI 客户端可以携带现有 CLI 令牌直接连接，无需在本地运行 CLI 或额外部署代理；`/mcp` 是独立命名空间，不影响现有 `/api/*` 与网页工作台。

::: tip CLI 与 MCP 的关系
CLI 本身仍不是 stdio MCP Server，也不内置 AI。本地 Agent 可以继续直接调用 `edgessh` 命令；支持 Remote MCP 的客户端则连接服务端 `/mcp`，两者共用同一套主机、凭据、CLI 令牌权限与审计来源。
:::

## 使用前准备

1. 服务端使用 **GitHub OAuth 登录模式**（`AUTH_PROVIDER=github`）；Cloudflare Access 模式不创建 CLI 令牌，`/mcp` 返回 401。
2. 在网页「安全与审计 → CLI 令牌」创建令牌，按最小权限选择操作与主机范围，并妥善保存只显示一次的明文令牌。
3. 确认目标主机已在网页保存凭据并核实主机指纹；MCP 拒绝未受信任的主机密钥，不会自动接受新指纹。

CLI 令牌操作与 MCP 工具的对应关系：

| 工具 | 需要的令牌操作 | 说明 |
| --- | --- | --- |
| `exec` | `exec` | 在指定主机执行一次性命令 |
| `runbook` | `exec` | 在多台主机上批量执行命令或 runbook（复用 `/api/batch/exec` 通道） |
| `ls` / `read` / `get` / `put` | `sftp` | SFTP 列目录、读文本、下载、上传 |
| `forward` | `connect` | 保存转发规则（不保持活隧道） |
| `hosts` | `read` | 列出令牌范围内的主机及可选 TCP 探测 |
| `health` | `read` | 只读查询一台主机的健康历史聚合 |
| `recordings` | `read` | 只读列出会话/命令录制元数据 |
| `audit` | `read` | 只读查询账户审计日志（与 `/api/audit` 同语义） |
| `history` | `read` | 只读分页查询批量执行历史，或按 `jobId` 查看每主机结果 |
| `scheduled` | `read` | 只读列出定时任务，或按 `jobId` 查看任务详情 |
| `scheduled_run` | `manage` | 手动立即执行一个已存在的定时任务（与 REST 的 manage 要求一致） |
| `ops` | `read` | 只读查询令牌范围内的运维状态汇总 |
| `backups` | `read` | 只读查询备份开关、配置摘要与最近备份元数据 |
| `session` | `manage` | 查看令牌范围、最近审计与 `session.create` 记录 |

非 `read` 操作会自动包含 `read`；`manage` 仅允许全部主机令牌。非 `manage` 令牌始终受 `hostIds` 主机范围限制：MCP 工具对范围外主机 ID 返回 403（JSON-RPC `-32003`），名称选择器只在令牌范围内解析，未知或范围外名称与既有 API 一致返回 404，不泄露存在性。`history` 与 `scheduled` 采用“任务全部主机都在令牌范围内才可见”的语义：含范围外主机的任务不出现在列表，详情返回 403；未知、已过期或跨账号任务返回 404。

## 客户端配置

在支持 Streamable HTTP MCP 的客户端中添加远程服务器：

- URL：`https://<你的 EdgeSSH 站点>/mcp`
- 请求头：`Authorization: Bearer edgessh_cli_<...>`
- 传输：仅 `POST`，`Content-Type` 为 `application/json` 或 `application/jsonrpc`（可带 `; charset=utf-8`）
- 协议版本：`2025-06-18`、`2025-03-26`、`2024-11-05`（`initialize` 时协商，未知版本回退到 `2025-06-18`）
- 响应：普通 JSON 响应；JSON-RPC 通知（如 `notifications/initialized`）返回 HTTP 202 空响应体

```json
{
  "mcpServers": {
    "edgessh": {
      "type": "http",
      "url": "https://ssh.example.com/mcp",
      "headers": {
        "Authorization": "Bearer edgessh_cli_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
      }
    }
  }
}
```

不同客户端的配置字段可能略有差异，请以对应客户端文档为准。不要把令牌写进仓库、聊天记录或共享配置；优先通过环境变量注入。

## 支持的 MCP 方法

| 方法 | 说明 |
| --- | --- |
| `initialize` | 返回协议版本、`capabilities.tools` 与服务器信息 |
| `notifications/initialized` | 通知，返回 HTTP 202 空响应 |
| `ping` | 返回 `{}` |
| `tools/list` | 返回全部工具及 JSON Schema `inputSchema` |
| `tools/call` | 校验令牌、主机范围与参数后执行工具 |

## 工具说明

每个工具在 `tools/list` 中都声明 `inputSchema`（JSON Schema），当前共 17 个工具。所有工具调用只使用服务端保存的主机配置，客户端只能传 `hostId`，不能指定目标地址、端口或凭据。

| 工具 | 主要参数 | 返回与限制 |
| --- | --- | --- |
| `exec` | `hostId`、`command`，可选 `stdin`、`env`、`timeoutMs` | 文本 JSON：`stdout`、`stderr`、`exitCode`、`signal`；默认 60 秒、最长 600 秒；输出上限 2 MiB，stdin 上限 512 KiB |
| `runbook` | `hostIds`（1–20 台，ID 或唯一名称）、`command` 或 `runbookId` 二选一，可选 `params`、`concurrency`（1–5，默认 4）、`timeoutMs`（默认 120 秒）、`taskTimeoutMs`（默认 30 秒）、`maxOutputBytes`（默认 64 KiB）、`confirmDangerous` | 文本 JSON：`jobId`、按主机的 `stdout`/`stderr`/`exitCode`/`durationMs` 与 `summary`（total/ok/failed/skipped）；复用 `POST /api/batch/exec` 的授权、危险命令预检、step-up 与聚合审计路径，限流同样为 20 次/分钟（ip + account） |
| `ls` | `hostId`，可选 `path`（默认 `.`）、`timeoutMs` | 文本 JSON：目录条目、`isTruncated`；默认 120 秒 |
| `read` | `hostId`、`path`，可选 `timeoutMs` | 文本内容（UTF-8，单文件沿用 2 MiB 文本读取上限） |
| `get` | `hostId`、`path`，可选 `timeoutMs` | MCP `resource` 内容：`uri`（`edgessh://host/<hostId>/file/...`）、`mimeType` 与 base64 `blob`；单文件上限 4 MiB |
| `put` | `hostId`、`path`、`content`，可选 `encoding`（`utf8`/`base64`，默认 `utf8`）、`overwrite`（默认 `false`）、`timeoutMs` | 文本 JSON：写入路径与字节数；单文件上限 4 MiB；默认拒绝覆盖已有文件 |
| `forward` | `hostId`、`port`，可选 `mode`（`trusted`/`isolated`，默认 `isolated`）、`name` | 文本 JSON：新建的转发规则；Remote MCP 无状态，只保存规则，不保持活隧道；规则可在网页「端口转发」使用 |
| `hosts` | 可选 `hostId`、`probe` | 文本 JSON：令牌可见主机的公开元数据（不含密码/私钥/口令）；`probe=true` 时最多探测前 10 台；默认 `hostId` 不存在返回 404，范围外返回 403 |
| `health` | `hostId`，可选 `range`（`24h`/`7d`/`30d`/`90d`，默认 `7d`） | 文本 JSON：可用性比例、延迟分位、离线事件的历史聚合（与 `GET /api/host-health/<hostId>` 相同数据）；只读，不写 D1、不调用 DO |
| `recordings` | 可选 `hostId` | 文本 JSON：未过期录制的元数据列表（id、主机、模式、状态、大小、起止时间）与 `total`；只读，不含回放事件或正文 |
| `audit` | 可选 `actions`（1–20 个动作名）、`from`/`to`（ISO 8601 或 Unix 秒，闭区间）、`limit`（1–200，默认 20）、`offset` | 文本 JSON：`entries`、`total`、`hasMore`、`nextOffset`；与 `GET /api/audit` 相同的过滤与分页语义 |
| `history` | 可选 `jobId`；列表可选 `limit`（1–50，默认 20）、`offset`（0–10000） | 省略 `jobId` 返回任务摘要页；提供 `jobId` 返回任务与每主机结果。每个任务带 `scheduledJobId`（定时任务 id，手动批量执行为 `null`）；详情沿用 C2 的 `truncated` 存储截断标记，并在 MCP 侧把每流先限制为 8 KiB、完整序列化响应限制为 256 KiB；`mcpTruncated` 与 `mcpResponse.truncated` 显式声明 MCP 额外限幅。读取不清理过期任务 |
| `scheduled` | 可选 `jobId`；列表可选 `limit`（1–50，默认 20）、`offset`（0–10000） | 省略 `jobId` 返回定时任务摘要；提供 `jobId` 返回调度（`interval` / `cron` / 一次性 `once`，`once` 带 `runAt`）、主机集与解密后的命令/Runbook 引用和参数，以及 `recentRuns`（近 10 次运行）与 `stats7d`（7 天成功率/计数）。只读，不会创建、编辑、启停或执行任务 |
| `scheduled_run` | `jobId` | 文本 JSON：执行状态、汇总计数与 `runJobId`（可继续交给 `history` 查询）；仅 `manage`（全部主机）令牌可用，未知或跨账号任务返回 404 |
| `ops` | 无参数 | 文本 JSON：令牌范围内的主机健康、离线事件、证书临期汇总、巡检任务状态、存储水位（`storage`：当前账号 D1 行数估算与 R2 两桶有界计数，账号级统计）与定时任务状态（`scheduledTasks`，按账号与令牌主机范围过滤）；与 `GET /api/ops/status` 相同数据，不触发探测或 Durable Object |
| `backups` | 无参数 | 文本 JSON：备份 `enabled`/`configured`、间隔、保留份数与最近 20 条备份元数据（含失败记录）。不提供触发或下载；大响应与 step-up/manage 边界保留在 REST 和网页 |
| `session` | 可选 `limit`（1–50，默认 20） | 文本 JSON：当前令牌元数据、最近审计与 `session.create` 记录；仅 `manage` 令牌可用 |

执行失败（SSH/SFTP 错误、主机密钥不受信任、超时、超限等）以 MCP 工具结果 `isError: true` 返回（HTTP 200）；参数校验错误返回 JSON-RPC `-32602`；认证失败返回 HTTP 401，越权返回 HTTP 403，主机不存在返回 HTTP 404，限流返回 HTTP 429（附 `Retry-After`，JSON-RPC error）。端点按来源 IP 限流 120 次/分钟（令牌校验前），鉴权后按账号限流 60 次/分钟，超限均返回 429 + `Retry-After`。

## runbook 批量执行与危险命令确认

`runbook` 是 CLI `edgessh runbook` 与 `POST /api/batch/exec` 的服务端等价通道，主机数上限 20、总超时上限 600 秒、单主机输出上限 256 KiB，并复用同一限流规则（20 次/分钟）。危险命令（`rm -rf`、`shutdown`、`mkfs`、fork 炸弹等，由既有 `dangerous-command` 检测器判定）采用「显式 `confirmDangerous` 参数 + 审计」策略：

- 默认（不传或 `confirmDangerous: false`）：拒绝执行，返回 `isError: true` 的工具结果并在审计中写入 `dangerous_command` 记录，不会静默执行。
- `confirmDangerous: true`：放行执行，同样写入 `dangerous_command` 审计。
- 账户启用 MFA（TOTP 或 Passkey）后，MCP 无法完成 step-up 二次验证，危险命令一律拒绝（`isError` + `dangerous_command` 审计）；需要执行时请在网页端完成 step-up 或改用 CLI。

runbook 结果中的 `skipped` 表示因条件（`when.tags`/`hostType` 等）被跳过的步骤；所有主机的执行计划在服务端展开，客户端无法指定目标地址、端口或凭据。

## 只读运维查询

`hosts`、`health`、`recordings`、`audit`、`history`、`scheduled`、`ops`、`backups` 仅做只读查询，都需要 `read` 令牌操作（`session` 仍需 `manage`）：

- `health` 复用主机健康历史查询，`recordings` 只返回录制元数据（不返回回放事件与正文），`audit` 复用 `/api/audit` 的动作白名单、时间窗与分页语义；
- `history` 复用批量历史列表/详情并按令牌主机范围过滤（任务带 `scheduledJobId`，定时任务运行非空、手动批量为 `null`），服务端对 D1 中的敏感字段密文透明解密后返回、损坏行带 `corrupted: true`；`scheduled` 复用定时任务列表/详情（含 `recentRuns` 与 `stats7d`，支持一次性 `once` 调度）并采用同样的全主机范围语义，`ops` 复用运维状态汇总（含 `scheduledTasks`）；
- `backups` 只调用备份列表入口，返回配置摘要与最近 20 条元数据，不触发快照、不读取或下载 R2 对象。

MCP 的只读入口显式关闭 REST 读取路径中的维护写入：不清理过期历史/录制，不同步审计保留窗口，也不回填主机元数据索引。因此除每次调用必需的 `mcp.tool.call` 审计与 CLI 令牌最后使用时间的既有节流更新外，只读工具不写 D1、不调用 Durable Object；`scheduled_run` 是唯一新增的写/执行工具。跨账号数据不会出现在列表结果中，范围外详情返回 403，未知或跨账号详情返回 404。

## curl 示例

```sh
TOKEN="${EDGESSH_TOKEN:?请先设置 EDGESSH_TOKEN}"
SITE='https://ssh.example.com'

# 初始化
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}'

# 列出工具
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 列出令牌可见主机
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"hosts","arguments":{}}}'

# 在主机上执行命令
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"exec","arguments":{"hostId":"11111111-1111-4111-8111-111111111111","command":"uname -a"}}}'

# 在两台主机上批量执行命令（危险命令需显式 confirmDangerous: true）
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"runbook","arguments":{"hostIds":["11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222"],"command":"uptime","concurrency":2,"timeoutMs":30000}}}'

# 查询主机健康历史与审计日志（只读）
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"health","arguments":{"hostId":"11111111-1111-4111-8111-111111111111","range":"7d"}}}'

curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"audit","arguments":{"actions":["mcp.tool.call"],"limit":20}}}'

# 查询最近批量执行历史，再查看某个任务的每主机结果
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"history","arguments":{"limit":10}}}'

curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"history","arguments":{"jobId":"11111111-1111-4111-8111-111111111111"}}}'

# 查看定时任务、运维状态与备份状态（scheduled_run 需要 manage 令牌）
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"scheduled","arguments":{"limit":20}}}'

curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"ops","arguments":{}}}'

curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"backups","arguments":{}}}'

# 读取远程文本文件
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"read","arguments":{"hostId":"11111111-1111-4111-8111-111111111111","path":"/etc/hostname"}}}'
```

## 会话模型与 Free 套餐

- Remote MCP 是无状态的：每次 `exec` 或 SFTP 工具调用在服务端按需创建一个一次性 Durable Object 会话，复用现有 `ConnectionPipeline`、`SSHSession` 与 SFTP 控制器，调用结束即清理，不保持交互终端或长连接；每次调用都会新建一次 SSH 连接，不跨请求复用。需要持久终端、交互式会话或长期本地隧道时请使用网页工作台或 CLI。
- `runbook` 工具把多台主机的执行计划交给单个 Durable Object 的 `/batch-exec` 入口并行执行（与网页批量控制台同一条路径），D1 只聚合写入 `batch.exec` / `batch.exec.host_ok` / `batch.exec.host_failed` / `dangerous_command` 审计；批量审计经 `AUDIT_CHAIN` 原子批量追加进入账号防篡改哈希链。
- `forward` 工具只保存转发规则，不建立活隧道。
- 令牌校验复用现有 `workspace_state` 与 `cli_tokens`（2 次 D1 读，`last_used_at` 沿用 60 秒节流写）；`hosts` 只解密账户级加密元数据索引，MCP 只读模式不会回填缺失索引；`exec`/SFTP 每次按需读取目标主机密文 1 次，会话内不逐帧查 D1；`history`/`scheduled`/`ops`/`backups` 均为既有 SELECT 族查询；不新增后台任务、cron、存储表或持久化 MCP 会话。
- `scheduled_run` 复用定时任务 REST 路由，经 `ScheduledJobsDO /run` 同步执行并返回摘要，不在 MCP 层新增执行内核；需要下载备份或触发备份时请使用 REST/网页。
- 请求体上限 8 MiB；所有形状合法的工具调用都会写入 `mcp.tool.call` 审计，来源为 `cli:<令牌名称>`，仅记录工具名，不记录命令、stdin、路径、文件内容、凭据或请求体；参数结构错误在写审计前拒绝。端点在令牌校验前按 IP 限流（`mcp`，120 次/分钟）、鉴权后按账号限流（`mcp-token`，60 次/分钟，不存明文令牌）；`runbook` 在调用前额外复用 batch-exec 限流规则（20 次/分钟，ip + account 维度）。

## 安全建议

- 为不同 Agent 创建独立的 CLI 令牌，只授予需要的操作与最小主机范围，定期在网页撤销不再使用的令牌。
- 不要把令牌粘贴到对话、Issue 或仓库；使用客户端的环境变量或密钥管理功能。
- 启用 TOTP 二次验证后，MCP 工具本身不会读取主机凭据或修改安全设置；涉及敏感管理操作仍请由用户在网页完成二次验证。
- 先在测试主机验证命令与路径，修改或覆盖文件前做好备份。

## 相关文档

- [Agent CLI](/usage/agent-cli)
- [架构与安全边界](/reference/security)
- [CLI 文档](https://github.com/lunnlew/EdgeSSH/blob/main/cli/README.md)
