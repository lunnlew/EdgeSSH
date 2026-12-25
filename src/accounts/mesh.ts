import { APIError } from './http.ts';
import { isPrivateAddress } from '../backend/security.ts';
import type { Env } from '../types.ts';

const CF_API = 'https://api.cloudflare.com/client/v4';
const NODE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,59}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CFResponse<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

interface MeshNodeResult {
  id: string;
  status?: string;
  connections?: { client_id?: string }[];
}

interface MeshConnectionResult {
  conns?: { client_id?: string; origin_ip?: string; colo_name?: string }[];
}

function isPublicLocationIp(value: string): boolean {
  return value.length <= 45 && /^[0-9a-fA-F:.]+$/.test(value) && !isPrivateAddress(value);
}

async function cfFetch<T>(env: Env, path: string, init?: RequestInit): Promise<T> {
  const token = env.MESH_API_TOKEN;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) throw new APIError('Mesh 节点自动创建未配置。', 503);
  const response = await fetch(`${CF_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  let data: CFResponse<T>;
  try { data = await response.json() as CFResponse<T>; }
  catch { throw new APIError('Cloudflare API 返回了无效响应。', 502); }
  if (!response.ok || !data.success) {
    throw new APIError(data.errors?.[0]?.message || `Cloudflare API 请求失败（${response.status}）。`, 502);
  }
  return data.result;
}

function accountPath(env: Env, suffix: string): string {
  return `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID!)}${suffix}`;
}

function installCommand(token: string): string {
  return [
    'set -e',
    '. /etc/os-release',
    'case "$VERSION_CODENAME" in',
    '  jammy|noble|bookworm|trixie|questing|forky) ;;',
    '  *) echo "不支持的发行版：$VERSION_CODENAME。Mesh 节点需要 Ubuntu 22.04+ 或 Debian 12+（>=3 vCPU），请先升级系统。" >&2; exit 1 ;;',
    'esac',
    'sudo apt-get update -qq && sudo apt-get install -y -qq gnupg',
    'curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | sudo gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg',
    'echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ $VERSION_CODENAME main" | sudo tee /etc/apt/sources.list.d/cloudflare-client.list',
    'sudo apt-get update -qq && sudo apt-get install -y -qq cloudflare-mesh',
    "printf 'net.ipv4.ip_forward = 1\\nnet.ipv6.conf.all.forwarding = 1\\nnet.ipv6.conf.all.accept_ra = 2\\n' | sudo tee /etc/sysctl.d/99-zzz-cloudflare-warp-connector.conf",
    'sudo sysctl --system',
    `sudo warp-cli --accept-tos connector new ${token}`,
    'sudo warp-cli --accept-tos connect',
  ].join('\n');
}

export async function createMeshNode(env: Env, name: string): Promise<{ id: string; token: string; command: string }> {
  if (!NODE_NAME_RE.test(name)) throw new APIError('节点名称仅支持字母、数字、下划线和连字符，且不超过 60 个字符。', 400);
  const node = await cfFetch<MeshNodeResult>(env, accountPath(env, '/warp_connector'), {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  if (!node?.id || !UUID_RE.test(node.id)) throw new APIError('Cloudflare 未返回有效的节点 ID。', 502);
  const token = await cfFetch<string>(env, accountPath(env, `/warp_connector/${node.id}/token`));
  if (typeof token !== 'string' || !token) throw new APIError('Cloudflare 未返回有效的节点令牌。', 502);
  return { id: node.id, token, command: installCommand(token) };
}

export async function getMeshNodeStatus(env: Env, id: string): Promise<{ status: string; meshIp: string | null; originIp: string | null; coloName: string | null }> {
  if (!UUID_RE.test(id)) throw new APIError('节点 ID 无效。', 400);
  const node = await cfFetch<MeshNodeResult>(env, accountPath(env, `/warp_connector/${id}`));
  const clientId = node.connections?.[0]?.client_id;
  let meshIp: string | null = null;
  if (clientId && UUID_RE.test(clientId)) {
    const registrations = await cfFetch<{ virtual_ipv4?: string }[]>(
      env,
      accountPath(env, `/devices/registrations?id=${encodeURIComponent(clientId)}`),
    );
    const ip = registrations[0]?.virtual_ipv4;
    if (typeof ip === 'string' && /^100\.(9[6-9]|10[0-9]|11[01])\.\d{1,3}\.\d{1,3}$/.test(ip)) meshIp = ip;
  }
  let originIp: string | null = null;
  let coloName: string | null = null;
  try {
    // 节点详情里的 connections 已废弃，公网出口 IP 需从 /connections 端点获取。
    const connections = await cfFetch<MeshConnectionResult[]>(env, accountPath(env, `/warp_connector/${id}/connections`));
    for (const entry of connections) {
      for (const conn of entry.conns ?? []) {
        if (!coloName && typeof conn.colo_name === 'string' && /^[A-Za-z0-9]{2,8}$/.test(conn.colo_name)) coloName = conn.colo_name;
        if (!originIp && typeof conn.origin_ip === 'string' && isPublicLocationIp(conn.origin_ip)) originIp = conn.origin_ip;
      }
    }
  } catch { /* 连接详情不可用时仍返回节点状态与 Mesh IP */ }
  return { status: node.status ?? 'unknown', meshIp, originIp, coloName };
}

export async function deleteMeshNode(env: Env, id: string): Promise<void> {
  if (!UUID_RE.test(id)) throw new APIError('节点 ID 无效。', 400);
  await cfFetch<unknown>(env, accountPath(env, `/warp_connector/${id}`), { method: 'DELETE' });
}

export async function meshRoute(request: Request, env: Env, pathname: string): Promise<Response> {
  const enabled = Boolean(env.MESH_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID && env.MESH);
  if (pathname === '/api/mesh/config' && request.method === 'GET') {
    return Response.json({ enabled });
  }
  if (pathname === '/api/mesh/nodes' && request.method === 'POST') {
    const body = await request.json<{ name?: unknown }>().catch(() => null);
    if (!body || typeof body !== 'object' || typeof body.name !== 'string') throw new APIError('请提供节点名称。', 400);
    return Response.json(await createMeshNode(env, body.name.trim()));
  }
  const match = /^\/api\/mesh\/nodes\/([0-9a-f-]{36})$/i.exec(pathname);
  if (match) {
    const id = match[1];
    if (request.method === 'GET') return Response.json(await getMeshNodeStatus(env, id));
    if (request.method === 'DELETE') {
      await deleteMeshNode(env, id);
      return Response.json({ ok: true });
    }
  }
  throw new APIError('不支持此请求。', 404);
}
