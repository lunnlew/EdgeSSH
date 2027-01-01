# MCP 工具补齐：批量执行与只读运维查询（C1）

Remote MCP 此前只有 8 个工具（`exec`/`ls`/`read`/`get`/`put`/`forward`/`hosts`/`session`），全部是单主机、一次性操作。本能力把工具数补到 12 个：新增批量执行工具 `runbook` 与三个只读运维查询工具 `health`、`recordings`、`audit`，让 AI Agent 在令牌主机范围内具备「批量跑命令 + 查健康/录制/审计」能力，并与 CLI `edgessh runbook`、`POST /api/batch/exec` 形成服务端等价通道。前端不涉及，后端不新增存储表。

> 后续波次继续补充只读工具：C3 新增 `snippets`/`keychain`，D6 新增 `alert_channels`/`folder_exports`/`forward_rules`，当前共 22 个工具（完整列表见 [MCP 使用文档](/usage/mcp)）。

## runbook：批量执行（复用 batch-exec 通道）

`runbook` 接收 `hostIds`（1–20 台，主机 ID 或唯一名称）加 `command` 或 `runbookId` 二选一，以及 `params`、`concurrency`（1–5）、`timeoutMs`、`taskTimeoutMs`、`maxOutputBytes` 与 `confirmDangerous`。服务端把参数转换后内部调用既有 `batchRoute`（`POST /api/batch/exec` 的处理函数），因此完整复用：

- 授权：工具要求 `exec` 令牌操作；主机选择器只在令牌 `hostIds` 范围内解析。范围外的主机 ID 在 MCP 层显式返回 403（与 `hosts` 工具一致），范围外或未知的名称保持 404，不泄露存在性。
- 危险命令：沿用「显式 `confirmDangerous` 参数 + 审计」策略。默认拒绝——返回 `isError: true` 的工具结果，不静默执行，并写入 `dangerous_command` 审计；`confirmDangerous: true` 放行并同样写审计；账户启用 MFA（TOTP 或 Passkey）时 MCP 无法携带 step-up 令牌，危险命令一律拒绝。
- 执行与聚合：单次调用进入单个 Durable Object 的 `/batch-exec` 入口并行执行，D1 聚合写入 `batch.exec`、`batch.exec.host_ok`、`batch.exec.host_failed` 审计；响应按主机聚合 `stdout`/`stderr`/`exitCode`/`durationMs` 并附 `summary`。
- 限流：MCP 端点在令牌校验前按 IP 维度限流（`mcp`，120 次/分钟）、鉴权后按账号维度限流（`mcp-token`，60 次/分钟），超限返回 HTTP 429 + `Retry-After`；`runbook` 额外复用 batch-exec 限流规则（20 次/分钟，ip + account 维度），在写审计与调用 DO 之前检查。

`src/mcp/limits.ts` 补充了 runbook 的主机数/并发/输出/超时上限常量（镜像 `backend/batch-exec.ts` 的 `BATCH_*`，强制校验仍以 batchRoute 为准）。

## health / recordings / audit：只读运维查询

三个工具都只要求 `read` 令牌操作，且完全复用既有路由语义：

- `health`（`hostId` + `range`）：先按令牌范围校验主机（范围外 403），再复用 `GET /api/host-health/<hostId>` 的历史聚合查询——只走 D1 索引读，不写 D1、不调用聚合 DO；主机不存在或属于其他账号返回 404。
- `recordings`（可选 `hostId`）：复用 `/api/recordings` 列表路由，只返回未过期录制的元数据（列表结果已按令牌范围过滤），不返回回放事件或正文；指定 `hostId` 时先做范围校验（403）再按主机过滤。
- `audit`（`actions` + `from`/`to` + `limit`/`offset`）：复用 `GET /api/audit` 的动作白名单校验、闭区间时间窗与分页语义，动作名或时间格式非法时返回参数错误（`-32602`）。

## 审计与安全边界

- 每次工具调用（`tools/call`）在执行前写入 `mcp.tool.call` 审计，来源 `cli:<令牌名称>`，只记录工具名，不含命令、路径、内容或参数。
- 只读工具不产生新的存储写入（`audit` 的保留窗口同步与 `/api/audit` 完全一致，`recordings` 的过期清理沿用在列表时执行的既有行为）。
- 客户端只能传 `hostId`/`hostIds` 选择器，目标地址、端口与凭据始终来自服务端保存的主机配置。

## 实现位置

- 工具 schema 与上限常量：`src/mcp/protocol.ts`、`src/mcp/limits.ts`
- 路由映射与执行：`src/mcp/server.ts`（`TOOL_ACTIONS`：runbook→exec，health/recordings/audit→read）
- 复用路径：`src/accounts/batch.ts`、`src/health/host-health-route.ts`、`src/accounts/recording.ts`、`src/accounts/audit.ts`、`src/rate-limit.ts`
- 测试：`tests/mcp.test.ts`、`tests/batch-route.test.ts`
- 文档：`docs/usage/mcp.md`
