import { MAX_JUMP_HOPS, parseConnectMessage, type Env, type JumpConnectionConfig } from '../types';
import { isInternalTarget, isMeshAddress, isPrivateAddress } from '../backend/security';
import { hostProbeTarget, probeHostTarget } from '../backend/host-status';
import { decryptHost, encryptHost } from './crypto';
import { APIError, json, readJSON } from './http';
import { locateHost } from './location';
import type { CloudHost, CloudHostJump, HostLocation, HostSystemInfo, SessionPlacement } from '../shared/host-contracts';
import { readKeychainKey } from './keychain';
import { isSessionPlacement } from './session-placement';
import { requireStepUp } from './security';
import { recordAudit } from './audit';

export interface JumpPayload {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  fingerprint?: string;
  hostCaKey?: string;
  jump?: JumpPayload;
}

export interface HostPayload {
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  hostCaKey?: string;
  location: HostLocation | null;
  sessionPlacement?: SessionPlacement;
  locationHost?: string;
  locationCheckedAt?: number;
  system?: HostSystemInfo | null;
  jump?: JumpPayload;
}
interface HostRow { id: string; encrypted_payload: string; updated_at: number }

const LOCATION_RETRY_MS = 24 * 60 * 60 * 1000;
const LOCATION_REFRESH_BATCH = 8;

function safeJumpMetadata(jump: JumpPayload): CloudHostJump {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.keychainId ? { keychainId: jump.keychainId } : {}),
    ...(jump.certificate ? { certificate: jump.certificate } : {}),
    fingerprint: jump.fingerprint ?? '',
    ...(jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    hasCredential: jump.password !== undefined || Boolean(jump.privateKey) || Boolean(jump.keychainId),
    ...(jump.jump ? { jump: safeJumpMetadata(jump.jump) } : {}),
  };
}

function metadata(id: string, payload: HostPayload, updatedAt: number): CloudHost {
  const { password, privateKey, keyPassphrase, locationCheckedAt, jump, sessionPlacement, ...safe } = payload;
  const safeJump = jump ? safeJumpMetadata(jump) : undefined;
  return {
    ...safe,
    ...(safeJump ? { jump: safeJump } : {}),
    sessionPlacement: sessionPlacement ?? 'auto',
    system: payload.system ?? null, id, updatedAt,
    hasCredential: password !== undefined || Boolean(privateKey) || Boolean(payload.keychainId),
  };
}

async function refreshLocation(payload: HostPayload): Promise<void> {
  // Mesh 主机地址是 100.96.0.0/12 私网 IP；位置解析改用节点连接器的公网出口 IP。
  // locateHost 本身会过滤私有地址，保证地理定位服务只收到公网 IP。
  payload.location = await locateHost(payload.locationHost || payload.host);
  payload.locationCheckedAt = Date.now();
}

function text(body: Record<string, unknown>, key: string, max: number, fallback = ''): string {
  const value = body[key] ?? fallback;
  if (typeof value !== 'string' || value.length > max) throw new APIError(`${key} 格式无效。`);
  return value;
}

function systemInfo(body: Record<string, unknown>): HostSystemInfo {
  const family = body.family;
  if (!['linux', 'darwin', 'freebsd', 'windows', 'unknown'].includes(String(family))) throw new APIError('系统类型无效。');
  return {
    family: family as HostSystemInfo['family'],
    distribution: text(body, 'distribution', 40).toLowerCase(),
    name: text(body, 'name', 120),
    version: text(body, 'version', 80),
    architecture: text(body, 'architecture', 32),
  };
}

function toJumpPayload(jump: JumpConnectionConfig): JumpPayload {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.password !== undefined ? { password: jump.password } : {}),
    ...(jump.privateKey !== undefined ? { privateKey: jump.privateKey } : {}),
    ...(jump.certificate !== undefined ? { certificate: jump.certificate } : {}),
    ...(jump.keychainId !== undefined ? { keychainId: jump.keychainId } : {}),
    ...(jump.keyPassphrase !== undefined ? { keyPassphrase: jump.keyPassphrase } : {}),
    fingerprint: jump.expectedFingerprint ?? '',
    ...(jump.hostCaKey !== undefined ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: toJumpPayload(jump.jump) } : {}),
  };
}

function toJumpConnectInput(j: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'connect', host: j.host, port: j.port, username: j.username, authMethod: j.authMethod,
    ...(j.authMethod === 'publickey'
      ? {
        ...(j.keychainId !== undefined ? { keychainId: j.keychainId }
          : { privateKey: j.privateKey, ...(j.keyPassphrase !== undefined ? { keyPassphrase: j.keyPassphrase } : {}) }),
        ...(j.certificate !== undefined ? { certificate: j.certificate } : {}),
      }
      : { password: j.password, ...(j.certificate !== undefined ? { certificate: j.certificate } : {}) }),
    term: 'xterm-256color', expectedFingerprint: j.fingerprint || undefined,
    ...(j.hostCaKey !== undefined ? { hostCaKey: j.hostCaKey } : {}),
  };
}

function parseJumpChain(j: Record<string, unknown>, depth = 0): JumpConnectionConfig {
  if (depth >= MAX_JUMP_HOPS) throw new Error(`Too many jump hosts (max ${MAX_JUMP_HOPS})`);
  if (j.jump !== undefined && (!j.jump || typeof j.jump !== 'object' || Array.isArray(j.jump))) {
    throw new Error('Invalid jump host configuration');
  }
  const parsed = parseConnectMessage(toJumpConnectInput(j));
  if (parsed.authMethod === 'agent') throw new Error('SSH agent authentication is not supported with jump hosts');
  if (parsed.port === 25) throw new Error('Cloudflare Workers cannot connect to outbound TCP port 25');
  if (depth === 0) {
    if (isInternalTarget(parsed.host) || isMeshAddress(parsed.host)) throw new Error('The first jump host must be a public address');
  } else if (!isInternalTarget(parsed.host) || isMeshAddress(parsed.host)) {
    throw new Error('Nested jump hosts must be private internal targets');
  }
  const nested = j.jump !== undefined ? parseJumpChain(j.jump as Record<string, unknown>, depth + 1) : undefined;
  return {
    host: parsed.host, port: parsed.port, username: parsed.username,
    authMethod: parsed.authMethod as 'password' | 'publickey',
    ...(parsed.password !== undefined ? { password: parsed.password } : {}),
    ...(parsed.privateKey !== undefined ? { privateKey: parsed.privateKey } : {}),
    ...(parsed.certificate !== undefined ? { certificate: parsed.certificate } : {}),
    ...(parsed.keychainId !== undefined ? { keychainId: parsed.keychainId } : {}),
    ...(parsed.keyPassphrase !== undefined ? { keyPassphrase: parsed.keyPassphrase } : {}),
    ...(parsed.expectedFingerprint !== undefined ? { expectedFingerprint: parsed.expectedFingerprint } : {}),
    ...(parsed.hostCaKey !== undefined ? { hostCaKey: parsed.hostCaKey } : {}),
    ...(nested ? { jump: nested } : {}),
  };
}

function connectionTrustSnapshot(payload: HostPayload | JumpPayload): string {
  return JSON.stringify({
    host: payload.host, port: payload.port, username: payload.username, authMethod: payload.authMethod,
    password: payload.password ?? null, privateKey: payload.privateKey ?? null,
    certificate: payload.certificate ?? null, keychainId: payload.keychainId ?? null,
    keyPassphrase: payload.keyPassphrase ?? null, fingerprint: payload.fingerprint ?? '',
    hostCaKey: payload.hostCaKey ?? null,
    jump: payload.jump ? JSON.parse(connectionTrustSnapshot(payload.jump)) : null,
  });
}

function parseJumpInput(value: unknown): JumpConnectionConfig | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new APIError('跳板机配置无效。');
  const j = value as Record<string, unknown>;
  try {
    return parseJumpChain(j);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.toLowerCase().includes('host ca key')) {
      throw new APIError('跳板机主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。');
    }
    if (message.includes('Nested jump hosts must be private internal targets')) {
      throw new APIError('上游跳板机必须是私网 IP 或内部域名。');
    }
    if (message.includes('Too many jump hosts')) throw new APIError('跳板机链最多支持 4 跳。');
    if (message.includes('Jump host chain contains a loop')) throw new APIError('跳板机链不能包含重复的主机和端口。');
    if (message.includes('The first jump host must be a public address')) {
      throw new APIError('第一跳跳板机必须是公网主机。');
    }
    throw new APIError('跳板机必须是公网主机，并请检查端口、用户名、凭据和指纹格式。');
  }
}

function validate(body: Record<string, unknown>, previous?: HostPayload): HostPayload {
  const authMethod = body.authMethod;
  const credential = authMethod === 'publickey'
    ? body.keychainId !== undefined ? { keychainId: body.keychainId, ...(body.privateKey !== undefined ? { privateKey: body.privateKey } : {}) }
      : body.privateKey !== undefined ? { privateKey: body.privateKey }
        : previous?.keychainId ? { keychainId: previous.keychainId } : { privateKey: previous?.privateKey }
    : { password: body.password ?? (previous && previous.authMethod === authMethod ? previous.password : undefined) };
  // 只有沿用同一私钥或密钥引用时才保留旧口令；更换凭据后不能把旧口令套给新密钥。
  const sameCredential = previous?.authMethod === 'publickey'
    && ('keychainId' in credential ? credential.keychainId === previous.keychainId
      : !previous.keychainId && credential.privateKey === previous.privateKey);
  const keyPassphrase = authMethod === 'publickey'
    ? ((typeof body.keyPassphrase === 'string' ? body.keyPassphrase : sameCredential ? previous?.keyPassphrase : undefined) || undefined)
    : undefined;
  if (body.certificate !== undefined && typeof body.certificate !== 'string') throw new APIError('SSH 证书格式无效。');
  const submittedCertificate = typeof body.certificate === 'string' ? body.certificate.trim() || undefined : undefined;
  if (authMethod === 'password' && submittedCertificate !== undefined) throw new APIError('SSH 证书只能用于公钥认证。');
  const certificate = authMethod === 'publickey'
    ? (typeof body.certificate === 'string' ? submittedCertificate : sameCredential ? previous?.certificate : undefined)
    : undefined;
  if (body.hostCaKey !== undefined && typeof body.hostCaKey !== 'string') throw new APIError('主机 CA 公钥格式无效。');
  const submittedHostCaKey = typeof body.hostCaKey === 'string' ? body.hostCaKey.trim() || undefined : undefined;
  const hostCaKey = typeof body.hostCaKey === 'string' ? submittedHostCaKey : previous?.hostCaKey;
  const jumpConfig = parseJumpInput(body.jump);
  let connection;
  try {
    connection = parseConnectMessage({
      type: 'connect', host: body.host, port: body.port, username: body.username, authMethod, ...credential,
      ...(certificate !== undefined ? { certificate } : {}),
      ...(keyPassphrase !== undefined ? { keyPassphrase } : {}),
      term: body.termType, expectedFingerprint: body.fingerprint || undefined,
      ...(hostCaKey !== undefined ? { hostCaKey } : {}),
      ...(jumpConfig ? { jump: jumpConfig } : {}),
    });
  } catch (error) {
    if (jumpConfig && error instanceof Error && error.message.includes('private internal target')) {
      throw new APIError('使用跳板机时，内网主机必须是私网 IP 或内部域名。');
    }
    if (error instanceof Error && error.message.toLowerCase().includes('host ca key')) {
      throw new APIError('主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。');
    }
    if (error instanceof Error && error.message.toLowerCase().includes('certificate')) {
      throw new APIError('SSH 证书格式无效，请填写用户证书公钥行。');
    }
    throw new APIError('请检查主机地址、端口、用户名、凭据和指纹格式。');
  }
  if (connection.port === 25 || connection.jump?.port === 25) throw new APIError('不支持端口 25。');
  const encoding = text(body, 'encoding', 20, 'utf-8');
  if (!['utf-8', 'gb18030', 'big5'].includes(encoding.toLowerCase())) throw new APIError('不支持此终端编码。');
  const requestedLocationHost = typeof body.locationHost === 'string' ? body.locationHost.trim() : '';
  const locationHost = requestedLocationHost && requestedLocationHost.length <= 253 && !isPrivateAddress(requestedLocationHost)
    ? requestedLocationHost
    : jumpConfig?.host ?? (previous?.host === connection.host ? previous?.locationHost : undefined);
  let sessionPlacement: SessionPlacement = previous?.sessionPlacement ?? 'auto';
  if (body.sessionPlacement !== undefined) {
    if (!isSessionPlacement(body.sessionPlacement)) throw new APIError('会话机房设置无效。');
    sessionPlacement = body.sessionPlacement;
  }
  return {
    name: text(body, 'name', 80, connection.host).trim() || connection.host,
    group: text(body, 'group', 40, '个人').trim() || '个人',
    host: connection.host, port: connection.port, username: connection.username,
    authMethod: connection.authMethod as 'password' | 'publickey', password: connection.password, privateKey: connection.privateKey,
    certificate: connection.certificate,
    keychainId: connection.keychainId,
    keyPassphrase: connection.keyPassphrase,
    initialCommand: text(body, 'initialCommand', 4096), termType: connection.term,
    encoding, fingerprint: connection.expectedFingerprint ?? '',
    ...(hostCaKey !== undefined ? { hostCaKey } : {}),
    location: previous?.location ?? null,
    sessionPlacement,
    ...(locationHost ? { locationHost } : {}),
    locationCheckedAt: previous?.locationCheckedAt,
    system: previous?.host === connection.host ? previous.system ?? null : null,
    ...(connection.jump ? { jump: toJumpPayload(connection.jump) } : {}),
  };
}

export async function hostsRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  const match = /^\/api\/hosts(?:\/([a-f0-9-]{36})(?:\/(credentials|jump-credentials|location|system|status))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  if (!id && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM hosts WHERE account_id = ? ORDER BY updated_at DESC')
      .bind(accountId).all<HostRow>();
    const records = await Promise.all(rows.results.map(async (row) => ({
      row, payload: await decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, row.id),
    })));
    const retryBefore = Date.now() - LOCATION_RETRY_MS;
    const stale = records.filter(({ payload }) => !payload.location && (payload.locationCheckedAt ?? 0) < retryBefore)
      .slice(0, LOCATION_REFRESH_BATCH);
    if (stale.length) {
      // 每次列表最多回填少量旧记录，避免大账户刷新时同时发起过多外部查询。
      await Promise.all(stale.map(async ({ row, payload }) => {
        await refreshLocation(payload);
        row.encrypted_payload = await encryptHost(payload, env.ENCRYPTION_KEY, accountId, row.id);
      }));
      await env.DB.batch(stale.map(({ row }) => env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(row.encrypted_payload, row.id, accountId, row.updated_at)));
    }
    return json({ hosts: records.map(({ row, payload }) => metadata(row.id, payload, row.updated_at)) });
  }
  let previous: HostPayload | undefined;
  let previousRow: HostRow | undefined;
  if (id) {
    const row = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM hosts WHERE id = ? AND account_id = ?')
      .bind(id, accountId).first<HostRow>();
    if (!row) throw new APIError('主机不存在。', 404);
    previousRow = row;
    if (request.method === 'DELETE' && !action) {
      await requireStepUp(request, env, accountId);
      await env.DB.prepare('DELETE FROM hosts WHERE id = ? AND account_id = ?').bind(id, accountId).run();
      await recordAudit(env, accountId, 'host.delete', 'host', id);
      return json({ ok: true });
    }
    previous = await decryptHost<HostPayload>(previousRow.encrypted_payload, env.ENCRYPTION_KEY, accountId, id);
    if (!action && request.method === 'GET') {
      // 新标签页 /connect/:hostId 直达只需解密目标主机，避免拉取并解密整个主机列表，
      // 也不触发列表上的位置回填与在线状态探测。
      return json({ host: metadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'credentials' && request.method === 'POST') {
      await requireStepUp(request, env, accountId);
      await recordAudit(env, accountId, 'host.credentials.read', 'host', id);
      return json({ password: previous.password, privateKey: previous.privateKey, certificate: previous.certificate,
        keychainId: previous.keychainId, keyPassphrase: previous.keyPassphrase });
    }
    if (action === 'jump-credentials' && request.method === 'POST') {
      await requireStepUp(request, env, accountId);
      const hopParam = new URL(request.url).searchParams.get('hop');
      let jump = previous.jump;
      if (hopParam !== null) {
        if (!/^\d{1,2}$/.test(hopParam)) throw new APIError('跳板机序号无效。');
        for (let index = 0; index < Number(hopParam) && jump; index++) jump = jump.jump;
      }
      await recordAudit(env, accountId, 'host.jump_credentials.read', 'host', id);
      return json(jump
        ? { password: jump.password, privateKey: jump.privateKey, certificate: jump.certificate,
          keychainId: jump.keychainId, keyPassphrase: jump.keyPassphrase }
        : {});
    }
    if (action === 'location' && request.method === 'POST') {
      await refreshLocation(previous);
      const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
      const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      return json({ host: metadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'system' && request.method === 'POST') {
      previous.system = systemInfo(await readJSON(request));
      const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
      const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      return json({ host: metadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'status' && request.method === 'GET') {
      return json(await probeHostTarget(env, hostProbeTarget(previous)));
    }
  }
  if (action || (id ? request.method !== 'PUT' : request.method !== 'POST')) throw new APIError('不支持此请求方法。', 405);
  const payload = validate(await readJSON(request), previous);
  // 修改既有主机的目标、身份、凭据、指纹、主机 CA 或跳板机链可能让 Worker 把已保存凭据发往新目标，
  // 与读取凭据同属敏感操作，启用二次验证后必须携带短期令牌；只改名称/分组等展示字段不拦截。
  if (previous && connectionTrustSnapshot(previous) !== connectionTrustSnapshot(payload)) {
    await requireStepUp(request, env, accountId);
  }
  if (payload.keychainId) await readKeychainKey(env, accountId, payload.keychainId);
  for (let hop = payload.jump; hop; hop = hop.jump) {
    if (hop.keychainId) await readKeychainKey(env, accountId, hop.keychainId);
  }
  const hostId = id ?? crypto.randomUUID();
  if (!previous || previous.host !== payload.host || !previous.location) {
    await refreshLocation(payload);
  }
  const encrypted = await encryptHost(payload, env.ENCRYPTION_KEY, accountId, hostId);
  const now = Date.now();
  if (id) {
    const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?')
      .bind(encrypted, now, id, accountId).run();
    if (!result.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
    await recordAudit(env, accountId, 'host.update', 'host', hostId);
  } else {
    // 在同一 SQL 语句里检查配额，避免并发新增绕过限制，也限制列表解密的 CPU 开销。
    const result = await env.DB.prepare(`INSERT INTO hosts(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM hosts WHERE account_id = ?) < 200`)
      .bind(hostId, accountId, encrypted, now, accountId).run();
    if (!result.meta.changes) throw new APIError('第一版每个账户最多保存 200 台主机。', 409);
    await recordAudit(env, accountId, 'host.create', 'host', hostId);
  }
  return json({ host: metadata(hostId, payload, now) }, id ? 200 : 201);
}
