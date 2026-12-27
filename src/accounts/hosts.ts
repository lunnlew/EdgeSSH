import type { Env } from '../types';
import { hostProbeTarget, probeHostTarget } from '../backend/host-status';
import { decryptHost, encryptHost } from './crypto';
import { APIError, json, readJSON } from './http';
import { locateHost } from './location';
import { hostMetadata, validate, systemInfo, connectionTrustSnapshot, type HostPayload } from './host-payload';
import { readKeychainKey } from './keychain';
import { requireStepUp } from './security';
import { recordAudit } from './audit';

interface HostRow { id: string; encrypted_payload: string; updated_at: number }

const LOCATION_RETRY_MS = 24 * 60 * 60 * 1000;
const LOCATION_REFRESH_BATCH = 8;

async function refreshLocation(payload: HostPayload): Promise<void> {
  // Mesh 主机地址是 100.96.0.0/12 私网 IP；位置解析改用节点连接器的公网出口 IP。
  // locateHost 本身会过滤私有地址，保证地理定位服务只收到公网 IP。
  payload.location = await locateHost(payload.locationHost || payload.host);
  payload.locationCheckedAt = Date.now();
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
    return json({ hosts: records.map(({ row, payload }) => hostMetadata(row.id, payload, row.updated_at)) });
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
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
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
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'system' && request.method === 'POST') {
      previous.system = systemInfo(await readJSON(request));
      const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
      const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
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
  return json({ host: hostMetadata(hostId, payload, now) }, id ? 200 : 201);
}
