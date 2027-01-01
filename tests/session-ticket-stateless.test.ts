import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: `export {
        SESSION_TICKET_AUDIENCE, SESSION_TICKET_ISSUER, SESSION_TICKET_SIGNING_INFO, SESSION_TICKET_TTL_MS,
        SESSION_TICKET_VERSION, sessionTicketClientIpHash, signSessionTicket, verifySessionTicket,
      } from './src/backend/session-ticket-signing.ts';
      export { issueSessionTicket } from './src/backend/session-ticket.ts';
      export { deriveEncryptionKeyId, deriveSigningKey } from './src/accounts/crypto.ts';
      export { createCliToken, revokeCliToken } from './src/accounts/cli-tokens.ts';
      export { SSHSessionDO } from './src/backend/durable-object.ts';
      export { default as worker } from './src/worker.ts';
      export { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'no-real-sockets',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect() { throw Error("Real sockets forbidden"); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  SESSION_TICKET_AUDIENCE, SESSION_TICKET_ISSUER, SESSION_TICKET_SIGNING_INFO, SESSION_TICKET_TTL_MS,
  SESSION_TICKET_VERSION, sessionTicketClientIpHash, signSessionTicket, verifySessionTicket, issueSessionTicket,
  deriveEncryptionKeyId, deriveSigningKey, createCliToken, revokeCliToken, SSHSessionDO, worker,
  decodeJwt, decodeProtectedHeader, SignJWT,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;

const origin = 'https://ssh.example.com';
const hostA = '11111111-1111-4111-8111-111111111111';
const sessionId = '00000000-0000-4000-8000-000000000001';
const otherSessionId = '00000000-0000-4000-8000-000000000002';
const encryptionKey = Buffer.alloc(32, 21).toString('base64');
const signingKeyA = Buffer.alloc(32, 61).toString('base64');
const signingKeyB = Buffer.alloc(32, 62).toString('base64');
const T0 = 1_800_000_000_000;
const IP_A = '203.0.113.7';
const IP_B = '198.51.100.9';
const binding = {
  host: '10.0.0.5', port: 2200, username: 'ops',
  jump: [{ host: '1.1.1.1', port: 2222, username: 'jumpuser' }],
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
  for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`${migrationsDir}/${name}`, 'utf8'));
  }
  sqlite.prepare(`UPDATE workspace_state SET account_id = 'owner', auth_provider = 'github',
    auth_revision = 1, access_not_before = 0, access_admin_email = 'admin@example.com', github_admin_id = '123'
    WHERE id = 1`).run();
  const statements: string[] = [];
  const prepare = (sql: string) => {
    statements.push(sql);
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
    AUTH_PROVIDER: 'github', APP_ORIGIN: origin, ENCRYPTION_KEY: encryptionKey,
    GH_CLIENT_ID: 'test-client', GH_CLIENT_SECRET: 'github-secret', GH_ADMIN_ID: '123',
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com', ACCESS_AUD: 'access-audience',
    DB: { prepare, batch: async (list: any[]) => Promise.all(list.map((item) => item.run())) },
  } as unknown as Env;
  return { sqlite, env, statements, prepare };
}

function fakeDoState(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const alarms: Array<number | null> = [];
  const storage: any = {
    get: async (key: string) => store.get(key),
    put: async (key: string, value: unknown) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    deleteAll: async () => { store.clear(); },
    setAlarm: async (at: number | null) => { alarms.push(at); },
    deleteAlarm: async () => { alarms.push(null); },
    transaction: async (fn: (tx: any) => Promise<any>) => fn(storage),
  };
  return {
    id: { toString: () => sessionId },
    store,
    alarms,
    storage,
    getWebSockets: () => [],
    acceptWebSocket: () => undefined,
  };
}

function fakeWs(attachment: Record<string, unknown>) {
  const closed: Array<{ code?: number; reason?: string }> = [];
  const messages: unknown[] = [];
  const ws: any = {
    readyState: 1,
    attachment,
    closed,
    messages,
    deserializeAttachment: () => ws.attachment,
    serializeAttachment: (value: unknown) => { ws.attachment = value as Record<string, unknown>; },
    send: (value: unknown) => { messages.push(value); },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }); },
  };
  return ws;
}

async function signedTicket(env: Env, overrides: Record<string, unknown> = {}, now = T0) {
  return await signSessionTicket(env, {
    sessionId, accountId: 'owner', clientIp: IP_A,
    hostId: hostA, mode: 'exec', binding, serverResolved: true,
    sessionJti: crypto.randomUUID(), cliTokenId: crypto.randomUUID(), authRevision: 1,
    ...overrides,
  }, now);
}

async function forgeClaims(
  key: CryptoKey, claims: Record<string, unknown>,
  options: { kid?: string | undefined; issuer?: string; audience?: string; iat?: number; exp?: number } = {},
) {
  const header: Record<string, unknown> = { alg: 'HS256' };
  if ('kid' in options) { if (options.kid !== undefined) header.kid = options.kid; }
  else header.kid = await deriveEncryptionKeyId(encryptionKey);
  const iat = options.iat ?? Math.floor(T0 / 1000);
  return await new SignJWT(claims)
    .setProtectedHeader(header as any)
    .setIssuer(options.issuer ?? SESSION_TICKET_ISSUER)
    .setAudience(options.audience ?? SESSION_TICKET_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(options.exp ?? iat + 60)
    .sign(key);
}

test('签名票据往返：携带 DO 会话 id、账户、IP 哈希与全部绑定字段，明文 IP/令牌不进入载荷', async () => {
  const env = { ENCRYPTION_KEY: encryptionKey } as unknown as Env;
  const jti = crypto.randomUUID();
  const tokenId = crypto.randomUUID();
  const signed = await signedTicket(env, {
    hostId: hostA.toUpperCase(), sessionJti: jti, cliTokenId: tokenId.toUpperCase(), authRevision: 3,
  });
  assert.equal(signed.expiresAt, (Math.floor(T0 / 1000) + 60) * 1000);
  const header = decodeProtectedHeader(signed.ticket);
  assert.equal(header.alg, 'HS256');
  assert.equal(header.kid, await deriveEncryptionKeyId(encryptionKey));
  const payload = decodeJwt(signed.ticket);
  assert.equal(payload.ver, SESSION_TICKET_VERSION);
  assert.equal(payload.tid, signed.ticketId);
  assert.equal(payload.did, sessionId);
  assert.equal(payload.accountId, 'owner');
  assert.equal(payload.iph, await sessionTicketClientIpHash(IP_A));
  assert.equal(payload.iph.includes(IP_A), false);
  assert.equal(payload.hostId, hostA);
  assert.equal(payload.mode, 'exec');
  assert.deepEqual(payload.binding, binding);
  assert.equal(payload.jti, jti);
  assert.equal(payload.cliTokenId, tokenId);
  assert.equal(payload.serverResolved, true);
  assert.equal(payload.rev, 3);
  assert.equal(payload.iss, SESSION_TICKET_ISSUER);
  assert.equal(payload.aud, SESSION_TICKET_AUDIENCE);
  assert.equal(payload.exp - payload.iat, Math.round(SESSION_TICKET_TTL_MS / 1000));
  assert.equal(JSON.stringify(payload).includes(tokenId.toUpperCase()), false);

  const verified = await verifySessionTicket(env, signed.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 });
  assert.ok(verified);
  assert.equal(verified.version, 1);
  assert.equal(verified.ticketId, signed.ticketId);
  assert.equal(verified.sessionId, sessionId);
  assert.equal(verified.accountId, 'owner');
  assert.equal(verified.clientIpHash, payload.iph);
  assert.equal(verified.hostId, hostA);
  assert.equal(verified.mode, 'exec');
  assert.deepEqual(verified.binding, binding);
  assert.equal(verified.jti, jti);
  assert.equal(verified.cliTokenId, tokenId);
  assert.equal(verified.serverResolved, true);
  assert.equal(verified.authRevision, 3);
  assert.equal(verified.expiresAt, signed.expiresAt);
  assert.equal(verified.kid, header.kid);
});

test('票据校验拒绝过期、篡改、伪造、错误密钥/用途域、未知 kid、错误 IP 与非法声明', async () => {
  const env = { ENCRYPTION_KEY: encryptionKey } as unknown as Env;
  const signed = await signedTicket(env, { sessionJti: crypto.randomUUID(), cliTokenId: crypto.randomUUID() });
  const verify = (ticket: string, options: Record<string, unknown> = {}) => verifySessionTicket(env, ticket, {
    sessionId, clientIp: IP_A, now: T0 + 1000, ...options,
  });

  assert.ok(await verify(signed.ticket));
  // 过期拒绝。
  assert.equal(await verify(signed.ticket, { now: signed.expiresAt + 1 }), null);
  // 篡改载荷/签名、格式错误与超长票据拒绝。
  const [headerPart, payloadPart, signaturePart] = signed.ticket.split('.');
  const tamperedPayload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  tamperedPayload.accountId = 'other';
  const tampered = `${headerPart}.${Buffer.from(JSON.stringify(tamperedPayload)).toString('base64url')}.${signaturePart}`;
  assert.equal(await verify(tampered), null);
  const tamperedSignatureBytes = Buffer.from(signaturePart, 'base64url');
  tamperedSignatureBytes[tamperedSignatureBytes.length - 1] ^= 0x01;
  const tamperedSignature = tamperedSignatureBytes.toString('base64url');
  assert.notEqual(tamperedSignature, signaturePart);
  assert.equal(await verify(`${headerPart}.${payloadPart}.${tamperedSignature}`), null);
  assert.equal(await verify('not-a-ticket'), null);
  assert.equal(await verify(`${'a'.repeat(9000)}`), null);
  assert.equal(await verify(''), null);
  // 篡改载荷但保留 base64url 非规范字符也会被 jose 拒绝/解析失败。
  assert.equal(await verify(`${headerPart}.@@@.${signaturePart}`), null);

  // 不同密钥（同 kid）与未知 kid 拒绝。
  const otherKeyEnv = { ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `k1:${signingKeyB}` } as unknown as Env;
  const k1Ticket = await (async () => {
    const keyEnv = { ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `k1:${signingKeyA}` } as unknown as Env;
    return (await signedTicket(keyEnv, { sessionJti: undefined, cliTokenId: undefined }));
  })();
  assert.equal(await verifySessionTicket(otherKeyEnv, k1Ticket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }), null);
  const unknownKidEnv = { ENCRYPTION_KEY: encryptionKey } as unknown as Env;
  // 未知 kid：用正确密钥按未知 kid 签发也必须拒绝。
  const ticketKey = await deriveSigningKey(encryptionKey, SESSION_TICKET_SIGNING_INFO);
  const baseClaims = decodeJwt(signed.ticket);
  const unknownKid = await forgeClaims(ticketKey, baseClaims, { kid: 'removed' });
  assert.equal(await verify(unknownKid), null);
  // 缺失 kid 不回落旧派生路径。
  const noKid = await forgeClaims(ticketKey, baseClaims, { kid: undefined, issuer: SESSION_TICKET_ISSUER });
  assert.equal(await verify(noKid), null);
  // 用 Cookie 用途域派生密钥签发的令牌不能当作会话票据（用途隔离）。
  const cookieKey = await deriveSigningKey(encryptionKey, 'github-oauth-cookie');
  const wrongPurpose = await forgeClaims(cookieKey, baseClaims);
  assert.equal(await verifySessionTicket(unknownKidEnv, wrongPurpose, { sessionId, clientIp: IP_A, now: T0 + 1000 }), null);
  // 错误 issuer/audience 拒绝。
  assert.equal(await verify(await forgeClaims(ticketKey, baseClaims, { issuer: 'other' })), null);
  assert.equal(await verify(await forgeClaims(ticketKey, baseClaims, { audience: 'other' })), null);
  // 错误 IP、错误 DO 会话 id 拒绝。
  assert.equal(await verify(signed.ticket, { clientIp: IP_B }), null);
  assert.equal(await verify(signed.ticket, { sessionId: otherSessionId }), null);

  // 合法签名但声明非法：版本、tid、绑定、serverResolved、jti、cliTokenId、rev 与 TTL 上限。
  const validClaims = { ...baseClaims };
  const invalidClaims: Array<Record<string, unknown>> = [
    { ...validClaims, ver: 2 },
    { ...validClaims, tid: 'not-a-uuid' },
    { ...validClaims, did: '' },
    { ...validClaims, accountId: '' },
    { ...validClaims, iph: 'short' },
    { ...validClaims, hostId: 'not-a-host' },
    { ...validClaims, mode: 'bogus' },
    { ...validClaims, binding: { host: '10.0.0.5', port: 2200, username: 'ops', jump: 'bad' } },
    { ...validClaims, serverResolved: true, hostId: undefined, mode: undefined, binding: undefined },
    { ...validClaims, jti: 'bad-jti' },
    { ...validClaims, cliTokenId: 'not-a-token-id' },
    { ...validClaims, rev: -1 },
    { ...validClaims, rev: 1.5 },
  ];
  for (const claims of invalidClaims) {
    const token = await forgeClaims(ticketKey, claims);
    assert.equal(await verify(token), null, JSON.stringify(claims));
  }
  // 模式与绑定必须成对出现。
  const modeOnly = await forgeClaims(ticketKey, { ...validClaims, binding: undefined });
  assert.equal(await verify(modeOnly), null);
  // 超过短 TTL 上限的签名票据拒绝。
  const longLived = await forgeClaims(ticketKey, validClaims, { exp: Math.floor(T0 / 1000) + 120 });
  assert.equal(await verify(longLived), null);
});

test('SESSION_SIGNING_KEYS 轮换：旧 kid 留在验签集合可验，移除后拒绝；与数据加密密钥分离', async () => {
  const oldEnv = { ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `k1:${signingKeyA}` } as unknown as Env;
  const rotatingEnv = { ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `k2:${signingKeyB},k1:${signingKeyA}` } as unknown as Env;
  const newOnlyEnv = { ENCRYPTION_KEY: encryptionKey, SESSION_SIGNING_KEYS: `k2:${signingKeyB}` } as unknown as Env;
  const otherDataKey = Buffer.alloc(32, 99).toString('base64');
  const rotatedDataEnv = { ENCRYPTION_KEY: otherDataKey, SESSION_SIGNING_KEYS: `k1:${signingKeyA}` } as unknown as Env;

  const oldTicket = await signedTicket(oldEnv);
  assert.equal(decodeProtectedHeader(oldTicket.ticket).kid, 'k1');
  assert.ok(await verifySessionTicket(rotatingEnv, oldTicket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }));
  // 更换资料加密密钥不影响独立签名密钥签发的票据。
  assert.ok(await verifySessionTicket(rotatedDataEnv, oldTicket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }));
  const newTicket = await signedTicket(rotatingEnv);
  assert.equal(decodeProtectedHeader(newTicket.ticket).kid, 'k2');
  assert.ok(await verifySessionTicket(rotatingEnv, newTicket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }));
  // 移除旧 kid 后旧票据立即失效；新票据在旧配置（未知 kid）下也拒绝。
  assert.equal(await verifySessionTicket(newOnlyEnv, oldTicket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }), null);
  assert.ok(await verifySessionTicket(newOnlyEnv, newTicket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }));
  assert.equal(await verifySessionTicket(oldEnv, newTicket.ticket, { sessionId, clientIp: IP_A, now: T0 + 1000 }), null);
  // 票据过期后即使 kid 仍在也拒绝（短 TTL 语义）。
  assert.equal(await verifySessionTicket(rotatingEnv, oldTicket.ticket, { sessionId, clientIp: IP_A, now: oldTicket.expiresAt + 1 }), null);
});

test('createSessionTicket 不再调用 DO /ticket，保留首次 get 的 locationHint 语义', async () => {
  const getCalls: Array<{ id: string; options: unknown }> = [];
  const fetches: string[] = [];
  const env = {
    ENCRYPTION_KEY: encryptionKey, AUDIT_SESSION_CREATE: 'off',
    SSH_SESSIONS: {
      newUniqueId() { return { toString: () => sessionId }; },
      get(id: { toString(): string }, options?: unknown) {
        getCalls.push({ id: id.toString(), options });
        return { async fetch(request: Request) { fetches.push(new URL(request.url).pathname); throw new Error('Unexpected DO fetch'); } };
      },
    },
  } as unknown as Env;
  const response = await issueSessionTicket(new Request(`${origin}/api/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': IP_A }, body: '{}',
  }), env, 'owner');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.sessionId, sessionId);
  assert.equal(typeof body.ticket, 'string');
  assert.equal(typeof body.expiresAt, 'number');
  assert.deepEqual(getCalls, [{ id: sessionId, options: undefined }]);
  assert.deepEqual(fetches, []);
  const verified = await verifySessionTicket(env, body.ticket, { sessionId, clientIp: IP_A });
  assert.ok(verified);
  assert.equal(verified.accountId, 'owner');
  assert.equal(verified.serverResolved, undefined);
  assert.equal(JSON.stringify(verified).includes(IP_A), false);
});

test('DO 本地消费签名票据：声明传递、tid 一次性标记、IP/过期/账户/会话绑定与错误票据烧槽位', async () => {
  const env = { ENCRYPTION_KEY: encryptionKey } as unknown as Env;
  const signed = await signedTicket(env, {}, Date.now());
  const state = fakeDoState();
  const object = new SSHSessionDO(state, env);
  const authorization = await (object as any).consumeTicket(signed.ticket, IP_A, 'owner');
  assert.ok(authorization);
  assert.equal(authorization.accountId, 'owner');
  assert.equal(authorization.allowedMode, 'exec');
  assert.equal(authorization.hostId, hostA);
  assert.deepEqual(authorization.binding, binding);
  assert.equal(authorization.serverResolved, true);
  assert.equal(authorization.jti, decodeJwt(signed.ticket).jti);
  assert.equal(authorization.cliTokenId, decodeJwt(signed.ticket).cliTokenId);
  assert.equal(authorization.authRevision, 1);
  assert.equal(state.store.get('account-id'), 'owner');
  const used = state.store.get('session-ticket-used') as Record<string, number>;
  assert.equal(used[signed.ticketId], signed.expiresAt);
  assert.equal(state.store.get('alarm-kind'), 'revoke-check');
  assert.ok((state.alarms[0] as number) > Date.now());
  // 同一票据第二次消费拒绝（tid 已用标记）。
  assert.equal(await (object as any).consumeTicket(signed.ticket, IP_A, 'owner'), null);
  assert.equal(Object.keys(state.store.get('session-ticket-used') as Record<string, number>).length, 1);

  // IP 不一致拒绝，并使该 DO 的票据槽位一次性失效（随后正确 IP 的有效票据也被拒）。
  const ipState = fakeDoState();
  const ipObject = new SSHSessionDO(ipState, env);
  const ipTicket = await signedTicket(env, {}, Date.now());
  assert.equal(await (ipObject as any).consumeTicket(ipTicket.ticket, IP_B, 'owner'), null);
  assert.equal(ipState.store.get('session-ticket-burned'), true);
  assert.equal(ipState.store.get('alarm-kind'), 'ticket-expiry');
  assert.equal(await (ipObject as any).consumeTicket(ipTicket.ticket, IP_A, 'owner'), null);

  // 过期票据拒绝。
  const expiredState = fakeDoState();
  const expiredObject = new SSHSessionDO(expiredState, env);
  const expiredTicket = await signedTicket(env, {}, Date.now() - 120_000);
  assert.equal(await (expiredObject as any).consumeTicket(expiredTicket.ticket, IP_A, 'owner'), null);

  // 账户头不一致、DO 会话 id 不匹配拒绝。
  const accountState = fakeDoState();
  const accountObject = new SSHSessionDO(accountState, env);
  const accountTicket = await signedTicket(env, {}, Date.now());
  assert.equal(await (accountObject as any).consumeTicket(accountTicket.ticket, IP_A, 'other'), null);
  const otherSessionState = fakeDoState();
  const otherSessionObject = new SSHSessionDO(otherSessionState, env);
  const otherSessionTicket = await signedTicket(env, { sessionId: otherSessionId }, Date.now());
  assert.equal(await (otherSessionObject as any).consumeTicket(otherSessionTicket.ticket, IP_A, 'owner'), null);

  // 格式错误票据同样一次性拒绝；alarm 静置清理会删除烧槽位与已用标记。
  const malformedState = fakeDoState();
  const malformedObject = new SSHSessionDO(malformedState, env);
  assert.equal(await (malformedObject as any).consumeTicket('malformed-ticket', IP_A, 'owner'), null);
  assert.equal(malformedState.store.get('session-ticket-burned'), true);
  const freshForBurnedDo = await signedTicket(env, {}, Date.now());
  assert.equal(await (malformedObject as any).consumeTicket(freshForBurnedDo.ticket, IP_A, 'owner'), null);
  await malformedObject.alarm();
  assert.equal(malformedState.store.has('session-ticket-burned'), false);
  assert.equal(malformedState.store.has('session-ticket-used'), false);
  assert.equal(malformedState.store.has('alarm-kind'), false);

  // 无会话凭据绑定时安排闲置清理；alarm 清理已用标记与账户元数据。
  const idleState = fakeDoState();
  const idleObject = new SSHSessionDO(idleState, env);
  const idleTicket = await signSessionTicket(env, {
    sessionId, accountId: 'owner', clientIp: IP_A, hostId: hostA,
  }, Date.now());
  const idleAuth = await (idleObject as any).consumeTicket(idleTicket.ticket, IP_A, 'owner');
  assert.equal(idleAuth.jti, undefined);
  assert.equal(idleState.store.get('alarm-kind'), 'idle-cleanup');
  await idleObject.alarm();
  assert.equal(idleState.store.has('session-ticket-used'), false);
  assert.equal(idleState.store.has('account-id'), false);
  // 过期 tid 标记会被 revoke-check alarm 裁剪，不无限增长。
  const pruneState = fakeDoState({ 'account-id': 'owner', 'alarm-kind': 'revoke-check' });
  pruneState.store.set('session-ticket-used', { expired: Date.now() - 1, live: Date.now() + 60_000 });
  const pruneObject = new SSHSessionDO(pruneState, env);
  await pruneObject.alarm();
  assert.deepEqual(Object.keys(pruneState.store.get('session-ticket-used') as Record<string, number>), ['live']);
});

test('DO 连接建立：签名票据携带的 authRevision 全量退出与 CLI 令牌撤销均立即拒绝新连接', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const env = f.env;
  // 场景 A：浏览器 jti 票据签发后全量退出（authRevision 1 -> 2）。
  const jti = crypto.randomUUID();
  const browserTicket = await signSessionTicket(env, {
    sessionId, accountId: 'owner', clientIp: IP_A, hostId: hostA,
    sessionJti: jti, authRevision: 1,
  }, Date.now());
  const browserState = fakeDoState();
  const browserObject = new SSHSessionDO(browserState, env);
  const browserAuth = await (browserObject as any).consumeTicket(browserTicket.ticket, IP_A, 'owner');
  f.sqlite.prepare('UPDATE workspace_state SET auth_revision = auth_revision + 1 WHERE id = 1').run();
  const browserWs = fakeWs({
    role: 'main', phase: 'waiting', jti: browserAuth.jti, authRevision: browserAuth.authRevision,
  });
  await browserObject.webSocketMessage(browserWs, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  assert.equal(browserWs.closed.length, 1);
  assert.match(String(browserWs.messages.at(-1)), /吊销/);

  // 场景 B：旧版无 jti Cookie 票据同样比对 authRevision。
  const legacyState = fakeDoState({ 'account-id': 'owner' });
  const legacyObject = new SSHSessionDO(legacyState, env);
  const legacyWs = fakeWs({ role: 'main', phase: 'waiting', authRevision: 1 });
  await legacyObject.webSocketMessage(legacyWs, JSON.stringify({
    type: 'connect', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'x', cols: 120, rows: 40,
  }));
  assert.equal(legacyWs.closed.length, 1);
  assert.match(String(legacyWs.messages.at(-1)), /吊销/);

  // 场景 C：CLI 令牌票据消费后令牌被撤销，新连接立刻被拒（S9 不回归）。
  f.sqlite.prepare('UPDATE workspace_state SET auth_revision = 1 WHERE id = 1').run();
  const token = await createCliToken(env, {
    accountId: 'owner', username: 'administrator', authRevision: 1, name: 'Agent CLI',
    actions: ['read', 'exec'], hostIds: [hostA], expiresInDays: 7,
  });
  const tokenTicket = await signSessionTicket(env, {
    sessionId, accountId: 'owner', clientIp: IP_A, hostId: hostA, mode: 'exec', binding,
    cliTokenId: token.id, serverResolved: true, authRevision: 1,
  }, Date.now());
  const tokenState = fakeDoState();
  const tokenObject = new SSHSessionDO(tokenState, env);
  const tokenAuth = await (tokenObject as any).consumeTicket(tokenTicket.ticket, IP_A, 'owner');
  await revokeCliToken(env, 'owner', token.id);
  const tokenWs = fakeWs({
    role: 'main', phase: 'waiting', allowedMode: tokenAuth.allowedMode, binding: tokenAuth.binding,
    hostId: tokenAuth.hostId, cliTokenId: tokenAuth.cliTokenId, serverResolved: true,
    authRevision: tokenAuth.authRevision,
  });
  await tokenObject.webSocketMessage(tokenWs, JSON.stringify({
    type: 'connect', hostId: hostA, mode: 'exec', command: 'true',
  }));
  assert.equal(tokenWs.closed.length, 1);
  assert.match(String(tokenWs.messages.at(-1)), /CLI 令牌/);
});

test('Worker /api/ssh 携带有效签名票据时跳过 D1 完整认证并转发校验后的账户与票据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const env = {
    ...f.env,
    SSH_SESSIONS: {
      newUniqueId() { return { toString: () => sessionId }; },
      idFromString(value: string) { return value; },
      get() {
        return {
          async fetch(request: Request) {
            seen.push({ url: request.url, headers: Object.fromEntries(request.headers.entries()) });
            return Response.json({ ok: true });
          },
        };
      },
    },
  } as unknown as Env;
  const ticket = await signSessionTicket(env, {
    sessionId, accountId: 'owner', clientIp: IP_A, hostId: hostA,
    mode: 'exec', binding, cliTokenId: crypto.randomUUID(), serverResolved: true, authRevision: 1,
  }, Date.now());
  const before = f.statements.length;
  const response = await worker.fetch(new Request(
    `${origin}/api/ssh?session=${sessionId}&ticket=${encodeURIComponent(ticket.ticket)}`, {
      headers: {
        Upgrade: 'websocket', Origin: origin, 'CF-Connecting-IP': IP_A,
        // 即使没有 Cookie/Authorization，有效签名票据也可建立升级（票据即短时能力凭证）。
      },
    },
  ), env);
  assert.equal(response.status, 200);
  const called = f.statements.slice(before);
  assert.equal(called.some((sql) => /\b(workspace_state|revoked_sessions|cli_tokens)\b/i.test(sql)), false,
    `Worker auth should be skipped for valid signed tickets: ${JSON.stringify(called)}`);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.headers['x-account-id'], 'owner');
  assert.equal(seen[0]!.headers['x-session-ticket'], ticket.ticket);
  assert.equal(seen[0]!.headers['x-client-ip'], IP_A);
  assert.equal(seen[0]!.headers.Cookie, undefined);

  // 无效/错误 IP 票据回退原有认证；未携带 Cookie/令牌返回 401。
  const wrongIp = await worker.fetch(new Request(
    `${origin}/api/ssh?session=${sessionId}&ticket=${encodeURIComponent(ticket.ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: origin, 'CF-Connecting-IP': IP_B },
    },
  ), env);
  assert.equal(wrongIp.status, 401);
  const invalid = await worker.fetch(new Request(
    `${origin}/api/ssh?session=${sessionId}&ticket=forged`, {
      headers: { Upgrade: 'websocket', Origin: origin, 'CF-Connecting-IP': IP_A },
    },
  ), env);
  assert.equal(invalid.status, 401);
  // 有效票据仍需同源 Upgrade 校验。
  const badOrigin = await worker.fetch(new Request(
    `${origin}/api/ssh?session=${sessionId}&ticket=${encodeURIComponent(ticket.ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://evil.example.com', 'CF-Connecting-IP': IP_A },
    },
  ), env);
  assert.equal(badOrigin.status, 403);
});
