// EdgeSSH REST/WebSocket API 路由清单与 OpenAPI 3.1 生成器（无第三方运行时依赖）。
// 该清单是与实现同步的唯一来源：scripts/gen-openapi.mjs 生成 docs/api/openapi.yaml 与
// docs/api/index.md，scripts/check-openapi.mjs 会与真实路由源码/文档产物交叉校验。

export const API_DOC_FILES = {
  yaml: 'docs/api/openapi.yaml',
  markdown: 'docs/api/index.md',
};

export const SOURCE_ROUTE_FILES = [
  'src/worker.ts',
  'src/accounts/auth-routes.ts',
  'src/accounts/hosts.ts',
  'src/accounts/snippets.ts',
  'src/accounts/keychain.ts',
  'src/accounts/audit.ts',
  'src/accounts/recording.ts',
  'src/accounts/forward-rules.ts',
  'src/accounts/cli-tokens.ts',
  'src/accounts/mesh.ts',
  'src/accounts/batch.ts',
  'src/accounts/security.ts',
  'src/backups/route.ts',
  'src/exports/folder-export.ts',
  'src/health/host-health-route.ts',
  'src/ops/ops-status.ts',
  'src/forwarding/routes.ts',
  'src/schedule/scheduled-routes.ts',
  'src/notifications/push-subscriptions.ts',
  'src/notifications/alert-channels.ts',
  'src/notifications/event-webhooks.ts',
  'src/mcp/discovery.ts',
];

export const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

export const TAGS = [
  { name: 'System', description: '健康检查、当前账号与鉴权方式约定' },
  { name: 'Auth', description: 'GitHub OAuth / CLI PKCE 登录与退出' },
  { name: 'Hosts', description: '加密主机库、凭据读取与批量操作' },
  { name: 'Sessions', description: 'SSH/SFTP/进程 WebSocket 与会话票据' },
  { name: 'Snippets', description: '片段与 Runbook' },
  { name: 'Keychain', description: 'SSH 密钥链（私钥导出需 step-up 与审计）' },
  { name: 'Recordings', description: '会话录制列表、回放与 asciicast 导出' },
  { name: 'Backups', description: '云端加密备份与一键恢复（C5/C1）' },
  { name: 'Audit', description: '审计日志、哈希链校验与 R2 归档' },
  { name: 'Forward Rules', description: '端口转发规则与导入' },
  { name: 'Host Health', description: '主机健康历史' },
  { name: 'Forwarding', description: 'HTTP/WebSocket 端口转发会话与代理入口' },
  { name: 'Scheduled Jobs', description: '定时批量任务' },
  { name: 'Batch', description: '批量执行与历史记录' },
  { name: 'Security', description: 'TOTP/Passkey/恢复码、step-up 与 Web Push 订阅' },
  { name: 'CLI Tokens', description: 'CLI 令牌管理（仅浏览器会话）' },
  { name: 'Folder Exports', description: '大目录后台导出（B2）' },
  { name: 'Ops', description: '只读运维状态汇总' },
  { name: 'Mesh', description: 'Cloudflare Mesh 节点管理' },
  { name: 'Process Logs', description: '进程监控 WebSocket 中的受限日志跟随（C10）' },
  { name: 'Alert Channels', description: '账户级告警渠道配置与事件路由（C7）' },
  { name: 'Event Subscriptions', description: '账户级审计事件 Webhook 订阅、HMAC 签名与出箱投递（D2）' },
  { name: 'MCP', description: 'Remote MCP Streamable HTTP 与 RFC 9728 发现' },
];

const json = (description, schema = { $ref: '#/components/schemas/JsonObject' }) => ({
  description,
  content: { 'application/json': { schema } },
});

const ok = (description = 'OK', schema) => (schema ? json(description, schema) : json(description));

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });

const ERROR_RESPONSES = {
  400: { $ref: '#/components/responses/BadRequest' },
  401: { $ref: '#/components/responses/Unauthorized' },
  403: { $ref: '#/components/responses/Forbidden' },
  404: { $ref: '#/components/responses/NotFound' },
  405: { $ref: '#/components/responses/MethodNotAllowed' },
  409: { $ref: '#/components/responses/Conflict' },
  413: { $ref: '#/components/responses/PayloadTooLarge' },
  415: { $ref: '#/components/responses/UnsupportedMediaType' },
  429: { $ref: '#/components/responses/RateLimited' },
  500: { $ref: '#/components/responses/InternalError' },
};

function body(schema, description = '请求体', contentType = 'application/json') {
  return { required: true, description, content: { [contentType]: { schema } } };
}

function object(properties, required = []) {
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

function param(name, location, description, schema = { type: 'string' }, required = location === 'path') {
  return { name, in: location, description, required, schema };
}


/**
 * 路由条目字段：
 * - method/path/tag/summary
 * - auth: 'either'（浏览器会话或 CLI Bearer）| 'session'（仅浏览器会话）| 'bearer' | 'public'
 * - tokenAction: CLI 令牌需要的动作（read/connect/exec/sftp/credentials/manage），null 表示不适用
 * - rateLimit: RATE_LIMIT_RULES 名称
 * - stepUp: 启用 MFA 时是否需要 X-Step-Up-Token
 * - audit: 写入的审计动作（可多个）
 * - source: 实现所在文件（校验脚本会核对文件存在）
 */
function route(method, path, options) {
  return { method: method.toLowerCase(), path, ...options };
}

export const API_ROUTES = [
  // --- System / health ---
  route('GET', '/api/health', {
    tag: 'System', summary: '健康检查', auth: 'public', source: 'src/worker.ts',
    responses: { 200: ok('服务健康状态', object({ status: { type: 'string', const: 'ok' }, runtime: { type: 'string' }, ssh: { type: 'boolean' }, authProvider: { type: 'string' } })) },
  }),
  route('GET', '/api/auth/me', {
    tag: 'System', summary: '当前账号信息', auth: 'either', tokenAction: 'any', source: 'src/worker.ts',
    responses: { 200: ok('当前账号与会话来源', object({ account: { type: 'object' }, provider: { type: 'string' } })) },
  }),
  route('GET', '/__cron', {
    tag: 'System', summary: 'Cron 触发器入口（仅 POST + x-cron-secret）', auth: 'public', source: 'src/worker.ts',
    description: '仅接受 POST、cron 参数与 x-cron-secret；未配置 CRON_SECRET 时始终拒绝，不属于常规 API 路由。',
    responses: { 200: ok('已执行'), 401: ERROR_RESPONSES[401], 405: ERROR_RESPONSES[405] },
  }),

  // --- Auth ---
  route('POST', '/api/auth/logout', {
    tag: 'Auth', summary: '退出登录并作废全部 CLI 令牌', auth: 'session', source: 'src/accounts/auth-routes.ts',
    audit: ['auth.logout'], responses: { 200: ok('已退出', object({ redirect: { type: 'string' } })) },
  }),
  route('DELETE', '/api/auth/session', {
    tag: 'Auth', summary: '仅退出当前浏览器会话（吊销当前 jti）', auth: 'session', source: 'src/accounts/auth-routes.ts',
    audit: ['auth.session_revoke'], responses: { 200: ok('当前会话已吊销', object({ ok: { type: 'boolean' }, redirect: { type: 'string' } })) },
  }),
  route('POST', '/api/cli-token', {
    tag: 'Auth', summary: 'CLI 授权码 + PKCE 兑换令牌', auth: 'public', source: 'src/accounts/auth-routes.ts',
    rateLimit: 'cliAuth', request: body(ref('CliTokenExchangeRequest')),
    responses: { 200: ok('一次性返回完整 CLI 令牌', object({ token: { type: 'string' }, id: { type: 'string' } })) },
  }),
  route('POST', '/api/auth/login/options', {
    tag: 'Auth', summary: 'GitHub 登录二次验证选项', auth: 'public', source: 'src/accounts/auth-routes.ts',
    rateLimit: 'auth', request: body(ref('JsonObject')),
    responses: { 200: ok('Passkey 验证选项') },
  }),
  route('POST', '/api/auth/login/verify', {
    tag: 'Auth', summary: 'GitHub 登录二次验证', auth: 'public', source: 'src/accounts/auth-routes.ts',
    rateLimit: 'auth', request: body(ref('JsonObject')),
    responses: { 200: ok('登录完成并设置会话 Cookie') },
  }),
  route('GET', '/auth/login', {
    tag: 'Auth', summary: 'GitHub OAuth 登录入口', auth: 'public', source: 'src/accounts/auth-routes.ts',
    rateLimit: 'auth', responses: { 302: { description: '重定向到 GitHub' }, 200: { description: 'Cloudflare 模式重定向首页' } },
  }),
  route('GET', '/auth/callback', {
    tag: 'Auth', summary: 'GitHub OAuth 回调', auth: 'public', source: 'src/accounts/auth-routes.ts',
    rateLimit: 'auth', responses: { 302: { description: '设置会话 Cookie 并跳转' }, 400: ERROR_RESPONSES[400] },
  }),
  route('GET', '/cli-auth', {
    tag: 'Auth', summary: 'CLI 授权确认页', auth: 'public', source: 'src/accounts/auth-routes.ts',
    rateLimit: 'cliAuth', responses: { 200: { description: 'HTML 授权页', content: { 'text/html': { schema: { type: 'string' } } } } },
  }),

  // --- Hosts ---
  route('GET', '/api/hosts', {
    tag: 'Hosts', summary: '列出当前账户主机', auth: 'either', tokenAction: 'read', source: 'src/accounts/hosts.ts',
    description: '支持 ETag / If-None-Match 条件请求；命中返回 304。',
    responses: {
      200: ok('主机列表', object({ hosts: { type: 'array', items: ref('Host') } })),
      304: { description: '未修改（ETag 命中）' },
    },
  }),
  route('POST', '/api/hosts', {
    tag: 'Hosts', summary: '创建主机', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostWrite', stepUp: 'update-connection-trust', audit: ['host.create'],
    request: body(ref('HostPayload')), responses: { 201: ok('已创建', object({ host: ref('Host') })), 200: ok('已创建', object({ host: ref('Host') })) },
  }),
  route('GET', '/api/hosts/export', {
    tag: 'Hosts', summary: '导出主机备份数据', auth: 'either', tokenAction: 'read', source: 'src/accounts/hosts.ts',
    responses: { 200: ok('加密备份格式数据') },
  }),
  route('POST', '/api/hosts/import', {
    tag: 'Hosts', summary: '导入主机', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostWrite', audit: ['host.import'], request: body(ref('JsonObject')),
    responses: { 200: ok('导入结果') },
  }),
  route('PATCH', '/api/hosts/bulk', {
    tag: 'Hosts', summary: '批量更新主机', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostWrite', audit: ['host.bulk_update'], request: body(ref('JsonObject')),
    responses: { 200: ok('批量更新结果') },
  }),
  route('DELETE', '/api/hosts/bulk', {
    tag: 'Hosts', summary: '批量删除主机', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostWrite', stepUp: true, request: body(ref('JsonObject')),
    responses: { 200: ok('批量删除结果') },
  }),
  route('POST', '/api/hosts/status', {
    tag: 'Hosts', summary: '批量 TCP 状态探测', auth: 'either', tokenAction: 'read', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostStatusBatch', request: body(object({ ids: { type: 'array', maxItems: 50, items: { type: 'string', format: 'uuid' } } }, ['ids'])),
    responses: { 200: ok('探测结果', object({ results: { type: 'object', additionalProperties: ref('HostStatus') } })) },
  }),
  route('GET', '/api/hosts/{id}', {
    tag: 'Hosts', summary: '获取单个主机', auth: 'either', tokenAction: 'read', source: 'src/accounts/hosts.ts',
    responses: { 200: ok('主机详情', object({ host: ref('Host') })) },
  }),
  route('PUT', '/api/hosts/{id}', {
    tag: 'Hosts', summary: '更新主机', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostWrite', stepUp: 'update-connection-trust', audit: ['host.update'], request: body(ref('HostPayload')),
    responses: { 200: ok('已更新', object({ host: ref('Host') })) },
  }),
  route('DELETE', '/api/hosts/{id}', {
    tag: 'Hosts', summary: '删除主机', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    stepUp: true, audit: ['host.delete'], responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),
  route('POST', '/api/hosts/{id}/credentials', {
    tag: 'Hosts', summary: '读取主机凭据（明文，需 step-up）', auth: 'either', tokenAction: 'credentials', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostCredentialRead', stepUp: true, audit: ['host.credentials.read'],
    responses: { 200: ok('主机凭据', ref('HostCredentials')) },
  }),
  route('POST', '/api/hosts/{id}/jump-credentials', {
    tag: 'Hosts', summary: '读取跳板机凭据（可选 hop）', auth: 'either', tokenAction: 'credentials', source: 'src/accounts/hosts.ts',
    rateLimit: 'hostCredentialRead', stepUp: true, audit: ['host.jump_credentials.read'],
    query: [param('hop', 'query', '跳板机跳数（0 起始）', { type: 'integer', minimum: 0, maximum: 4 }, false)],
    responses: { 200: ok('跳板机凭据', ref('HostCredentials')) },
  }),
  route('POST', '/api/hosts/{id}/host-key', {
    tag: 'Hosts', summary: '更新主机指纹/主机 CA 公钥', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    stepUp: true, audit: ['host.update'], request: body(ref('JsonObject')),
    responses: { 200: ok('已更新', object({ host: ref('Host') })) },
  }),
  route('POST', '/api/hosts/{id}/location', {
    tag: 'Hosts', summary: '刷新主机地理位置', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    responses: { 200: ok('已刷新', object({ host: ref('Host') })) },
  }),
  route('POST', '/api/hosts/{id}/system', {
    tag: 'Hosts', summary: '保存探测到的系统信息', auth: 'either', tokenAction: 'manage', source: 'src/accounts/hosts.ts',
    request: body(ref('JsonObject')), responses: { 200: ok('已保存', object({ host: ref('Host') })) },
  }),
  route('GET', '/api/hosts/{id}/status', {
    tag: 'Hosts', summary: '单主机 TCP 状态探测', auth: 'either', tokenAction: 'read', source: 'src/accounts/hosts.ts',
    responses: { 200: ok('探测结果', ref('HostStatus')) },
  }),

  // --- Sessions / WebSockets ---
  route('GET', '/api/ssh', {
    tag: 'Sessions', summary: '建立 SSH WebSocket 会话', auth: 'either', tokenAction: 'connect', source: 'src/worker.ts',
    rateLimit: 'wsUpgrade', description: 'WebSocket 升级（101）。需要 ticket + session 查询参数；票据 60 秒一次性、绑定 IP/主机/模式。CLI 令牌需要 connect/exec/sftp（含 manage）。',
    query: [param('session', 'query', 'Durable Object 会话 ID', { type: 'string' }), param('ticket', 'query', '一次性签名会话票据', { type: 'string' })],
    responses: { 101: { description: 'Switching Protocols（WebSocket）' } },
  }),
  route('POST', '/api/session', {
    tag: 'Sessions', summary: '签发一次性会话票据（传统凭据路径）', auth: 'either', source: 'src/backend/session-ticket.ts',
    rateLimit: 'session', stepUp: 'with-credentials', audit: ['session.create', 'host.credentials.read'],
    description: 'CLI 令牌需要与请求模式匹配的 connect/exec/sftp（forward 使用 connect）；签发 60 秒一次性签名票据。请求携带主机凭据时，启用 MFA 需先通过 step-up，并写 host.credentials.read 与 session.create 审计。',
    request: body(ref('SessionRequest')), responses: { 200: ok('票据与附着信息', ref('SessionTicket')) },
  }),
  route('POST', '/api/connect', {
    tag: 'Sessions', summary: '服务端解析主机凭据并签发票据（S11）', auth: 'either', source: 'src/backend/session-ticket.ts',
    rateLimit: 'session', stepUp: 'with-credentials', audit: ['session.create', 'host.credentials.read', 'host.jump_credentials.read'],
    description: 'CLI 令牌按 mode 要求对应动作（terminal/forward 需 connect、exec 需 exec、sftp 需 sftp；manage 覆盖全部），并受令牌主机范围限制；启用 MFA 时要求 step-up。服务端解析主机/跳板凭据并签发绑定目标的一次性票据，响应只含公开主机元数据，不返回密码/私钥。',
    request: body(ref('ConnectRequest')), responses: { 200: ok('票据与公开主机元数据', ref('SessionTicket')) },
  }),
  route('GET', '/api/sftp', {
    tag: 'Sessions', summary: '附着 SFTP WebSocket 辅助通道', auth: 'either', tokenAction: 'sftp', source: 'src/worker.ts',
    rateLimit: 'wsUpgrade', query: [param('session', 'query', '会话 ID'), param('token', 'query', '附着令牌')],
    responses: { 101: { description: 'Switching Protocols（WebSocket）' } },
  }),
  route('GET', '/api/sftp-download', {
    tag: 'Sessions', summary: 'SFTP 浏览器原生下载流', auth: 'either', tokenAction: 'sftp', source: 'src/worker.ts',
    rateLimit: 'wsUpgrade', query: [param('session', 'query', '会话 ID'), param('token', 'query', '附着令牌'), param('path', 'query', '远端路径'), param('requestId', 'query', '下载请求 ID'), param('kind', 'query', 'file 或 folder')],
    responses: { 200: { description: '文件字节流（支持 Range）' }, 206: { description: 'Partial Content' } },
  }),
  route('GET', '/api/processes', {
    tag: 'Sessions', summary: '附着进程监控 WebSocket 通道', auth: 'either', tokenAction: 'manage', source: 'src/worker.ts',
    rateLimit: 'wsUpgrade', description: 'WebSocket 升级（101）。附着后通过消息收发 process_snapshot / process_kill / process_logs（日志跟随，C10）。',
    query: [param('session', 'query', '会话 ID'), param('token', 'query', '附着令牌')],
    responses: { 101: { description: 'Switching Protocols（WebSocket）' } },
  }),

  // --- Snippets / Runbooks ---
  route('GET', '/api/snippets', {
    tag: 'Snippets', summary: '列出片段', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    responses: { 200: ok('片段列表', object({ snippets: { type: 'array', items: ref('Snippet') } })) },
  }),
  route('POST', '/api/snippets', {
    tag: 'Snippets', summary: '创建片段', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    request: body(ref('SnippetInput')), responses: { 201: ok('已创建', object({ snippet: ref('Snippet') })) },
  }),
  route('PUT', '/api/snippets/{id}', {
    tag: 'Snippets', summary: '更新片段', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    request: body(ref('SnippetInput')), responses: { 200: ok('已更新', object({ snippet: ref('Snippet') })) },
  }),
  route('DELETE', '/api/snippets/{id}', {
    tag: 'Snippets', summary: '删除片段', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),
  route('GET', '/api/runbooks', {
    tag: 'Snippets', summary: '列出 Runbook', auth: 'either', tokenAction: 'read', source: 'src/accounts/snippets.ts',
    responses: { 200: ok('Runbook 列表', object({ runbooks: { type: 'array', items: ref('Snippet') } })) },
  }),
  route('POST', '/api/runbooks', {
    tag: 'Snippets', summary: '创建 Runbook', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    request: body(ref('SnippetInput')), responses: { 201: ok('已创建', object({ snippet: ref('Snippet') })) },
  }),
  route('GET', '/api/runbooks/{id}', {
    tag: 'Snippets', summary: '获取 Runbook', auth: 'either', tokenAction: 'read', source: 'src/accounts/snippets.ts',
    responses: { 200: ok('Runbook 详情', object({ runbook: ref('Snippet') })) },
  }),
  route('PUT', '/api/runbooks/{id}', {
    tag: 'Snippets', summary: '更新 Runbook', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    request: body(ref('SnippetInput')), responses: { 200: ok('已更新', object({ snippet: ref('Snippet') })) },
  }),
  route('DELETE', '/api/runbooks/{id}', {
    tag: 'Snippets', summary: '删除 Runbook', auth: 'either', tokenAction: 'manage', source: 'src/accounts/snippets.ts',
    responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),

  // --- Keychain ---
  route('GET', '/api/keychain', {
    tag: 'Keychain', summary: '列出密钥链元数据', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    responses: { 200: ok('密钥列表', object({ keys: { type: 'array', items: ref('KeychainKey') } })) },
  }),
  route('POST', '/api/keychain', {
    tag: 'Keychain', summary: '创建密钥链条目', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    audit: ['keychain.create'], request: body(ref('KeychainInput')),
    responses: { 201: ok('已创建', object({ key: ref('KeychainKey') })), 200: ok('已创建') },
  }),
  route('PUT', '/api/keychain/{id}', {
    tag: 'Keychain', summary: '更新密钥链条目', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    audit: ['keychain.update'], request: body(ref('KeychainInput')), responses: { 200: ok('已更新') },
  }),
  route('DELETE', '/api/keychain/{id}', {
    tag: 'Keychain', summary: '删除密钥链条目', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    stepUp: true, audit: ['keychain.delete'], responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),
  route('POST', '/api/keychain/{id}/private-key', {
    tag: 'Keychain', summary: '导出私钥（敏感，需 step-up）', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    stepUp: true, audit: ['keychain.private_key.export'],
    responses: { 200: ok('私钥与可选口令/证书', object({ privateKey: { type: 'string' }, passphrase: { type: 'string' }, certificate: { type: 'string' } })) },
  }),
  route('GET', '/api/keychain/diagnostics', {
    tag: 'Keychain', summary: '密钥链体检', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    stepUp: true, audit: ['keychain.diagnostics'], responses: { 200: ok('体检结果') },
  }),
  route('POST', '/api/keychain/generate', {
    tag: 'Keychain', summary: '本地生成密钥对（不落库）', auth: 'either', tokenAction: 'manage', source: 'src/accounts/keychain.ts',
    request: body(object({})), responses: { 200: ok('新私钥与公钥信息', object({ privateKey: { type: 'string' }, publicKey: { type: 'string' }, fingerprint: { type: 'string' } })) },
  }),

  // --- Recordings ---
  route('GET', '/api/recordings', {
    tag: 'Recordings', summary: '列出会话录制', auth: 'either', tokenAction: 'read', source: 'src/accounts/recording.ts',
    responses: { 200: ok('录制列表', object({ recordings: { type: 'array', items: ref('Recording') } })) },
  }),
  route('GET', '/api/recording/{id}', {
    tag: 'Recordings', summary: '读取录制元数据与事件', auth: 'either', tokenAction: 'read', source: 'src/accounts/recording.ts',
    responses: { 200: ok('录制详情', ref('RecordingDetail')) },
  }),
  route('GET', '/api/recording/{id}/export', {
    tag: 'Recordings', summary: '导出 asciicast v2（.cast）', auth: 'either', tokenAction: 'read', source: 'src/accounts/recording.ts',
    stepUp: true, audit: ['recording.export'],
    responses: { 200: { description: 'asciicast v2 文本流', content: { 'application/x-asciicast': { schema: { type: 'string' } } } } },
  }),

  // --- Backups ---
  route('GET', '/api/backups', {
    tag: 'Backups', summary: '备份配置摘要与快照列表', auth: 'either', tokenAction: 'read', source: 'src/backups/route.ts',
    responses: { 200: ok('备份列表') },
  }),
  route('POST', '/api/backups', {
    tag: 'Backups', summary: '手动触发云端快照', auth: 'either', tokenAction: 'manage', source: 'src/backups/route.ts',
    audit: ['backup.create'], responses: { 201: ok('已创建快照', ref('BackupResult')), 409: ERROR_RESPONSES[409] },
  }),
  route('POST', '/api/backups/{id}/download', {
    tag: 'Backups', summary: '解密下载快照', auth: 'either', tokenAction: 'manage', source: 'src/backups/route.ts',
    stepUp: true, audit: ['backup.download'], responses: { 200: { description: '快照 JSON 文件', content: { 'application/json': { schema: { type: 'object' } } } } },
  }),
  route('POST', '/api/backups/{id}/restore', {
    tag: 'Backups', summary: '一键恢复快照（破坏性，需 confirm）', auth: 'either', tokenAction: 'manage', source: 'src/backups/route.ts',
    rateLimit: 'backupRestore', stepUp: true, audit: ['backup.restore'], request: body(ref('BackupRestoreRequest')),
    responses: { 200: ok('恢复或 dryRun 摘要', ref('BackupRestoreResult')) },
  }),
  route('GET', '/api/backups/{id}/preview-restore', {
    tag: 'Backups', summary: '预览恢复计划（只读）', auth: 'either', tokenAction: 'manage', source: 'src/backups/route.ts',
    rateLimit: 'backupRestore', responses: { 200: ok('恢复预览', ref('BackupRestoreResult')) },
  }),

  // --- Audit ---
  route('GET', '/api/audit', {
    tag: 'Audit', summary: '查询审计日志', auth: 'either', tokenAction: 'manage', source: 'src/accounts/audit.ts',
    query: [
      param('action', 'query', '动作过滤（可重复或逗号分隔）', { type: 'string' }, false),
      param('from', 'query', '起始时间（ISO 8601 或 Unix 秒）', { type: 'string' }, false),
      param('to', 'query', '结束时间（ISO 8601 或 Unix 秒）', { type: 'string' }, false),
      param('limit', 'query', '分页大小（1-200）', { type: 'integer', minimum: 1, maximum: 200 }, false),
      param('offset', 'query', '偏移量', { type: 'integer', minimum: 0 }, false),
    ],
    responses: { 200: ok('审计分页', object({ entries: { type: 'array', items: ref('AuditEntry') }, total: { type: 'integer' }, offset: { type: 'integer' }, pageSize: { type: 'integer' }, hasMore: { type: 'boolean' } })) },
  }),
  route('GET', '/api/audit/export', {
    tag: 'Audit', summary: '导出审计日志（json/csv）', auth: 'either', tokenAction: 'manage', source: 'src/accounts/audit.ts',
    query: [param('format', 'query', 'json 或 csv', { type: 'string', enum: ['json', 'csv'] }, false)],
    responses: { 200: { description: '导出文件', content: { 'application/json': { schema: { type: 'object' } }, 'text/csv': { schema: { type: 'string' } } } } },
  }),
  route('GET', '/api/audit/verify', {
    tag: 'Audit', summary: '校验审计哈希链（含归档衔接）', auth: 'either', tokenAction: 'manage', source: 'src/accounts/audit.ts',
    responses: { 200: ok('校验结果') },
  }),
  route('GET', '/api/audit/archives', {
    tag: 'Audit', summary: '列出 R2 审计归档清单', auth: 'either', tokenAction: 'manage', source: 'src/accounts/audit.ts',
    responses: { 200: ok('归档列表', object({ enabled: { type: 'boolean' }, archives: { type: 'array', items: { type: 'object' } } })) },
  }),
  route('GET', '/api/audit/archives/{id}/download', {
    tag: 'Audit', summary: '解密下载审计归档 JSONL', auth: 'either', tokenAction: 'manage', source: 'src/accounts/audit.ts',
    audit: ['audit.archive.download'], responses: { 200: { description: 'NDJSON 文件', content: { 'application/x-ndjson': { schema: { type: 'string' } } } } },
  }),

  // --- Forward rules ---
  route('GET', '/api/forward-rules', {
    tag: 'Forward Rules', summary: '列出转发规则', auth: 'either', tokenAction: 'read', source: 'src/accounts/forward-rules.ts',
    responses: { 200: ok('规则列表', object({ rules: { type: 'array', items: ref('ForwardRule') } })) },
  }),
  route('POST', '/api/forward-rules', {
    tag: 'Forward Rules', summary: '创建转发规则', auth: 'either', tokenAction: 'manage', source: 'src/accounts/forward-rules.ts',
    request: body(ref('ForwardRule')), responses: { 201: ok('已创建', object({ rule: ref('ForwardRule') })) },
  }),
  route('PUT', '/api/forward-rules/{id}', {
    tag: 'Forward Rules', summary: '更新转发规则', auth: 'either', tokenAction: 'manage', source: 'src/accounts/forward-rules.ts',
    request: body(ref('ForwardRule')), responses: { 200: ok('已更新', object({ rule: ref('ForwardRule') })) },
  }),
  route('DELETE', '/api/forward-rules/{id}', {
    tag: 'Forward Rules', summary: '删除转发规则', auth: 'either', tokenAction: 'manage', source: 'src/accounts/forward-rules.ts',
    responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),
  route('POST', '/api/forward-rules/import', {
    tag: 'Forward Rules', summary: '批量导入转发规则', auth: 'either', tokenAction: 'manage', source: 'src/accounts/forward-rules.ts',
    request: body(ref('JsonObject')), responses: { 200: ok('导入结果'), 201: ok('导入结果') },
  }),

  // --- Host health ---
  route('GET', '/api/host-health/{hostId}', {
    tag: 'Host Health', summary: '查询主机健康历史', auth: 'either', tokenAction: 'read', source: 'src/health/host-health-route.ts',
    query: [param('range', 'query', '24h、7d、30d 或 90d', { type: 'string', enum: ['24h', '7d', '30d', '90d'] }, false)],
    responses: { 200: ok('健康历史', ref('HostHealthHistory')) },
  }),

  // --- Forwarding ---
  route('GET', '/api/forwarding', {
    tag: 'Forwarding', summary: '查询转发状态/预览能力', auth: 'either', tokenAction: 'manage', source: 'src/forwarding/routes.ts',
    query: [param('session', 'query', '可选的会话 ID（64 位十六进制）', { type: 'string', pattern: '^[a-f0-9]{64}$' }, false)],
    responses: { 200: ok('转发状态', object({ previewAvailable: { type: 'boolean' } })) },
  }),
  route('POST', '/api/forwarding', {
    tag: 'Forwarding', summary: '启动 HTTP/WebSocket 端口转发', auth: 'either', tokenAction: 'manage', source: 'src/forwarding/routes.ts',
    query: [param('session', 'query', '会话 ID（64 位十六进制）', { type: 'string', pattern: '^[a-f0-9]{64}$' })],
    request: body(ref('ForwardingStartRequest')), responses: { 200: ok('已启动', object({ port: { type: 'integer' }, mode: { type: 'string' } })) },
  }),
  route('DELETE', '/api/forwarding', {
    tag: 'Forwarding', summary: '停止端口转发', auth: 'either', tokenAction: 'manage', source: 'src/forwarding/routes.ts',
    query: [param('session', 'query', '会话 ID（64 位十六进制）', { type: 'string', pattern: '^[a-f0-9]{64}$' })],
    responses: { 200: ok('已停止', object({ ok: { type: 'boolean' } })) },
  }),
  route('GET', '/_forward/{session}/{path}', {
    tag: 'Forwarding', summary: 'Trusted 转发代理入口（HTTP/WebSocket）', auth: 'either', tokenAction: 'manage', source: 'src/worker.ts',
    description: '同源代理到会话内转发的上游站点；支持 HTTP、SSE 与 WebSocket，受会话权限与 CSP 边界约束。',
    responses: { 200: { description: '上游响应' }, 101: { description: 'WebSocket 升级' } },
  }),

  // --- Scheduled jobs ---
  route('GET', '/api/scheduled/jobs', {
    tag: 'Scheduled Jobs', summary: '列出定时任务', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    query: [param('limit', 'query', '分页大小', { type: 'integer' }, false), param('offset', 'query', '偏移量', { type: 'integer' }, false)],
    responses: { 200: ok('任务分页', object({ jobs: { type: 'array', items: ref('ScheduledJob') }, total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' }, hasMore: { type: 'boolean' } })) },
  }),
  route('POST', '/api/scheduled/jobs', {
    tag: 'Scheduled Jobs', summary: '创建定时任务', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    audit: ['scheduled_job.create'], request: body(ref('ScheduledJobInput')),
    responses: { 201: ok('已创建', ref('ScheduledJob')), 200: ok('已创建') },
  }),
  route('GET', '/api/scheduled/jobs/{id}', {
    tag: 'Scheduled Jobs', summary: '获取定时任务详情', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    responses: { 200: ok('任务详情', ref('ScheduledJob')) },
  }),
  route('PUT', '/api/scheduled/jobs/{id}', {
    tag: 'Scheduled Jobs', summary: '更新定时任务', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    audit: ['scheduled_job.update'], request: body(ref('ScheduledJobInput')), responses: { 200: ok('已更新', ref('ScheduledJob')) },
  }),
  route('DELETE', '/api/scheduled/jobs/{id}', {
    tag: 'Scheduled Jobs', summary: '删除定时任务', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    audit: ['scheduled_job.delete'], responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),
  route('POST', '/api/scheduled/jobs/{id}/toggle', {
    tag: 'Scheduled Jobs', summary: '启用/停用定时任务', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    request: body(ref('JsonObject')), responses: { 200: ok('已切换', ref('ScheduledJob')) },
  }),
  route('POST', '/api/scheduled/jobs/{id}/run', {
    tag: 'Scheduled Jobs', summary: '立即执行定时任务', auth: 'either', tokenAction: 'manage', source: 'src/schedule/scheduled-routes.ts',
    responses: { 200: ok('已触发') },
  }),

  // --- Batch ---
  route('POST', '/api/batch/exec', {
    tag: 'Batch', summary: '批量执行命令或 Runbook', auth: 'either', tokenAction: 'exec', source: 'src/accounts/batch.ts',
    rateLimit: 'batchExec', audit: ['batch.exec', 'batch.exec.host_ok', 'batch.exec.host_failed', 'dangerous_command'],
    request: body(ref('BatchExecRequest')), responses: { 200: ok('批量执行结果', ref('BatchExecResult')) },
  }),
  route('GET', '/api/batch/history', {
    tag: 'Batch', summary: '批量执行历史', auth: 'either', tokenAction: 'read', source: 'src/accounts/batch.ts',
    query: [param('limit', 'query', '分页大小', { type: 'integer' }, false), param('offset', 'query', '偏移量', { type: 'integer' }, false)],
    responses: { 200: ok('历史分页') },
  }),
  route('GET', '/api/batch/history/export', {
    tag: 'Batch', summary: '导出批量历史 CSV', auth: 'either', tokenAction: 'read', source: 'src/accounts/batch.ts',
    query: [param('format', 'query', '仅 csv', { type: 'string', enum: ['csv'] }, false)],
    responses: { 200: { description: 'CSV 文件', content: { 'text/csv': { schema: { type: 'string' } } } } },
  }),
  route('GET', '/api/batch/history/{id}', {
    tag: 'Batch', summary: '批量执行详情', auth: 'either', tokenAction: 'read', source: 'src/accounts/batch.ts',
    responses: { 200: ok('批次详情') },
  }),

  // --- Security ---
  route('GET', '/api/security/otp', {
    tag: 'Security', summary: '查询二次验证状态', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    query: [param('full', 'query', '1 返回完整安全概览', { type: 'string', enum: ['1'] }, false)],
    responses: { 200: ok('安全状态') },
  }),
  route('POST', '/api/security/otp/setup', {
    tag: 'Security', summary: '生成 TOTP 绑定密钥', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    request: body(object({})), responses: { 200: ok('TOTP 绑定信息') },
  }),
  route('POST', '/api/security/otp/enable', {
    tag: 'Security', summary: '启用 TOTP', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    rateLimit: 'securityVerify', stepUp: 'enroll', audit: ['security.otp.enable'], request: body(ref('JsonObject')),
    responses: { 200: ok('已启用') },
  }),
  route('POST', '/api/security/otp/disable', {
    tag: 'Security', summary: '停用 TOTP', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    rateLimit: 'securityVerify', audit: ['security.otp.disable'], request: body(ref('JsonObject')),
    responses: { 200: ok('已停用') },
  }),
  route('GET', '/api/security/passkeys', {
    tag: 'Security', summary: '列出 Passkey', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    responses: { 200: ok('Passkey 列表', object({ passkeys: { type: 'array', items: { type: 'object' } } })) },
  }),
  route('POST', '/api/security/passkeys', {
    tag: 'Security', summary: '注册 Passkey', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    rateLimit: 'securityVerify', stepUp: true, audit: ['security.passkey.add'], request: body(ref('JsonObject')),
    responses: { 200: ok('已注册') },
  }),
  route('POST', '/api/security/passkeys/options', {
    tag: 'Security', summary: '生成 Passkey 注册选项', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    request: body(ref('JsonObject')), responses: { 200: ok('WebAuthn 注册选项') },
  }),
  route('DELETE', '/api/security/passkeys/{id}', {
    tag: 'Security', summary: '删除 Passkey', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    audit: ['security.passkey.remove'], responses: { 200: ok('已删除') },
  }),
  route('GET', '/api/security/recovery-codes', {
    tag: 'Security', summary: '查询恢复码状态', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    responses: { 200: ok('剩余恢复码数量') },
  }),
  route('POST', '/api/security/recovery-codes/generate', {
    tag: 'Security', summary: '重新生成恢复码', auth: 'either', tokenAction: 'manage', source: 'src/accounts/security.ts',
    rateLimit: 'securityVerify', audit: ['security.recovery.generate'], responses: { 200: ok('一次性恢复码列表') },
  }),
  route('POST', '/api/security/step-up', {
    tag: 'Security', summary: '兑换单次 step-up 令牌', auth: 'either', tokenAction: 'any', source: 'src/accounts/security.ts',
    rateLimit: 'securityVerify', request: body(ref('JsonObject')), responses: { 200: ok('X-Step-Up-Token', object({ token: { type: 'string' }, expiresAt: { type: 'integer' } })) },
  }),
  route('POST', '/api/security/step-up/passkey/options', {
    tag: 'Security', summary: '生成 step-up Passkey 验证选项', auth: 'either', tokenAction: 'any', source: 'src/accounts/security.ts',
    rateLimit: 'securityVerify', request: body(ref('JsonObject')), responses: { 200: ok('WebAuthn 验证选项') },
  }),
  route('GET', '/api/security/push', {
    tag: 'Security', summary: 'Web Push 配置与订阅摘要', auth: 'either', tokenAction: 'manage', source: 'src/notifications/push-subscriptions.ts',
    responses: { 200: ok('Web Push 状态', object({ enabled: { type: 'boolean' }, maxSubscriptions: { type: 'integer' }, subscriptions: { type: 'array', items: { type: 'object' } } })) },
  }),
  route('POST', '/api/security/push/subscriptions', {
    tag: 'Security', summary: '登记 Web Push 订阅', auth: 'either', tokenAction: 'manage', source: 'src/notifications/push-subscriptions.ts',
    rateLimit: 'pushSubscribe', audit: ['push.subscribe'], request: body(ref('PushSubscriptionRequest')),
    responses: { 200: ok('已登记', object({ subscription: { type: 'object' }, created: { type: 'boolean' } })) },
  }),
  route('DELETE', '/api/security/push/subscriptions/{id}', {
    tag: 'Security', summary: '删除 Web Push 订阅', auth: 'either', tokenAction: 'manage', source: 'src/notifications/push-subscriptions.ts',
    rateLimit: 'pushSubscribe', audit: ['push.unsubscribe'], responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),

  // --- CLI tokens ---
  route('GET', '/api/cli-tokens', {
    tag: 'CLI Tokens', summary: '列出 CLI 令牌', auth: 'session', source: 'src/accounts/cli-tokens.ts',
    responses: { 200: ok('令牌列表', object({ tokens: { type: 'array', items: ref('CliToken') } })) },
  }),
  route('POST', '/api/cli-tokens', {
    tag: 'CLI Tokens', summary: '创建 CLI 令牌（完整令牌仅返回一次）', auth: 'session', source: 'src/accounts/cli-tokens.ts',
    audit: ['cli_token.create'], request: body(ref('CliTokenCreateRequest')),
    responses: { 201: ok('已创建', object({ token: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, actions: { type: 'array', items: { type: 'string' } } })) },
  }),
  route('DELETE', '/api/cli-tokens/{id}', {
    tag: 'CLI Tokens', summary: '撤销 CLI 令牌', auth: 'session', source: 'src/accounts/cli-tokens.ts',
    audit: ['cli_token.revoke'], responses: { 200: ok('已撤销', object({ ok: { type: 'boolean' } })) },
  }),

  // --- Folder exports ---
  route('POST', '/api/folder-exports', {
    tag: 'Folder Exports', summary: '创建大目录后台导出任务', auth: 'either', tokenAction: 'sftp', source: 'src/exports/folder-export.ts',
    audit: ['folder_export.create'], stepUp: 'with-mfa', request: body(ref('FolderExportRequest')),
    responses: { 202: ok('已创建任务', object({ export: ref('FolderExportTask') })) },
  }),
  route('GET', '/api/folder-exports', {
    tag: 'Folder Exports', summary: '列出后台导出任务', auth: 'either', tokenAction: 'read', source: 'src/exports/folder-export.ts',
    responses: { 200: ok('任务列表', object({ exports: { type: 'array', items: ref('FolderExportTask') } })) },
  }),
  route('GET', '/api/folder-exports/{id}', {
    tag: 'Folder Exports', summary: '查询导出任务状态', auth: 'either', tokenAction: 'read', source: 'src/exports/folder-export.ts',
    responses: { 200: ok('任务状态', object({ export: ref('FolderExportTask') })) },
  }),
  route('GET', '/api/folder-exports/{id}/download', {
    tag: 'Folder Exports', summary: '下载导出 ZIP（支持 Range）', auth: 'either', tokenAction: 'sftp', source: 'src/exports/folder-export.ts',
    stepUp: 'with-mfa', audit: ['folder_export.download'],
    responses: { 200: { description: 'ZIP 字节流' }, 206: { description: 'Partial Content' } },
  }),
  route('POST', '/api/folder-exports/{id}/cancel', {
    tag: 'Folder Exports', summary: '取消导出任务', auth: 'either', tokenAction: 'sftp', source: 'src/exports/folder-export.ts',
    audit: ['folder_export.cancel'], responses: { 200: ok('已取消') },
  }),
  route('POST', '/api/folder-exports/{id}/retry', {
    tag: 'Folder Exports', summary: '重试导出任务', auth: 'either', tokenAction: 'sftp', source: 'src/exports/folder-export.ts',
    stepUp: 'with-mfa', audit: ['folder_export.retry'], responses: { 202: ok('已重试') },
  }),

  // --- Ops ---
  route('GET', '/api/ops/status', {
    tag: 'Ops', summary: '只读运维状态汇总', auth: 'either', tokenAction: 'read', source: 'src/ops/ops-status.ts',
    responses: { 200: ok('运维状态汇总', ref('OpsStatus')) },
  }),

  // --- Alert Channels ---
  route('GET', '/api/alert-channels', {
    tag: 'Alert Channels', summary: '列出告警渠道（URL/令牌仅返回掩码）', auth: 'either', tokenAction: 'read', source: 'src/notifications/alert-channels.ts',
    responses: { 200: ok('告警渠道列表', object({ channels: { type: 'array', items: { type: 'object' } }, events: { type: 'array', items: { type: 'string' } }, types: { type: 'array', items: { type: 'string' } }, limit: { type: 'integer' } })) },
  }),
  route('POST', '/api/alert-channels', {
    tag: 'Alert Channels', summary: '创建告警渠道', auth: 'either', tokenAction: 'manage', source: 'src/notifications/alert-channels.ts',
    rateLimit: 'alertChannelWrite', stepUp: true, audit: ['alert_channel.create'], request: body(ref('JsonObject')),
    responses: { 201: ok('已创建', object({ channel: { type: 'object' } })), 400: ERROR_RESPONSES[400], 409: ERROR_RESPONSES[409] },
  }),
  route('GET', '/api/alert-channels/{id}', {
    tag: 'Alert Channels', summary: '查询告警渠道', auth: 'either', tokenAction: 'read', source: 'src/notifications/alert-channels.ts',
    responses: { 200: ok('告警渠道', object({ channel: { type: 'object' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('PUT', '/api/alert-channels/{id}', {
    tag: 'Alert Channels', summary: '更新告警渠道（URL/令牌留空保持原值）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/alert-channels.ts',
    rateLimit: 'alertChannelWrite', stepUp: true, audit: ['alert_channel.update'], request: body(ref('JsonObject')),
    responses: { 200: ok('已更新', object({ channel: { type: 'object' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('PATCH', '/api/alert-channels/{id}', {
    tag: 'Alert Channels', summary: '部分更新告警渠道（URL/令牌留空保持原值）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/alert-channels.ts',
    rateLimit: 'alertChannelWrite', stepUp: true, audit: ['alert_channel.update'], request: body(ref('JsonObject')),
    responses: { 200: ok('已更新', object({ channel: { type: 'object' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('DELETE', '/api/alert-channels/{id}', {
    tag: 'Alert Channels', summary: '删除告警渠道', auth: 'either', tokenAction: 'manage', source: 'src/notifications/alert-channels.ts',
    rateLimit: 'alertChannelWrite', stepUp: true, audit: ['alert_channel.delete'],
    responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('POST', '/api/alert-channels/{id}/test', {
    tag: 'Alert Channels', summary: '发送测试告警（不返回 URL/令牌/响应体）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/alert-channels.ts',
    rateLimit: 'alertChannelTest', stepUp: true, audit: ['alert_channel.test'],
    responses: { 200: ok('测试结果', object({ sent: { type: 'boolean' }, attempts: { type: 'integer' }, status: { type: 'integer' }, result: { type: 'string' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('GET', '/api/alert-routes', {
    tag: 'Alert Channels', summary: '查询告警事件路由', auth: 'either', tokenAction: 'read', source: 'src/notifications/alert-channels.ts',
    responses: { 200: ok('事件路由', object({ events: { type: 'array', items: { type: 'string' } }, routes: { type: 'object' } })) },
  }),
  route('PUT', '/api/alert-routes', {
    tag: 'Alert Channels', summary: '重写告警事件路由', auth: 'either', tokenAction: 'manage', source: 'src/notifications/alert-channels.ts',
    rateLimit: 'alertChannelWrite', audit: ['alert_routes.update'], request: body(object({ routes: { type: 'object' } }, ['routes'])),
    responses: { 200: ok('事件路由', object({ events: { type: 'array', items: { type: 'string' } }, routes: { type: 'object' } })), 400: ERROR_RESPONSES[400], 404: ERROR_RESPONSES[404] },
  }),

  // --- Event Subscriptions ---
  route('GET', '/api/event-subscriptions', {
    tag: 'Event Subscriptions', summary: '列出事件订阅（URL 仅返回掩码，不返回签名密钥）', auth: 'either', tokenAction: 'read', source: 'src/notifications/event-webhooks.ts',
    responses: { 200: ok('事件订阅列表', object({ subscriptions: { type: 'array', items: { type: 'object' } }, actions: { type: 'array', items: { type: 'string' } }, limit: { type: 'integer' } })) },
  }),
  route('POST', '/api/event-subscriptions', {
    tag: 'Event Subscriptions', summary: '创建事件订阅（签名密钥仅此响应返回一次）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/event-webhooks.ts',
    rateLimit: 'eventSubscriptionWrite', stepUp: true, audit: ['event_subscription.create'], request: body(ref('JsonObject')),
    responses: { 201: ok('已创建', object({ subscription: { type: 'object' }, secret: { type: 'string' } })), 400: ERROR_RESPONSES[400], 409: ERROR_RESPONSES[409] },
  }),
  route('GET', '/api/event-subscriptions/{id}', {
    tag: 'Event Subscriptions', summary: '查询事件订阅（不返回签名密钥）', auth: 'either', tokenAction: 'read', source: 'src/notifications/event-webhooks.ts',
    responses: { 200: ok('事件订阅', object({ subscription: { type: 'object' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('PUT', '/api/event-subscriptions/{id}', {
    tag: 'Event Subscriptions', summary: '更新事件订阅（URL 留空保持原值，密钥不变）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/event-webhooks.ts',
    rateLimit: 'eventSubscriptionWrite', stepUp: true, audit: ['event_subscription.update'], request: body(ref('JsonObject')),
    responses: { 200: ok('已更新', object({ subscription: { type: 'object' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('PATCH', '/api/event-subscriptions/{id}', {
    tag: 'Event Subscriptions', summary: '部分更新事件订阅（URL 留空保持原值，密钥不变）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/event-webhooks.ts',
    rateLimit: 'eventSubscriptionWrite', stepUp: true, audit: ['event_subscription.update'], request: body(ref('JsonObject')),
    responses: { 200: ok('已更新', object({ subscription: { type: 'object' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('DELETE', '/api/event-subscriptions/{id}', {
    tag: 'Event Subscriptions', summary: '删除事件订阅', auth: 'either', tokenAction: 'manage', source: 'src/notifications/event-webhooks.ts',
    rateLimit: 'eventSubscriptionWrite', stepUp: true, audit: ['event_subscription.delete'],
    responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('POST', '/api/event-subscriptions/{id}/rotate-secret', {
    tag: 'Event Subscriptions', summary: '轮换事件订阅签名密钥（新密钥仅此响应返回一次）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/event-webhooks.ts',
    rateLimit: 'eventSubscriptionWrite', stepUp: true, audit: ['event_subscription.secret_rotate'],
    responses: { 200: ok('新密钥', object({ subscription: { type: 'object' }, secret: { type: 'string' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('POST', '/api/event-subscriptions/{id}/test', {
    tag: 'Event Subscriptions', summary: '发送签名测试事件（不返回 URL/密钥/响应体）', auth: 'either', tokenAction: 'manage', source: 'src/notifications/event-webhooks.ts',
    rateLimit: 'eventSubscriptionTest', stepUp: true, audit: ['event_subscription.test'],
    responses: { 200: ok('测试结果', object({ sent: { type: 'boolean' }, status: { type: 'integer' }, type: { type: 'string' } })), 404: ERROR_RESPONSES[404] },
  }),
  route('GET', '/api/event-subscriptions/{id}/deliveries', {
    tag: 'Event Subscriptions', summary: '查询该订阅相关的最近出箱/投递状态（最多 50 条）', auth: 'either', tokenAction: 'read', source: 'src/notifications/event-webhooks.ts',
    responses: { 200: ok('投递状态', object({ deliveries: { type: 'array', items: { type: 'object' } }, limit: { type: 'integer' } })), 404: ERROR_RESPONSES[404] },
  }),

  // --- Mesh ---
  route('GET', '/api/mesh/config', {
    tag: 'Mesh', summary: '查询 Mesh 是否启用', auth: 'either', tokenAction: 'manage', source: 'src/accounts/mesh.ts',
    responses: { 200: ok('Mesh 配置摘要', object({ enabled: { type: 'boolean' } })) },
  }),
  route('POST', '/api/mesh/nodes', {
    tag: 'Mesh', summary: '创建 Mesh 节点', auth: 'either', tokenAction: 'manage', source: 'src/accounts/mesh.ts',
    request: body(object({ name: { type: 'string' } }, ['name'])), responses: { 200: ok('节点信息') },
  }),
  route('GET', '/api/mesh/nodes/{id}', {
    tag: 'Mesh', summary: '查询 Mesh 节点状态', auth: 'either', tokenAction: 'manage', source: 'src/accounts/mesh.ts',
    responses: { 200: ok('节点状态') },
  }),
  route('DELETE', '/api/mesh/nodes/{id}', {
    tag: 'Mesh', summary: '删除 Mesh 节点', auth: 'either', tokenAction: 'manage', source: 'src/accounts/mesh.ts',
    responses: { 200: ok('已删除', object({ ok: { type: 'boolean' } })) },
  }),

  // --- MCP / discovery ---
  route('POST', '/mcp', {
    tag: 'MCP', summary: 'Remote MCP Streamable HTTP（JSON-RPC 2.0）', auth: 'bearer', tokenAction: 'read', source: 'src/mcp/server.ts',
    rateLimit: 'mcp', audit: ['mcp.tool.call'], description: '按 Accept 协商 application/json 或 text/event-stream；Bearer CLI 令牌（按工具要求 read/exec 等动作与主机范围）；无状态，不维护 Mcp-Session-Id。',
    request: body(ref('McpRequest')), responses: { 200: ok('JSON-RPC 响应或单条 SSE 事件'), 202: { description: '通知已接收' }, 401: ERROR_RESPONSES[401], 406: ERROR_RESPONSES[406], 413: ERROR_RESPONSES[413], 415: ERROR_RESPONSES[415] },
  }),
  route('GET', '/.well-known/oauth-protected-resource', {
    tag: 'MCP', summary: 'RFC 9728 受保护资源元数据', auth: 'public', source: 'src/mcp/discovery.ts',
    responses: { 200: ok('资源元数据', object({ resource: { type: 'string' }, authorization_servers: { type: 'array', items: { type: 'string' } }, scopes_supported: { type: 'array', items: { type: 'string' } } })) },
  }),
  route('GET', '/.well-known/oauth-protected-resource/mcp', {
    tag: 'MCP', summary: '路径限定 RFC 9728 资源元数据', auth: 'public', source: 'src/mcp/discovery.ts',
    responses: { 200: ok('资源元数据') },
  }),
];

// 进程监控 WebSocket 消息协议（不是 HTTP 路由，但属于公开协议文档）。
export const PROCESS_LOG_PROTOCOL = {
  limits: {
    defaultLines: 200,
    maxLines: 2000,
    maxChunkChars: 4096,
    maxTotalBytes: 1024 * 1024,
    rateBytesPerSecond: 64 * 1024,
    maxDurationMs: 10 * 60_000,
    maxConcurrentStreams: 4,
    allowedLogDirectory: '/var/log/',
  },
  client: [
    {
      type: 'process_logs',
      description: '在已附着的 /api/processes WebSocket 上发起日志读取/跟随。',
      fields: {
        requestId: 'string（1-64，安全字符）',
        pid: 'integer（1..2147483647，按 _PID 过滤 journal 或映射日志源）',
        lines: 'integer?（默认 200，上限 2000）',
        follow: 'boolean?（默认 false；true 时远端使用 journalctl -f / tail -F）',
        source: "enum? 'auto' | 'journal' | 'file'",
        path: "string?（source=file 必填；仅允许 /var/log/ 下，拒绝 ..、控制字符与 shell 元字符，并在远端 readlink -f 二次校验防符号链接逃逸）",
      },
    },
    { type: 'process_logs_stop', description: '停止并清理指定日志流（关闭远端 SSH 通道终止远端命令）。', fields: { requestId: 'string' } },
  ],
  server: [
    { type: 'process_logs_start', fields: { requestId: 'string', pid: 'integer', source: "'journal' | 'file'", target: 'string', follow: 'boolean' } },
    { type: 'process_logs_chunk', fields: { requestId: 'string', data: 'string（UTF-8 安全切分，≤4096 字符）', truncated: 'boolean?' } },
    { type: 'process_logs_end', fields: { requestId: 'string', reason: "'complete' | 'stopped' | 'closed' | 'limit'" } },
    { type: 'process_logs_error', fields: { requestId: 'string', code: "'invalid_request' | 'path_not_allowed' | 'tool_missing' | 'not_found' | 'permission_denied' | 'limit' | 'timeout' | 'internal'", message: 'string' } },
  ],
  audit: 'process.logs（仅记录 host/pid/来源摘要，不记录日志内容）',
};

function buildPaths(routes) {
  const paths = {};
  for (const item of routes) {
    const { path, method } = item;
    const operation = buildOperation(item);
    paths[path] ??= {};
    paths[path][method] = operation;
  }
  return paths;
}

function uniqueOperationId(item) {
  const clean = item.path.replace(/[{}]/g, '').split('/').filter(Boolean).join('_').replace(/[^A-Za-z0-9_]/g, '_');
  return `${item.method}_${clean}`;
}

function buildOperation(item) {
  const pathParams = [...item.path.matchAll(/\{([^}]+)\}/g)].map((match) => param(match[1], 'path', `${match[1]} 路径参数`));
  const parameters = [...pathParams, ...(item.query ?? [])];
  if (item.stepUp) {
    parameters.push(param('X-Step-Up-Token', 'header', '启用 MFA 时必需的 5 分钟单次二次验证令牌', { type: 'string' }, false));
  }
  const operation = {
    operationId: uniqueOperationId(item),
    tags: [item.tag],
    summary: item.summary,
    ...(item.description ? { description: item.description } : {}),
    security: securityFor(item),
  };
  if (parameters.length) operation.parameters = parameters;
  if (item.request) {
    operation.requestBody = {
      required: item.request.required !== false,
      ...(item.request.description ? { description: item.request.description } : {}),
      content: {
        ...(item.request.content ?? { 'application/json': { schema: item.request.content?.schema ?? ref('JsonObject') } }),
      },
    };
  }
  if (Array.isArray(item.request)) {
    // 兼容 requests 数组（当前未使用，保留以防止未来扩展丢失 body）。
    operation.requestBody = item.request;
  }
  const responses = {
    200: item.responses?.[200] ?? ok(),
    ...item.responses,
  };
  if (operation.security.length === 0) {
    // 公开端点仍可能返回限流/方法错误。
    delete responses[401];
  }
  if (item.rateLimit) responses[429] ??= ERROR_RESPONSES[429];
  if (item.auth !== 'public') {
    responses[401] ??= ERROR_RESPONSES[401];
    responses[403] ??= ERROR_RESPONSES[403];
  }
  if (item.auth !== 'public' && item.method !== 'get' || item.request) {
    responses[400] ??= ERROR_RESPONSES[400];
  }
  responses[404] ??= ERROR_RESPONSES[404];
  if (item.auth === 'public') delete responses[401];
  operation.responses = responses;
  operation['x-cli-token-action'] = item.auth === 'session' ? 'browser-session-only' : item.auth === 'public' ? 'public' : item.tokenAction ?? 'any';
  if (item.rateLimit) operation['x-rate-limit'] = item.rateLimit;
  if (item.stepUp) operation['x-step-up'] = item.stepUp;
  if (item.audit) operation['x-audit-actions'] = item.audit;
  if (item.auth === 'either' || item.auth === 'session') {
    operation['x-actor'] = item.auth === 'session' ? 'browser-session' : 'browser-session | cli-token';
  }
  if (item.auth === 'bearer') operation['x-actor'] = 'cli-token';
  if (item.auth === 'public') operation['x-actor'] = 'public';
  return operation;
}

function securityFor(item) {
  if (item.auth === 'public') return [];
  if (item.auth === 'session') return [{ cookieAuth: [] }];
  if (item.auth === 'bearer') return [{ bearerAuth: [] }];
  return [{ cookieAuth: [] }, { bearerAuth: [] }];
}

function components() {
  const errorSchema = {
    oneOf: [
      object({ error: { type: 'string' } }, ['error']),
      object({ error: { type: 'string' }, code: { type: 'string' }, message: { type: 'string' } }, ['error']),
    ],
  };
  return {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'edgessh_cli_<43 base64url>',
        description: 'CLI 令牌（GitHub 模式）。动作集合：read/connect/exec/sftp/credentials/manage；manage 仅限全部主机并覆盖全部动作。令牌可配主机范围；每账号最多 50 个有效令牌。WebSocket 路由同时支持一次性会话票据。',
      },
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'edgessh_session',
        description: 'GitHub 模式浏览器会话 Cookie（部署固定名称，HttpOnly/Secure/SameSite=Lax，30 天绝对有效期 + 默认 24 小时空闲超时；滑动刷新通过 Set-Cookie 写回）。Cloudflare Access 模式由 Access 网关校验外部身份。',
      },
    },
    schemas: {
      JsonObject: { type: 'object', additionalProperties: true },
      ApiError: errorSchema,
      Host: object({
        id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, group: { type: 'string' }, host: { type: 'string' },
        port: { type: 'integer' }, username: { type: 'string' }, authMethod: { type: 'string' }, updatedAt: { type: 'integer' },
      }),
      HostPayload: object({
        name: { type: 'string' }, group: { type: 'string' }, host: { type: 'string' }, port: { type: 'integer', minimum: 1, maximum: 65535 },
        username: { type: 'string' }, authMethod: { type: 'string', enum: ['password', 'privateKey'] }, password: { type: 'string' },
        privateKey: { type: 'string' }, keychainId: { type: 'string', format: 'uuid' }, fingerprint: { type: 'string' },
      }),
      HostCredentials: object({
        password: { type: 'string' }, privateKey: { type: 'string' }, certificate: { type: 'string' },
        keychainId: { type: 'string' }, keyPassphrase: { type: 'string' },
      }),
      HostStatus: object({ status: { type: 'string' }, latencyMs: { type: 'number' }, detail: { type: 'string' } }),
      HostHealthHistory: object({
        hostId: { type: 'string', format: 'uuid' }, range: { type: 'string' }, samples: { type: 'integer' },
        uptimePercent: { type: 'number' }, daily: { type: 'array', items: { type: 'object' } }, events: { type: 'array', items: { type: 'object' } },
      }),
      SessionRequest: object({
        hostId: { type: 'string', format: 'uuid' }, host: { type: 'string' }, port: { type: 'integer' }, username: { type: 'string' },
        authMethod: { type: 'string' }, password: { type: 'string' }, privateKey: { type: 'string' }, mode: { type: 'string', enum: ['terminal', 'exec', 'sftp', 'forward'] },
        command: { type: 'string' }, cols: { type: 'integer' }, rows: { type: 'integer' }, term: { type: 'string' }, record: { type: 'boolean' },
      }),
      ConnectRequest: object({
        hostId: { type: 'string', format: 'uuid' }, mode: { type: 'string', enum: ['terminal', 'exec', 'sftp', 'forward'] },
        command: { type: 'string' }, cols: { type: 'integer' }, rows: { type: 'integer' }, term: { type: 'string' }, record: { type: 'boolean' },
      }),
      SessionTicket: object({
        session: { type: 'string' }, ticket: { type: 'string' }, wsUrl: { type: 'string' }, expiresAt: { type: 'integer' },
        hostMetadata: { $ref: '#/components/schemas/Host' },
      }),
      SnippetInput: object({ name: { type: 'string' }, description: { type: 'string' }, command: { type: 'string' }, runbook: { type: 'object' } }),
      Snippet: object({ id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, command: { type: 'string' }, updatedAt: { type: 'integer' } }),
      KeychainKey: object({ id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, publicKey: { type: 'string' }, fingerprint: { type: 'string' }, certificate: { type: 'string' }, updatedAt: { type: 'integer' } }),
      KeychainInput: object({ name: { type: 'string' }, privateKey: { type: 'string' }, passphrase: { type: 'string' }, certificate: { type: 'string' }, generate: { type: 'boolean' } }),
      Recording: object({ id: { type: 'string' }, hostId: { type: 'string' }, mode: { type: 'string' }, status: { type: 'string' }, sizeBytes: { type: 'integer' }, startedAt: { type: 'integer' }, endedAt: { type: 'integer' } }),
      RecordingDetail: object({ recording: { $ref: '#/components/schemas/Recording' }, events: { type: 'array', items: { type: 'object' } } }),
      BackupJob: object({ id: { type: 'string', format: 'uuid' }, trigger: { type: 'string' }, status: { type: 'string' }, sizeBytes: { type: 'integer' }, createdAt: { type: 'integer' } }),
      BackupResult: object({ ok: { type: 'boolean' }, backup: { $ref: '#/components/schemas/BackupJob' }, deleted: { type: 'integer' } }),
      BackupRestoreRequest: object({ confirm: { type: 'boolean', const: true }, dryRun: { type: 'boolean' } }, ['confirm']),
      BackupRestoreResult: object({ ok: { type: 'boolean' }, dryRun: { type: 'boolean' }, snapshotId: { type: 'string' }, restoredAt: { type: 'integer' }, tables: { type: 'object' }, applied: { type: 'array', items: { type: 'string' } } }),
      AuditEntry: object({ id: { type: 'string' }, action: { type: 'string' }, targetType: { type: 'string' }, targetId: { type: ['string', 'null'] }, createdAt: { type: 'integer' }, source: { type: ['string', 'null'] } }),
      ForwardRule: object({ id: { type: 'string', format: 'uuid' }, hostId: { type: 'string', format: 'uuid' }, name: { type: 'string' } }),
      ForwardingStartRequest: object({ port: { type: 'integer', minimum: 1, maximum: 65535 }, mode: { type: 'string', enum: ['trusted', 'isolated'] }, trusted: { type: 'boolean' } }, ['port']),
      ScheduledJobInput: object({ name: { type: 'string' }, schedule: { type: 'object' }, hostIds: { type: 'array', items: { type: 'string', format: 'uuid' } }, command: { type: 'string' }, runbookId: { type: 'string' } }),
      ScheduledJob: object({ id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, enabled: { type: 'boolean' }, lastStatus: { type: ['string', 'null'] }, nextRunAt: { type: ['integer', 'null'] } }),
      BatchExecRequest: object({ source: { type: 'object' }, hostIds: { type: 'array', items: { type: 'string', format: 'uuid' } }, params: { type: 'object' }, concurrency: { type: 'integer', minimum: 1, maximum: 8 }, timeoutMs: { type: 'integer' }, taskTimeoutMs: { type: 'integer' }, maxOutputBytes: { type: 'integer' } }),
      BatchExecResult: object({ jobId: { type: 'string' }, results: { type: 'array', items: { type: 'object' } } }),
      CliTokenCreateRequest: object({
        name: { type: 'string', minLength: 1, maxLength: 80 },
        actions: { type: 'array', items: { type: 'string', enum: ['read', 'connect', 'exec', 'sftp', 'credentials', 'manage'] } },
        hostIds: { type: ['array', 'null'], items: { type: 'string', format: 'uuid' } },
        expiresInDays: { type: 'integer', minimum: 1, maximum: 365 },
      }, ['name', 'actions', 'expiresInDays']),
      CliTokenExchangeRequest: object({ code: { type: 'string' }, verifier: { type: 'string' }, name: { type: 'string' } }, ['code', 'verifier']),
      CliToken: object({ id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, actions: { type: 'array', items: { type: 'string' } }, hostIds: { type: ['array', 'null'] }, expiresAt: { type: 'integer' }, createdAt: { type: 'integer' }, lastUsedAt: { type: ['integer', 'null'] } }),
      PushSubscriptionRequest: object({ endpoint: { type: 'string', format: 'uri' }, keys: object({ p256dh: { type: 'string' }, auth: { type: 'string' } }) }, ['endpoint', 'keys']),
      FolderExportRequest: object({ hostId: { type: 'string', format: 'uuid' }, path: { type: 'string' }, maxBytes: { type: 'integer' }, maxFiles: { type: 'integer' } }, ['hostId', 'path']),
      FolderExportTask: object({ id: { type: 'string' }, hostId: { type: 'string' }, path: { type: 'string' }, status: { type: 'string' }, sizeBytes: { type: 'integer' }, fileCount: { type: 'integer' } }),
      OpsStatus: object({ generatedAt: { type: 'integer' }, hosts: { type: 'object' }, health: { type: 'object' }, backups: { type: 'object' }, jobs: { type: 'object' } }),
      McpRequest: object({ jsonrpc: { type: 'string', const: '2.0' }, id: { type: ['string', 'integer'] }, method: { type: 'string' }, params: { type: 'object' } }, ['jsonrpc', 'method']),
      ProcessLogsMessage: {
        oneOf: [
          object({ type: { type: 'string', const: 'process_logs' }, requestId: { type: 'string' }, pid: { type: 'integer' }, lines: { type: 'integer', minimum: 1, maximum: 2000 }, follow: { type: 'boolean' }, source: { type: 'string', enum: ['auto', 'journal', 'file'] }, path: { type: 'string' } }, ['type', 'requestId', 'pid']),
          object({ type: { type: 'string', const: 'process_logs_stop' }, requestId: { type: 'string' } }, ['type', 'requestId']),
        ],
      },
    },
    parameters: {
      StepUpToken: { name: 'X-Step-Up-Token', in: 'header', required: false, description: '启用 MFA 时必需的 5 分钟单次二次验证令牌', schema: { type: 'string' } },
    },
    responses: {
      BadRequest: json('请求无效（错误结构见 ApiError）', ref('ApiError')),
      Unauthorized: json('未登录或会话/令牌无效', ref('ApiError')),
      Forbidden: json('权限不足、跨站请求或令牌动作不允许', ref('ApiError')),
      NotFound: json('资源不存在或不属于当前账户', ref('ApiError')),
      MethodNotAllowed: json('不支持此请求方法', ref('ApiError')),
      Conflict: json('状态冲突（例如仍被引用或未启用）', ref('ApiError')),
      PayloadTooLarge: json('请求体超过大小限制', ref('ApiError')),
      UnsupportedMediaType: json('不支持的 Content-Type', ref('ApiError')),
      RateLimited: {
        description: '触发 S10 限流（错误码 rate_limited）',
        headers: { 'Retry-After': { description: '重试等待秒数', schema: { type: 'integer' } } },
        content: { 'application/json': { schema: ref('ApiError') } },
      },
      InternalError: json('服务端错误', ref('ApiError')),
    },
  };
}

export function buildOpenApiDocument(routes = API_ROUTES) {
  const sortedRoutes = [...routes].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return {
    openapi: '3.1.0',
    info: {
      title: 'EdgeSSH API',
      version: '1.0.0',
      description: [
        'EdgeSSH（Cloudflare Workers 上的 WebSSH 工作台）REST/WebSocket 接口参考。',
        '认证：GitHub 模式浏览器会话 Cookie（cookieAuth）或 CLI 令牌 Bearer（bearerAuth）；Cloudflare Access 模式由 Access 网关校验外部身份。',
        '错误结构：JSON `{ "error": string, "code"?: string }`，HTTP 状态码 400/401/403/404/405/409/413/415/429/500。',
        '限流：S10 固定窗口，按 IP/账号维度；超限返回 429 + Retry-After（错误码 rate_limited），规则名见各操作 x-rate-limit。',
        'step-up：启用 MFA 时，带 x-step-up 的操作需要 5 分钟单次 X-Step-Up-Token（绑定调用方会话并单次使用）。',
        'CLI 令牌动作：read/connect/exec/sftp/credentials/manage；manage 仅限全部主机并覆盖全部动作。',
        '远程 MCP 与进程日志跟随协议说明见文档站 API 参考页。',
      ].join('\n'),
    },
    servers: [{ url: 'https://edgessh.example.com', description: '部署入口（APP_ORIGIN、自定义域名或 workers.dev）' }],
    tags: TAGS,
    paths: buildPaths(sortedRoutes),
    components: components(),
  };
}

function yamlKey(key) {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? key : JSON.stringify(key);
}

function yamlScalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function isScalar(value) {
  return value === null || typeof value !== 'object';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emitEntry(key, value, indent, lines) {
  const pad = ' '.repeat(indent);
  if (isScalar(value)) {
    lines.push(`${pad}${yamlKey(key)}: ${yamlScalar(value)}`);
  } else if (Array.isArray(value) && value.length === 0) {
    lines.push(`${pad}${yamlKey(key)}: []`);
  } else if (isPlainObject(value) && Object.keys(value).length === 0) {
    lines.push(`${pad}${yamlKey(key)}: {}`);
  } else {
    lines.push(`${pad}${yamlKey(key)}:`);
    emitValue(value, indent + 2, lines);
  }
}

function emitValue(value, indent, lines) {
  const pad = ' '.repeat(indent);
  if (isScalar(value)) {
    lines.push(`${pad}${yamlScalar(value)}`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) { lines.push(`${pad}[]`); return; }
    for (const item of value) {
      if (isScalar(item)) {
        lines.push(`${pad}- ${yamlScalar(item)}`);
      } else if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, val]) => val !== undefined);
        if (entries.length === 0) { lines.push(`${pad}- {}`); continue; }
        const [[firstKey, firstValue], ...rest] = entries;
        if (isScalar(firstValue)) {
          lines.push(`${pad}- ${yamlKey(firstKey)}: ${yamlScalar(firstValue)}`);
        } else if (Array.isArray(firstValue) && firstValue.length === 0) {
          lines.push(`${pad}- ${yamlKey(firstKey)}: []`);
        } else if (isPlainObject(firstValue) && Object.keys(firstValue).length === 0) {
          lines.push(`${pad}- ${yamlKey(firstKey)}: {}`);
        } else {
          lines.push(`${pad}- ${yamlKey(firstKey)}:`);
          emitValue(firstValue, indent + 4, lines);
        }
        for (const [key, val] of rest) emitEntry(key, val, indent + 2, lines);
      } else {
        lines.push(`${pad}-`);
        emitValue(item, indent + 2, lines);
      }
    }
    return;
  }
  for (const [key, val] of Object.entries(value)) {
    if (val === undefined) continue;
    emitEntry(key, val, indent, lines);
  }
}

export function renderOpenApiYaml(doc = buildOpenApiDocument()) {
  const lines = ['# 由 scripts/gen-openapi.mjs 生成，请勿手工编辑；运行 npm run docs:openapi 重新生成。'];
  emitValue(doc, 0, lines);
  return `${lines.join('\n')}\n`;
}

function mdEscape(value) {
  return String(value).replaceAll('|', '\\|');
}

function authLabel(item) {
  if (item.auth === 'public') return '公开';
  if (item.auth === 'session') return '仅浏览器会话';
  if (item.auth === 'bearer') return 'CLI Bearer';
  return '浏览器会话 / CLI Bearer';
}

export function renderApiMarkdown(routes = API_ROUTES) {
  const lines = [
    '---',
    'title: API 参考',
    'description: EdgeSSH REST、WebSocket 与 Remote MCP 接口参考（由路由清单生成，含认证、CLI 令牌动作、限流与进程日志协议）。',
    '---',
    '',
    '# API 参考',
    '',
    '本页与 `docs/api/openapi.yaml`（OpenAPI 3.1）由同一份路由清单 `scripts/openapi-routes.mjs` 生成，',
    '`npm run docs:openapi` 重新生成，`npm run test:docs`（含 `scripts/check-openapi.mjs`）校验文档与真实路由源码一致。',
    '',
    '- OpenAPI 文件：[docs/api/openapi.yaml](https://github.com/lunnlew/EdgeSSH/blob/main/docs/api/openapi.yaml)（也可在仓库内用 Swagger/Redoc/OpenAPI 工具加载）',
    '- 生成与校验：`npm run docs:openapi` / `npm run docs:openapi:check`',
    '',
    '## 认证与安全约定',
    '',
    '- **浏览器会话（cookieAuth）**：GitHub 模式使用 HttpOnly/Secure/SameSite=Lax 会话 Cookie（30 天绝对有效期、默认 24 小时空闲超时，滑动刷新通过 `Set-Cookie` 写回）；Cloudflare Access 模式由 Access 网关校验外部身份。',
    '- **CLI 令牌（bearerAuth）**：`Authorization: Bearer edgessh_cli_...`，动作集合 `read` / `connect` / `exec` / `sftp` / `credentials` / `manage`，可限定主机范围；`manage` 仅允许全部主机并覆盖全部动作。令牌管理、登录/退出等仅浏览器会话接口拒绝 CLI 令牌。',
    '- **WebSocket**：`/api/ssh`、`/api/sftp`、`/api/processes` 先通过 `POST /api/session` 或 `POST /api/connect` 获取 60 秒一次性签名票据，再以 `GET` + `Upgrade: websocket` 升级（101）；进程/SFTP 辅助通道使用一次性附着 URL。',
    '- **step-up**：启用 MFA 时，标记 `x-step-up` 的操作需携带 `X-Step-Up-Token`（5 分钟、绑定调用方会话、单次使用）。',
    '- **限流（S10）**：固定窗口计数，按 IP / 账号维度；超限返回 `429`、`Retry-After` 与 `{ "error": "...", "code": "rate_limited" }`。规则名见下表「限流」列（与 `src/rate-limit.ts` 一致）。',
    '- **错误结构**：`{ "error": "中文或英文说明", "code"?: "机器可读错误码" }`；常见状态码 400/401/403/404/405/409/413/415/429/500。',
    '- **审计**：敏感操作写入 `audit_log`（动作白名单见 `src/shared/audit-actions.ts`）；`process.logs` 只记录主机/PID/来源摘要，不记录日志内容。',
    '',
    '## 路由总览',
    '',
  ];
  const byTag = new Map();
  for (const item of [...routes].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))) {
    if (!byTag.has(item.tag)) byTag.set(item.tag, []);
    byTag.get(item.tag).push(item);
  }
  for (const tag of TAGS) {
    const items = byTag.get(tag.name);
    if (!items?.length) continue;
    lines.push(`### ${tag.name}`, '', tag.description, '', '| 方法 | 路径 | 说明 | 认证 | CLI 动作 | 限流 | step-up |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const item of items) {
      lines.push(`| ${item.method.toUpperCase()} | \`${mdEscape(item.path)}\` | ${mdEscape(item.summary)} | ${authLabel(item)} | ${item.tokenAction ?? '—'} | ${item.rateLimit ?? '—'} | ${item.stepUp ? '需要' : '—'} |`);
    }
    lines.push('');
  }
  lines.push(
    '## 进程日志跟随协议（C10，`/api/processes` WebSocket）',
    '',
    `在已附着的进程监控 WebSocket 上发送 \`process_logs\` 请求，服务端在同一 SSH 连接上打开独立 exec 通道运行受限命令并流式推送；\`process_logs_stop\` 或断开时关闭通道终止远端命令。`,
    '',
    '### 请求字段（`process_logs`）',
    '',
    '| 字段 | 类型 | 说明 |',
    '| --- | --- | --- |',
    `| \`requestId\` | string | 1–64 个安全字符，服务端按此匹配响应 |`,
    `| \`pid\` | integer | 1..2147483647；journal 使用 \`journalctl _PID=<pid>\`，不拼接任意用户输入 |`,
    `| \`lines\` | integer? | 默认 200，上限 2000 |`,
    `| \`follow\` | boolean? | 默认 false；true 时使用 \`journalctl -f\` / \`tail -F\` |`,
    `| \`source\` | enum? | \`auto\`（默认，journal 优先，缺失时回退到允许的日志文件）/\`journal\`/\`file\` |`,
    `| \`path\` | string? | \`source=file\` 必填；仅允许 \`/var/log/\` 下的普通字符路径，拒绝 \`..\`、控制字符与 shell 元字符；远端以 \`readlink -f\` 二次确认解析结果仍在 \`/var/log/\` 内 |`,
    '',
    '### 服务端消息',
    '',
    '| 消息 | 字段 | 说明 |',
    '| --- | --- | --- |',
    '| `process_logs_start` | `requestId`, `pid`, `source`, `target`, `follow` | 远端命令已启动 |',
    '| `process_logs_chunk` | `requestId`, `data`, `truncated?` | UTF-8 安全切分的日志分块（≤4096 字符）；`truncated=true` 表示触发速率/总量截断 |',
    '| `process_logs_end` | `requestId`, `reason` | `complete` / `stopped` / `closed` / `limit` |',
    '| `process_logs_error` | `requestId`, `code`, `message` | `invalid_request` / `path_not_allowed` / `tool_missing` / `not_found` / `permission_denied` / `limit` / `timeout` / `internal` |',
    '',
    '### 安全与资源限制',
    '',
    '- 仅沿用已有会话权限：`/api/processes` 附着要求浏览器会话或 `manage` CLI 令牌；日志请求不额外读取进程环境变量、凭据或命令行秘密，不落库明文日志。',
    '- 每条日志流的远端命令由严格白名单参数构造（无 shell 拼接任意用户输入）；`source=auto/file` 的路径在远端再做符号链接逃逸检查。',
    '- 上限：默认 200 行、最多 2000 行；每块 ≤4096 字符；每流 64 KiB/s 速率上限、总输出 1 MiB、最长 10 分钟；最多 4 条并发日志流。超限发送 `process_logs_end`（`limit`）或带 `truncated` 的分块并终止远端命令。',
    '- 审计：每次成功打开日志流写入 `process.logs`（目标摘要含 host/pid/source/target，不含日志内容）。',
    '',
    '## Remote MCP 传输',
    '',
    '- `POST /mcp`：JSON-RPC 2.0，按 `Accept` 协商 `application/json` 或单条 `text/event-stream` SSE 事件；无状态、不维护 `Mcp-Session-Id`；`GET`/`DELETE` 返回 405。',
    '- 认证：`Authorization: Bearer` CLI 令牌；限流 `mcp`（IP 120 次/分钟 + 账号 60 次/分钟）。',
    '- 发现：`GET /.well-known/oauth-protected-resource` 与 `/mcp` 变体（RFC 9728，公开、`authorization_servers: []`）；401 响应带 `WWW-Authenticate: Bearer ... resource_metadata="..."`。',
    '',
    '## 相关文档',
    '',
    '- [Agent CLI](/usage/agent-cli)',
    '- [Remote MCP](/usage/mcp)',
    '- [架构与安全边界](/reference/security)',
    '- [支持范围与限制](/reference/limits)',
    '',
  );
  return `${lines.join('\n')}`;
}

export function extractSourceRouteLiterals(sourceByFile) {
  const literals = new Map();
  const pattern = /['"`](\/(?:api|auth|cli-auth|mcp|\.well-known|__cron|_forward)(?:\/?[A-Za-z0-9_./:{}-]*)?)['"`]/g;
  for (const [file, source] of Object.entries(sourceByFile)) {
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const literal = match[1].split('?')[0];
      if (!literal || literal.includes('${')) continue;
      const normalized = literal.length > 1 ? literal.replace(/\/+$/, '') : literal;
      if (!literals.has(normalized)) literals.set(normalized, new Set());
      literals.get(normalized).add(file);
    }
  }
  return literals;
}

function coversLiteral(routePath, literal) {
  if (literal === '/' || !literal) return true;
  if (routePath === literal) return true;
  if (routePath.startsWith(`${literal}/`)) return true;
  if (literal.startsWith(`${routePath.replace(/\{[^}]+\}/g, '')}/`)) return true;
  // journal/other known false positives? keep exact prefix semantics.
  return false;
}

/**
 * 校验清单、文档产物与源码路由字面量的一致性；返回 { ok, errors }。
 * 纯函数，测试可构造缺漏/篡改文档用例。
 */
export function checkOpenApi({ routes, openapiText, markdownText, sourceLiterals }) {
  const errors = [];
  const seen = new Map();
  for (const item of routes) {
    if (!HTTP_METHODS.includes(item.method)) errors.push(`未知 HTTP 方法: ${item.method} ${item.path}`);
    const key = `${item.method} ${item.path}`;
    if (seen.has(key)) errors.push(`重复路由: ${key}`);
    seen.set(key, item);
    if (!item.tag || !TAGS.some((tag) => tag.name === item.tag)) errors.push(`未知标签: ${key} -> ${item.tag}`);
    if (!item.summary) errors.push(`缺少摘要: ${key}`);
    if (!['either', 'session', 'bearer', 'public'].includes(item.auth)) errors.push(`无效认证类型: ${key}`);
    if (item.auth === 'either' && !item.tokenAction && item.path !== '/api/session' && item.path !== '/api/connect') {
      errors.push(`缺少 CLI 令牌动作标注: ${key}`);
    }
  }
  if (typeof openapiText === 'string') {
    const expected = renderOpenApiYaml(buildOpenApiDocument(routes));
    if (openapiText !== expected) errors.push('docs/api/openapi.yaml 与路由清单生成结果不一致（请运行 npm run docs:openapi）');
    // 独立检查序列化后的文档确实包含每个路由的 HTTP 方法，避免生成器漏写。
    for (const item of routes) {
      const marker = `${JSON.stringify(item.path)}:`;
      if (!openapiText.includes(marker)) errors.push(`openapi.yaml 缺少路径: ${item.path}`);
      if (!openapiText.includes(`    ${item.method}:`) && !openapiText.includes(`  ${item.method}:`)) {
        // 路径块下的方法行缩进为 4 空格；这里宽松检查方法行是否存在。
        if (!openapiText.includes(`${item.method}:`)) errors.push(`openapi.yaml 缺少方法: ${item.method} ${item.path}`);
      }
    }
  }
  if (typeof markdownText === 'string') {
    const expected = renderApiMarkdown(routes);
    if (markdownText !== expected) errors.push('docs/api/index.md 与路由清单生成结果不一致（请运行 npm run docs:openapi）');
    for (const item of routes) {
      if (!markdownText.includes(`\`${item.path}\``)) errors.push(`API 参考页缺少路径: ${item.path}`);
    }
  }
  if (sourceLiterals) {
    const entries = sourceLiterals instanceof Map ? [...sourceLiterals.entries()] : Object.entries(sourceLiterals);
    for (const [literal, files] of entries) {
      if (!routes.some((item) => coversLiteral(item.path, literal))) {
        const where = files instanceof Set ? [...files].join(', ') : String(files);
        errors.push(`源码路由未被 OpenAPI 清单覆盖: ${literal}（${where}）`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
