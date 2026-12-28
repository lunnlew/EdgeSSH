import type { Env } from '../types.ts';
import { SSHAuth } from '../ssh/auth';
import { decryptHost, encryptHost } from './crypto.ts';
import { collectKeychainRefs, type HostPayload } from './host-payload';
import { parseStoredKeychainRefs } from './host-metadata';
import { generatePrivateKey } from './key-generation.ts';
import { APIError, json, readJSON } from './http.ts';
import { requireStepUp } from './security.ts';
import { recordAudit, requestAuditSource } from './audit.ts';

interface KeyPayload { name: string; publicKey: string; privateKey: string; fingerprint: string; passphrase?: string; certificate?: string }
interface KeyRow { id: string; encrypted_payload: string; updated_at: number }
interface KeyMetadataRow {
  id: string;
  updated_at: number;
  name: string | null;
  key_type: string | null;
  public_key: string | null;
  fingerprint: string | null;
  certificate: string | null;
  has_certificate: number | null;
}

const KEY_METADATA_SELECT = 'id, updated_at, name, key_type, public_key, fingerprint, certificate, has_certificate';
const KEY_METADATA_ASSIGNMENTS = 'name = ?, key_type = ?, public_key = ?, fingerprint = ?, certificate = ?, has_certificate = ?';

/** 密钥链列表展示用的公开元数据：名称、算法类型、公钥、指纹与公开 SSH 用户证书（不含私钥或口令）。 */
function keyMetadataValues(payload: KeyPayload): unknown[] {
  const keyType = payload.publicKey.trim().split(/\s+/)[0] || '';
  return [
    payload.name,
    keyType,
    payload.publicKey,
    payload.fingerprint,
    payload.certificate ?? null,
    payload.certificate ? 1 : 0,
  ];
}

function hasKeyMetadata(row: KeyMetadataRow): boolean {
  return row.name !== null && row.public_key !== null && row.fingerprint !== null;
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
 * 删除前引用扫描：优先读取 hosts 表的公开元数据列 keychain_refs（含跳板机链引用），
 * 不解密任何密钥链私钥/口令密文。只有迁移前缺少 keychain_refs 的旧主机行才回退解密主机载荷一次。
 */
async function keychainReferencedByHost(env: Env, accountId: string, keyId: string): Promise<boolean> {
  const rows = (await env.DB.prepare('SELECT id, updated_at, keychain_refs FROM hosts WHERE account_id = ?')
    .bind(accountId).all<{ id: string; updated_at: number; keychain_refs: string | null }>()).results;
  const legacy: Array<{ id: string }> = [];
  for (const row of rows) {
    const refs = parseStoredKeychainRefs(row.keychain_refs);
    if (refs === null) legacy.push(row);
    else if (refs.includes(keyId)) return true;
  }
  if (!legacy.length) return false;
  let referenced = false;
  for (let offset = 0; offset < legacy.length; offset += 90) {
    const chunk = legacy.slice(offset, offset + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const payloadRows = (await env.DB.prepare(
      `SELECT id, encrypted_payload, updated_at FROM hosts WHERE account_id = ? AND id IN (${placeholders})`,
    ).bind(accountId, ...chunk.map((row) => row.id)).all<KeyRow>()).results;
    await Promise.all(payloadRows.map(async (row) => {
      const payload = await decryptHost<HostPayload>(row.encrypted_payload, env, accountId, row.id);
      const refs = collectKeychainRefs(payload);
      try {
        await env.DB.prepare('UPDATE hosts SET keychain_refs = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
          .bind(JSON.stringify(refs), row.id, accountId, row.updated_at).run();
      } catch {
        // 旧行引用列回填尽力而为，失败不影响本次引用判断。
      }
      if (refs.includes(keyId)) referenced = true;
    }));
  }
  return referenced;
}

export async function keychainRoute(
  request: Request, env: Env, accountId: string, pathname: string, source?: string | null,
): Promise<Response> {
  const auditSource = source ?? requestAuditSource(env);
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
    const rows = (await env.DB.prepare(`SELECT ${KEY_METADATA_SELECT} FROM keychain WHERE account_id = ? ORDER BY updated_at DESC, id`)
      .bind(accountId).all<KeyMetadataRow>()).results;
    const legacyIds = rows.filter((row) => !hasKeyMetadata(row)).map((row) => row.id);
    if (legacyIds.length) {
      // 迁移前旧行缺少元数据列：回退解密一次并尽力回填；现有行不再解密私钥/口令密文。
      const byId = new Map<string, KeyRow>();
      for (let offset = 0; offset < legacyIds.length; offset += 90) {
        const chunk = legacyIds.slice(offset, offset + 90);
        const placeholders = chunk.map(() => '?').join(', ');
        const page = await env.DB.prepare(
          `SELECT id, encrypted_payload FROM keychain WHERE account_id = ? AND id IN (${placeholders})`,
        ).bind(accountId, ...chunk).all<KeyRow>();
        for (const row of page.results) byId.set(row.id, row);
      }
      await Promise.all(rows.filter((row) => !hasKeyMetadata(row) && byId.has(row.id)).map(async (row) => {
        const payload = await decryptHost<KeyPayload>(
          byId.get(row.id)!.encrypted_payload, env, accountId, `keychain:${row.id}`,
        );
        const values = keyMetadataValues(payload);
        try {
          await env.DB.prepare(`UPDATE keychain SET ${KEY_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ? AND updated_at = ?`)
            .bind(...values, row.id, accountId, row.updated_at).run();
        } catch {
          // 回填尽力而为：并发修改或写入失败不影响本次列表响应，下次读取会重试。
        }
        row.name = values[0] as string;
        row.key_type = values[1] as string;
        row.public_key = values[2] as string;
        row.fingerprint = values[3] as string;
        row.certificate = values[4] as string | null;
        row.has_certificate = values[5] as number;
      }));
    }
    return json({
      keys: rows.map((row) => ({
        name: row.name!, publicKey: row.public_key!, fingerprint: row.fingerprint!,
        ...(row.certificate ? { certificate: row.certificate } : {}),
        id: row.id, updatedAt: row.updated_at,
      })),
    });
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
  const metadataValues = keyMetadataValues(payload);
  const now = Date.now();
  const result = id
    ? await env.DB.prepare(`UPDATE keychain SET encrypted_payload = ?, updated_at = ?, ${KEY_METADATA_ASSIGNMENTS} WHERE id = ? AND account_id = ?`)
      .bind(encrypted, now, ...metadataValues, id, accountId).run()
    : await env.DB.prepare(`INSERT INTO keychain(id, account_id, encrypted_payload, updated_at, name, key_type, public_key, fingerprint, certificate, has_certificate)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM keychain WHERE account_id = ?) < 100`)
      .bind(keyId, accountId, encrypted, now, ...metadataValues, accountId).run();
  if (!result.meta.changes) throw new APIError(id ? '密钥不存在，请刷新列表。' : '最多保存 100 个密钥。', id ? 404 : 409);
  await recordAudit(env, accountId, id ? 'keychain.update' : 'keychain.create', 'keychain', keyId, auditSource);
  return json({ key: metadata(keyId, payload, now) }, id ? 200 : 201);
}
