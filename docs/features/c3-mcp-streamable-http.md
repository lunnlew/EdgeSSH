# Remote MCP 的 Streamable HTTP / SSE 传输与发现元数据（C3）

Remote MCP 原先只支持 `POST /mcp` 的单一 JSON 响应（`Content-Type` 仅接受 `application/json`/`application/jsonrpc`），没有 Streamable HTTP（MCP 2025-03-26）的 `Accept` 协商、GET SSE、`MCP-Protocol-Version` 协议版本头、`Mcp-Session-Id` 语义，也没有 RFC 9728 的 `/.well-known/oauth-protected-resource` 发现元数据与 401 的 `WWW-Authenticate: Bearer resource_metadata=...` 指引，部分远程 MCP 客户端因此无法发现和连接。本次在不引入任何持久状态、不改变现有鉴权/限流/审计边界的前提下补齐传输协商与发现元数据，并顺带增加 `snippets`、`keychain` 两个只读工具。

## Streamable HTTP 传输（无状态）

单端点 `POST /mcp` 按 `Accept` 协商响应形式（`src/mcp/server.ts` 的 `negotiateResponseMode`）：

- `Accept` 含 `text/event-stream`（且 `q` 不低于 JSON）→ HTTP 200，`Content-Type: text/event-stream`，响应体为单条 `event: message\ndata: <JSON-RPC>\n\n`，输出后正常结束连接；工具/参数错误同样以单条 SSE 事件返回（HTTP 200）。不保持长连接，不新增 Cloudflare 超时或后台状态。
- `Accept` 含 `application/json` / `application/jsonrpc`，或未指定 / `*/*` → 保持既有 `application/json` 响应。
- `Accept` 两者都不支持（如 `text/plain`）→ HTTP 406 JSON-RPC 错误。
- JSON-RPC 通知（无 `id`，如 `notifications/initialized`）→ HTTP 202 空响应体，与 `Accept` 无关（Streamable HTTP 规范要求）。
- `GET /mcp` → HTTP 405 + `Allow: POST`（无状态服务端没有主动推送能力，不打开 GET SSE 流）。
- `DELETE /mcp` → HTTP 405 + `Allow: POST`（不维护会话，不伪造 `Mcp-Session-Id`）。
- 既有 `Content-Type` 校验（415）、Bearer CLI 令牌鉴权、S10 限流（IP 120 次/分钟 + 账号 60 次/分钟，429 + `Retry-After`）、8 MiB 请求体上限与 `mcp.tool.call` 审计保持不变。
- 协商成功后的响应统一带 `Cache-Control: no-store`、`MCP-Protocol-Version` 与 `Vary: Accept`。

协议版本：`MCP-Protocol-Version` 请求头支持 `2025-06-18`、`2025-03-26`、`2024-11-05`。合法值在响应头回显并由 `initialize` 结果协商决定；未知/空值返回 HTTP 400 JSON-RPC `-32600`；省略时兼容旧客户端，`initialize` 仍按请求体 `protocolVersion` 协商（未知版本回退最新 `2025-06-18`），其余请求默认按最新版本并在响应头回显。

## OAuth / 资源发现元数据（RFC 9728）

新增公开路由 `GET /.well-known/oauth-protected-resource` 与 path-specific 变体 `GET /.well-known/oauth-protected-resource/mcp`（`src/mcp/discovery.ts`，`src/worker.ts` 在 MCP 分支旁接入）：

```json
{
  "resource": "https://<origin>/mcp",
  "resource_name": "EdgeSSH Remote MCP",
  "resource_documentation": "https://github.com/lunnlew/EdgeSSH/blob/main/docs/usage/mcp.md",
  "authorization_servers": [],
  "bearer_methods_supported": ["header"],
  "scopes_supported": ["read", "connect", "exec", "sftp", "credentials", "manage"]
}
```

字段依据 EdgeSSH 实际认证方式如实填写：

- `resource`：MCP 端点绝对地址，`origin` 优先取 `APP_ORIGIN`（部署脚本按正式入口自动设置），未配置时回退请求 URL 的 origin；不信任 `Origin`/`Host` 头。
- `bearer_methods_supported: ["header"]`：只接受 `Authorization: Bearer <CLI 令牌>`（兼容旧 `X-MCP-Authorization`），不接受 query/表单传令牌。
- `authorization_servers: []`：EdgeSSH 不提供 MCP 专用 OAuth 授权服务器，也没有动态客户端注册（DCR）、授权码/令牌端点；CLI 令牌由网页「安全与审计 → CLI 令牌」创建，因此不伪造任何 OAuth 端点。
- `scopes_supported`：实际生效的 CLI 令牌操作名（`CLI_TOKEN_ACTIONS`），不是 OAuth 授权服务器协商的 scope。
- 路由不需要账号认证，套用 `secureResponse`/`corsResponse` 与 `Cache-Control: no-store`，仅暴露公开元数据；非 GET/HEAD 返回 405 + `Allow: GET, HEAD`。

`/mcp` 的 401 响应带 `WWW-Authenticate: Bearer realm="edgessh-mcp", resource_metadata="<origin>/.well-known/oauth-protected-resource"`，便于客户端按 RFC 9728 自动定位发现元数据（仅当 `APP_ORIGIN` 或请求 origin 可用时）。

## 只读工具补齐

新增两个只读工具（`src/mcp/protocol.ts`、`src/mcp/server.ts`，均要求 `read` 令牌操作，写入 `mcp.tool.call` 审计，不新增写接口）：

- `snippets`：只读分页列出当前账户已保存片段（`id`/`name`/`hasCommand`/`hasRunbook`/字节数/`updatedAt`），或按 `id` 读取 `command`/`runbook` 正文；账户隔离（跨账号/不存在返回 404），正文每个字段按 16 KiB UTF-8 字节上限截断并以 `truncated`/`commandTruncated`/`runbookTruncated`/`*OriginalBytes` 显式标记。列表不初始化默认片段库、不写 D1（`listSnippetsReadOnly`），也绝不创建/修改/删除片段。
- `keychain`：只读密钥链元数据概览（名称、公钥、指纹、`hasCertificate`、`updatedAt`，可分页或按 `keyId` 查看证书正文）；优先读取账户级加密元数据索引（`readMetadataIndex`，只读不回填），索引缺失/过期时只解密该密钥行并仅提取公开字段，**永不返回私钥或口令**。公钥 4 KiB、证书 8 KiB 字节上限截断并显式标记；账户隔离、不写 D1。

> 后续 D6 波次再新增 `alert_channels`、`folder_exports`、`forward_rules` 三个只读工具（均要求 `read`），当前共 22 个工具，见 [MCP 使用文档](/usage/mcp)。

## 测试与文档

- 单测：`tests/mcp.test.ts` 新增 Accept JSON/SSE 协商与 406、SSE 格式（`event: message` + `data:` 可解析）与 `q` 权重、`notifications/initialized` → 202、`GET`/`DELETE` 405、`MCP-Protocol-Version` 合法/非法、401 带 `WWW-Authenticate` 与 `resource_metadata`、`/.well-known/oauth-protected-resource` 及 `/mcp` 变体字段与 origin 回退、`snippets`/`keychain` 分页/隔离/截断/不泄露私钥与只读无写入；既有 S10 限流与 MCP 工具测试全部保留。
- 文档：`docs/usage/mcp.md`（传输协商、协议版本、发现元数据、工具表与 curl 示例）、`docs/features/c3-mcp-streamable-http.md`（本页）、`docs/development/architecture.md`、`docs/deploy/github-oauth.md`（MCP 配置说明）、`docs/reference/limits.md` 与 `docs/reference/security.md`。

## 实现位置

- 传输协商与协议版本：`src/mcp/server.ts`
- 发现元数据与 401 指引：`src/mcp/discovery.ts`
- 只读片段查询：`src/accounts/snippets.ts`（`listSnippetsReadOnly`）
- 发现路由接入：`src/worker.ts`（`/.well-known/oauth-protected-resource` 分支）
- 工具 schema 与上限：`src/mcp/protocol.ts`、`src/mcp/limits.ts`
- 测试：`tests/mcp.test.ts`
