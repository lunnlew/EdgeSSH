import type { Env } from '../types';
import { hostProbeTarget, probeHostTarget } from '../backend/host-status';
import { decryptHost, encryptHost } from './crypto';
import { APIError, json, readJSON } from './http';
import { locateHost } from './location';
import {
  hostMetadata, validate, systemInfo, connectionTrustSnapshot, publicHostMetadata, validateHostTrustUpdate,
  type HostPayload,
} from './host-payload';
import {
  HOST_METADATA_ASSIGNMENTS, HOST_METADATA_SELECT, hostMetadataValues, parseHostMetadataRow,
  type HostMetadataRow, type StoredHostMetadata,
} from './host-metadata';
import { readKeychainKey } from './keychain';
import { parseHostCaKey } from '../ssh/host-certificate';
import { base64Bytes, toBufferSource } from '../ssh/utils';
import { requireStepUp } from './security';
import { recordAudit, requestAuditSource } from './audit';
import {
  assertCliTokenAction, assertCliTokenConnection, cliTokenAllowsHost, type CliTokenContext,
} from './cli-tokens';

interface HostRow { id: string; encrypted_payload: string; updated_at: number }

interface HostRecord {
  row: HostMetadataRow;
  metadata: StoredHostMetadata;
  payload?: HostPayload;
  locationCheckedAt: number | null;
}

const LOCATION_RETRY_MS = 24 * 60 * 60 * 1000;
const LOCATION_REFRESH_BATCH = 8;

/** 后台任务调度器；Workers 的 ExecutionContext 满足此结构，单元测试可注入替身。 */
export interface BackgroundTasks {
  waitUntil(promise: Promise<unknown>): void;
}

async function refreshLocation(payload: HostPayload): Promise<void> {
  // Mesh 主机地址是 100.96.0.0/12 私网 IP；位置解析改用节点连接器的公网出口 IP。
  // locateHost 本身会过滤私有地址，保证地理定位服务只收到公网 IP。
  payload.location = await locateHost(payload.locationHost || payload.host);
  payload.locationCheckedAt = Date.now();
}

async function fetchHostPayloads(env: Env, accountId: string, ids: string[]): Promise<HostRow[]> {
  const rows: HostRow[] = [];
  for (let offset = 0; offset < ids.length; offset += 90) {
    const chunk = ids.slice(offset, offset + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const page = await env.DB.prepare(
      `SELECT id, encrypted_payload, updated_at FROM hosts WHERE account_id = ? AND id IN (${placeholders}) ORDER BY updated_at DESC`,
    ).bind(accountId, ...chunk).all<HostRow>();
    rows.push(...page.results);
  }
  return rows;
}

async function selectHostMetadataRows(env: Env, accountId: string, allowedHosts: readonly string[] | null): Promise<HostMetadataRow[]> {
  if (!allowedHosts) {
    return (await env.DB.prepare(`SELECT ${HOST_METADATA_SELECT} FROM hosts WHERE account_id = ? ORDER BY updated_at DESC`)
      .bind(accountId).all<HostMetadataRow>()).results;
  }
  const results: HostMetadataRow[] = [];
  // D1 单条语句绑定参数有限；主机范围最多 200 台，按小批次查询元数据列。
  for (let offset = 0; offset < allowedHosts.length; offset += 90) {
    const chunk = allowedHosts.slice(offset, offset + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const page = await env.DB.prepare(
      `SELECT ${HOST_METADATA_SELECT} FROM hosts WHERE account_id = ? AND id IN (${placeholders}) ORDER BY updated_at DESC`,
    ).bind(accountId, ...chunk).all<HostMetadataRow>();
    results.push(...page.results);
  }
  return results.sort((a, b) => b.updated_at - a.updated_at);
}

/**
 * 列表读取：优先直接使用明文公开元数据列，不再解密凭据密文。
 * 迁移前的旧行缺少元数据列时，才回退解密对应主机一次，并尽力把元数据写回；
 * 回填写回失败不影响本次响应。
 */
async function loadHostRecords(env: Env, accountId: string, rows: HostMetadataRow[]): Promise<HostRecord[]> {
  const entries = rows.map((row) => ({ row, metadata: parseHostMetadataRow(row) }));
  const missingIds = entries.filter((entry) => !entry.metadata).map((entry) => entry.row.id);
  const decrypted = new Map<string, HostPayload>();
  if (missingIds.length) {
    const payloadRows = await fetchHostPayloads(env, accountId, missingIds);
    await Promise.all(payloadRows.map(async (row) => {
      decrypted.set(row.id, await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, row.id));
    }));
    await Promise.all(entries
      .filter((entry) => !entry.metadata && decrypted.has(entry.row.id))
      .map(async (entry) => {
        try {
          await env.DB.prepare(`UPDATE hosts SET ${HOST_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ? AND updated_at = ?`)
            .bind(...hostMetadataValues(decrypted.get(entry.row.id)!), entry.row.id, accountId, entry.row.updated_at).run();
        } catch {
          // 回填尽力而为：写回失败或并发修改时不覆盖新数据，下次列表读取会再尝试。
        }
      }));
  }
  return entries.map((entry) => {
    const payload = decrypted.get(entry.row.id);
    return {
      row: entry.row,
      metadata: entry.metadata ?? publicHostMetadata(payload!),
      ...(payload ? { payload } : {}),
      locationCheckedAt: payload ? (payload.locationCheckedAt ?? null) : entry.row.location_checked_at,
    };
  });
}

/**
 * 列表上的位置回填：不再阻塞列表响应，改为后台定位并回写。
 * 每次最多处理 LOCATION_REFRESH_BATCH 条 24h 未检查的旧记录，单条失败不影响其他主机；
 * 后台任务本身也不抛错，失败时下一次列表读取会按过期规则重试。
 */
async function refreshStaleLocations(env: Env, accountId: string, stale: HostRecord[]): Promise<void> {
  const missingPayload = stale.filter((record) => !record.payload);
  if (missingPayload.length) {
    try {
      const payloadRows = await fetchHostPayloads(env, accountId, missingPayload.map((record) => record.row.id));
      const byId = new Map(payloadRows.map((row) => [row.id, row]));
      await Promise.all(missingPayload.map(async (record) => {
        const row = byId.get(record.row.id);
        if (!row) return;
        try {
          record.payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, record.row.id);
          record.locationCheckedAt = record.payload.locationCheckedAt ?? null;
        } catch {
          // 单条记录解密失败（例如密文损坏）不影响其他主机回填。
        }
      }));
    } catch {
      // 读取失败时不回填，下次列表读取会重试。
    }
  }
  await Promise.all(stale.filter((record) => record.payload).map(async (record) => {
    const payload = record.payload!;
    try {
      await refreshLocation(payload);
      record.metadata = publicHostMetadata(payload);
      record.locationCheckedAt = payload.locationCheckedAt ?? null;
      const encrypted = await encryptHost(payload, env, accountId, record.row.id);
      await env.DB.prepare(`UPDATE hosts SET encrypted_payload = ?, ${HOST_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ? AND updated_at = ?`)
        .bind(encrypted, ...hostMetadataValues(payload), record.row.id, accountId, record.row.updated_at).run();
    } catch {
      // 外部定位或回写失败不影响列表响应；下次列表读取会按过期规则重试。
    }
  }));
}

export async function hostsRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext, ctx?: BackgroundTasks,
): Promise<Response> {
  const auditSource = requestAuditSource(env, cliToken);
  const match = /^\/api\/hosts(?:\/([a-f0-9-]{36})(?:\/(credentials|jump-credentials|location|system|status|host-key))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  if (cliToken && id && !cliTokenAllowsHost(cliToken, id)) throw new APIError('主机不存在。', 404);
  if (!id && request.method === 'GET') {
    assertCliTokenAction(cliToken, 'read');
    const rows = await selectHostMetadataRows(env, accountId, cliToken?.hostIds ?? null);
    const records = await loadHostRecords(env, accountId, rows);
    const retryBefore = Date.now() - LOCATION_RETRY_MS;
    const stale = records.filter(({ metadata, locationCheckedAt }) =>
      !metadata.location && (locationCheckedAt ?? 0) < retryBefore).slice(0, LOCATION_REFRESH_BATCH);
    if (stale.length) {
      // 每次列表最多回填少量旧记录，避免大账户刷新时同时发起过多外部查询；
      // 仅定位过期的旧记录才需要为重新加密而解密，正常情况下列表路径不解密任何密文。
      // 定位查询可能很慢，放到后台执行（ctx.waitUntil）不拖慢列表响应；
      // 无 ExecutionContext 的调用点（如直接调用路由的测试）退回等待完成以保持原语义。
      const task = refreshStaleLocations(env, accountId, stale);
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else await task;
    }
    return json({ hosts: records.map(({ row, metadata }) => ({ ...metadata, id: row.id, updatedAt: row.updated_at })) });
  }
  let previous: HostPayload | undefined;
  let previousRow: HostRow | undefined;
  if (id) {
    const row = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM hosts WHERE id = ? AND account_id = ?')
      .bind(id, accountId).first<HostRow>();
    if (!row) throw new APIError('主机不存在。', 404);
    previousRow = row;
    if (request.method === 'DELETE' && !action) {
      assertCliTokenAction(cliToken, 'manage');
      await requireStepUp(request, env, accountId);
      await env.DB.prepare('DELETE FROM hosts WHERE id = ? AND account_id = ?').bind(id, accountId).run();
      await recordAudit(env, accountId, 'host.delete', 'host', id, auditSource);
      return json({ ok: true });
    }
    previous = await decryptHost<HostPayload>(previousRow.encrypted_payload, env, accountId, id);
    if (!action && request.method === 'GET') {
      assertCliTokenAction(cliToken, 'read');
      // 新标签页 /connect/:hostId 直达只需解密目标主机，避免拉取并解密整个主机列表，
      // 也不触发列表上的位置回填与在线状态探测。
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'host-key' && request.method === 'POST') {
      assertCliTokenAction(cliToken, 'manage');
      await requireStepUp(request, env, accountId);
      const updates = validateHostTrustUpdate(await readJSON(request));
      if (updates.fingerprint !== undefined && updates.hostPublicKey !== undefined) {
        // 同时提交指纹与主机公钥时校验两者一致，避免写入互相矛盾的信任元数据。
        const publicKey = updates.hostPublicKey ? parseHostCaKey(updates.hostPublicKey) : undefined;
        const fingerprint = publicKey
          ? `SHA256:${base64Bytes(new Uint8Array(await crypto.subtle.digest('SHA-256', toBufferSource(publicKey.blob))))}`
          : '';
        if (updates.fingerprint !== fingerprint) throw new APIError('主机公钥与指纹不匹配。');
      }
      if (updates.fingerprint !== undefined) previous.fingerprint = updates.fingerprint;
      if (updates.hostCaKey !== undefined) {
        if (updates.hostCaKey) previous.hostCaKey = updates.hostCaKey;
        else delete previous.hostCaKey;
      }
      if (updates.hostPublicKey !== undefined) {
        if (updates.hostPublicKey) previous.hostPublicKey = updates.hostPublicKey;
        else delete previous.hostPublicKey;
      }
      const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
      const result = await env.DB.prepare(
        `UPDATE hosts SET encrypted_payload = ?, ${HOST_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ? AND updated_at = ?`,
      ).bind(encrypted, ...hostMetadataValues(previous), id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      await recordAudit(env, accountId, 'host.update', 'host', id, auditSource);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'credentials' && request.method === 'POST') {
      assertCliTokenConnection(cliToken);
      await requireStepUp(request, env, accountId);
      await recordAudit(env, accountId, 'host.credentials.read', 'host', id, auditSource);
      return json({ password: previous.password, privateKey: previous.privateKey, certificate: previous.certificate,
        keychainId: previous.keychainId, keyPassphrase: previous.keyPassphrase });
    }
    if (action === 'jump-credentials' && request.method === 'POST') {
      assertCliTokenConnection(cliToken);
      await requireStepUp(request, env, accountId);
      const hopParam = new URL(request.url).searchParams.get('hop');
      let jump = previous.jump;
      if (hopParam !== null) {
        if (!/^\d{1,2}$/.test(hopParam)) throw new APIError('跳板机序号无效。');
        for (let index = 0; index < Number(hopParam) && jump; index++) jump = jump.jump;
      }
      await recordAudit(env, accountId, 'host.jump_credentials.read', 'host', id, auditSource);
      return json(jump
        ? { password: jump.password, privateKey: jump.privateKey, certificate: jump.certificate,
          keychainId: jump.keychainId, keyPassphrase: jump.keyPassphrase }
        : {});
    }
    if (action === 'location' && request.method === 'POST') {
      assertCliTokenAction(cliToken, 'manage');
      await refreshLocation(previous);
      const encrypted = await encryptHost(previous, env, accountId, id);
      const result = await env.DB.prepare(
        `UPDATE hosts SET encrypted_payload = ?, ${HOST_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ? AND updated_at = ?`,
      ).bind(encrypted, ...hostMetadataValues(previous), id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'system' && request.method === 'POST') {
      assertCliTokenAction(cliToken, 'manage');
      previous.system = systemInfo(await readJSON(request));
      const encrypted = await encryptHost(previous, env, accountId, id);
      const result = await env.DB.prepare(
        `UPDATE hosts SET encrypted_payload = ?, ${HOST_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ? AND updated_at = ?`,
      ).bind(encrypted, ...hostMetadataValues(previous), id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'status' && request.method === 'GET') {
      assertCliTokenAction(cliToken, 'read');
      return json(await probeHostTarget(env, hostProbeTarget(previous)));
    }
  }
  if (action || (id ? request.method !== 'PUT' : request.method !== 'POST')) throw new APIError('不支持此请求方法。', 405);
  assertCliTokenAction(cliToken, 'manage');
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
  const encrypted = await encryptHost(payload, env, accountId, hostId);
  const metadataValues = hostMetadataValues(payload);
  const now = Date.now();
  if (id) {
    const result = await env.DB.prepare(
      `UPDATE hosts SET encrypted_payload = ?, updated_at = ?, ${HOST_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ?`,
    ).bind(encrypted, now, ...metadataValues, id, accountId).run();
    if (!result.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
    await recordAudit(env, accountId, 'host.update', 'host', hostId, auditSource);
  } else {
    // 在同一 SQL 语句里检查配额与元数据列，避免并发新增绕过限制。
    const result = await env.DB.prepare(`INSERT INTO hosts(id, account_id, encrypted_payload, updated_at, name, group_name, host, port, username, auth_method, keychain_id, keychain_refs, has_certificate, location_checked_at, metadata_json)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM hosts WHERE account_id = ?) < 200`)
      .bind(hostId, accountId, encrypted, now, ...metadataValues, accountId).run();
    if (!result.meta.changes) throw new APIError('第一版每个账户最多保存 200 台主机。', 409);
    await recordAudit(env, accountId, 'host.create', 'host', hostId, auditSource);
  }
  return json({ host: hostMetadata(hostId, payload, now) }, id ? 200 : 201);
}
