import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { base64url } from 'jose';
import { verifyRegistration, verifyAuthentication } from '../src/accounts/webauthn.ts';
import {
  generateRecoveryCodes, normalizeRecoveryCode, isValidRecoveryCodeFormat, hashRecoveryCode,
} from '../src/accounts/recovery-codes.ts';
import {
  securityRoute, requireStepUp, enableOtp, disableOtp, issueStepUpToken, otpStatus,
  verifyLoginPasskey, verifyLoginRecoveryCode, verifyLoginTotp,
} from '../src/accounts/security.ts';
import {
  githubLogin, githubCallback, githubLoginMfaOptions, githubLoginMfaVerify,
} from '../src/accounts/github-auth.ts';
import { currentAccount } from '../src/accounts/auth.ts';
import { authRoute } from '../src/accounts/auth-routes.ts';
import { generateTotpSecret, totpCode } from '../src/accounts/totp.ts';
import { apiFailure } from '../src/accounts/http.ts';
import { GITHUB_SESSION_COOKIE } from '../src/accounts/sessions.ts';

const origin = 'https://ssh.example.com';
const rpId = 'ssh.example.com';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const migrations = [
  '0001_accounts.sql', '0002_workspace_state.sql', '0005_keychain.sql', '0006_security_audit.sql', '0007_access_admin.sql',
  '0010_host_metadata.sql', '0012_audit_retention.sql', '0014_revoked_sessions.sql', '0015_audit_source.sql',
  '0016_metadata_index.sql', '0017_step_up_uses.sql', '0018c_webauthn_credentials.sql', '0019_recovery_codes.sql', '0020_audit_chain_and_recordings.sql', '0031_audit_details.sql',
  '0033_workspace_state_oidc.sql',
];

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of migrations) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement: any = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = {
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin,
    ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'test-client-secret', GH_ADMIN_ID: '123',
    DB: { prepare },
  } as unknown as Env;
  return { sqlite, env, prepare };
}

function jsonRequest(url: string, method = 'POST', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieValue(response: Response, name: string): string {
  const raw = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : '';
}

function securityCall(env: Env, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return securityRoute(jsonRequest(`${origin}${path}`, method, body, headers), env, 'owner', new URL(path, origin).pathname, 'web')
    .catch((error: unknown) => apiFailure(error));
}

// ---- 测试用 CBOR 编码器与虚拟认证器 ----

function cborHead(major: number, length: number): Uint8Array {
  if (length < 24) return new Uint8Array([(major << 5) | length]);
  if (length < 256) return new Uint8Array([(major << 5) | 24, length]);
  if (length < 65536) return new Uint8Array([(major << 5) | 25, length >> 8, length & 255]);
  return new Uint8Array([(major << 5) | 26, (length >>> 24) & 255, (length >>> 16) & 255, (length >>> 8) & 255, length & 255]);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function cborEncode(value: unknown): Uint8Array {
  if (typeof value === 'number') {
    if (value >= 0) return cborHead(0, value);
    return cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = encoder.encode(value);
    return concatBytes(cborHead(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concatBytes(cborHead(2, value.length), value);
  if (Array.isArray(value)) {
    return concatBytes(cborHead(4, value.length), ...value.map((item) => cborEncode(item)));
  }
  if (value instanceof Map) {
    const parts: Uint8Array[] = [cborHead(5, value.size)];
    for (const [key, entry] of value) parts.push(cborEncode(key), cborEncode(entry));
    return concatBytes(...parts);
  }
  throw new Error('unsupported test cbor value');
}

async function sha256Bytes(value: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', value));
}

function uint16(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 255, value & 255]);
}

function uint32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

function rawSignatureToDer(raw: Uint8Array): Uint8Array {
  const encodeInteger = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    const trimmed = bytes.subarray(start);
    const needsZero = (trimmed[0] & 0x80) !== 0;
    return concatBytes(new Uint8Array([0x02, trimmed.length + (needsZero ? 1 : 0)]), needsZero ? new Uint8Array([0]) : new Uint8Array(), trimmed);
  };
  const r = encodeInteger(raw.subarray(0, 32));
  const s = encodeInteger(raw.subarray(32, 64));
  return concatBytes(new Uint8Array([0x30, r.length + s.length]), r, s);
}

interface Authenticator {
  alg: number;
  credentialId: string;
  credentialIdBytes: Uint8Array;
  coseKey: Uint8Array;
  sign: (data: Uint8Array) => Promise<Uint8Array>;
}

async function createEs256Authenticator(): Promise<Authenticator> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const x = base64url.decode(jwk.x!);
  const y = base64url.decode(jwk.y!);
  const coseKey = cborEncode(new Map<unknown, unknown>([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]));
  const credentialIdBytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    alg: -7,
    credentialId: base64url.encode(credentialIdBytes),
    credentialIdBytes,
    coseKey,
    sign: async (data) => rawSignatureToDer(new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data),
    )),
  };
}

async function createRs256Authenticator(): Promise<Authenticator> {
  const pair = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const n = base64url.decode(jwk.n!);
  const e = base64url.decode(jwk.e!);
  const coseKey = cborEncode(new Map<unknown, unknown>([[1, 3], [3, -257], [-1, n], [-2, e]]));
  const credentialIdBytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    alg: -257,
    credentialId: base64url.encode(credentialIdBytes),
    credentialIdBytes,
    coseKey,
    sign: async (data) => new Uint8Array(
      await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, pair.privateKey, data),
    ),
  };
}

async function makeAuthData(
  auth: Authenticator, flags: number, counter: number, includeAttested = false,
): Promise<Uint8Array> {
  const rpHash = await sha256Bytes(encoder.encode(rpId));
  const parts: Uint8Array[] = [rpHash, new Uint8Array([flags]), uint32(counter)];
  if (includeAttested) {
    parts.push(new Uint8Array(16), uint16(auth.credentialIdBytes.length), auth.credentialIdBytes, auth.coseKey);
  }
  return concatBytes(...parts);
}

async function registrationCredential(
  auth: Authenticator, challenge: string,
  options: { origin?: string; rpIdHashFor?: string; flags?: number; counter?: number; type?: string } = {},
) {
  const rpHash = await sha256Bytes(encoder.encode(options.rpIdHashFor ?? rpId));
  const flags = options.flags ?? 0x45;
  const authData = concatBytes(
    rpHash, new Uint8Array([flags]), uint32(options.counter ?? 0),
    new Uint8Array(16), uint16(auth.credentialIdBytes.length), auth.credentialIdBytes, auth.coseKey,
  );
  const attestationObject = cborEncode(new Map<unknown, unknown>([
    ['fmt', 'none'], ['authData', authData], ['attStmt', new Map()],
  ]));
  const clientData = encoder.encode(JSON.stringify({
    type: options.type ?? 'webauthn.create', challenge, origin: options.origin ?? origin, crossOrigin: false,
  }));
  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: base64url.encode(clientData),
      attestationObject: base64url.encode(attestationObject),
      transports: ['internal'],
    },
  };
}

async function assertionCredential(
  auth: Authenticator, challenge: string, counter: number,
  options: { origin?: string; rpIdHashFor?: string; flags?: number; type?: string; tamper?: boolean } = {},
) {
  const rpHash = await sha256Bytes(encoder.encode(options.rpIdHashFor ?? rpId));
  const flags = options.flags ?? 0x05;
  const authData = concatBytes(rpHash, new Uint8Array([flags]), uint32(counter));
  const clientDataBytes = encoder.encode(JSON.stringify({
    type: options.type ?? 'webauthn.get', challenge, origin: options.origin ?? origin, crossOrigin: false,
  }));
  const clientHash = await sha256Bytes(clientDataBytes);
  let signature = await auth.sign(concatBytes(authData, clientHash));
  if (options.tamper) signature = concatBytes(signature, new Uint8Array([0]));
  return {
    id: auth.credentialId,
    rawId: auth.credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: base64url.encode(clientDataBytes),
      authenticatorData: base64url.encode(authData),
      signature: base64url.encode(signature),
    },
  };
}

async function registerViaRoute(env: Env, auth: Authenticator, name = 'YubiKey') {
  const optionsResponse = await securityCall(env, 'POST', '/api/security/passkeys/options', {});
  assert.equal(optionsResponse.status, 200);
  const options = await optionsResponse.json() as any;
  const credential = await registrationCredential(auth, options.publicKey.challenge);
  const registered = await securityCall(env, 'POST', '/api/security/passkeys', {
    challengeId: options.challengeId, name, credential,
  });
  assert.equal(registered.status, 200);
  return (await registered.json() as any).passkey;
}

async function passkeyStepUpToken(env: Env, auth: Authenticator, counter: number): Promise<string> {
  const optionsResponse = await securityCall(env, 'POST', '/api/security/step-up/passkey/options', {});
  assert.equal(optionsResponse.status, 200);
  const options = await optionsResponse.json() as any;
  const credential = await assertionCredential(auth, options.publicKey.challenge, counter);
  const response = await securityCall(env, 'POST', '/api/security/step-up', {
    challengeId: options.challengeId, credential,
  });
  assert.equal(response.status, 200);
  return (await response.json() as any).token;
}

function exchangeGithub(id = 123): typeof fetch {
  return async (url) => {
    if (String(url).endsWith('/access_token')) return Response.json({ access_token: 'private-github-token' });
    assert.equal(String(url), 'https://api.github.com/user');
    return Response.json({ id, login: 'administrator' });
  };
}

async function githubLoginPending(env: Env) {
  const loginResponse = await githubLogin(new Request(`${origin}/auth/login`), env);
  const location = new URL(loginResponse.headers.get('Location')!);
  const flowCookie = cookieValue(loginResponse, '__Host-edgessh-oauth');
  const callback = await githubCallback(
    new Request(`${origin}/auth/callback?code=valid&state=${location.searchParams.get('state')}`, {
      headers: { Cookie: flowCookie },
    }),
    env,
    exchangeGithub(),
  );
  return callback;
}

test('Passkey 注册、列表、step-up 与 counter 防重放', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();

  const overview = await (await securityCall(f.env, 'GET', '/api/security/otp?full=1')).json() as any;
  assert.deepEqual(overview, {
    enabled: false, passkeys: [], recoveryCodes: { enabled: false, total: 0, remaining: 0 },
  });

  const optionsResponse = await securityCall(f.env, 'POST', '/api/security/passkeys/options', {});
  assert.equal(optionsResponse.status, 200);
  const options = await optionsResponse.json() as any;
  assert.equal(options.publicKey.rp.id, rpId);
  assert.equal(options.publicKey.user.name, 'owner');
  assert.deepEqual(options.publicKey.pubKeyCredParams.map((item: any) => item.alg), [-7, -257, -8]);
  const credential = await registrationCredential(auth, options.publicKey.challenge);
  const registered = await securityCall(f.env, 'POST', '/api/security/passkeys', {
    challengeId: options.challengeId, name: '  MacBook  ', credential,
  });
  assert.equal(registered.status, 200);
  const passkey = (await registered.json() as any).passkey;
  assert.equal(passkey.id, auth.credentialId);
  assert.equal(passkey.name, 'MacBook');

  const row = f.sqlite.prepare('SELECT public_key, alg, counter FROM webauthn_credentials WHERE id = ?')
    .get(auth.credentialId) as any;
  assert.equal(row.alg, -7);
  assert.equal(row.counter, 0);
  assert.equal(row.public_key, base64url.encode(auth.coseKey));
  assert.equal(JSON.stringify(row).includes(origin), false);

  // 已启用 MFA 后注册新 Passkey 需要 step-up；challenge 单次使用，重放注册请求失败。
  const replayDenied = await securityCall(f.env, 'POST', '/api/security/passkeys', {
    challengeId: options.challengeId, name: 'Replay', credential,
  });
  assert.equal(replayDenied.status, 403);
  const replayStepUpToken = await passkeyStepUpToken(f.env, auth, 1);
  const replayRegister = await securityCall(f.env, 'POST', '/api/security/passkeys', {
    challengeId: options.challengeId, name: 'Replay', credential,
  }, { 'X-Step-Up-Token': replayStepUpToken });
  assert.equal(replayRegister.status, 400);

  const listed = await (await securityCall(f.env, 'GET', '/api/security/passkeys')).json() as any;
  assert.equal(listed.passkeys.length, 1);
  assert.equal(listed.passkeys[0].name, 'MacBook');

  // 再次生成选项会排除已注册凭据。
  const nextOptions = await (await securityCall(f.env, 'POST', '/api/security/passkeys/options', {})).json() as any;
  assert.deepEqual(nextOptions.publicKey.excludeCredentials.map((item: any) => item.id), [auth.credentialId]);

  // 注册 Passkey 后敏感操作需要 step-up。
  const sensitive = () => new Request(`${origin}/api/hosts/x/credentials`, { method: 'POST' });
  await assert.rejects(requireStepUp(sensitive(), f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_required');

  const stepUpOptions = await (await securityCall(f.env, 'POST', '/api/security/step-up/passkey/options', {})).json() as any;
  assert.deepEqual(stepUpOptions.publicKey.allowCredentials.map((item: any) => item.id), [auth.credentialId]);
  const assertion = await assertionCredential(auth, stepUpOptions.publicKey.challenge, 2);
  const issued = await securityCall(f.env, 'POST', '/api/security/step-up', {
    challengeId: stepUpOptions.challengeId, credential: assertion,
  });
  assert.equal(issued.status, 200);
  const token = (await issued.json() as any).token;
  await requireStepUp(new Request(`${origin}/api/hosts/x/credentials`, {
    method: 'POST', headers: { 'X-Step-Up-Token': token },
  }), f.env, 'owner');
  assert.equal((f.sqlite.prepare('SELECT counter FROM webauthn_credentials WHERE id = ?').get(auth.credentialId) as any).counter, 2);

  // counter 未递增（重放）被拒绝。
  const replayOptions = await (await securityCall(f.env, 'POST', '/api/security/step-up/passkey/options', {})).json() as any;
  const replayAssertion = await assertionCredential(auth, replayOptions.publicKey.challenge, 2);
  const replayed = await securityCall(f.env, 'POST', '/api/security/step-up', {
    challengeId: replayOptions.challengeId, credential: replayAssertion,
  });
  assert.equal(replayed.status, 400);
  assert.match((await replayed.json() as any).error, /Passkey 验证失败/);

  // 计数器为 0 也被拒绝（已记录 2）。
  const zeroOptions = await (await securityCall(f.env, 'POST', '/api/security/step-up/passkey/options', {})).json() as any;
  const zeroAssertion = await assertionCredential(auth, zeroOptions.publicKey.challenge, 0);
  assert.equal((await securityCall(f.env, 'POST', '/api/security/step-up', {
    challengeId: zeroOptions.challengeId, credential: zeroAssertion,
  })).status, 400);

  // 递增后的 counter 通过并持久化。
  const nextToken = await passkeyStepUpToken(f.env, auth, 3);
  assert.ok(nextToken);
  assert.equal((f.sqlite.prepare('SELECT counter FROM webauthn_credentials WHERE id = ?').get(auth.credentialId) as any).counter, 3);
});

test('Passkey-only 账号注册与重设 TOTP 需要 step-up', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();
  await registerViaRoute(f.env, auth);

  // 未携带 step-up：被盗会话不能给已有 Passkey 的账号加装攻击者 TOTP。
  const firstSecret = generateTotpSecret();
  const denied = await securityCall(f.env, 'POST', '/api/security/otp/enable', {
    secret: firstSecret, code: await totpCode(firstSecret, Date.now()),
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as any).code, 'step_up_required');
  const afterDenied = await (await securityCall(f.env, 'GET', '/api/security/otp?full=1')).json() as any;
  assert.equal(afterDenied.enabled, false);
  assert.equal(afterDenied.passkeys.length, 1);

  // 使用 Passkey 完成 step-up 后允许注册，且保留 Passkey 因子。
  const stepUpToken = await passkeyStepUpToken(f.env, auth, 1);
  const enabled = await securityCall(f.env, 'POST', '/api/security/otp/enable', {
    secret: firstSecret, code: await totpCode(firstSecret, Date.now()),
  }, { 'X-Step-Up-Token': stepUpToken });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json() as any).enabled, true);
  const afterEnabled = await (await securityCall(f.env, 'GET', '/api/security/otp?full=1')).json() as any;
  assert.equal(afterEnabled.enabled, true);
  assert.equal(afterEnabled.passkeys.length, 1);

  // 已有 TOTP 时替换请求仍按既有语义返回 409，而不是 403。
  const replacementSecret = generateTotpSecret();
  const conflict = await securityCall(f.env, 'POST', '/api/security/otp/enable', {
    secret: replacementSecret, code: await totpCode(replacementSecret, Date.now()),
  });
  assert.equal(conflict.status, 409);

  // 关闭 TOTP（需当前 TOTP 验证码）后仍有 Passkey：重设 TOTP 仍需新的 step-up，旧令牌已随 epoch 失效。
  const disableAt = Date.now() + 30_000;
  await disableOtp(f.env, 'owner', await totpCode(firstSecret, disableAt), disableAt);
  const reset = async (token?: string) => securityCall(f.env, 'POST', '/api/security/otp/enable', {
    secret: replacementSecret, code: await totpCode(replacementSecret, Date.now()),
  }, token ? { 'X-Step-Up-Token': token } : {});
  assert.equal((await reset()).status, 403);
  assert.equal((await reset(stepUpToken)).status, 403);
  const freshStepUp = await passkeyStepUpToken(f.env, auth, 2);
  assert.equal((await reset(freshStepUp)).status, 200);
  const finalOverview = await (await securityCall(f.env, 'GET', '/api/security/otp?full=1')).json() as any;
  assert.equal(finalOverview.enabled, true);
  assert.equal(finalOverview.passkeys.length, 1);
});

test('WebAuthn 校验拒绝错误 challenge、origin、RP ID、用户验证标志与伪造签名', async () => {
  const auth = await createEs256Authenticator();
  const challenge = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const valid = await registrationCredential(auth, challenge);
  const verified = await verifyRegistration({ credential: valid, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId });
  assert.equal(verified.credentialId, auth.credentialId);
  assert.equal(verified.alg, -7);
  assert.deepEqual(verified.transports, ['internal']);

  await assert.rejects(verifyRegistration({ credential: valid, expectedChallenge: 'other', expectedOrigin: origin, expectedRpId: rpId }), /challenge/);
  await assert.rejects(verifyRegistration({ credential: valid, expectedChallenge: challenge, expectedOrigin: 'https://evil.example.com', expectedRpId: rpId }), /origin/);
  await assert.rejects(verifyRegistration({ credential: valid, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: 'evil.example.com' }), /RP ID/);
  const noUv = await registrationCredential(auth, challenge, { flags: 0x41 });
  await assert.rejects(verifyRegistration({ credential: noUv, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId }), /用户验证/);
  const wrongType = await registrationCredential(auth, challenge, { type: 'webauthn.get' });
  await assert.rejects(verifyRegistration({ credential: wrongType, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId }), /类型/);
  const badRp = await registrationCredential(auth, challenge, { rpIdHashFor: 'evil.example.com' });
  await assert.rejects(verifyRegistration({ credential: badRp, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId }), /RP ID/);

  const assertionChallenge = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const validAssertion = await assertionCredential(auth, assertionChallenge, 1);
  const ok = await verifyAuthentication({
    credential: validAssertion, expectedChallenge: assertionChallenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: auth.credentialId, publicKey: base64url.encode(auth.coseKey), alg: -7, counter: 0,
  });
  assert.equal(ok.counter, 1);
  await assert.rejects(verifyAuthentication({
    credential: validAssertion, expectedChallenge: assertionChallenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: auth.credentialId, publicKey: base64url.encode(auth.coseKey), alg: -7, counter: 1,
  }), /计数器/);
  const tampered = await assertionCredential(auth, assertionChallenge, 2, { tamper: true });
  await assert.rejects(verifyAuthentication({
    credential: tampered, expectedChallenge: assertionChallenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: auth.credentialId, publicKey: base64url.encode(auth.coseKey), alg: -7, counter: 1,
  }), /签名/);
  const noUvAssertion = await assertionCredential(auth, assertionChallenge, 2, { flags: 0x01 });
  await assert.rejects(verifyAuthentication({
    credential: noUvAssertion, expectedChallenge: assertionChallenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: auth.credentialId, publicKey: base64url.encode(auth.coseKey), alg: -7, counter: 1,
  }), /用户验证/);
  const otherChallenge = await assertionCredential(auth, 'other-challenge', 2);
  await assert.rejects(verifyAuthentication({
    credential: otherChallenge, expectedChallenge: assertionChallenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: auth.credentialId, publicKey: base64url.encode(auth.coseKey), alg: -7, counter: 1,
  }), /challenge/);
  await assert.rejects(verifyAuthentication({
    credential: validAssertion, expectedChallenge: assertionChallenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: auth.credentialId, publicKey: base64url.encode(auth.coseKey), alg: -257, counter: 0,
  }), /算法/);
});

test('RS256 凭据注册与断言验签可用', async () => {
  const auth = await createRs256Authenticator();
  const challenge = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const registration = await registrationCredential(auth, challenge);
  const verified = await verifyRegistration({
    credential: registration, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  });
  assert.equal(verified.alg, -257);
  const assertion = await assertionCredential(auth, challenge, 0);
  const result = await verifyAuthentication({
    credential: assertion, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
    credentialId: verified.credentialId, publicKey: verified.publicKey, alg: verified.alg, counter: 0,
  });
  assert.equal(result.counter, 0);
});

test('Passkey 作为登录二次因子：GitHub 登录后必须完成验证，支持 Passkey 与 TOTP，无 Passkey 回退正常', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();

  // 无 Passkey：回调直接签发会话，保持既有登录行为。
  const normal = await githubLoginPending(f.env);
  assert.equal(normal.status, 302);
  assert.equal(normal.headers.get('Location'), '/');
  assert.ok(cookieValue(normal, GITHUB_SESSION_COOKIE).length > 0);

  await registerViaRoute(f.env, auth);
  const pending = await githubLoginPending(f.env);
  assert.equal(pending.status, 302);
  assert.equal(pending.headers.get('Location'), '/?login=mfa');
  assert.equal(cookieValue(pending, GITHUB_SESSION_COOKIE), '');
  const loginCookie = cookieValue(pending, '__Host-edgessh-login');
  assert.ok(loginCookie.length > 0);

  const optionsResponse = await authRoute(jsonRequest(`${origin}/api/auth/login/options`, 'POST', {}, {
    Cookie: loginCookie,
  }), f.env);
  assert.equal(optionsResponse!.status, 200);
  const options = await optionsResponse!.json() as any;
  assert.deepEqual(options.methods, { passkey: true, totp: false, recovery: false });
  assert.deepEqual(options.publicKey.allowCredentials.map((item: any) => item.id), [auth.credentialId]);
  const assertion = await assertionCredential(auth, options.publicKey.challenge, 1);
  const verified = await authRoute(jsonRequest(`${origin}/api/auth/login/verify`, 'POST', {
    challengeId: options.challengeId, credential: assertion,
  }, { Cookie: loginCookie }), f.env);
  assert.equal(verified!.status, 200);
  assert.deepEqual(await verified!.json(), { ok: true, redirect: '/' });
  const sessionCookie = cookieValue(verified!, GITHUB_SESSION_COOKIE);
  assert.ok(sessionCookie.length > 0);
  assert.match(verified!.headers.getSetCookie().find((value) => value.startsWith('__Host-edgessh-login='))!, /Max-Age=0/);
  const account = await currentAccount(new Request(`${origin}/api/auth/me`, { headers: { Cookie: sessionCookie } }), f.env);
  assert.equal(account.username, 'administrator');

  // 启用 TOTP 后，登录二次验证也可使用 TOTP 验证码。
  const secret = generateTotpSecret();
  const base = Date.now() - 120_000;
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');
  const pendingTotp = await githubLoginPending(f.env);
  const totpLoginCookie = cookieValue(pendingTotp, '__Host-edgessh-login');
  const totpOptions = await (await authRoute(jsonRequest(`${origin}/api/auth/login/options`, 'POST', {}, {
    Cookie: totpLoginCookie,
  }), f.env))!.json() as any;
  assert.equal(totpOptions.methods.totp, true);
  const now = Date.now();
  const totpVerified = await authRoute(jsonRequest(`${origin}/api/auth/login/verify`, 'POST', {
    code: await totpCode(secret, now),
  }, { Cookie: totpLoginCookie }), f.env);
  assert.equal(totpVerified!.status, 200);
  assert.ok(cookieValue(totpVerified!, GITHUB_SESSION_COOKIE).length > 0);
});

test('恢复码：生成需 step-up、明文只显示一次、单次使用、耗尽后需重新验证', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();
  await registerViaRoute(f.env, auth);

  // 未携带 step-up 令牌不能生成恢复码。
  const denied = await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {});
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as any).code, 'step_up_required');

  let stepUpToken = await passkeyStepUpToken(f.env, auth, 1);
  const generated = await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {}, {
    'X-Step-Up-Token': stepUpToken,
  });
  assert.equal(generated.status, 200);
  const { codes, remaining } = await generated.json() as any;
  assert.equal(codes.length, 10);
  assert.equal(remaining, 10);
  for (const code of codes) assert.match(code, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  const rows = f.sqlite.prepare('SELECT code_hash FROM recovery_codes WHERE account_id = ?').all('owner') as any[];
  assert.equal(rows.length, 10);
  const dump = JSON.stringify(rows);
  for (const code of codes) {
    assert.equal(dump.includes(code), false);
    assert.equal(dump.includes(normalizeRecoveryCode(code)), false);
    assert.equal(rows.some((row) => row.code_hash === code), false);
  }

  const status = await (await securityCall(f.env, 'GET', '/api/security/recovery-codes')).json() as any;
  assert.deepEqual(status, { enabled: true, total: 10, remaining: 10 });

  // 恢复码可用于 step-up，单次使用后作废。
  const stepUpWithRecovery = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: codes[0] });
  assert.equal(stepUpWithRecovery.status, 200);
  assert.ok((await stepUpWithRecovery.json() as any).token);
  const reuse = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: codes[0] });
  assert.equal(reuse.status, 400);
  assert.match((await reuse.json() as any).error, /恢复码无效/);
  assert.equal((await (await securityCall(f.env, 'GET', '/api/security/recovery-codes')).json() as any).remaining, 9);

  // 模拟 Passkey 丢失：登录二次验证使用恢复码完成。
  const pending = await githubLoginPending(f.env);
  const loginCookie = cookieValue(pending, '__Host-edgessh-login');
  const loginVerified = await authRoute(jsonRequest(`${origin}/api/auth/login/verify`, 'POST', {
    recoveryCode: codes[1],
  }, { Cookie: loginCookie }), f.env);
  assert.equal(loginVerified!.status, 200);
  assert.ok(cookieValue(loginVerified!, GITHUB_SESSION_COOKIE).length > 0);
  assert.equal((await (await securityCall(f.env, 'GET', '/api/security/recovery-codes')).json() as any).remaining, 8);

  // 耗尽剩余恢复码。
  for (const code of codes.slice(2)) {
    const response = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: code });
    assert.equal(response.status, 200);
  }
  assert.equal((await (await securityCall(f.env, 'GET', '/api/security/recovery-codes')).json() as any).remaining, 0);
  const exhausted = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: codes[9] });
  assert.equal(exhausted.status, 400);

  // 耗尽后重新生成仍需 step-up（不能用恢复码绕过）。
  const regenerateDenied = await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {});
  assert.equal(regenerateDenied.status, 403);
  stepUpToken = await passkeyStepUpToken(f.env, auth, 2);
  const regenerated = await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {}, {
    'X-Step-Up-Token': stepUpToken,
  });
  assert.equal(regenerated.status, 200);
  const nextCodes = (await regenerated.json() as any).codes as string[];
  assert.equal(nextCodes.length, 10);
  // 旧恢复码全部失效。
  assert.equal((await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: codes[2] })).status, 400);
  assert.equal((await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: nextCodes[0] })).status, 200);
});

test('恢复码与 Passkey 连续失败 5 次触发锁定', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();
  await registerViaRoute(f.env, auth);
  const token = await passkeyStepUpToken(f.env, auth, 1);
  const generated = await (await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {}, {
    'X-Step-Up-Token': token,
  })).json() as any;

  const wrong = 'AAAA-BBBB-CCCC-DDDD';
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: wrong });
    assert.equal(response.status, 400);
  }
  const locked = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: wrong });
  assert.equal(locked.status, 429);
  // 锁定期间即使提交正确恢复码也拒绝。
  const duringLock = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: generated.codes[0] });
  assert.equal(duringLock.status, 429);
  // 锁定期间 Passkey 验证选项也被拒绝。
  const options = await securityCall(f.env, 'POST', '/api/security/step-up/passkey/options', {});
  assert.equal(options.status, 429);
});

test('Passkey 失败尝试同样计入锁定', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();
  await registerViaRoute(f.env, auth);
  for (let attempt = 0; attempt < 4; attempt++) {
    const options = await (await securityCall(f.env, 'POST', '/api/security/step-up/passkey/options', {})).json() as any;
    const bad = await assertionCredential(auth, options.publicKey.challenge, 1, { tamper: true });
    const response = await securityCall(f.env, 'POST', '/api/security/step-up', {
      challengeId: options.challengeId, credential: bad,
    });
    assert.equal(response.status, 400);
  }
  const options = await (await securityCall(f.env, 'POST', '/api/security/step-up/passkey/options', {})).json() as any;
  const bad = await assertionCredential(auth, options.publicKey.challenge, 1, { tamper: true });
  const locked = await securityCall(f.env, 'POST', '/api/security/step-up', {
    challengeId: options.challengeId, credential: bad,
  });
  assert.equal(locked.status, 429);
});

test('移除 Passkey 需要 step-up，最后一个主因子移除后回退到普通登录并清理恢复码', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();
  await registerViaRoute(f.env, auth);
  const stepUpToken = await passkeyStepUpToken(f.env, auth, 1);
  assert.equal((await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {}, {
    'X-Step-Up-Token': stepUpToken,
  })).status, 200);

  const denied = await securityCall(f.env, 'DELETE', `/api/security/passkeys/${encodeURIComponent(auth.credentialId)}`);
  assert.equal(denied.status, 403);

  const secondToken = await passkeyStepUpToken(f.env, auth, 2);
  const removed = await securityCall(f.env, 'DELETE', `/api/security/passkeys/${encodeURIComponent(auth.credentialId)}`, undefined, {
    'X-Step-Up-Token': secondToken,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true, remaining: 0 });
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM webauthn_credentials').get() as any).count, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_security').get() as any).count, 0);
  assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS count FROM recovery_codes').get() as any).count, 0);

  // 无主因子后不再要求 step-up，登录也不再进入二次验证。
  await requireStepUp(new Request(`${origin}/api/hosts/x/credentials`, { method: 'POST' }), f.env, 'owner');
  const normal = await githubLoginPending(f.env);
  assert.equal(normal.headers.get('Location'), '/');
  assert.ok(cookieValue(normal, GITHUB_SESSION_COOKIE).length > 0);
});

test('TOTP 与 Passkey 并存：关闭 TOTP 保留 Passkey step-up，恢复码仍可用于登录与 step-up', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const auth = await createEs256Authenticator();
  await registerViaRoute(f.env, auth);
  const now = Date.now();
  const base = now - 120_000;
  const secret = generateTotpSecret();
  await enableOtp(f.env, 'owner', secret, await totpCode(secret, base), base, 'web');

  const totpStepUpAt = now;
  const totpToken = await issueStepUpToken(f.env, 'owner', await totpCode(secret, totpStepUpAt), totpStepUpAt);
  const generated = await securityCall(f.env, 'POST', '/api/security/recovery-codes/generate', {}, {
    'X-Step-Up-Token': totpToken.token,
  });
  assert.equal(generated.status, 200);
  const codes = (await generated.json() as any).codes as string[];

  // TOTP 验证码也可用于 step-up（每个时间步仅一次）。
  const totpAgain = await securityCall(f.env, 'POST', '/api/security/step-up', {
    code: await totpCode(secret, now + 30_000),
  });
  assert.equal(totpAgain.status, 200);

  // 关闭 TOTP 后，Passkey 仍然要求 step-up，恢复码保留。
  const disableAt = now + 60_000;
  await disableOtp(f.env, 'owner', await totpCode(secret, disableAt), disableAt, 'web');
  assert.deepEqual(await otpStatus(f.env, 'owner'), { enabled: false });
  await assert.rejects(requireStepUp(new Request(`${origin}/api/hosts/x/credentials`, { method: 'POST' }), f.env, 'owner'),
    (error: any) => error.status === 403 && error.code === 'step_up_required');
  const status = await (await securityCall(f.env, 'GET', '/api/security/recovery-codes')).json() as any;
  assert.equal(status.remaining, 10);
  // 旧 TOTP step-up 令牌在关闭后失效。
  await assert.rejects(requireStepUp(new Request(`${origin}/api/hosts/x/credentials`, {
    method: 'POST', headers: { 'X-Step-Up-Token': totpAgain.status === 200 ? (await totpAgain.json() as any).token : '' },
  }), f.env, 'owner'), (error: any) => error.status === 403);
  // 恢复码仍可用于 step-up 与登录。
  const viaRecovery = await securityCall(f.env, 'POST', '/api/security/step-up', { recoveryCode: codes[0] });
  assert.equal(viaRecovery.status, 200);
  const pending = await githubLoginPending(f.env);
  const loginCookie = cookieValue(pending, '__Host-edgessh-login');
  const login = await authRoute(jsonRequest(`${origin}/api/auth/login/verify`, 'POST', {
    recoveryCode: codes[1],
  }, { Cookie: loginCookie }), f.env);
  assert.equal(login!.status, 200);
});

test('恢复码生成器：格式、规范化与非法输入', () => {
  const codes = generateRecoveryCodes(5);
  assert.equal(codes.length, 5);
  assert.equal(new Set(codes).size, 5);
  for (const code of codes) {
    assert.match(code, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    assert.equal(isValidRecoveryCodeFormat(code), true);
    assert.equal(isValidRecoveryCodeFormat(code.toLowerCase().replaceAll('-', ' ')), true);
    assert.equal(isValidRecoveryCodeFormat('not-a-code'), false);
    assert.equal(normalizeRecoveryCode(` ${code.toLowerCase()} `), code.replaceAll('-', ''));
  }
  assert.throws(() => generateRecoveryCodes(0), /数量/);
  assert.throws(() => generateRecoveryCodes(51), /数量/);
});

test('恢复码哈希按域分离且稳定，登录验证函数拒绝无效格式', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const hashA = await hashRecoveryCode('ABCD-EFGH-IJKL-MNOP');
  const hashB = await hashRecoveryCode('abcdefghijklmnop');
  assert.equal(hashA, hashB);
  assert.notEqual(hashA, 'ABCD-EFGH-IJKL-MNOP');
  // 未启用任何 MFA 时拒绝恢复码验证。
  await assert.rejects(verifyLoginRecoveryCode(f.env, 'owner', 'ABCD-EFGH-IJKL-MNOP'), /尚未启用/);
  await assert.rejects(verifyLoginPasskey(f.env, 'owner', 'challenge-id', {}, origin, rpId), /过期/);
  await assert.rejects(verifyLoginTotp(f.env, 'owner', '123456'), /尚未启用/);
});
