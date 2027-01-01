import type { Env } from '../types';
import { hostProbeTarget, probeHostTarget } from '../backend/host-status';
import { decryptHost, encryptHost } from './crypto';
import { APIError, json, readJSON } from './http';
import { locateHost } from './location';
import {
  hostMetadata, validate, systemInfo, connectionTrustSnapshot, publicHostMetadata, validateHostTrustUpdate,
  normalizeHostGroup, normalizeHostTags,
  type HostPayload,
} from './host-payload';
import type { StoredHostMetadata } from './host-metadata';
import {
  ensureMetadataIndex, hostIndexEntry, readMetadataIndex, removeHostIndexEntry, syncHostIndexEntry, updateMetadataIndex,
  type AccountMetadataIndex,
} from './metadata-index';
import {
  hostCsvIdentityKey, parseHostCsv, parseHostCsvJump, serializeHostCsv, serializeSshConfig, HostExportSerializeError,
  type HostCsvRow,
} from '../shared/host-csv';
import { readKeychainKey } from './keychain';
import { parseHostCaKey } from '../ssh/host-certificate';
import { base64Bytes, toBufferSource } from '../ssh/utils';
import { requireStepUp } from './security';
import { recordAudit, requestAuditSource } from './audit';
import { assertCliTokenAction, cliTokenAllowsHost, type CliTokenContext } from './cli-tokens';
import { secureResponse } from '../http-security';
import { computeHostListEtag, ifNoneMatchMatches } from './host-etag';
import { HOST_STATUS_BATCH_CONCURRENCY, HOST_STATUS_BATCH_MAX } from '../shared/host-status-limits';

interface HostRow { id: string; encrypted_payload: string; updated_at: number }
interface HostListRow { id: string; updated_at: number }

interface HostRecord {
  row: HostListRow;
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

async function selectHostListRows(env: Env, accountId: string, allowedHosts: readonly string[] | null): Promise<HostListRow[]> {
  if (!allowedHosts) {
    return (await env.DB.prepare('SELECT id, updated_at FROM hosts WHERE account_id = ? ORDER BY updated_at DESC')
      .bind(accountId).all<HostListRow>()).results;
  }
  const results: HostListRow[] = [];
  // D1 单条语句绑定参数有限；主机范围最多 200 台，按小批次查询行（不读取元数据列）。
  for (let offset = 0; offset < allowedHosts.length; offset += 90) {
    const chunk = allowedHosts.slice(offset, offset + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const page = await env.DB.prepare(
      `SELECT id, updated_at FROM hosts WHERE account_id = ? AND id IN (${placeholders}) ORDER BY updated_at DESC`,
    ).bind(accountId, ...chunk).all<HostListRow>();
    results.push(...page.results);
  }
  return results.sort((a, b) => b.updated_at - a.updated_at);
}

/**
 * 列表读取：只解密一份账户级加密元数据索引（一次 AES-GCM），不逐条解密凭据载荷、
 * 也不读取任何明文元数据列。索引缺失或某主机条目过期时，才回退解密对应主机一次；
 * 默认同步索引，只读模式则只在内存中重建。
 */
export interface HostMetadataReadOptions {
  /** 默认 true；false 时索引缺失/过期只在内存中重建，保证只读入口不写 D1。 */
  syncIndex?: boolean;
}

async function loadHostRecords(
  env: Env, accountId: string, rows: HostListRow[], index: AccountMetadataIndex,
  options: HostMetadataReadOptions = {},
): Promise<HostRecord[]> {
  const records: (HostRecord | null)[] = rows.map((row) => {
    const entry = index.hosts[row.id];
    if (entry && entry.updatedAt === row.updated_at) {
      return { row, metadata: entry.metadata, locationCheckedAt: entry.locationCheckedAt };
    }
    return null;
  });
  const staleIndexes = records.flatMap((record, index) => (record ? [] : [index]));
  if (staleIndexes.length) {
    await Promise.all(staleIndexes.map(async (indexOffset) => {
      const row = rows[indexOffset];
      try {
        const payloadRow = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
          .bind(row.id, accountId).first<{ encrypted_payload: string }>();
        if (!payloadRow) return;
        const payload = await decryptHost<HostPayload>(payloadRow.encrypted_payload, env, accountId, row.id);
        if (options.syncIndex !== false) await syncHostIndexEntry(env, accountId, row.id, payload, row.updated_at);
        const entry = hostIndexEntry(payload, row.updated_at);
        records[indexOffset] = { row, metadata: entry.metadata, locationCheckedAt: entry.locationCheckedAt, payload };
      } catch {
        // 单条恢复失败（例如密文损坏）不影响其他主机；该主机本次不返回。
      }
    }));
  }
  return records.filter((record): record is HostRecord => record !== null);
}

/**
 * 供 Remote MCP 等内部调用复用的主机列表：只解密账户级元数据索引，按令牌允许的主机过滤。
 */
export async function listHostMetadata(
  env: Env, accountId: string, allowedHosts: readonly string[] | null,
  options: HostMetadataReadOptions = {},
) {
  const rows = await selectHostListRows(env, accountId, allowedHosts);
  const index = options.syncIndex === false
    ? await readMetadataIndex(env, accountId)
    : await ensureMetadataIndex(env, accountId);
  const records = await loadHostRecords(env, accountId, rows, index, options);
  return records.map(({ row, metadata }) => ({ ...metadata, id: row.id, updatedAt: row.updated_at }));
}

/**
 * 列表上的位置回填：不再阻塞列表响应，改为后台定位并回写。
 * 每次最多处理 LOCATION_REFRESH_BATCH 条 24h 未检查的旧记录，单条失败不影响其他主机；
 * 回写同步更新加密元数据索引（明文列已清空，不再回填）。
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
      await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(encrypted, record.row.id, accountId, record.row.updated_at).run();
      await syncHostIndexEntry(env, accountId, record.row.id, payload, record.row.updated_at);
    } catch {
      // 外部定位或回写失败不影响列表响应；下次列表读取会按过期规则重试。
    }
  }));
}

export async function hostsRoute(
  request: Request, env: Env, accountId: string, pathname: string, cliToken?: CliTokenContext, ctx?: BackgroundTasks,
): Promise<Response> {
  const auditSource = requestAuditSource(env, cliToken);
  if (pathname === '/api/hosts/import') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    assertCliTokenAction(cliToken, 'manage');
    return await importHosts(request, env, accountId, auditSource);
  }
  if (pathname === '/api/hosts/export') {
    if (request.method !== 'GET') throw new APIError('不支持的请求方法。', 405);
    return await exportHosts(request, env, accountId, cliToken);
  }
  if (pathname === '/api/hosts/bulk') {
    if (request.method === 'PATCH') return await bulkUpdateHosts(request, env, accountId, cliToken, auditSource);
    if (request.method === 'DELETE') return await bulkDeleteHosts(request, env, accountId, cliToken, auditSource);
    throw new APIError('不支持的请求方法。', 405);
  }
  if (pathname === '/api/hosts/status') {
    if (request.method !== 'POST') throw new APIError('不支持的请求方法。', 405);
    return await batchHostStatus(request, env, accountId, cliToken);
  }
  const match = /^\/api\/hosts(?:\/([a-f0-9-]{36})(?:\/(credentials|jump-credentials|location|system|status|host-key))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  if (cliToken && id && !cliTokenAllowsHost(cliToken, id)) throw new APIError('主机不存在。', 404);
  if (!id && request.method === 'GET') {
    assertCliTokenAction(cliToken, 'read');
    const rows = await selectHostListRows(env, accountId, cliToken?.hostIds ?? null);
    const index = await ensureMetadataIndex(env, accountId);
    const records = await loadHostRecords(env, accountId, rows, index);
    const retryBefore = Date.now() - LOCATION_RETRY_MS;
    const stale = records.filter(({ metadata, locationCheckedAt }) =>
      !metadata.location && (locationCheckedAt ?? 0) < retryBefore).slice(0, LOCATION_REFRESH_BATCH);
    if (stale.length) {
      // 每次列表最多回填少量旧记录，避免大账户刷新时同时发起过多外部查询；
      // 仅定位过期的旧记录才需要为重新加密而解密，正常情况下列表路径只解密一次索引。
      const task = refreshStaleLocations(env, accountId, stale);
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else await task;
    }
    const hosts = records.map(({ row, metadata }) => ({ ...metadata, id: row.id, updatedAt: row.updated_at }));
    // 条件请求：ETag 覆盖账户与完整主机集合（含元数据字段），304 时不传输 JSON 正文。
    const etag = await computeHostListEtag(accountId, hosts);
    const headers = new Headers({ ETag: etag, 'Cache-Control': 'private, no-cache' });
    if (ifNoneMatchMatches(request.headers.get('If-None-Match'), etag)) {
      return secureResponse(new Response(null, { status: 304, headers }));
    }
    headers.set('Content-Type', 'application/json; charset=utf-8');
    return secureResponse(Response.json({ hosts }, { status: 200, headers }));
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
      if (!(await deleteHostRow(env, accountId, id))) throw new APIError('主机不存在。', 404);
      await removeHostIndexEntry(env, accountId, id);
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
        'UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?',
      ).bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      await syncHostIndexEntry(env, accountId, id, previous, previousRow.updated_at);
      await recordAudit(env, accountId, 'host.update', 'host', id, auditSource);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'credentials' && request.method === 'POST') {
      assertCliTokenAction(cliToken, 'credentials', 'CLI 令牌没有读取主机凭据的权限。');
      await requireStepUp(request, env, accountId);
      await recordAudit(env, accountId, 'host.credentials.read', 'host', id, auditSource);
      return json({ password: previous.password, privateKey: previous.privateKey, certificate: previous.certificate,
        keychainId: previous.keychainId, keyPassphrase: previous.keyPassphrase });
    }
    if (action === 'jump-credentials' && request.method === 'POST') {
      assertCliTokenAction(cliToken, 'credentials', 'CLI 令牌没有读取主机凭据的权限。');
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
        'UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?',
      ).bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      await syncHostIndexEntry(env, accountId, id, previous, previousRow.updated_at);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'system' && request.method === 'POST') {
      assertCliTokenAction(cliToken, 'manage');
      previous.system = systemInfo(await readJSON(request));
      const encrypted = await encryptHost(previous, env, accountId, id);
      const result = await env.DB.prepare(
        'UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?',
      ).bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      await syncHostIndexEntry(env, accountId, id, previous, previousRow.updated_at);
      return json({ host: hostMetadata(id, previous, previousRow.updated_at) });
    }
    if (action === 'status' && request.method === 'GET') {
      assertCliTokenAction(cliToken, 'read');
      return json(await probeHostTarget(env, hostProbeTarget(previous)));
    }
  }
  if (action || (id ? request.method !== 'PUT' : request.method !== 'POST')) throw new APIError('不支持此请求方法。', 405);
  assertCliTokenAction(cliToken, 'manage');
  const body = await readJSON(request);
  const hostId = id ?? crypto.randomUUID();
  const payload = validate(body, previous, hostId);
  if (typeof body.locationHostId === 'string' && body.locationHostId.trim() && payload.locationHostId) {
    const referenced = await env.DB.prepare('SELECT id FROM hosts WHERE id = ? AND account_id = ?')
      .bind(payload.locationHostId, accountId).first<{ id: string }>();
    if (!referenced) throw new APIError('放置参考主机不存在或不属于当前账户。');
  }
  // 修改既有主机的目标、身份、凭据、指纹、主机 CA 或跳板机链可能让 Worker 把已保存凭据发往新目标，
  // 与读取凭据同属敏感操作，启用二次验证后必须携带短期令牌；只改名称/分组等展示字段不拦截。
  if (previous && connectionTrustSnapshot(previous) !== connectionTrustSnapshot(payload)) {
    await requireStepUp(request, env, accountId);
  }
  if (payload.keychainId) await readKeychainKey(env, accountId, payload.keychainId);
  for (let hop = payload.jump; hop; hop = hop.jump) {
    if (hop.keychainId) await readKeychainKey(env, accountId, hop.keychainId);
  }
  if (!previous || previous.host !== payload.host || !previous.location) {
    await refreshLocation(payload);
  }
  const encrypted = await encryptHost(payload, env, accountId, hostId);
  const now = Date.now();
  if (id) {
    const result = await env.DB.prepare(
      'UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?',
    ).bind(encrypted, now, id, accountId).run();
    if (!result.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
    await syncHostIndexEntry(env, accountId, hostId, payload, now);
    await recordAudit(env, accountId, 'host.update', 'host', hostId, auditSource);
  } else {
    // 在同一 SQL 语句里检查配额，避免并发新增绕过限制；元数据只写入加密索引，不写明文列。
    const result = await env.DB.prepare(`INSERT INTO hosts(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM hosts WHERE account_id = ?) < 200`)
      .bind(hostId, accountId, encrypted, now, accountId).run();
    if (!result.meta.changes) throw new APIError('第一版每个账户最多保存 200 台主机。', 409);
    await syncHostIndexEntry(env, accountId, hostId, payload, now);
    await recordAudit(env, accountId, 'host.create', 'host', hostId, auditSource);
  }
  return json({ host: hostMetadata(hostId, payload, now) }, id ? 200 : 201);
}

/** 账户主机配额上限：与单主机新增路径的 SQL 检查保持一致。 */
const HOST_QUOTA = 200;

function importFailure(line: number, name: string, reason: string): { line: number; name: string; reason: string } {
  return { line, name, reason };
}

/**
 * CSV 行校验：复用 validate 的地址/端口/用户名/名称/分组/标签/指纹/主机 CA/跳板链规则。
 * CSV 不含凭据，空密码仅用于通过连接消息校验（password 认证必须携带该字段），落库前清除，
 * 因此导入的主机 hasCredential 为 false，连接时由用户现场输入凭据。
 * 跳板链只编码主机/端口/用户名，逐跳临时空密码同样仅用于通过校验，落库前递归清除。
 */
function csvJumpPayload(row: HostCsvRow): Record<string, unknown> | undefined {
  if (!row.jump) return undefined;
  const parsed = parseHostCsvJump(row.jump);
  if (!parsed.ok) return undefined;
  const build = (index: number): Record<string, unknown> | undefined => {
    const hop = parsed.hops[index];
    if (!hop) return undefined;
    const nested = build(index + 1);
    return {
      host: hop.host, port: hop.port, username: hop.username,
      authMethod: 'password', password: '',
      ...(nested ? { jump: nested } : {}),
    };
  };
  return build(0);
}

/** 递归移除跳板链中的临时空密码，保证导入的跳板链不包含任何凭据字段。 */
function stripJumpCredentials(jump: HostPayload['jump']): void {
  for (let hop = jump; hop; hop = hop.jump) {
    delete hop.password;
    delete hop.privateKey;
    delete hop.certificate;
    delete hop.keychainId;
    delete hop.keyPassphrase;
  }
}

function validateImportRow(row: HostCsvRow): { payload: HostPayload } | { error: string } {
  const rawPort = row.port.trim();
  if (!/^\d+$/.test(rawPort)) return { error: '端口必须是 1–65535 的整数。' };
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return { error: '端口必须是 1–65535 的整数。' };
  if (port === 25) return { error: '不支持端口 25。' };
  const jump = csvJumpPayload(row);
  if (row.jump && !jump) return { error: '跳板链格式无效。' };
  try {
    const payload = validate({
      name: row.name, group: row.group, host: row.host, port,
      username: row.username, authMethod: 'password', password: '', tags: row.tags,
      ...(row.fingerprint ? { fingerprint: row.fingerprint } : {}),
      ...(row.hostCaKey ? { hostCaKey: row.hostCaKey } : {}),
      ...(jump ? { jump } : {}),
    });
    delete payload.password;
    stripJumpCredentials(payload.jump);
    return { payload };
  } catch (error) {
    return { error: error instanceof APIError ? error.message : '主机信息格式无效。' };
  }
}

/**
 * POST /api/hosts/status：批量 TCP 状态探测。
 * 请求体仅允许 `{ ids: string[] }`（UUID，去重，最多 50 个；空数组直接返回空 results）。
 * 与单主机状态接口相同的认证与 CLI `read` 动作；按令牌主机范围过滤；
 * 不存在、无权、解密失败或探测异常的主机在 results 中省略（不泄露存在性），
 * 单台失败不影响其余主机；内部并行探测受 HOST_STATUS_BATCH_CONCURRENCY 限制，单台沿用现有探测超时。
 */
export async function batchHostStatus(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'read');
  const body = await readJSON(request, 16 * 1024);
  for (const key of Object.keys(body)) {
    if (key !== 'ids') throw new APIError('请求包含不支持的字段。');
  }
  if (!Array.isArray(body.ids)) throw new APIError('请提供主机 ID 列表。');
  if (body.ids.length > HOST_STATUS_BATCH_MAX) {
    throw new APIError(`单次最多探测 ${HOST_STATUS_BATCH_MAX} 台主机。`);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of body.ids) {
    if (typeof item !== 'string' || !BULK_HOST_ID_PATTERN.test(item)) throw new APIError('主机 ID 格式无效。');
    const id = item.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 0) return json({ results: {} });
  // 范围外 ID 与不存在 ID 一样静默跳过，避免 CLI 令牌借批量接口探测主机是否存在。
  const scopedIds = ids.filter((id) => !cliToken || cliTokenAllowsHost(cliToken, id));
  if (scopedIds.length === 0) return json({ results: {} });
  const rows = await fetchHostPayloads(env, accountId, scopedIds);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const candidates = scopedIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ id, row }] : [];
  });
  const results: Record<string, Awaited<ReturnType<typeof probeHostTarget>>> = {};
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const { id, row } = candidates[cursor++]!;
      try {
        const payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, id);
        results[id] = await probeHostTarget(env, hostProbeTarget(payload));
      } catch {
        // 单台解密或探测异常不影响其余主机，也不在结果中泄露该主机存在。
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(HOST_STATUS_BATCH_CONCURRENCY, candidates.length) }, () => worker()));
  return json({ results });
}

/**
 * POST /api/hosts/import：CSV 批量导入主机元数据（不含凭据）。
 * 服务端权威解析与逐条校验：成功行逐条落库（复用 encryptHost 加密元数据载荷），
 * 失败行单独回执并说明原因；表头出现凭据列时整体拒绝，绝不写入任何凭据。
 * 审计只记录导入动作、计数与来源，不包含主机明细。
 */
export async function importHosts(request: Request, env: Env, accountId: string, auditSource: string | null): Promise<Response> {
  // 客户端上限 200 KiB CSV；JSON 转义后请求体可达约两倍，服务端按 512 KiB 接收。
  const body = await readJSON(request, 512 * 1024);
  const csv = typeof body.csv === 'string' ? body.csv : null;
  if (csv === null || !csv.trim()) throw new APIError('请提供 CSV 内容。');
  const parsed = parseHostCsv(csv);
  if (parsed.headerErrors.length > 0) throw new APIError(`CSV 格式无效：${parsed.headerErrors.join('')}`);

  const countRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM hosts WHERE account_id = ?')
    .bind(accountId).first<{ total: number }>();
  const baseCount = Number(countRow?.total ?? 0);

  const existing = await listHostMetadata(env, accountId, null);
  const existingKeys = new Set(existing.map((host) => hostCsvIdentityKey(host.host, String(host.port), host.username)));

  const failed: Array<{ line: number; name: string; reason: string }> = [];
  const imported: Array<{ hostId: string; payload: HostPayload; updatedAt: number; encrypted: string }> = [];
  const seen = new Set<string>();
  for (const row of parsed.rows) {
    const key = hostCsvIdentityKey(row.host, row.port, row.username);
    if (seen.has(key)) {
      failed.push(importFailure(row.line, row.name || row.host, '与文件内前面的行重复（同一地址、端口与用户名）。'));
      continue;
    }
    seen.add(key);
    if (existingKeys.has(key)) {
      failed.push(importFailure(row.line, row.name || row.host, '该主机已存在（同一地址、端口与用户名）。'));
      continue;
    }
    if (baseCount + imported.length >= HOST_QUOTA) {
      failed.push(importFailure(row.line, row.name || row.host, `主机数量已达上限（${HOST_QUOTA} 台），请先清理或删除主机。`));
      continue;
    }
    const result = validateImportRow(row);
    if ('error' in result) {
      failed.push(importFailure(row.line, row.name || row.host, result.error));
      continue;
    }
    const hostId = crypto.randomUUID();
    const updatedAt = Date.now();
    const encrypted = await encryptHost(result.payload, env, accountId, hostId);
    imported.push({ hostId, payload: result.payload, updatedAt, encrypted });
  }

  if (imported.length > 0) {
    // 单条 SQL 内再次检查配额，避免并发新增绕过限制；D1 支持 batch 时一次聚合写入。
    const statements = imported.map((item) => env.DB.prepare(
      `INSERT INTO hosts(id, account_id, encrypted_payload, updated_at)
       SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM hosts WHERE account_id = ?) < 200`,
    ).bind(item.hostId, accountId, item.encrypted, item.updatedAt, accountId));
    if (typeof env.DB.batch === 'function') await env.DB.batch(statements);
    else for (const statement of statements) await statement.run();
    // 索引是派生数据：一次写回全部新条目；失败时读取路径按行 updated_at 回退解密自愈。
    try {
      await updateMetadataIndex(env, accountId, (index) => {
        for (const item of imported) index.hosts[item.hostId] = hostIndexEntry(item.payload, item.updatedAt);
      });
    } catch {
      // 忽略：列表读取会自愈。
    }
  }

  await recordAudit(env, accountId, 'host.import', 'host', String(imported.length), auditSource);
  return json({
    imported: imported.length,
    total: parsed.rows.length + parsed.rowErrors.length,
    failed: [
      ...parsed.rowErrors.map((error) => importFailure(error.line, '', error.reason)),
      ...failed,
    ],
  });
}

/** 删除单台主机记录（凭据随加密载荷一并清除）：单主机删除与批量删除共用同一清理路径。 */
async function deleteHostRow(env: Env, accountId: string, id: string): Promise<boolean> {
  const result = await env.DB.prepare('DELETE FROM hosts WHERE id = ? AND account_id = ?').bind(id, accountId).run();
  if (!result.meta.changes) return false;
  // 主机证书观测属于派生的主机关联数据：与主机一起清理，旧库缺表或失败由 cleanup 孤儿清理兜底。
  try {
    await env.DB.prepare('DELETE FROM host_certificates WHERE account_id = ? AND host_id = ?')
      .bind(accountId, id.toLowerCase()).run();
  } catch {
    // 清理失败不影响主机删除结果。
  }
  return true;
}

/** 主机库导出格式：CSV（元数据清单）与 SSH config（连接配置）。 */
const HOST_EXPORT_FORMATS = ['csv', 'ssh-config'] as const;

function compareExportHosts(a: StoredHostMetadata, b: StoredHostMetadata): number {
  return a.group.localeCompare(b.group) || a.name.localeCompare(b.name)
    || a.host.localeCompare(b.host) || a.port - b.port || a.username.localeCompare(b.username);
}

/**
 * GET /api/hosts/export?format=csv|ssh-config：导出主机库元数据（不含任何凭据）。
 * 浏览器会话或 read 令牌均可调用；CLI 令牌按令牌主机范围过滤。只读加密元数据索引，
 * 不逐条解密凭据载荷。响应带 Cache-Control: no-store 与 Content-Disposition 附件头。
 */
export async function exportHosts(
  request: Request, env: Env, accountId: string, cliToken?: CliTokenContext,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'read');
  const format = new URL(request.url).searchParams.get('format') ?? 'csv';
  if (!(HOST_EXPORT_FORMATS as readonly string[]).includes(format)) {
    throw new APIError('导出格式仅支持 csv 或 ssh-config。', 400);
  }
  const hosts = await listHostMetadata(env, accountId, cliToken?.hostIds ?? null);
  const ordered = [...hosts].sort(compareExportHosts);
  try {
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (format === 'csv') {
      headers.set('Content-Type', 'text/csv; charset=utf-8');
      headers.set('Content-Disposition', 'attachment; filename="edgessh-hosts.csv"');
      const body = serializeHostCsv(ordered.map((host) => ({
        name: host.name, host: host.host, port: host.port, username: host.username,
        group: host.group, tags: host.tags, jump: host.jump,
        fingerprint: host.fingerprint, hostCaKey: host.hostCaKey,
      })));
      return secureResponse(new Response(body, { headers }));
    }
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    headers.set('Content-Disposition', 'attachment; filename="edgessh-hosts.sshconfig"');
    const body = serializeSshConfig(ordered.map((host) => ({
      name: host.name, host: host.host, port: host.port, username: host.username, jump: host.jump,
    })));
    return secureResponse(new Response(body, { headers }));
  } catch (error) {
    if (error instanceof HostExportSerializeError) throw new APIError(error.message, 409);
    throw error;
  }
}

/** 单次批量操作主机数上限（删除与修改共用）。 */
const HOST_BULK_MAX = 50;
const BULK_HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** 解析并规范化批量主机 ID 列表：UUID 格式、去重、1–50 台。 */
function parseBulkHostIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > HOST_BULK_MAX) {
    throw new APIError(`单次最多操作 ${HOST_BULK_MAX} 台主机。`);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !BULK_HOST_ID_PATTERN.test(item)) throw new APIError('主机 ID 格式无效。');
    const id = item.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

interface BulkHostFailure { id: string; status: number; reason: string }

function bulkFailure(id: string, status: number, reason: string): BulkHostFailure {
  return { id, status, reason };
}

/**
 * PATCH /api/hosts/bulk：批量修改主机展示字段（打标签为合并语义、改分组为替换）。
 * 逐台解密载荷、走既有标签/分组校验后重新加密落库（乐观并发，行被并发修改时该台失败不阻塞其余）；
 * 索引一次写回全部条目。审计记录聚合动作 host.bulk_update 与计数、来源，不含主机明细。
 */
export async function bulkUpdateHosts(
  request: Request, env: Env, accountId: string, cliToken: CliTokenContext | undefined, auditSource: string | null,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'manage');
  const body = await readJSON(request, 16 * 1024);
  for (const key of Object.keys(body)) {
    if (key !== 'ids' && key !== 'tags' && key !== 'group') throw new APIError('请求包含不支持的字段。');
  }
  const ids = parseBulkHostIds(body.ids);
  const hasTags = body.tags !== undefined;
  const hasGroup = body.group !== undefined;
  if (!hasTags && !hasGroup) throw new APIError('请提供要批量修改的标签或分组。');
  // 合并语义：tags 与既有标签取并集（去重），group 为单值直接替换；两者都未提供则无事可做。
  const addTags = hasTags ? normalizeHostTags(body.tags) ?? [] : [];
  if (hasTags && addTags.length === 0) throw new APIError('请提供至少一个标签。');
  const group = hasGroup ? normalizeHostGroup(body.group) : undefined;

  const now = Date.now();
  const failed: BulkHostFailure[] = [];
  const updated: Array<{ id: string; payload: HostPayload; updatedAt: number }> = [];
  for (const id of ids) {
    if (cliToken && !cliTokenAllowsHost(cliToken, id)) {
      failed.push(bulkFailure(id, 403, 'CLI 令牌没有此主机的权限。'));
      continue;
    }
    const row = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM hosts WHERE id = ? AND account_id = ?')
      .bind(id, accountId).first<HostRow>();
    if (!row) {
      failed.push(bulkFailure(id, 404, '主机不存在。'));
      continue;
    }
    let payload: HostPayload;
    try {
      payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, id);
    } catch {
      failed.push(bulkFailure(id, 500, '主机数据无法解密，无法批量修改。'));
      continue;
    }
    const next = { ...payload };
    if (group !== undefined) next.group = group;
    if (addTags.length > 0) {
      const merged = [...(payload.tags ?? [])];
      for (const tag of addTags) {
        if (!merged.includes(tag)) merged.push(tag);
      }
      try {
        const tags = normalizeHostTags(merged);
        if (tags) next.tags = tags;
        else delete next.tags;
      } catch (error) {
        failed.push(bulkFailure(id, 400, error instanceof APIError ? error.message : '标签格式无效。'));
        continue;
      }
    }
    let encrypted: string;
    try {
      encrypted = await encryptHost(next, env, accountId, id);
    } catch {
      failed.push(bulkFailure(id, 500, '主机数据加密失败。'));
      continue;
    }
    // 乐观并发：行在本次读取后被并发修改（updated_at 变化）时该台按失败回执，不覆盖并发写入。
    const result = await env.DB.prepare(
      'UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ? AND updated_at = ?',
    ).bind(encrypted, now, id, accountId, row.updated_at).run();
    if (!result.meta.changes) {
      failed.push(bulkFailure(id, 409, '主机已被并发修改，请刷新列表后重试。'));
      continue;
    }
    updated.push({ id, payload: next, updatedAt: now });
  }
  if (updated.length > 0) {
    // 索引是派生数据：一次写回全部条目（每台主机的索引条目各自更新），失败由读取路径按 updated_at 自愈。
    try {
      await updateMetadataIndex(env, accountId, (index) => {
        for (const item of updated) index.hosts[item.id] = hostIndexEntry(item.payload, item.updatedAt);
      });
    } catch {
      // 忽略：列表读取会自愈。
    }
    await recordAudit(env, accountId, 'host.bulk_update', 'host', String(updated.length), auditSource);
  }
  return json({ updated: updated.length, total: ids.length, failed });
}

/**
 * DELETE /api/hosts/bulk：批量删除主机（凭据随加密载荷一并清除）。
 * 需要显式确认参数 confirm: true，且与单主机删除一致要求二次验证；逐台删除并记录逐台 host.delete 审计。
 */
export async function bulkDeleteHosts(
  request: Request, env: Env, accountId: string, cliToken: CliTokenContext | undefined, auditSource: string | null,
): Promise<Response> {
  assertCliTokenAction(cliToken, 'manage');
  const body = await readJSON(request, 16 * 1024);
  for (const key of Object.keys(body)) {
    if (key !== 'ids' && key !== 'confirm') throw new APIError('请求包含不支持的字段。');
  }
  const ids = parseBulkHostIds(body.ids);
  if (body.confirm !== true) throw new APIError('批量删除需要显式确认（confirm: true）。');
  // 删除走既有凭据清理路径，与单主机删除一致要求二次验证；验证通过后才开始逐台删除。
  await requireStepUp(request, env, accountId);
  const failed: BulkHostFailure[] = [];
  const deleted: string[] = [];
  for (const id of ids) {
    if (cliToken && !cliTokenAllowsHost(cliToken, id)) {
      failed.push(bulkFailure(id, 403, 'CLI 令牌没有此主机的权限。'));
      continue;
    }
    if (!(await deleteHostRow(env, accountId, id))) {
      failed.push(bulkFailure(id, 404, '主机不存在。'));
      continue;
    }
    deleted.push(id);
  }
  if (deleted.length > 0) {
    try {
      await updateMetadataIndex(env, accountId, (index) => {
        for (const id of deleted) delete index.hosts[id];
      });
    } catch {
      // 读取路径只按数据库现存行展示，残留条目会被忽略并清理。
    }
    // 逐台可追溯：与单主机删除同一动作与来源，保留审计哈希链完整性。
    for (const id of deleted) await recordAudit(env, accountId, 'host.delete', 'host', id, auditSource);
  }
  return json({ deleted: deleted.length, total: ids.length, failed });
}
