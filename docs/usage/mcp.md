---
description: 通过 EdgeSSH Worker 的 /mcp Remote MCP 端点，用 CLI 令牌让 AI Agent 调用 exec、SFTP、主机列表、转发规则与会话审计工具。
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
| `ls` / `read` / `get` / `put` | `sftp` | SFTP 列目录、读文本、下载、上传 |
| `forward` | `connect` | 保存转发规则（不保持活隧道） |
| `hosts` | `read` | 列出令牌范围内的主机及可选 TCP 探测 |
| `session` | `manage` | 查看令牌范围、最近审计与 `session.create` 记录 |

非 `read` 操作会自动包含 `read`；`manage` 仅允许全部主机令牌。非 `manage` 令牌始终受 `hostIds` 主机范围限制，范围外主机按 403 拒绝。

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

每个工具在 `tools/list` 中都声明 `inputSchema`（JSON Schema）。所有工具调用只使用服务端保存的主机配置，客户端只能传 `hostId`，不能指定目标地址、端口或凭据。

| 工具 | 主要参数 | 返回与限制 |
| --- | --- | --- |
| `exec` | `hostId`、`command`，可选 `stdin`、`env`、`timeoutMs` | 文本 JSON：`stdout`、`stderr`、`exitCode`、`signal`；默认 60 秒、最长 600 秒；输出上限 2 MiB，stdin 上限 512 KiB |
| `ls` | `hostId`，可选 `path`（默认 `.`）、`timeoutMs` | 文本 JSON：目录条目、`isTruncated`；默认 120 秒 |
| `read` | `hostId`、`path`，可选 `timeoutMs` | 文本内容（UTF-8，单文件沿用 2 MiB 文本读取上限） |
| `get` | `hostId`、`path`，可选 `timeoutMs` | MCP `resource` 内容：`uri`（`edgessh://host/<hostId>/file/...`）、`mimeType` 与 base64 `blob`；单文件上限 4 MiB |
| `put` | `hostId`、`path`、`content`，可选 `encoding`（`utf8`/`base64`，默认 `utf8`）、`overwrite`（默认 `false`）、`timeoutMs` | 文本 JSON：写入路径与字节数；单文件上限 4 MiB；默认拒绝覆盖已有文件 |
| `forward` | `hostId`、`port`，可选 `mode`（`trusted`/`isolated`，默认 `isolated`）、`name` | 文本 JSON：新建的转发规则；Remote MCP 无状态，只保存规则，不保持活隧道；规则可在网页「端口转发」使用 |
| `hosts` | 可选 `hostId`、`probe` | 文本 JSON：令牌可见主机的公开元数据（不含密码/私钥/口令）；`probe=true` 时最多探测前 10 台；默认 `hostId` 不存在返回 404，范围外返回 403 |
| `session` | 可选 `limit`（1–50，默认 20） | 文本 JSON：当前令牌元数据、最近审计与 `session.create` 记录；仅 `manage` 令牌可用 |

执行失败（SSH/SFTP 错误、主机密钥不受信任、超时、超限等）以 MCP 工具结果 `isError: true` 返回（HTTP 200）；参数校验错误返回 JSON-RPC `-32602`；认证失败返回 HTTP 401，越权返回 HTTP 403，主机不存在返回 HTTP 404。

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

# 读取远程文本文件
curl -sS "$SITE/mcp" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"read","arguments":{"hostId":"11111111-1111-4111-8111-111111111111","path":"/etc/hostname"}}}'
```

## 会话模型与 Free 套餐

- Remote MCP 是无状态的：每次 `exec` 或 SFTP 工具调用在服务端按需创建一个一次性 Durable Object 会话，复用现有 `ConnectionPipeline`、`SSHSession` 与 SFTP 控制器，调用结束即清理，不保持交互终端或长连接；每次调用都会新建一次 SSH 连接，不跨请求复用。需要持久终端、交互式会话或长期本地隧道时请使用网页工作台或 CLI。
- `forward` 工具只保存转发规则，不建立活隧道。
- 令牌校验复用现有 `workspace_state` 与 `cli_tokens`（2 次 D1 读，`last_used_at` 沿用 60 秒节流写）；`hosts` 只解密账户级加密元数据索引；`exec`/SFTP 每次按需读取目标主机密文 1 次，会话内不逐帧查 D1；`session` 单条 SELECT；不新增后台任务、cron 或持久化 MCP 会话。
- 请求体上限 8 MiB；所有工具调用都会写入 `mcp.tool.call` 审计，来源为 `cli:<令牌名称>`，不记录命令、stdin、路径、文件内容、凭据或请求体。

## 安全建议

- 为不同 Agent 创建独立的 CLI 令牌，只授予需要的操作与最小主机范围，定期在网页撤销不再使用的令牌。
- 不要把令牌粘贴到对话、Issue 或仓库；使用客户端的环境变量或密钥管理功能。
- 启用 TOTP 二次验证后，MCP 工具本身不会读取主机凭据或修改安全设置；涉及敏感管理操作仍请由用户在网页完成二次验证。
- 先在测试主机验证命令与路径，修改或覆盖文件前做好备份。

## 相关文档

- [Agent CLI](/usage/agent-cli)
- [架构与安全边界](/reference/security)
- [CLI 文档](https://github.com/lunnlew/EdgeSSH/blob/main/cli/README.md)
