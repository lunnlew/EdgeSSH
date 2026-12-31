import type { Env } from '../types';
import { CLI_TOKEN_ACTIONS } from '../accounts/cli-tokens';
import { corsResponse, secureResponse } from '../http-security';

export const MCP_RESOURCE_PATH = '/mcp';
export const MCP_PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
export const MCP_DISCOVERY_PATHS: ReadonlySet<string> = new Set([
  MCP_PROTECTED_RESOURCE_METADATA_PATH,
  `${MCP_PROTECTED_RESOURCE_METADATA_PATH}/mcp`,
]);
/** RFC 9728 资源元数据中的文档地址（公开仓库文档，不依赖当前部署域名）。 */
export const MCP_DOCUMENTATION_URL = 'https://github.com/lunnlew/EdgeSSH/blob/main/docs/usage/mcp.md';

/**
 * 发现元数据与 401 指引使用的公网 origin：
 * 优先 APP_ORIGIN（部署脚本按正式入口自动写入），未配置时回退请求 URL 的 origin。
 * 不信任请求的 Origin/Host 头，避免伪造元数据里的 resource 地址。
 */
export function mcpPublicOrigin(request: Request, env: Env): string {
  const configured = env.APP_ORIGIN?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
    } catch {
      // 配置非法时回退请求 URL origin。
    }
  }
  return new URL(request.url).origin;
}

export function mcpResourceMetadataUrl(request: Request, env: Env): string {
  return `${mcpPublicOrigin(request, env)}${MCP_PROTECTED_RESOURCE_METADATA_PATH}`;
}

/**
 * RFC 9728 Protected Resource Metadata（公开、无需账号认证）。
 * EdgeSSH Remote MCP 只接受网页创建的 CLI 令牌 Bearer，不提供 MCP OAuth 授权服务器、
 * 动态客户端注册或授权码/令牌端点，因此 authorization_servers 如实为空数组；
 * scopes_supported 列出实际生效的 CLI 令牌操作名（非 OAuth 授权服务器协商的 scope）。
 */
export function mcpProtectedResourceMetadata(request: Request, env: Env): Record<string, unknown> {
  const origin = mcpPublicOrigin(request, env);
  return {
    resource: `${origin}${MCP_RESOURCE_PATH}`,
    resource_name: 'EdgeSSH Remote MCP',
    resource_documentation: MCP_DOCUMENTATION_URL,
    authorization_servers: [],
    bearer_methods_supported: ['header'],
    scopes_supported: [...CLI_TOKEN_ACTIONS],
  };
}

/** 401 指引：RFC 9728 resource_metadata 参数指向公开发现元数据，便于客户端定位资源。 */
export function mcpWwwAuthenticate(request: Request, env: Env): string {
  return `Bearer realm="edgessh-mcp", resource_metadata="${mcpResourceMetadataUrl(request, env)}"`;
}

/** 公开发现元数据路由：同时支持 RFC 9728 根路径与 path-specific `/mcp` 变体。 */
export function mcpDiscoveryRoute(request: Request, env: Env): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return corsResponse(secureResponse(Response.json({
      error: 'Method not allowed',
      code: 'method_not_allowed',
    }, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } })));
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  const body = request.method === 'HEAD'
    ? null
    : JSON.stringify(mcpProtectedResourceMetadata(request, env));
  return corsResponse(secureResponse(new Response(body, { status: 200, headers })));
}
