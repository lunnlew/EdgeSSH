import type { Env } from '../types.ts';
import { SSHAuth } from '../ssh/auth';
import { inspectCertificate } from '../ssh/certificate-expiry';
import { inspectPublicKey } from '../ssh/key-info';
import { decryptHost, encryptHost } from './crypto.ts';
import { collectKeychainRefs, publicHostMetadata, type HostPayload } from './host-payload';
import {
  ensureMetadataIndex, removeKeychainIndexEntry, syncHostIndexEntry, syncKeychainIndexEntry,
  type AccountMetadataIndex,
} from './metadata-index.ts';
import { generatePrivateKey } from './key-generation.ts';
import { APIError, json, readJSON } from './http.ts';
import { requireStepUp } from './security.ts';
import { recordAudit, requestAuditSource } from './audit.ts';
import type {
  KeyCertificateDiagnostic, KeychainDiagnosticsResult, KeychainHostReference, KeychainKeyDiagnostic,
  KeyDiagnosticIssue, KeyDiagnosticStatus, KeyParseState, KeyPassphraseState,
} from '../shared/keychain-diagnostics';

interface KeyPayload { name: string; publicKey: string; privateKey: string; fingerprint: string; passphrase?: string; certificate?: string }
interface KeyRow { id: string; encrypted_payload: string; updated_at: number }

function keyMetadataValues(payload: KeyPayload): { name: string; publicKey: string; fingerprint: string; certificate?: string } {
  return {
    name: payload.name,
    publicKey: payload.publicKey,
    fingerprint: payload.fingerprint,
    ...(payload.certificate ? { certificate: payload.certificate } : {}),
  };
}

export async function readKeychainKey(env: Env, accountId: string, id: string): Promise<KeyPayload> {
  const row = await env.DB.prepare('SELECT encrypted_payload FROM keychain WHERE id = ? AND account_id = ?')
    .bind(id, accountId).first<KeyRow>();
  if (!row) throw new APIError('密钥不存在，请重新选择密钥链。', 404);
  return decryptHost<KeyPayload>(row.encrypted_payload, env, accountId, `keychain:${id}`);
}

function metadata(id: string, payload: KeyPayload, updatedAt: number) {
  // 口令与私钥同属敏感凭据，任何列表/保存响应都不能回传给浏览器。
  const { privateKey, passphrase, ...safe } = payload;
  return { ...safe, id, updatedAt };
}

/**
 * 汇总每把密钥被哪些主机引用（含跳板机链引用）。只读取加密元数据索引中的引用关系，
 * 索引缺失或主机条目过期时回退解密该主机载荷一次并同步索引。
 */
async function hostKeychainReferences(
  env: Env, accountId: string, index?: AccountMetadataIndex,
): Promise<Map<string, KeychainHostReference[]>> {
  const rows = (await env.DB.prepare('SELECT id, updated_at FROM hosts WHERE account_id = ?')
    .bind(accountId).all<{ id: string; updated_at: number }>()).results;
  const metadataIndex = index ?? await ensureMetadataIndex(env, accountId);
  const references = new Map<string, KeychainHostReference[]>();
  const add = (keyId: string, reference: KeychainHostReference): void => {
    const list = references.get(keyId);
    if (!list) references.set(keyId, [reference]);
    else if (!list.some((item) => item.id === reference.id)) list.push(reference);
  };
  const missing: Array<{ id: string; updated_at: number }> = [];
  for (const row of rows) {
    const entry = metadataIndex.hosts[row.id];
    if (entry && entry.updatedAt === row.updated_at) {
      const reference = { id: row.id, name: entry.metadata.name, host: entry.metadata.host, port: entry.metadata.port };
      for (const keyId of entry.keychainRefs) add(keyId, reference);
    } else {
      missing.push(row);
    }
  }
  if (missing.length) {
    await Promise.all(missing.map(async (row) => {
      const payloadRow = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
        .bind(row.id, accountId).first<{ encrypted_payload: string }>();
      if (!payloadRow) return;
      try {
        const payload = await decryptHost<HostPayload>(payloadRow.encrypted_payload, env, accountId, row.id);
        const metadata = publicHostMetadata(payload);
        const reference = { id: row.id, name: metadata.name, host: metadata.host, port: metadata.port };
        for (const keyId of collectKeychainRefs(payload)) add(keyId, reference);
        await syncHostIndexEntry(env, accountId, row.id, payload, row.updated_at);
      } catch {
        // 单条主机解密失败不影响其他引用判断。
      }
    }));
  }
  return references;
}

async function keychainReferencedByHost(env: Env, accountId: string, keyId: string): Promise<boolean> {
  return (await hostKeychainReferences(env, accountId)).has(keyId);
}

type KeyParseFailureCategory = 'passphrase_missing' | 'passphrase_invalid' | 'certificate_mismatch' | 'certificate_invalid' | 'parse_failed';

type KeyParseOutcome =
  | { ok: true; publicKey: string; fingerprint: string }
  | { ok: false; category: KeyParseFailureCategory; message: string };

function classifyKeyParseError(raw: string): KeyParseOutcome {
  if (/incorrect private key passphrase|bad password/i.test(raw)) {
    return { ok: false, category: 'passphrase_invalid', message: '私钥口令错误，无法解密该密钥。' };
  }
  if (/provide its passphrase|passphrase is required/i.test(raw)) {
    return { ok: false, category: 'passphrase_missing', message: '私钥已加密但未保存口令。' };
  }
  if (/certificate/i.test(raw)) {
    return /does not match/i.test(raw)
      ? { ok: false, category: 'certificate_mismatch', message: 'SSH 证书与私钥不匹配。' }
      : { ok: false, category: 'certificate_invalid', message: 'SSH 证书无效或无法解析。' };
  }
  return { ok: false, category: 'parse_failed', message: '私钥解析失败，密钥可能已损坏或格式不受支持。' };
}

/**
 * 体检时解析私钥以确认类型、位数、指纹、口令与证书状态。
 * 带口令的私钥沿用保存校验路径交由 DO 解析（bcrypt 派生不在普通 Worker 执行）；
 * 任何返回结果都不包含私钥或口令本身。
 */
async function parseKeyForDiagnostics(
  env: Env, accountId: string, privateKey: string, passphrase: string | undefined, certificate: string | undefined,
): Promise<KeyParseOutcome> {
  try {
    let info: { publicKey: string; fingerprint: string };
    if (passphrase && env.SSH_SESSIONS) {
      const object = env.SSH_SESSIONS.get(env.SSH_SESSIONS.idFromName(`keychain-validation:${accountId}`));
      const response = await object.fetch(new Request('https://session.internal/keychain-key-info', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
        body: JSON.stringify({ privateKey, passphrase, ...(certificate ? { certificate } : {}) }),
      }));
      if (!response.ok) {
        let message = '';
        try { message = (await response.json<{ error?: string }>()).error ?? ''; } catch { message = ''; }
        return classifyKeyParseError(message);
      }
      info = await response.json<{ publicKey: string; fingerprint: string }>();
    } else {
      info = await SSHAuth.publicKeyInfo(privateKey, passphrase, certificate);
    }
    if (typeof info.publicKey !== 'string' || typeof info.fingerprint !== 'string') {
      return { ok: false, category: 'parse_failed', message: '私钥解析结果无效。' };
    }
    return { ok: true, publicKey: info.publicKey, fingerprint: info.fingerprint };
  } catch (error) {
    return classifyKeyParseError(error instanceof Error ? error.message : '');
  }
}

function certificateDiagnostic(certificate: string | undefined, now: number): KeyCertificateDiagnostic | undefined {
  if (!certificate) return undefined;
  const info = inspectCertificate(certificate, now);
  if (!info) return undefined;
  return {
    state: info.state,
    ...(info.validAfterMs !== undefined ? { validAfterMs: info.validAfterMs } : {}),
    ...(info.validBeforeMs !== undefined ? { validBeforeMs: info.validBeforeMs } : {}),
    ...(info.daysRemaining !== undefined ? { daysRemaining: info.daysRemaining } : {}),
    ...(info.keyId !== undefined ? { keyId: info.keyId } : {}),
    principals: info.validPrincipals ?? [],
    ...(info.error ? { error: info.error } : {}),
  };
}

function certificateIssues(certificate: KeyCertificateDiagnostic | undefined): KeyDiagnosticIssue[] {
  if (!certificate) return [];
  switch (certificate.state) {
    case 'expired':
      return [{
        code: 'certificate_expired', severity: 'error',
        message: certificate.validBeforeMs !== undefined
          ? `SSH 证书已于 ${new Date(certificate.validBeforeMs).toISOString().slice(0, 10)} 过期。`
          : 'SSH 证书已过期。',
      }];
    case 'expiring':
      return [{
        code: 'certificate_expiring', severity: 'warning',
        message: certificate.daysRemaining !== undefined
          ? `SSH 证书将在 ${certificate.daysRemaining} 天后过期。`
          : 'SSH 证书即将过期。',
      }];
    case 'not-yet-valid':
      return [{ code: 'certificate_not_yet_valid', severity: 'error', message: 'SSH 证书尚未生效。' }];
    case 'invalid':
      return [{ code: 'certificate_invalid', severity: 'error', message: 'SSH 证书无效或无法解析。' }];
    default:
      return [];
  }
}

/** 一键体检：逐密钥汇总类型/位数/指纹、证书有效期与 principal、引用主机及异常标注。 */
export async function diagnoseKeychain(
  env: Env, accountId: string, now: number = Date.now(),
): Promise<KeychainDiagnosticsResult> {
  const rows = (await env.DB.prepare('SELECT id, updated_at FROM keychain WHERE account_id = ? ORDER BY updated_at DESC, id')
    .bind(accountId).all<{ id: string; updated_at: number }>()).results;
  const index = await ensureMetadataIndex(env, accountId);
  const hostReferences = await hostKeychainReferences(env, accountId, index);
  const keys = await Promise.all(rows.map(async (row): Promise<KeychainKeyDiagnostic> => {
    const indexed = index.keychain[row.id]?.metadata;
    const hosts = hostReferences.get(row.id) ?? [];
    let payload: KeyPayload;
    try {
      payload = await readKeychainKey(env, accountId, row.id);
    } catch {
      return {
        id: row.id,
        name: indexed?.name ?? '未知密钥',
        keyType: 'unknown',
        fingerprint: indexed?.fingerprint ?? '',
        updatedAt: row.updated_at,
        status: 'error',
        parse: 'failed',
        passphrase: 'unknown',
        issues: [{ code: 'unreadable', severity: 'error', message: '密钥密文无法解密，可能已损坏或与当前加密密钥不匹配。' }],
        hosts,
      };
    }
    const privateKey = typeof payload.privateKey === 'string' ? payload.privateKey : '';
    const certificateText = typeof payload.certificate === 'string' && payload.certificate.trim() ? payload.certificate : undefined;
    const passphrase = typeof payload.passphrase === 'string' && payload.passphrase.length > 0 ? payload.passphrase : undefined;
    const storedPublicKey = typeof payload.publicKey === 'string' ? payload.publicKey : '';
    const storedFingerprint = typeof payload.fingerprint === 'string' ? payload.fingerprint : indexed?.fingerprint ?? '';
    const issues: KeyDiagnosticIssue[] = [];
    const parsed = await parseKeyForDiagnostics(env, accountId, privateKey, passphrase, certificateText);
    let keyType = 'unknown';
    let bits: number | undefined;
    let fingerprint = storedFingerprint;
    let parseState: KeyParseState = 'unknown';
    let passphraseState: KeyPassphraseState = 'unknown';
    if (parsed.ok) {
      parseState = 'ok';
      passphraseState = passphrase ? 'valid' : 'not-set';
      const summary = inspectPublicKey(parsed.publicKey);
      keyType = summary.keyType;
      bits = summary.bits;
      fingerprint = parsed.fingerprint;
      if (storedFingerprint && storedFingerprint !== parsed.fingerprint) {
        issues.push({ code: 'fingerprint_mismatch', severity: 'warning', message: '私钥推导的指纹与已保存指纹不一致，已显示实时计算的指纹。' });
      }
    } else {
      parseState = 'failed';
      passphraseState = parsed.category === 'passphrase_missing'
        ? 'missing' : parsed.category === 'passphrase_invalid' ? 'invalid' : 'unknown';
      issues.push({ code: parsed.category, severity: 'error', message: parsed.message });
      const summary = inspectPublicKey(storedPublicKey);
      keyType = summary.keyType;
      bits = summary.bits;
    }
    const certificate = certificateDiagnostic(certificateText, now);
    issues.push(...certificateIssues(certificate));
    const status: KeyDiagnosticStatus = issues.some((issue) => issue.severity === 'error')
      ? 'error' : issues.length > 0 ? 'warning' : 'ok';
    return {
      id: row.id,
      name: typeof payload.name === 'string' && payload.name ? payload.name : indexed?.name ?? '未知密钥',
      keyType,
      ...(bits !== undefined ? { bits } : {}),
      fingerprint,
      updatedAt: row.updated_at,
      status,
      parse: parseState,
      passphrase: passphraseState,
      issues,
      ...(certificate ? { certificate } : {}),
      hosts,
    };
  }));
  const summary = { total: keys.length, ok: 0, warning: 0, error: 0, issues: 0 };
  for (const key of keys) {
    summary[key.status] += 1;
    summary.issues += key.issues.length;
  }
  return { checkedAt: now, summary, keys };
}

export async function keychainRoute(
  request: Request, env: Env, accountId: string, pathname: string, source?: string | null,
): Promise<Response> {
  const auditSource = source ?? requestAuditSource(env);
  if (pathname === '/api/keychain/diagnostics') {
    if (request.method !== 'GET') throw new APIError('不支持此请求方法。', 405);
    // 体检会解密密钥载荷校验解析与口令，与读取凭据同属敏感操作：沿用现有 step-up 边界。
    await requireStepUp(request, env, accountId);
    const result = await diagnoseKeychain(env, accountId);
    // 审计只记录动作、目标与来源，不写入任何密钥/口令/指纹元数据。
    await recordAudit(env, accountId, 'keychain.diagnostics', 'keychain', undefined, auditSource);
    return json(result);
  }
  if (pathname === '/api/keychain/generate') {
    if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
    const body = await readJSON(request, 1024);
    if (Object.keys(body).length) throw new APIError('生成密钥的请求必须为空对象。');
    const privateKey = await generatePrivateKey();
    // 生成只填入编辑器，用户确认保存前不写数据库。
    return json({ privateKey, ...await SSHAuth.publicKeyInfo(privateKey) });
  }
  const match = /^\/api\/keychain(?:\/([a-f0-9-]{36})(?:\/(private-key))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  if (!id && request.method === 'GET') {
    const rows = (await env.DB.prepare('SELECT id, updated_at FROM keychain WHERE account_id = ? ORDER BY updated_at DESC, id')
      .bind(accountId).all<{ id: string; updated_at: number }>()).results;
    // 只解密一份账户级加密元数据索引；不再读取或回填明文元数据列。
    const index = await ensureMetadataIndex(env, accountId);
    const stale = rows.filter((row) => {
      const entry = index.keychain[row.id];
      return !(entry && entry.updatedAt === row.updated_at);
    });
    // 回退解密成功的条目直接加入列表，避免依赖旧索引快照。
    const resolved = new Map<string, { name: string; publicKey: string; fingerprint: string; certificate?: string }>();
    if (stale.length) {
      await Promise.all(stale.map(async (row) => {
        try {
          const payloadRow = await env.DB.prepare('SELECT encrypted_payload FROM keychain WHERE id = ? AND account_id = ?')
            .bind(row.id, accountId).first<{ encrypted_payload: string }>();
          if (!payloadRow) return;
          const payload = await decryptHost<KeyPayload>(payloadRow.encrypted_payload, env, accountId, `keychain:${row.id}`);
          await syncKeychainIndexEntry(env, accountId, row.id, keyMetadataValues(payload), row.updated_at);
          resolved.set(row.id, keyMetadataValues(payload));
        } catch {
          // 单条恢复失败（例如密文损坏）不影响其他密钥；该密钥本次不返回。
        }
      }));
    }
    const keys: unknown[] = [];
    for (const row of rows) {
      const fallback = resolved.get(row.id);
      const entry = index.keychain[row.id];
      const source = fallback ?? entry?.metadata;
      if (!source) continue;
      keys.push({
        name: source.name, publicKey: source.publicKey, fingerprint: source.fingerprint,
        ...(source.certificate ? { certificate: source.certificate } : {}),
        id: row.id, updatedAt: row.updated_at,
      });
    }
    return json({ keys });
  }
  const exportingPrivateKey = action === 'private-key' && request.method === 'POST';
  const deletingKey = Boolean(id && request.method === 'DELETE' && !action);
  // 敏感操作在读取密钥或关联主机前先校验二次验证，避免未授权探测资源是否存在。
  if (exportingPrivateKey || deletingKey) await requireStepUp(request, env, accountId);
  if (deletingKey && id) {
    // 删除只需确认存在性与引用扫描，不读取/解密密钥链私钥密文。
    const existing = await env.DB.prepare('SELECT id FROM keychain WHERE id = ? AND account_id = ?')
      .bind(id, accountId).first<{ id: string }>();
    if (!existing) throw new APIError('密钥不存在，请重新选择密钥链。', 404);
    if (await keychainReferencedByHost(env, accountId, id)) {
      throw new APIError('此密钥仍被主机使用，请先修改或删除关联主机。', 409);
    }
    await env.DB.prepare('DELETE FROM keychain WHERE id = ? AND account_id = ?').bind(id, accountId).run();
    await removeKeychainIndexEntry(env, accountId, id);
    await recordAudit(env, accountId, 'keychain.delete', 'keychain', id, auditSource);
    return json({ ok: true });
  }
  const previous = id ? await readKeychainKey(env, accountId, id) : undefined;
  // 私钥只在用户明确导出时返回；列表、保存响应和主机凭据接口均只提供引用。
  // 导出的若是加密私钥，必须连同口令一起返回，否则用户拿到的文件无法使用。
  if (exportingPrivateKey) {
    await recordAudit(env, accountId, 'keychain.private_key.export', 'keychain', id, auditSource);
    return json({ privateKey: previous!.privateKey, ...(previous!.passphrase ? { passphrase: previous!.passphrase } : {}),
      ...(previous!.certificate ? { certificate: previous!.certificate } : {}) });
  }
  if (action) throw new APIError('不支持此请求方法。', 405);
  if (id ? request.method !== 'PUT' : request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
  const body = await readJSON(request);
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 80 || /[\x00-\x1f\x7f]/.test(body.name)) throw new APIError('密钥名称不能为空，且不能超过 80 个字符或包含控制字符。');
  if (body.certificate !== undefined && typeof body.certificate !== 'string') throw new APIError('SSH 证书格式无效。');
  if (body.generate !== undefined && (body.generate !== true || id || body.privateKey || body.publicKey || body.certificate)) throw new APIError('生成密钥的请求无效。');
  const privateKey = body.generate ? await generatePrivateKey() : body.privateKey ?? previous?.privateKey;
  if (typeof privateKey !== 'string' || !privateKey.trim() || privateKey.length > 65536) throw new APIError('请填写不超过 64 KiB 的 OpenSSH、PEM 或 PKCS#8 私钥。');
  // 保存时用口令就地解一次私钥：能校验通过才允许入库，避免存下永远连不上的凭据。
  const passphrase = typeof body.passphrase === 'string' ? body.passphrase : previous?.passphrase;
  if (passphrase !== undefined && passphrase.length > 1024) throw new APIError('私钥口令不能超过 1024 个字符。');
  const certificate = body.certificate !== undefined
    ? (typeof body.certificate === 'string' ? body.certificate.trim() || undefined : undefined)
    : (typeof body.privateKey === 'string' && previous && body.privateKey.trim() !== previous.privateKey.trim() ? undefined : previous?.certificate);
  if (certificate !== undefined && certificate.length > 65536) throw new APIError('SSH 证书不能超过 64 KiB。');
  let info;
  try {
    // bcrypt 派生在 DO 执行，避免普通 Worker 的免费 CPU 限额。
    if (passphrase) {
      const object = env.SSH_SESSIONS.get(env.SSH_SESSIONS.idFromName(`keychain-validation:${accountId}`));
      const response = await object.fetch(new Request('https://session.internal/keychain-key-info', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
        body: JSON.stringify({ privateKey, passphrase, ...(certificate ? { certificate } : {}) }),
      }));
      if (!response.ok) throw new Error((await response.json<{ error: string }>()).error);
      info = await response.json<{ publicKey: string; fingerprint: string }>();
    } else {
      info = await SSHAuth.publicKeyInfo(privateKey, passphrase, certificate);
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    throw new APIError(message.startsWith('Incorrect private key passphrase')
      ? '私钥口令不正确。'
      : message.toLowerCase().includes('certificate')
        ? 'SSH 证书无效或与私钥不匹配。'
        : '私钥无效，仅支持 OpenSSH、PEM 或 PKCS#8 的 Ed25519、RSA 或 ECDSA 私钥。');
  }
  if (body.publicKey !== undefined && typeof body.publicKey !== 'string') throw new APIError('公钥格式无效。');
  const suppliedPublicKey = typeof body.publicKey === 'string' ? body.publicKey.trim() : '';
  if (suppliedPublicKey.length > 16384 || /[\x00-\x1f\x7f]/.test(suppliedPublicKey) || (suppliedPublicKey && suppliedPublicKey.split(/\s+/).slice(0, 2).join(' ') !== info.publicKey)) {
    throw new APIError('公钥与私钥不匹配。留空可从私钥自动提取公钥。');
  }
  const payload: KeyPayload = { name: body.name.trim(), privateKey: privateKey.trim(), ...info,
    publicKey: suppliedPublicKey || info.publicKey, ...(passphrase ? { passphrase } : {}),
    ...(certificate ? { certificate } : {}) };
  const keyId = id ?? crypto.randomUUID();
  const encrypted = await encryptHost(payload, env, accountId, `keychain:${keyId}`);
  const now = Date.now();
  const result = id
    ? await env.DB.prepare('UPDATE keychain SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?')
      .bind(encrypted, now, id, accountId).run()
    : await env.DB.prepare(`INSERT INTO keychain(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM keychain WHERE account_id = ?) < 100`)
      .bind(keyId, accountId, encrypted, now, accountId).run();
  if (!result.meta.changes) throw new APIError(id ? '密钥不存在，请刷新列表。' : '最多保存 100 个密钥。', id ? 404 : 409);
  await syncKeychainIndexEntry(env, accountId, keyId, keyMetadataValues(payload), now);
  await recordAudit(env, accountId, id ? 'keychain.update' : 'keychain.create', 'keychain', keyId, auditSource);
  return json({ key: metadata(keyId, payload, now) }, id ? 200 : 201);
}
