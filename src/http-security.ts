export function secureResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (response.headers.get('Content-Type')?.includes('text/html')) {
    headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function corsResponse(response: Response): Response {
  // WebSocket 升级响应（101）必须原样返回，不能用 new Response 重新包装：
  // 复制 Sec-WebSocket-* / Upgrade / Connection 等握手头并重建 Response 会
  // 破坏 Cloudflare 运行时与浏览器之间的升级握手，导致前端概率性出现
  // "WebSocket 传输错误"（de005b5 引入的回归）。WebSocket 协议本身不受
  // 同源/CORS 约束，101 响应无需附加 CORS 头。
  if (response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, X-Step-Up-Token');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function corsPreflightResponse(): Response {
  return secureResponse(new Response(null, {
    status: 204,
    headers: { 'Access-Control-Max-Age': '86400' },
  }));
}

export function jsonError(error: string, status: number, code?: string): Response {
  return secureResponse(Response.json({
    error,
    ...(code ? { code } : {}),
    ...(code === 'step_up_required' ? { stepUp: 'otp' } : {}),
  }, { status, headers: { 'Cache-Control': 'no-store' } }));
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.startsWith('[') && host.endsWith(']')) {
    const ipv6 = host.slice(1, -1);
    if (ipv6 === '::1') return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
    return mapped ? (Number.parseInt(mapped[1], 16) & 0xff00) === 0x7f00 : false;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function isProductionHttp(request: Request): boolean {
  const url = new URL(request.url);
  return url.protocol === 'http:' && request.headers.has('CF-Connecting-IP')
    && !isLoopbackHostname(url.hostname);
}

export function hasValidWebSocketOrigin(request: Request): boolean {
  return request.headers.get('Origin') === new URL(request.url).origin;
}

export function httpsRedirect(request: Request): Response {
  const url = new URL(request.url);
  url.protocol = 'https:';
  return secureResponse(new Response(null, {
    status: 308,
    headers: { Location: url.toString(), 'Cache-Control': 'no-store' },
  }));
}
