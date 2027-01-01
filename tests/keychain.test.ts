import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { decryptHost, encryptHost } from '../src/accounts/crypto.ts';
import { MISSING_SSH_KEYGEN, encryptedKeyFixture, hasSshKeygen } from './fixtures/encrypted-keys.ts';
import { pemKeyFixture } from './fixtures/pem-keys.ts';
import { createCertificateAuthority, sshCertificateFixture } from './fixtures/ssh-certificates.ts';

const bundle = await build({
  stdin: { contents: `export * from './src/accounts/keychain.ts'; export * from './src/accounts/hosts.ts';
    export * from './src/accounts/key-generation.ts'; export * from './src/types.ts';
    export * from './src/ssh/auth.ts'; export * from './src/backend/durable-object.ts'; export * from './src/backend/session.ts';`,
  resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
  plugins: [{ name: 'no-real-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export function connect(...args) { const stub = globalThis.__EDGESSH_TEST_CONNECT__; if (!stub) throw Error("Real sockets forbidden"); return stub(...args); }' }));
  } }], bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { keychainRoute, readKeychainKey, generatePrivateKey, hostsRoute, parseConnectMessage, SSHAuth, SSHSessionDO, SSHSession } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql', '0006_security_audit.sql', '0010_host_metadata.sql', '0015_audit_source.sql', '0016_metadata_index.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql']) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const keyInfoCalls: { objectId: string; accountId: string | null }[] = [];
  const env = {
    ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'), DB: { prepare },
    SSH_SESSIONS: {
      idFromName(name: string) { return name; },
      get(objectId: string) {
        return { async fetch(request: Request): Promise<Response> {
          keyInfoCalls.push({ objectId, accountId: request.headers.get('x-account-id') });
          const object = new SSHSessionDO({ getWebSockets: () => [] }, env);
          return object.fetch(request);
        } };
      },
    },
  };
  const request = async (method = 'GET', id = '', body?: unknown, owner = 'owner') => {
    const path = `/api/keychain${id ? `/${id}` : ''}`;
    return keychainRoute(new Request(`https://example.com${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, owner, path);
  };
  const create = async () => (await (await request('POST', '', { name: '测试密钥', generate: true })).json()).key;
  return { sqlite, env, request, create, keyInfoCalls };
}

test('生成 OpenSSH Ed25519 私钥可被现有认证器解析并签名', async () => {
  const privateKey = await generatePrivateKey();
  const info = await SSHAuth.publicKeyInfo(privateKey);
  assert.match(info.publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
  assert.match(info.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  const sessionId = crypto.getRandomValues(new Uint8Array(32));
  const packet = await SSHAuth.buildPublicKeyAuthRequest('root', privateKey, sessionId);
  const publicBlob = Buffer.from(info.publicKey.split(' ')[1], 'base64');
  const publicKey = await crypto.subtle.importKey('raw', publicBlob.subarray(-32), 'Ed25519', false, ['verify']);
  const signatureLength = 4 + 4 + 'ssh-ed25519'.length + 4 + 64;
  const sessionPrefix = Buffer.alloc(4); sessionPrefix.writeUInt32BE(sessionId.length);
  const data = Buffer.concat([sessionPrefix, sessionId, packet.subarray(0, -signatureLength)]);
  assert.equal(await crypto.subtle.verify('Ed25519', publicKey, packet.subarray(-64), data), true);
  assert.notEqual(await generatePrivateKey(), privateKey);
});

test('真实 workerd 支持 Ed25519 生成、OpenSSH 认证和密文往返', async () => {
  const result = await build({ stdin: { contents: `
    import { generatePrivateKey } from './src/accounts/key-generation.ts';
    import { SSHAuth } from './src/ssh/auth.ts';
    import { encryptHost, decryptHost } from './src/accounts/crypto.ts';
    export default { async fetch() {
      const privateKey = await generatePrivateKey();
      const info = await SSHAuth.publicKeyInfo(privateKey);
      const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
      const encrypted = await encryptHost({ privateKey }, secret, 'owner', 'keychain:test');
      const decoded = await decryptHost(encrypted, secret, 'owner', 'keychain:test');
      const packet = await SSHAuth.buildPublicKeyAuthRequest('root', decoded.privateKey, new Uint8Array(32));
      return Response.json({ ...info, roundtrip: decoded.privateKey === privateKey, signed: packet.length > 100 });
    } };`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false });
  const mf = new Miniflare({ workers: [{ config: {
    name: 'keychain-test', compatibilityDate: '2026-07-01',
    manifest: { mainModule: 'worker.js', modulesRoot: process.cwd(), modules: { 'worker.js': { type: 'esm', contents: result.outputFiles[0].text } } },
  } }] });
  try {
    const response = await mf.dispatchFetch('https://test.example');
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.roundtrip, true); assert.equal(data.signed, true);
    assert.match(data.publicKey, /^ssh-ed25519 /); assert.match(data.fingerprint, /^SHA256:/);
  } finally { await mf.dispose(); }
});

test('单独生成匹配的公私钥但不保存，确认后可加密入库', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const response = await f.request('POST', 'generate', {});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const pair = await response.json();
  assert.match(pair.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
  assert.deepEqual(await SSHAuth.publicKeyInfo(pair.privateKey), { publicKey: pair.publicKey, fingerprint: pair.fingerprint });
  assert.deepEqual(await (await f.request()).json(), { keys: [] });
  const saved = await (await f.request('POST', '', { name: '确认保存', privateKey: pair.privateKey, publicKey: pair.publicKey })).json();
  assert.equal(saved.key.privateKey, undefined);
  assert.equal((await readKeychainKey(f.env, 'owner', saved.key.id)).privateKey, pair.privateKey);
  await assert.rejects(f.request('GET', 'generate'), /不支持/);
  await assert.rejects(f.request('POST', 'generate', { name: '不需要名称' }), /空对象/);
});

test('密钥链生成、导出、保留私钥编辑、加密与账户隔离', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = await f.create();
  assert.equal(key.privateKey, undefined);
  const payload = await readKeychainKey(f.env, 'owner', key.id);
  assert.match(payload.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
  const encrypted = f.sqlite.prepare('SELECT encrypted_payload FROM keychain WHERE id = ?').get(key.id)!.encrypted_payload as string;
  assert.equal(encrypted.includes('OPENSSH'), false);
  assert.equal(encrypted.includes(key.name), false);
  await assert.rejects(decryptHost(encrypted, f.env.ENCRYPTION_KEY, 'owner', key.id));
  await assert.rejects(readKeychainKey(f.env, 'other', key.id), /不存在/);
  for (const method of ['PUT', 'DELETE', 'POST']) await assert.rejects(f.request(method, `${key.id}${method === 'POST' ? '/private-key' : ''}`, { name: 'x' }, 'other'), /不存在/);
  assert.deepEqual(await (await f.request('GET', '', undefined, 'other')).json(), { keys: [] });
  assert.equal((await (await f.request('POST', `${key.id}/private-key`)).json()).privateKey, payload.privateKey);
  await f.request('PUT', key.id, { name: '重命名', publicKey: key.publicKey });
  assert.equal((await readKeychainKey(f.env, 'owner', key.id)).privateKey, payload.privateKey);
  const listed = await (await f.request()).json();
  assert.equal(listed.keys[0].name, '重命名'); assert.equal(listed.keys[0].privateKey, undefined);
  await f.request('DELETE', key.id);
  assert.deepEqual(await (await f.request()).json(), { keys: [] });
});

test('导入校验私钥与公钥的一致性并支持自动提取', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const privateKey = await generatePrivateKey();
  const info = await SSHAuth.publicKeyInfo(privateKey);
  const imported = await (await f.request('POST', '', { name: '导入', privateKey, publicKey: info.publicKey + ' user@host' })).json();
  assert.equal(imported.key.publicKey, info.publicKey + ' user@host');
  assert.equal((await (await f.request('POST', '', { name: '自动', privateKey })).json()).key.publicKey, info.publicKey);
  const other = await SSHAuth.publicKeyInfo(await generatePrivateKey());
  for (const body of [
    { name: '', privateKey }, { name: 'x', privateKey: 'invalid' }, { name: 'x', privateKey: 'x'.repeat(65537) },
    { name: 'x', privateKey, publicKey: other.publicKey }, { name: 'x', privateKey, publicKey: `${info.publicKey}\n${other.publicKey}` },
    { name: 'x', generate: true, privateKey }, { name: 'x', privateKey, publicKey: 123 },
  ]) await assert.rejects(f.request('POST', '', body));
});

test('密钥链配额在 SQL 中执行，已有密钥可继续编辑', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = await f.create();
  const encrypted = f.sqlite.prepare('SELECT encrypted_payload FROM keychain LIMIT 1').get()!.encrypted_payload;
  for (let i = 1; i < 100; i++) f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(crypto.randomUUID(), 'owner', encrypted, i);
  await assert.rejects(f.request('POST', '', { name: '超额', generate: true }), /最多/);
  assert.equal((await f.request('PUT', key.id, { name: '仍可编辑' })).status, 200);
});

test('连接报文允许密钥引用但拒绝混合凭据', () => {
  const input = { type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'publickey', keychainId: crypto.randomUUID() };
  assert.equal(parseConnectMessage(input).keychainId, input.keychainId);
  assert.equal(parseConnectMessage({ ...input, mode: 'forward' }).mode, 'forward');
  for (const bad of [{ privateKey: 'anything' }, { password: '' }, { keychainId: 'bad' }, { authMethod: 'password' }]) assert.throws(() => parseConnectMessage({ ...input, ...bad }));
});

test('主机仅保存密钥引用、凭据接口不泄露私钥，引用中的密钥不可删除', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = await f.create();
  const id = crypto.randomUUID();
  const old = { name: '主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'old', initialCommand: '', termType: 'xterm', encoding: 'utf-8', fingerprint: '', location: { country: 'Test' } };
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(id, 'owner', await encryptHost(old, f.env.ENCRYPTION_KEY, 'owner', id), 1);
  const route = async (method: string, path: string, body?: unknown) => hostsRoute(new Request(`https://example.com${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), f.env, 'owner', path);
  const result = await route('PUT', `/api/hosts/${id}`, { ...old, password: undefined, authMethod: 'publickey', keychainId: key.id });
  assert.equal((await result.json()).host.keychainId, key.id);
  assert.deepEqual(await (await route('POST', `/api/hosts/${id}/credentials`)).json(), { keychainId: key.id });
  await route('PUT', `/api/hosts/${id}`, { ...old, password: undefined, authMethod: 'publickey' });
  await assert.rejects(f.request('DELETE', key.id), /仍被主机/);
  await assert.rejects(route('PUT', `/api/hosts/${id}`, { ...old, authMethod: 'publickey', keychainId: crypto.randomUUID() }), /不存在/);
  await route('PUT', `/api/hosts/${id}`, old);
  await f.request('DELETE', key.id);
});

test('主机只对同一凭据保留口令，更换私钥或密钥引用时清除旧口令', async (context) => {
  if (!hasSshKeygen()) return context.skip(MISSING_SSH_KEYGEN);
  const f = fixture(); context.after(() => f.sqlite.close());
  const original = encryptedKeyFixture('ed25519Ctr');
  const replacement = encryptedKeyFixture('ecdsaCtr');
  const importKey = async (name: string, key: typeof original) =>
    (await (await f.request('POST', '', { name, privateKey: key.pem, passphrase: key.passphrase })).json()).key;
  const first = await importKey('原密钥', original);
  const second = await importKey('新密钥', replacement);
  const id = crypto.randomUUID();
  const base = { name: '主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'publickey', initialCommand: '', termType: 'xterm', encoding: 'utf-8', fingerprint: '', location: { country: 'Test' } };
  const inline = { privateKey: original.pem, keyPassphrase: original.passphrase };
  const reference = { keychainId: first.id, keyPassphrase: original.passphrase };
  const cases = [
    { label: '保留原私钥', previous: inline, update: {}, expected: original.passphrase },
    { label: '提交同一私钥', previous: inline, update: { privateKey: original.pem }, expected: original.passphrase },
    { label: '更换私钥', previous: inline, update: { privateKey: replacement.pem }, expected: undefined },
    { label: '私钥改为密钥引用', previous: inline, update: { keychainId: second.id }, expected: undefined },
    { label: '保留同一密钥引用', previous: reference, update: { keychainId: first.id }, expected: original.passphrase },
    { label: '更换密钥引用', previous: reference, update: { keychainId: second.id }, expected: undefined },
    { label: '显式清除口令', previous: reference, update: { keychainId: first.id, keyPassphrase: '' }, expected: undefined },
    { label: '更新口令', previous: inline, update: { privateKey: replacement.pem, keyPassphrase: replacement.passphrase }, expected: replacement.passphrase },
  ];
  for (const { label, previous, update, expected } of cases) {
    f.sqlite.prepare('INSERT OR REPLACE INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(id, 'owner',
      await encryptHost({ ...base, ...previous }, f.env.ENCRYPTION_KEY, 'owner', id), 1);
    const path = `/api/hosts/${id}`;
    await hostsRoute(new Request(`https://example.com${path}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...base, ...update }),
    }), f.env, 'owner', path);
    const response = await hostsRoute(new Request(`https://example.com${path}/credentials`, { method: 'POST' }),
      f.env, 'owner', `${path}/credentials`);
    assert.equal((await response.json()).keyPassphrase, expected, label);
  }
});

test('DO 只按票据工作区解密密钥并交给既有 SSH 会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = await f.create();
  const originalStart = SSHSession.prototype.start;
  const configs: any[] = [];
  SSHSession.prototype.start = async function() { configs.push(this.config); };
  context.after(() => { SSHSession.prototype.start = originalStart; });
  for (const owner of ['owner', 'other']) {
    const state = { getWebSockets: () => [], storage: { get: async () => owner } };
    const object = new SSHSessionDO(state, f.env);
    let connected = false;
    const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
    (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => { connected = true; return { opened: Promise.resolve(), close: async () => undefined }; };
    context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });
    const messages: any[] = [];
    const ws = { readyState: WebSocket.OPEN, deserializeAttachment: () => ({ role: 'main', phase: 'waiting' }), serializeAttachment: () => {}, send: (message: string) => messages.push(JSON.parse(message)), close: () => {} };
    await object.webSocketMessage(ws, JSON.stringify({ type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'publickey', keychainId: key.id }));
    assert.equal(connected, owner === 'owner');
    if (owner === 'other') {
      assert.match(messages.at(-1).message, /密钥不存在/);
      assert.equal(messages.at(-1).retryable, false);
    }
  }
  assert.equal(configs.length, 1);
  assert.equal(configs[0].privateKey, (await readKeychainKey(f.env, 'owner', key.id)).privateKey);
});

test('DO 按顺序建立多跳跳板机会话并逐跳标记 hopIndex', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const originalStart = SSHSession.prototype.start;
  const originalOpenForward = SSHSession.prototype.openForward;
  const sessions: { config: any; hooks: any }[] = [];
  const forwards: { port: number; host: string }[] = [];
  SSHSession.prototype.start = async function() {
    sessions.push({ config: this.config, hooks: this.hooks });
    (this as any).ready = Promise.resolve();
  };
  SSHSession.prototype.openForward = async function(port: number, host: string) {
    forwards.push({ port, host });
    return { readable: new ReadableStream(), writable: new WritableStream(), write: async () => undefined, close: async () => undefined };
  };
  context.after(() => {
    SSHSession.prototype.start = originalStart;
    SSHSession.prototype.openForward = originalOpenForward;
  });
  const object = new SSHSessionDO({ getWebSockets: () => [], storage: { get: async () => 'owner' } }, f.env);
  const verified: { addresses: string[]; port: number }[] = [];
  const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = (options: { hostname: string; port: number }) => {
    verified.push({ addresses: [options.hostname], port: options.port });
    return { opened: Promise.resolve(), close: async () => undefined };
  };
  context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });
  const messages: any[] = [];
  const ws = {
    readyState: WebSocket.OPEN, deserializeAttachment: () => ({ role: 'main', phase: 'waiting' }),
    serializeAttachment: () => {}, send: (message: string) => messages.push(JSON.parse(message)), close: () => {},
  };
  await object.webSocketMessage(ws, JSON.stringify({
    type: 'connect', host: '10.0.0.5', port: 2200, username: 'ubuntu', authMethod: 'password', password: 'target-pass',
    jump: {
      host: '1.1.1.1', port: 2222, username: 'outer', authMethod: 'password', password: 'outer-pass',
      jump: { host: '10.0.0.6', port: 2223, username: 'inner', authMethod: 'password', password: 'inner-pass' },
    },
  }));
  assert.equal(messages.some((message) => message.type === 'error'), false, JSON.stringify(messages));
  assert.deepEqual(verified, [{ addresses: ['1.1.1.1'], port: 2222 }]);
  assert.deepEqual(forwards, [
    { port: 2223, host: '10.0.0.6' },
    { port: 2200, host: '10.0.0.5' },
  ]);
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].config.host, '1.1.1.1');
  assert.equal(sessions[0].hooks.hopIndex, 1);
  assert.equal(sessions[1].config.host, '10.0.0.6');
  assert.equal(sessions[1].config.password, 'inner-pass');
  assert.equal(sessions[1].hooks.hopIndex, 2);
  assert.equal(sessions[2].config.host, '10.0.0.5');
  assert.equal(sessions[2].config.password, 'target-pass');
  assert.equal(sessions[2].hooks?.label, 'target');
  assert.equal('jump' in sessions[2].config, false);
  const statuses = messages.filter((message) => message.type === 'status');
  assert.equal(statuses.some((message) => message.event === 'forward_opened' && message.hopIndex === 2), true);
});

/** 导出走的是 action 路径，fixture 里的 request 助手不带 action，这里自己拼。 */
async function exportKey(env: any, id: string) {
  const path = `/api/keychain/${id}/private-key`;
  const response = await keychainRoute(new Request(`https://example.com${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
  }), env, 'owner', path);
  return await response.json() as any;
}

test('加密私钥经 DO 校验后保存：支持重命名与导出，错误口令保留中文提示', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  if (!hasSshKeygen()) return context.skip(MISSING_SSH_KEYGEN);
  const { pem, passphrase, fingerprint } = encryptedKeyFixture('ed25519Ctr');
  const created = await f.request('POST', '', { name: '加密密钥', privateKey: pem, passphrase });
  const { key } = await created.json();
  const { id } = key;
  assert.equal(key.fingerprint, fingerprint);
  assert.deepEqual(f.keyInfoCalls, [{ objectId: 'keychain-validation:owner', accountId: 'owner' }]);

  await f.request('PUT', id, { name: '重命名加密密钥' });
  assert.equal(f.keyInfoCalls.length, 2);
  assert.equal((await readKeychainKey(f.env, 'owner', id)).passphrase, passphrase);
  await assert.rejects(f.request('PUT', id, { name: '错误口令', passphrase: 'definitely-wrong' }), /私钥口令不正确/);
  assert.equal(f.keyInfoCalls.length, 3);

  // 列表与保存响应都不能把口令或私钥回给浏览器。
  const list = await (await f.request('GET')).json();
  assert.equal('passphrase' in (list as any).keys[0], false);
  assert.equal(JSON.stringify(list).includes(passphrase), false);
  assert.equal(JSON.stringify(list).includes(pem), false);

  // 导出的加密私钥若没有口令，用户拿到的文件根本无法使用。
  const exported = await exportKey(f.env, id);
  assert.equal(exported.privateKey, pem);
  assert.equal(exported.passphrase, passphrase);
});

test('未加密私钥导出时不带口令字段', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = await f.create();
  const exported = await exportKey(f.env, key.id);
  assert.match(exported.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----/);
  assert.equal('passphrase' in exported, false);
  assert.equal(f.keyInfoCalls.length, 0);
});

test('密钥链接受 PEM / PKCS#8 私钥并沿用 DO 口令校验', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const key = pemKeyFixture('ed25519Pkcs8Encrypted');
  const created = await f.request('POST', '', { name: 'PKCS#8 密钥', privateKey: key.pem, passphrase: key.passphrase });
  const { key: saved } = await created.json();
  assert.equal(saved.fingerprint, key.fingerprint);
  assert.equal(f.keyInfoCalls.length, 1);
  assert.equal((await readKeychainKey(f.env, 'owner', saved.id)).privateKey, key.pem.trim());
  await assert.rejects(f.request('POST', '', { name: '错误口令', privateKey: key.pem, passphrase: 'definitely-wrong' }), /私钥口令不正确/);
  await assert.rejects(f.request('POST', '', { name: '错误格式', privateKey: 'not a key', passphrase: 'x' }), /仅支持 OpenSSH、PEM 或 PKCS#8/);
});

test('密钥链支持附带 OpenSSH 用户证书并校验与私钥匹配', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const cert = sshCertificateFixture('ed25519');
  const created = await f.request('POST', '', { name: '证书密钥', privateKey: cert.privateKeyPem, certificate: cert.certificate });
  const { key } = await created.json();
  assert.equal(key.certificate, cert.certificate);
  assert.equal(key.publicKey, cert.publicKey);
  assert.equal(key.fingerprint, cert.fingerprint);
  assert.equal((await readKeychainKey(f.env, 'owner', key.id)).certificate, cert.certificate);
  const exported = await exportKey(f.env, key.id);
  assert.equal(exported.certificate, cert.certificate);
  assert.equal((await (await f.request('GET')).json()).keys[0].certificate, cert.certificate);

  // 只改名称时保留证书；显式传空字符串才清除证书。
  await f.request('PUT', key.id, { name: '重命名证书密钥' });
  assert.equal((await readKeychainKey(f.env, 'owner', key.id)).certificate, cert.certificate);
  await f.request('PUT', key.id, { name: '清除证书', certificate: '' });
  assert.equal((await readKeychainKey(f.env, 'owner', key.id)).certificate, undefined);

  const encrypted = sshCertificateFixture('ed25519Encrypted');
  const encryptedCreated = await f.request('POST', '', {
    name: '加密证书密钥', privateKey: encrypted.privateKeyPem, passphrase: encrypted.passphrase, certificate: encrypted.certificate,
  });
  const encryptedSaved = (await encryptedCreated.json()).key;
  assert.equal(encryptedSaved.certificate, encrypted.certificate);
  const savedEncrypted = await readKeychainKey(f.env, 'owner', encryptedSaved.id);
  assert.equal(savedEncrypted.certificate, encrypted.certificate);
  assert.equal(savedEncrypted.passphrase, encrypted.passphrase);

  const other = sshCertificateFixture('ecdsaP256');
  const hostCert = sshCertificateFixture('ed25519Host');
  for (const certificate of [other.certificate, hostCert.certificate, 'not a cert', 'ssh-ed25519 AAAA']) {
    await assert.rejects(
      f.request('POST', '', { name: '不匹配证书', privateKey: cert.privateKeyPem, certificate }),
      /SSH 证书无效或与私钥不匹配/,
    );
  }
});

test('主机与跳板机保存可选 SSH 证书并从凭据接口返回', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const cert = sshCertificateFixture('ed25519');
  const route = async (method: string, path: string, body?: unknown) => hostsRoute(new Request(`https://example.com${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), f.env, 'owner', path);
  const base = {
    name: '证书主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root',
    authMethod: 'publickey', privateKey: cert.privateKeyPem, certificate: cert.certificate,
    initialCommand: '', termType: 'xterm', encoding: 'utf-8', fingerprint: '', location: { country: 'Test' },
  };
  const created = await route('POST', '/api/hosts', base);
  assert.equal(created.status, 201);
  const host = (await created.json()).host;
  assert.equal(host.certificate, cert.certificate);
  assert.equal(host.privateKey, undefined);
  assert.equal((await (await route('POST', `/api/hosts/${host.id}/credentials`)).json()).certificate, cert.certificate);

  // 未提交证书字段且沿用同一私钥时保留旧证书；显式空字符串则清除。
  const retained = await route('PUT', `/api/hosts/${host.id}`, { ...base, certificate: undefined });
  assert.equal((await retained.json()).host.certificate, cert.certificate);
  const cleared = await route('PUT', `/api/hosts/${host.id}`, { ...base, certificate: '' });
  assert.equal((await cleared.json()).host.certificate, undefined);

  const jump = {
    host: 'jump.example.com', port: 22, username: 'jump', authMethod: 'publickey',
    privateKey: cert.privateKeyPem, certificate: cert.certificate,
  };
  const withJump = await route('PUT', `/api/hosts/${host.id}`, { ...base, host: '10.0.0.5', jump });
  const jumpHost = (await withJump.json()).host;
  assert.equal(jumpHost.jump.certificate, cert.certificate);
  assert.equal((await (await route('POST', `/api/hosts/${host.id}/jump-credentials`)).json()).certificate, cert.certificate);

  await assert.rejects(route('PUT', `/api/hosts/${host.id}`, { ...base, certificate: 'not a cert' }), /SSH 证书格式无效/);
  await assert.rejects(route('PUT', `/api/hosts/${host.id}`, { ...base, certificate: 'ssh-ed25519 AAAA' }), /SSH 证书格式无效/);
  await assert.rejects(route('POST', '/api/hosts', {
    ...base, host: '8.8.4.4', authMethod: 'password', password: 'secret', privateKey: undefined, certificate: cert.certificate,
  }), /证书只能用于公钥认证/);
});

test('主机与跳板机保存可选主机 CA 公钥，支持沿用、清除与格式拒绝', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const ca = createCertificateAuthority('ed25519');
  const otherCa = createCertificateAuthority('ecdsa-p256');
  const route = async (method: string, path: string, body?: unknown) => hostsRoute(new Request(`https://example.com${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), f.env, 'owner', path);
  const base = {
    name: 'CA 主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root',
    authMethod: 'password', password: 'secret', hostCaKey: ca.publicKey,
    initialCommand: '', termType: 'xterm', encoding: 'utf-8', fingerprint: '', location: { country: 'Test' },
  };
  const created = await route('POST', '/api/hosts', base);
  assert.equal(created.status, 201);
  const host = (await created.json()).host;
  assert.equal(host.hostCaKey, ca.publicKey);
  assert.equal(host.password, undefined);

  // 未提交 CA 字段时保留旧值；显式空字符串则清除。
  const retained = await route('PUT', `/api/hosts/${host.id}`, { ...base, hostCaKey: undefined });
  assert.equal((await retained.json()).host.hostCaKey, ca.publicKey);
  const updated = await route('PUT', `/api/hosts/${host.id}`, { ...base, hostCaKey: `  ${otherCa.publicKey}  ` });
  assert.equal((await updated.json()).host.hostCaKey, otherCa.publicKey);
  const cleared = await route('PUT', `/api/hosts/${host.id}`, { ...base, hostCaKey: '' });
  assert.equal((await cleared.json()).host.hostCaKey, undefined);

  const jump = {
    host: 'jump.example.com', port: 22, username: 'jump', authMethod: 'password', password: 'jump-secret',
    hostCaKey: ca.publicKey,
  };
  const withJump = await route('PUT', `/api/hosts/${host.id}`, { ...base, host: '10.0.0.5', jump });
  const jumpHost = (await withJump.json()).host;
  assert.equal(jumpHost.jump.hostCaKey, ca.publicKey);
  const listed = (await (await route('GET', '/api/hosts')).json()).hosts.find((item: any) => item.id === host.id);
  assert.equal(listed.jump.hostCaKey, ca.publicKey);
  assert.equal((await (await route('POST', `/api/hosts/${host.id}/jump-credentials`)).json()).password, 'jump-secret');

  const cert = sshCertificateFixture('ed25519');
  await assert.rejects(route('PUT', `/api/hosts/${host.id}`, { ...base, hostCaKey: cert.certificate }), /主机 CA 公钥格式无效/);
  await assert.rejects(route('PUT', `/api/hosts/${host.id}`, {
    ...base, host: '10.0.0.5', jump: { ...jump, hostCaKey: cert.certificate },
  }), /跳板机主机 CA 公钥格式无效/);
});

test('系统信息写入遇到并发修改时返回冲突，不覆盖新主机资料', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = crypto.randomUUID();
  const base = {
    name: '并发主机', group: '个人', host: '8.8.8.8', port: 22, username: 'root',
    authMethod: 'password', password: 'race-secret', initialCommand: '', termType: 'xterm',
    encoding: 'utf-8', fingerprint: '', location: { country: 'Test' }, system: null,
  };
  f.sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(
    id, 'owner', await encryptHost(base, f.env.ENCRYPTION_KEY, 'owner', id), 100,
  );
  // 路由读取主机后、写回前模拟另一处保存：updated_at 已变化，旧载荷必须写不进去。
  const env = {
    ...f.env,
    DB: {
      prepare(sql: string) {
        const statement = f.env.DB.prepare(sql);
        let target = statement;
        const wrapped = {
          bind(...values: unknown[]) { target = statement.bind(...values); return wrapped; },
          async first() { return target.first(); },
          async all() { return target.all(); },
          async run() {
            if (sql.startsWith('UPDATE hosts SET encrypted_payload = ?') && sql.includes('AND updated_at = ?')) {
              f.sqlite.prepare('UPDATE hosts SET updated_at = ? WHERE id = ?').run(200, id);
            }
            return target.run();
          },
        };
        return wrapped;
      },
    },
  };
  const path = `/api/hosts/${id}/system`;
  await assert.rejects(
    hostsRoute(new Request(`https://example.com${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ family: 'linux', distribution: 'debian', name: 'Debian', version: '12', architecture: 'x64' }),
    }), env as any, 'owner', path),
    (error: any) => error.status === 409 && /主机已更改/.test(error.message),
  );
  const row = f.sqlite.prepare('SELECT encrypted_payload, updated_at FROM hosts WHERE id = ?').get(id) as any;
  assert.equal(row.updated_at, 200);
  assert.equal((await decryptHost(row.encrypted_payload, f.env.ENCRYPTION_KEY, 'owner', id)).system, null);
});

test('DO 解析密钥链时补齐证书并交给 SSH 会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const cert = sshCertificateFixture('ed25519');
  const key = (await (await f.request('POST', '', { name: '证书密钥', privateKey: cert.privateKeyPem, certificate: cert.certificate })).json()).key;
  const originalStart = SSHSession.prototype.start;
  const configs: any[] = [];
  SSHSession.prototype.start = async function() { configs.push(this.config); };
  context.after(() => { SSHSession.prototype.start = originalStart; });
  const object = new SSHSessionDO({ getWebSockets: () => [], storage: { get: async () => 'owner' } }, f.env);
  const previousConnect = (globalThis as any).__EDGESSH_TEST_CONNECT__;
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = () => ({ opened: Promise.resolve(), close: async () => undefined });
  context.after(() => { (globalThis as any).__EDGESSH_TEST_CONNECT__ = previousConnect; });
  const messages: any[] = [];
  const ws = { readyState: WebSocket.OPEN, deserializeAttachment: () => ({ role: 'main', phase: 'waiting' }), serializeAttachment: () => {}, send: (message: string) => messages.push(JSON.parse(message)), close: () => {} };
  await object.webSocketMessage(ws, JSON.stringify({ type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'publickey', keychainId: key.id }));
  assert.equal(messages.some((message) => message.type === 'error'), false, JSON.stringify(messages));
  assert.equal(configs.length, 1);
  assert.equal(configs[0].certificate, cert.certificate);
});
