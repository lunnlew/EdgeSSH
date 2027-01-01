/** Remote MCP 工具调用的资源上限：免费套餐下控制单次请求的内存、响应与 Durable Object 存活时间。 */
export const MCP_EXEC_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MCP_EXEC_MAX_STDIN_BYTES = 512 * 1024;
export const MCP_SFTP_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MCP_DEFAULT_EXEC_TIMEOUT_MS = 60_000;
export const MCP_DEFAULT_SFTP_TIMEOUT_MS = 120_000;
export const MCP_MAX_TIMEOUT_MS = 600_000;
export const MCP_MAX_BODY_BYTES = 8 * 1024 * 1024;
export const MCP_MAX_SESSION_AUDIT_LIMIT = 50;
export const MCP_MAX_HOSTS_PROBE = 10;

/**
 * runbook 工具（批量执行）上限：镜像 backend/batch-exec.ts 的 BATCH_* 常量，
 * 服务端强制校验仍以 batchRoute / /batch-exec DO 为准，这里只约束 MCP 入参提示与默认值。
 */
export const MCP_RUNBOOK_MAX_HOSTS = 20;
export const MCP_RUNBOOK_MAX_CONCURRENCY = 5;
export const MCP_RUNBOOK_DEFAULT_CONCURRENCY = 4;
export const MCP_RUNBOOK_MAX_OUTPUT_BYTES = 256 * 1024;
export const MCP_RUNBOOK_DEFAULT_OUTPUT_BYTES = 64 * 1024;
export const MCP_RUNBOOK_MAX_TOTAL_TIMEOUT_MS = 600_000;
export const MCP_RUNBOOK_DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
export const MCP_RUNBOOK_MAX_TASK_TIMEOUT_MS = 300_000;
export const MCP_RUNBOOK_DEFAULT_TASK_TIMEOUT_MS = 30_000;

/** audit 工具分页上限：与 /api/audit 的 AUDIT_MAX_PAGE_SIZE / AUDIT_MAX_OFFSET 一致，默认返回更小的页。 */
export const MCP_AUDIT_MAX_LIMIT = 200;
export const MCP_AUDIT_DEFAULT_LIMIT = 20;
export const MCP_AUDIT_MAX_OFFSET = 100_000;
export const MCP_AUDIT_MAX_ACTIONS = 20;

/** history 工具与 REST 一致的分页边界。 */
export const MCP_HISTORY_DEFAULT_LIMIT = 20;
export const MCP_HISTORY_MAX_LIMIT = 50;
export const MCP_HISTORY_MAX_OFFSET = 10_000;
/**
 * 历史详情在 C2 每流 32 KiB 持久化摘要之上再做 MCP 传输限幅。
 * 每流先降至 8 KiB；若转义后的完整 JSON 仍超过 256 KiB，适配层会继续收紧并显式标记。
 */
export const MCP_HISTORY_HOST_OUTPUT_BYTES = 8 * 1024;
export const MCP_HISTORY_DETAIL_MAX_BYTES = 256 * 1024;

/**
 * snippets / keychain 只读工具上限：
 * 列表分页避免一次返回整个账户数据；详情内容与证书/公钥按字节截断并显式标记。
 */
export const MCP_SNIPPETS_DEFAULT_LIMIT = 20;
export const MCP_SNIPPETS_MAX_LIMIT = 50;
export const MCP_SNIPPETS_MAX_OFFSET = 10_000;
export const MCP_SNIPPET_CONTENT_MAX_BYTES = 16 * 1024;
export const MCP_KEYCHAIN_DEFAULT_LIMIT = 50;
export const MCP_KEYCHAIN_MAX_LIMIT = 100;
export const MCP_KEYCHAIN_MAX_OFFSET = 10_000;
export const MCP_KEYCHAIN_PUBLIC_KEY_MAX_BYTES = 4 * 1024;
export const MCP_KEYCHAIN_CERTIFICATE_MAX_BYTES = 8 * 1024;

/** folder_exports 只读工具列表页大小上限（REST 路由本身最多返回 100 条）。 */
export const MCP_FOLDER_EXPORTS_DEFAULT_LIMIT = 20;
export const MCP_FOLDER_EXPORTS_MAX_LIMIT = 50;
