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
