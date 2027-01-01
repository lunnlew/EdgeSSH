import {
  MCP_AUDIT_DEFAULT_LIMIT, MCP_AUDIT_MAX_ACTIONS, MCP_AUDIT_MAX_LIMIT, MCP_AUDIT_MAX_OFFSET,
  MCP_DEFAULT_EXEC_TIMEOUT_MS, MCP_DEFAULT_SFTP_TIMEOUT_MS, MCP_EXEC_MAX_STDIN_BYTES, MCP_MAX_HOSTS_PROBE,
  MCP_HISTORY_DEFAULT_LIMIT, MCP_HISTORY_DETAIL_MAX_BYTES, MCP_HISTORY_HOST_OUTPUT_BYTES, MCP_HISTORY_MAX_LIMIT,
  MCP_HISTORY_MAX_OFFSET,
  MCP_KEYCHAIN_CERTIFICATE_MAX_BYTES, MCP_KEYCHAIN_DEFAULT_LIMIT, MCP_KEYCHAIN_MAX_LIMIT, MCP_KEYCHAIN_MAX_OFFSET,
  MCP_FOLDER_EXPORTS_DEFAULT_LIMIT, MCP_FOLDER_EXPORTS_MAX_LIMIT,
  MCP_KEYCHAIN_PUBLIC_KEY_MAX_BYTES, MCP_MAX_SESSION_AUDIT_LIMIT, MCP_MAX_TIMEOUT_MS, MCP_RUNBOOK_DEFAULT_CONCURRENCY,
  MCP_RUNBOOK_DEFAULT_OUTPUT_BYTES, MCP_RUNBOOK_DEFAULT_TASK_TIMEOUT_MS, MCP_RUNBOOK_DEFAULT_TOTAL_TIMEOUT_MS,
  MCP_RUNBOOK_MAX_CONCURRENCY, MCP_RUNBOOK_MAX_HOSTS, MCP_RUNBOOK_MAX_OUTPUT_BYTES,
  MCP_RUNBOOK_MAX_TASK_TIMEOUT_MS, MCP_RUNBOOK_MAX_TOTAL_TIMEOUT_MS, MCP_SFTP_MAX_FILE_BYTES,
  MCP_SNIPPET_CONTENT_MAX_BYTES, MCP_SNIPPETS_DEFAULT_LIMIT, MCP_SNIPPETS_MAX_LIMIT, MCP_SNIPPETS_MAX_OFFSET,
} from './limits';

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_SERVER_INFO = { name: 'edgessh', version: '1.0.0' } as const;

export type JsonRpcId = string | number;

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpResourceContent {
  type: 'resource';
  resource: { uri: string; mimeType: string; blob: string };
}

export type McpContent = McpTextContent | McpResourceContent;

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export const MCP_JSONRPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  unauthorized: -32001,
  forbidden: -32003,
  notFound: -32004,
} as const;

const hostId = {
  type: 'string',
  description: 'Saved host UUID from the hosts tool.',
};
const timeoutMs = {
  type: 'integer',
  minimum: 1000,
  maximum: MCP_MAX_TIMEOUT_MS,
  description: 'Optional operation timeout in milliseconds.',
};

const execTool: McpToolDefinition = {
  name: 'exec',
  description: 'Run one non-interactive shell command on a saved host over SSH and return stdout, stderr and exit status. Each call opens a fresh one-shot SSH session; use the hosts tool first to find a hostId. Output is limited to 2 MiB and stdin to 512 KiB.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      command: { type: 'string', minLength: 1, maxLength: 4096, description: 'Single shell command passed to the remote login shell; may contain newlines but not NUL.' },
      stdin: { type: 'string', description: 'Optional UTF-8 standard input; EOF is sent after it.' },
      timeoutMs: { ...timeoutMs, description: 'Optional command timeout in milliseconds (default 60000).' },
      env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional SSH environment variables (subject to remote AcceptEnv).' },
    },
    required: ['hostId', 'command'],
    additionalProperties: false,
  },
};

const lsTool: McpToolDefinition = {
  name: 'ls',
  description: 'List a remote directory over SFTP on a saved host. Returns entries with name, type, size, mtime and permissions.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Remote directory path (default "." for the login directory).' },
      timeoutMs: { ...timeoutMs, description: 'Optional SFTP timeout in milliseconds (default 120000).' },
    },
    required: ['hostId'],
    additionalProperties: false,
  },
};

const readTool: McpToolDefinition = {
  name: 'read',
  description: 'Read a remote UTF-8 text file over SFTP (max 2 MiB, rejects binary/non-UTF-8 files) and return its text content.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Remote file path.' },
      timeoutMs: { ...timeoutMs, description: 'Optional SFTP timeout in milliseconds (default 120000).' },
    },
    required: ['hostId', 'path'],
    additionalProperties: false,
  },
};

const getTool: McpToolDefinition = {
  name: 'get',
  description: 'Download a remote file over SFTP (max 4 MiB) and return it as an MCP resource with base64 data.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Remote file path.' },
      timeoutMs: { ...timeoutMs, description: 'Optional SFTP timeout in milliseconds (default 120000).' },
    },
    required: ['hostId', 'path'],
    additionalProperties: false,
  },
};

const putTool: McpToolDefinition = {
  name: 'put',
  description: `Upload a single file over SFTP (max ${MCP_SFTP_MAX_FILE_BYTES} bytes). Content is UTF-8 text by default or base64 when encoding="base64"; overwrite defaults to false and refuses to replace an existing file.`,
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Remote destination path.' },
      content: { type: 'string', description: 'File content as UTF-8 text, or base64 when encoding is "base64".' },
      encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Content encoding (default "utf8").' },
      overwrite: { type: 'boolean', description: 'Replace an existing regular file (default false).' },
      timeoutMs: { ...timeoutMs, description: 'Optional SFTP timeout in milliseconds (default 120000).' },
    },
    required: ['hostId', 'path', 'content'],
    additionalProperties: false,
  },
};

const forwardTool: McpToolDefinition = {
  name: 'forward',
  description: 'Save a port-forwarding rule for a saved host. Remote MCP is stateless, so this creates a rule (usable from the EdgeSSH web Forward page) instead of holding a live tunnel; the token needs the connect action and host scope.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      port: { type: 'integer', minimum: 1, maximum: 65535, description: 'Remote TCP port on the host.' },
      mode: { type: 'string', enum: ['trusted', 'isolated'], description: 'Forwarding preview mode (default "isolated").' },
      name: { type: 'string', minLength: 1, maxLength: 80, description: 'Optional rule name.' },
    },
    required: ['hostId', 'port'],
    additionalProperties: false,
  },
};

const hostsTool: McpToolDefinition = {
  name: 'hosts',
  description: 'List saved hosts visible to the current CLI token, or inspect one host by hostId. Set probe=true to TCP-probe reachability (up to the first 10 hosts when listing). Never returns credentials.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId: { ...hostId, description: 'Optional saved host UUID; when omitted all hosts in token scope are listed.' },
      probe: { type: 'boolean', description: 'Optionally probe TCP reachability (default false).' },
    },
    additionalProperties: false,
  },
};

const sessionTool: McpToolDefinition = {
  name: 'session',
  description: 'Inspect the current CLI token scope, recent session.create records and recent audit entries. Requires the manage action (which only applies to all-host tokens).',
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: MCP_MAX_SESSION_AUDIT_LIMIT, description: 'Number of recent audit entries to return (default 20).' },
    },
    additionalProperties: false,
  },
};

const runbookTool: McpToolDefinition = {
  name: 'runbook',
  description: `Run one command or a saved runbook across 1-${MCP_RUNBOOK_MAX_HOSTS} hosts in one call (server-side equivalent of POST /api/batch/exec / CLI edgessh runbook). Hosts accept UUIDs or unique saved names; the token host scope always applies. Returns per-host stdout/stderr/exitCode plus a summary. Dangerous commands are rejected with isError unless confirmDangerous=true (or a step-up token path), and every rejection or run writes a dangerous_command audit entry.`,
  inputSchema: {
    type: 'object',
    properties: {
      hostIds: {
        type: 'array',
        items: { type: 'string', description: 'Host UUID or unique saved host name.' },
        minItems: 1,
        maxItems: MCP_RUNBOOK_MAX_HOSTS,
        description: `Target hosts (ID or unique name), 1-${MCP_RUNBOOK_MAX_HOSTS} entries. Out-of-scope host IDs are rejected with 403; unknown or out-of-scope names resolve to 404.`,
      },
      command: { type: 'string', minLength: 1, maxLength: 4096, description: 'Single shell command template executed on every host; provide exactly one of command / runbookId.' },
      runbookId: { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$', description: 'Saved runbook (snippet) UUID to execute instead of an inline command; provide exactly one of command / runbookId.' },
      params: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional runbook template parameters (string values; substituted via {{params.name}}).' },
      concurrency: { type: 'integer', minimum: 1, maximum: MCP_RUNBOOK_MAX_CONCURRENCY, description: `Hosts executed in parallel (1-${MCP_RUNBOOK_MAX_CONCURRENCY}, default ${MCP_RUNBOOK_DEFAULT_CONCURRENCY}).` },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: MCP_RUNBOOK_MAX_TOTAL_TIMEOUT_MS, description: `Total batch timeout in milliseconds (default ${MCP_RUNBOOK_DEFAULT_TOTAL_TIMEOUT_MS}).` },
      taskTimeoutMs: { type: 'integer', minimum: 1000, maximum: MCP_RUNBOOK_MAX_TASK_TIMEOUT_MS, description: `Per-host task timeout in milliseconds (default ${MCP_RUNBOOK_DEFAULT_TASK_TIMEOUT_MS}).` },
      maxOutputBytes: { type: 'integer', minimum: 1, maximum: MCP_RUNBOOK_MAX_OUTPUT_BYTES, description: `Per-host captured output cap in bytes (default ${MCP_RUNBOOK_DEFAULT_OUTPUT_BYTES}).` },
      confirmDangerous: { type: 'boolean', description: 'Explicit confirmation for dangerous commands (rm -rf, shutdown, fork bombs, ...). Default false: dangerous plans are refused with isError and audited.' },
    },
    required: ['hostIds'],
    additionalProperties: false,
  },
};

const healthTool: McpToolDefinition = {
  name: 'health',
  description: 'Read-only host health history for one saved host: availability ratios, latency aggregates and offline events (same data as GET /api/host-health/<hostId>). Supports 24h/7d/30d/90d ranges; token host scope applies.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId,
      range: { type: 'string', enum: ['24h', '7d', '30d', '90d'], description: 'History window (default "7d").' },
    },
    required: ['hostId'],
    additionalProperties: false,
  },
};

const recordingsTool: McpToolDefinition = {
  name: 'recordings',
  description: 'Read-only list of unexpired terminal/exec recording metadata (id, host, mode, status, size, timestamps). Never returns replay events or content; token host scope applies.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId: { ...hostId, description: 'Optional host UUID to filter recordings by host; must be inside the token scope.' },
    },
    additionalProperties: false,
  },
};

const auditTool: McpToolDefinition = {
  name: 'audit',
  description: `Read-only account audit log query with the same semantics as GET /api/audit: filter by action types and a from/to time window (closed interval, ISO 8601 or Unix seconds), paginated. Entries contain action, target type/id, timestamp and source category only — never commands, paths or content.`,
  inputSchema: {
    type: 'object',
    properties: {
      actions: {
        type: 'array',
        items: { type: 'string', description: 'Audit action name, e.g. "session.create" or "mcp.tool.call".' },
        minItems: 1,
        maxItems: MCP_AUDIT_MAX_ACTIONS,
        description: 'Optional action filter; unknown action names are rejected.',
      },
      from: { type: 'string', maxLength: 40, description: 'Lower bound (inclusive), ISO 8601 timestamp or Unix seconds.' },
      to: { type: 'string', maxLength: 40, description: 'Upper bound (inclusive), ISO 8601 timestamp or Unix seconds.' },
      limit: { type: 'integer', minimum: 1, maximum: MCP_AUDIT_MAX_LIMIT, description: `Entries per page, 1-${MCP_AUDIT_MAX_LIMIT} (default ${MCP_AUDIT_DEFAULT_LIMIT}).` },
      offset: { type: 'integer', minimum: 0, maximum: MCP_AUDIT_MAX_OFFSET, description: 'Pagination offset (default 0).' },
    },
    additionalProperties: false,
  },
};

const historyTool: McpToolDefinition = {
  name: 'history',
  description: `Read batch execution history (GET /api/batch/history). Without jobId, list jobs with limit/offset; with jobId, return its per-host results. Each job carries scheduledJobId (the scheduled task id, or null for manual batch runs). Scoped tokens only see jobs whose hosts are all in scope; mixed-scope details return 403 and unknown/cross-account jobs return 404. Stored stdout/stderr already use C2 truncated summaries. MCP further caps each stream at ${MCP_HISTORY_HOST_OUTPUT_BYTES} bytes initially and the serialized detail at ${MCP_HISTORY_DETAIL_MAX_BYTES} bytes; mcpResponse and per-host mcpTruncated explicitly report additional truncation. This tool never purges expired rows.`,
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$', description: 'Optional batch job UUID. Omit to list; provide to inspect one job (limit/offset are list-only).' },
      limit: { type: 'integer', minimum: 1, maximum: MCP_HISTORY_MAX_LIMIT, description: `List page size, 1-${MCP_HISTORY_MAX_LIMIT} (default ${MCP_HISTORY_DEFAULT_LIMIT}).` },
      offset: { type: 'integer', minimum: 0, maximum: MCP_HISTORY_MAX_OFFSET, description: 'List pagination offset (default 0).' },
    },
    additionalProperties: false,
  },
};

const scheduledTool: McpToolDefinition = {
  name: 'scheduled',
  description: 'Read scheduled batch jobs (GET /api/scheduled/jobs). Without jobId, list jobs with limit/offset; with jobId, return its schedule (interval, cron or one-shot once), hostIds, decrypted command/runbook parameters, recentRuns (last 10 runs) and stats7d (7-day success rate/counts). Scoped tokens only see jobs whose hosts are all in scope; mixed-scope details return 403 and unknown/cross-account jobs return 404. This tool is read-only and never creates, updates, toggles or runs a job.',
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$', description: 'Optional scheduled job UUID. Omit to list; provide to inspect one job (limit/offset are list-only).' },
      limit: { type: 'integer', minimum: 1, maximum: MCP_HISTORY_MAX_LIMIT, description: `List page size, 1-${MCP_HISTORY_MAX_LIMIT} (default ${MCP_HISTORY_DEFAULT_LIMIT}).` },
      offset: { type: 'integer', minimum: 0, maximum: MCP_HISTORY_MAX_OFFSET, description: 'List pagination offset (default 0).' },
    },
    additionalProperties: false,
  },
};

const scheduledRunTool: McpToolDefinition = {
  name: 'scheduled_run',
  description: 'Manually run one existing scheduled batch job now (POST /api/scheduled/jobs/<jobId>/run), returning its status and runJobId for the history tool. Requires the manage action (an all-host token), exactly like REST. Unknown or cross-account jobs return 404.',
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$', description: 'Scheduled job UUID to run immediately.' },
    },
    required: ['jobId'],
    additionalProperties: false,
  },
};

const opsTool: McpToolDefinition = {
  name: 'ops',
  description: 'Read the operations status summary (GET /api/ops/status): token-scoped host health, recent offline events, certificate expiry counts, cron task state and scheduled task state (scheduledTasks, scoped to the account and token hosts). Takes no arguments; does not probe hosts, call a Durable Object or write application data.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const backupsTool: McpToolDefinition = {
  name: 'backups',
  description: 'Read cloud backup status (GET /api/backups): enabled/configured flags, interval/retention configuration summary and the 20 most recent backup metadata records (including failures). Takes no arguments. Deliberately has no download or manual-trigger operation; those large-response and step-up/manage boundaries remain in REST/web.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const UUID_PATTERN = '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$';

const snippetsTool: McpToolDefinition = {
  name: 'snippets',
  description: `Read-only access to the account's saved snippets (same records as GET /api/runbooks and /api/snippets; account-isolated). Without id, list paginated metadata summaries (id, name, hasCommand/hasRunbook, byte sizes, updatedAt); with id, return one snippet's command/runbook text, each field capped at ${MCP_SNIPPET_CONTENT_MAX_BYTES} bytes with explicit truncation flags. Never returns credentials and never creates, updates or deletes snippets; unlike the web first-load seeding it does not write default snippets. Requires the read token action.`,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', pattern: UUID_PATTERN, description: 'Optional snippet UUID to read; omit to list snippets.' },
      limit: { type: 'integer', minimum: 1, maximum: MCP_SNIPPETS_MAX_LIMIT, description: `List page size, 1-${MCP_SNIPPETS_MAX_LIMIT} (default ${MCP_SNIPPETS_DEFAULT_LIMIT}).` },
      offset: { type: 'integer', minimum: 0, maximum: MCP_SNIPPETS_MAX_OFFSET, description: 'List pagination offset (default 0).' },
    },
    additionalProperties: false,
  },
};

const keychainTool: McpToolDefinition = {
  name: 'keychain',
  description: `Read-only keychain metadata overview: key id, name, public key, fingerprint, certificate presence and updatedAt, with optional pagination or a single keyId. Never returns private keys, passphrases or exported key material; creating, editing, deleting and exporting private keys remain in REST/web with manage/step-up. Public keys are capped at ${MCP_KEYCHAIN_PUBLIC_KEY_MAX_BYTES} bytes and certificate detail at ${MCP_KEYCHAIN_CERTIFICATE_MAX_BYTES} bytes with explicit truncation flags; account-isolated and never writes D1. Requires the read token action.`,
  inputSchema: {
    type: 'object',
    properties: {
      keyId: { type: 'string', pattern: UUID_PATTERN, description: 'Optional keychain key UUID to inspect; omit to list keys.' },
      limit: { type: 'integer', minimum: 1, maximum: MCP_KEYCHAIN_MAX_LIMIT, description: `List page size, 1-${MCP_KEYCHAIN_MAX_LIMIT} (default ${MCP_KEYCHAIN_DEFAULT_LIMIT}).` },
      offset: { type: 'integer', minimum: 0, maximum: MCP_KEYCHAIN_MAX_OFFSET, description: 'List pagination offset (default 0).' },
    },
    additionalProperties: false,
  },
};

const alertChannelsTool: McpToolDefinition = {
  name: 'alert_channels',
  description: 'Read-only alert channel overview (GET /api/alert-channels): returns channels with maskedUrl/urlHost/hasToken (never the full webhook URL or token), supported events/types and the per-account channel limit. Provide id to inspect one channel, or routes=true to read the event-to-channel mapping (GET /api/alert-routes). Account-isolated; unknown or cross-account ids return 404. Requires the read token action and never creates, updates, tests or deletes channels.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', pattern: UUID_PATTERN, description: 'Optional alert channel UUID to inspect; omit to list channels.' },
      routes: { type: 'boolean', description: 'Return the event-to-channel mapping from GET /api/alert-routes instead of the channel list (default false).' },
    },
    additionalProperties: false,
  },
};

const folderExportsTool: McpToolDefinition = {
  name: 'folder_exports',
  description: `Read-only background folder export task metadata (GET /api/folder-exports): status, progress, sizes and timestamps only — never download content or ZIP data. Without id, list unexpired tasks filtered by token host scope (optional hostId must be in scope, limit 1-${MCP_FOLDER_EXPORTS_MAX_LIMIT} default ${MCP_FOLDER_EXPORTS_DEFAULT_LIMIT}) with total; with id, inspect one task (out-of-scope host 403, unknown/cross-account 404). Requires the read token action.`,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', pattern: UUID_PATTERN, description: 'Optional export task UUID to inspect; omit to list tasks.' },
      hostId: { ...hostId, description: 'Optional host UUID to filter the task list; must be inside the token scope.' },
      limit: { type: 'integer', minimum: 1, maximum: MCP_FOLDER_EXPORTS_MAX_LIMIT, description: `List page size, 1-${MCP_FOLDER_EXPORTS_MAX_LIMIT} (default ${MCP_FOLDER_EXPORTS_DEFAULT_LIMIT}).` },
    },
    additionalProperties: false,
  },
};

const forwardRulesTool: McpToolDefinition = {
  name: 'forward_rules',
  description: 'Read-only saved port-forwarding rule metadata (GET /api/forward-rules): id, name, hostId, port, mode and updatedAt only — never credentials or live tunnel state. Results are filtered by token host scope; an optional hostId must be inside the scope (403 otherwise). Requires the read token action and never creates, updates or deletes rules.',
  inputSchema: {
    type: 'object',
    properties: {
      hostId: { ...hostId, description: 'Optional host UUID to filter rules by host; must be inside the token scope.' },
    },
    additionalProperties: false,
  },
};

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  execTool, lsTool, readTool, getTool, putTool, forwardTool, hostsTool, sessionTool,
  runbookTool, healthTool, recordingsTool, auditTool, historyTool, scheduledTool, scheduledRunTool, opsTool, backupsTool,
  snippetsTool, keychainTool, alertChannelsTool, folderExportsTool, forwardRulesTool,
];

export const MCP_TOOL_NAMES = new Set(MCP_TOOLS.map((tool) => tool.name));

export const MCP_TOOL_LIMITS = {
  execDefaultTimeoutMs: MCP_DEFAULT_EXEC_TIMEOUT_MS,
  execMaxStdinBytes: MCP_EXEC_MAX_STDIN_BYTES,
  sftpDefaultTimeoutMs: MCP_DEFAULT_SFTP_TIMEOUT_MS,
  sftpMaxFileBytes: MCP_SFTP_MAX_FILE_BYTES,
  maxHostsProbe: MCP_MAX_HOSTS_PROBE,
  maxSessionAuditLimit: MCP_MAX_SESSION_AUDIT_LIMIT,
  runbookMaxHosts: MCP_RUNBOOK_MAX_HOSTS,
  runbookMaxConcurrency: MCP_RUNBOOK_MAX_CONCURRENCY,
  runbookMaxOutputBytes: MCP_RUNBOOK_MAX_OUTPUT_BYTES,
  runbookMaxTotalTimeoutMs: MCP_RUNBOOK_MAX_TOTAL_TIMEOUT_MS,
  runbookMaxTaskTimeoutMs: MCP_RUNBOOK_MAX_TASK_TIMEOUT_MS,
  auditMaxLimit: MCP_AUDIT_MAX_LIMIT,
  historyMaxLimit: MCP_HISTORY_MAX_LIMIT,
  historyMaxOffset: MCP_HISTORY_MAX_OFFSET,
  historyHostOutputBytes: MCP_HISTORY_HOST_OUTPUT_BYTES,
  historyDetailMaxBytes: MCP_HISTORY_DETAIL_MAX_BYTES,
  snippetsDefaultLimit: MCP_SNIPPETS_DEFAULT_LIMIT,
  snippetsMaxLimit: MCP_SNIPPETS_MAX_LIMIT,
  snippetContentMaxBytes: MCP_SNIPPET_CONTENT_MAX_BYTES,
  keychainDefaultLimit: MCP_KEYCHAIN_DEFAULT_LIMIT,
  keychainMaxLimit: MCP_KEYCHAIN_MAX_LIMIT,
  keychainPublicKeyMaxBytes: MCP_KEYCHAIN_PUBLIC_KEY_MAX_BYTES,
  keychainCertificateMaxBytes: MCP_KEYCHAIN_CERTIFICATE_MAX_BYTES,
  folderExportsDefaultLimit: MCP_FOLDER_EXPORTS_DEFAULT_LIMIT,
  folderExportsMaxLimit: MCP_FOLDER_EXPORTS_MAX_LIMIT,
} as const;

export function rpcResult(id: JsonRpcId | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

export function rpcError(id: JsonRpcId | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function selectProtocolVersion(requested: unknown): string {
  return typeof requested === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_PROTOCOL_VERSIONS[0];
}
