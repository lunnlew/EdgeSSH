import {
  MCP_DEFAULT_EXEC_TIMEOUT_MS, MCP_DEFAULT_SFTP_TIMEOUT_MS, MCP_EXEC_MAX_STDIN_BYTES, MCP_MAX_HOSTS_PROBE,
  MCP_MAX_SESSION_AUDIT_LIMIT, MCP_MAX_TIMEOUT_MS, MCP_SFTP_MAX_FILE_BYTES,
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

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  execTool, lsTool, readTool, getTool, putTool, forwardTool, hostsTool, sessionTool,
];

export const MCP_TOOL_NAMES = new Set(MCP_TOOLS.map((tool) => tool.name));

export const MCP_TOOL_LIMITS = {
  execDefaultTimeoutMs: MCP_DEFAULT_EXEC_TIMEOUT_MS,
  execMaxStdinBytes: MCP_EXEC_MAX_STDIN_BYTES,
  sftpDefaultTimeoutMs: MCP_DEFAULT_SFTP_TIMEOUT_MS,
  sftpMaxFileBytes: MCP_SFTP_MAX_FILE_BYTES,
  maxHostsProbe: MCP_MAX_HOSTS_PROBE,
  maxSessionAuditLimit: MCP_MAX_SESSION_AUDIT_LIMIT,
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
