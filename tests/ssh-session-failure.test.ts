import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { concat, encodeString } from '../src/ssh/utils.ts';

// 与 Worker 构建一样解析扩展名省略的导入，在内存中测试真实会话代码。
const result = await build({
  stdin: {
    contents: "export * from './src/backend/session.ts'; export { SSHAuthDefectError, SSHKeyExchangeError } from './src/ssh/client.ts'; export { KEXInitBuilder, KEX_STRICT_SERVER, KEX_STRICT_SERVER_PRE_STANDARD } from './src/ssh/kex.ts'; export { SSHPacketBuilder, SSHPacketParser } from './src/ssh/packet.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { KEXInitBuilder, KEX_STRICT_SERVER, KEX_STRICT_SERVER_PRE_STANDARD, SSHSession, SSHAuthDefectError, SSHKeyExchangeError, SSHPacketBuilder, SSHPacketParser } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

function fixture(authMethod = 'password', mode?: string) {
  const messages: any[] = [];
  const closes: number[] = [];
  let tcpClosed = false;
  const ws = { readyState: WebSocket.OPEN, send: (raw: string) => messages.push(JSON.parse(raw)), close: (code: number) => closes.push(code) };
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const socket = {
    readable: new ReadableStream<Uint8Array>({ start(value) { controller = value; } }),
    close() { tcpClosed = true; },
  };
  const config = { host: '192.0.2.10', port: 22, username: 'root', authMethod, password: 'test-only', privateKey: 'test-only', mode };
  const session = new SSHSession(ws, socket, config);
  session.client.phase = 'auth';
  session.client.authRequestSent = true;
  return { session, config, messages, closes, push: (data: Uint8Array) => controller!.enqueue(data), tcpClosed: () => tcpClosed };
}

function authFailure(methods: string) {
  const value = new TextEncoder().encode(methods);
  const payload = new Uint8Array(value.length + 6);
  payload[0] = 51;
  new DataView(payload.buffer).setUint32(1, value.length);
  payload.set(value, 5);
  return payload;
}

for (const authMethod of ['password', 'publickey']) {
  for (const mode of [undefined, 'forward']) {
    test(`async ${authMethod} rejection stops retries in ${mode ?? 'terminal'} mode`, async () => {
      const f = fixture(authMethod, mode);
      f.push(await SSHPacketBuilder.build(authFailure('publickey,password'), 8, null, 0));
      await f.session.readLoop();
      assert.deepEqual(f.closes, [4001]);
      assert.equal(f.messages.at(-1).retryable, false);
      assert.equal(f.messages.at(-1).message, 'SSH authentication failed');
      assert.equal(f.tcpClosed(), true);
      assert.equal(f.config.password, undefined);
      assert.equal(f.config.privateKey, undefined);
    });
  }
}

test('password authentication still falls back to keyboard-interactive before stopping', async () => {
  const f = fixture();
  const sent: Uint8Array[] = [];
  f.session.client.sendEncrypted = async (payload: Uint8Array) => { sent.push(payload); };
  await f.session.client.handleAuth(51, authFailure('keyboard-interactive'));
  assert.equal(f.session.client.passwordAuthMethod, 'keyboard-interactive');
  assert.equal(sent.length, 1);
  assert.equal(f.config.password, 'test-only');
  await assert.rejects(f.session.client.handleAuth(51, authFailure('keyboard-interactive')), SSHAuthDefectError);
});

test('host trust failures stop retries but transport failures keep their existing policy', () => {
  for (const message of ['Host key was not accepted', 'SSH host key signature verification failed']) {
    const f = fixture();
    f.session.fail(new SSHAuthDefectError(message), 'read_error');
    assert.equal(f.messages[0].retryable, false);
    assert.deepEqual(f.closes, [4001]);
  }
  const f = fixture();
  f.session.fail(new Error('Transport interrupted'), 'read_error');
  assert.equal(f.messages[0].retryable, undefined);
  assert.deepEqual(f.closes, [1011]);
});

test('invalid hybrid reply disconnects with KEY_EXCHANGE_FAILED without downgrade or retry', async () => {
  const f = fixture();
  f.session.client.phase = 'kex';
  f.session.client.kexName = 'mlkem768x25519-sha256';
  f.session.client.localKex = new Uint8Array([20]);
  f.session.client.remoteKex = new Uint8Array([20]);
  f.session.client.clientPublic = new Uint8Array(1216);
  f.session.client.hybridPair = { kemPrivateKey: {}, x25519PrivateKey: {} };
  const sent: Uint8Array[] = [];
  f.session.client.sendPlain = async (payload: Uint8Array) => { sent.push(payload); };
  f.push(await SSHPacketBuilder.build(new Uint8Array([31]), 8, null, 0));
  await f.session.readLoop();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 1); // SSH_MSG_DISCONNECT; no replacement KEXINIT.
  assert.equal(new DataView(sent[0].buffer, sent[0].byteOffset).getUint32(1), 3);
  assert.equal(f.session.client.kexName, 'mlkem768x25519-sha256');
  assert.equal(f.session.client.hybridPair, null);
  assert.equal(f.session.client.clientPublic, null);
  assert.deepEqual(f.closes, [4001]);
  assert.equal(f.messages.at(-1).retryable, false);
  assert.equal(f.tcpClosed(), true);
});

test('closing a connection releases all ephemeral key references', () => {
  const f = fixture();
  f.session.client.hybridPair = { kemPrivateKey: {}, x25519PrivateKey: {} };
  f.session.client.curvePair = {};
  f.session.client.ecdhPair = {};
  f.session.client.clientPublic = new Uint8Array(1216);
  f.session.fail(new SSHKeyExchangeError('Invalid hybrid exchange'), 'read_error');
  for (const key of ['hybridPair', 'curvePair', 'ecdhPair', 'clientPublic']) assert.equal(f.session.client[key], null);
  assert.equal(f.messages.at(-1).retryable, false);
});

async function negotiateTransport(c2s: string, s2c: string, outgoing: string, incoming: string) {
  const { session } = fixture();
  session.client.phase = 'kex';
  session.client.localKex = KEXInitBuilder.build();
  session.client.sendEcdhInit = async () => {};
  const lists = ['curve25519-sha256', 'ssh-ed25519', c2s, s2c, outgoing, incoming, 'none', 'none', '', ''];
  const payload = concat(session.client.localKex.slice(0, 17), ...lists.map(value => encodeString(value)), new Uint8Array(5));
  await session.client.handlePacket({ payload });
  return [session.client.macC2S, session.client.macS2C];
}

test('AEAD ignores disjoint MAC lists only in the corresponding direction', async () => {
  const gcm = 'aes256-gcm@openssh.com';
  const ctr = 'aes128-ctr';
  const unsupported = 'hmac-sha1';
  const mac = 'hmac-sha2-256';
  assert.deepEqual(await negotiateTransport(gcm, gcm, unsupported, unsupported), ['none', 'none']);
  assert.deepEqual(await negotiateTransport(gcm, ctr, unsupported, mac), ['none', mac]);
  assert.deepEqual(await negotiateTransport(ctr, gcm, mac, unsupported), [mac, 'none']);
  await assert.rejects(negotiateTransport(ctr, gcm, unsupported, mac), /No common client MAC/);
  await assert.rejects(negotiateTransport(gcm, ctr, mac, unsupported), /No common server MAC/);
});

test('CTR prefers EtM and negotiates each SHA-2 variant independently', async () => {
  const ctr = 'aes256-ctr';
  const sha256 = 'hmac-sha2-256-etm@openssh.com';
  const sha512 = 'hmac-sha2-512-etm@openssh.com';
  assert.deepEqual(await negotiateTransport(ctr, ctr, 'hmac-sha2-256,' + sha512, sha256), [sha512, sha256]);
});

test('a second KEXINIT cannot replace a negotiated hybrid exchange', async () => {
  const { session } = fixture();
  session.client.phase = 'kex';
  session.client.localKex = KEXInitBuilder.build(true);
  session.client.sendEcdhInit = async () => {};
  await session.client.handlePacket({ payload: KEXInitBuilder.build(true) });
  await assert.rejects(session.client.handlePacket({ payload: KEXInitBuilder.build(false) }), SSHKeyExchangeError);
  assert.equal(session.client.kexName, 'mlkem768x25519-sha256');
});

test('hybrid initialization failure stops retries before any credentials are sent', async () => {
  const f = fixture();
  f.session.client.phase = 'kex';
  f.session.client.localKex = KEXInitBuilder.build(true);
  f.session.client.sendEcdhInit = async () => { throw new Error('Key generation failed'); };
  const sent: number[] = [];
  f.session.client.sendPlain = async (payload: Uint8Array) => { sent.push(payload[0]); };
  f.push(await SSHPacketBuilder.build(KEXInitBuilder.build(true), 8, null, 0));
  await f.session.readLoop();
  assert.deepEqual(sent, [1]);
  assert.deepEqual(f.closes, [4001]);
  assert.equal(f.messages.at(-1).retryable, false);
});

function serverKexInit(kexAlgorithms: string[]): Uint8Array {
  const lists = [
    kexAlgorithms.join(','),
    'ssh-ed25519',
    'aes128-ctr',
    'aes128-ctr',
    'hmac-sha2-256',
    'hmac-sha2-256',
    'none',
    'none',
    '',
    '',
  ];
  return concat(KEXInitBuilder.build(false).slice(0, 17), ...lists.map(value => encodeString(value)), new Uint8Array(5));
}

test('strict KEX rejects non-KEX messages during initial key exchange', async () => {
  for (const marker of [KEX_STRICT_SERVER, KEX_STRICT_SERVER_PRE_STANDARD]) {
    const f = fixture();
    f.session.client.phase = 'kex';
    f.session.client.localKex = KEXInitBuilder.build(false);
    f.session.client.sendEcdhInit = async () => {};
    await f.session.client.handlePacket({ payload: serverKexInit([marker, 'curve25519-sha256']) });
    assert.equal(f.session.client.strictKex, true, marker);
    await assert.rejects(
      f.session.client.handlePacket({ payload: new Uint8Array([2, 0, 0, 0, 0]) }),
      (error: unknown) => error instanceof SSHKeyExchangeError && /Strict KEX violation/.test(error.message),
    );
  }
});

test('strict KEX requires the server KEXINIT to be the first received packet', async () => {
  const f = fixture();
  f.session.client.phase = 'kex';
  f.session.client.localKex = KEXInitBuilder.build(false);
  f.session.client.sendEcdhInit = async () => {};
  await f.session.client.handlePacket({ payload: new Uint8Array([2, 0, 0, 0, 0]) });
  await assert.rejects(
    f.session.client.handlePacket({ payload: serverKexInit([KEX_STRICT_SERVER, 'curve25519-sha256']) }),
    (error: unknown) => error instanceof SSHKeyExchangeError && /was not the first packet/.test(error.message),
  );
});

test('strict KEX resets outbound sequence numbers after NEWKEYS only when negotiated', async () => {
  for (const strict of [false, true]) {
    const f = fixture();
    f.session.client.strictKex = strict;
    const written: Uint8Array[] = [];
    f.session.client.write = async (data: Uint8Array) => { written.push(data); };
    await f.session.client.sendPlain(new Uint8Array([2]));
    assert.equal(f.session.client.sendSequence, 1);
    await f.session.client.sendPlain(new Uint8Array([21]));
    assert.equal(f.session.client.sendSequence, strict ? 0 : 2);
    await f.session.client.sendPlain(new Uint8Array([2]));
    assert.equal(f.session.client.sendSequence, strict ? 1 : 3);
  }
});

test('SSH packet parser sequence numbers can be reset for strict KEX', async () => {
  const parser = new SSHPacketParser();
  parser.feed(await SSHPacketBuilder.build(new Uint8Array([21]), 8, null, 0));
  assert.ok(await parser.nextPacket(8, data => data));
  assert.equal(parser.getSeqNum(), 1);
  parser.resetSequence();
  assert.equal(parser.getSeqNum(), 0);
  parser.feed(await SSHPacketBuilder.build(new Uint8Array([2]), 8, null, 0));
  assert.ok(await parser.nextPacket(8, data => data));
  assert.equal(parser.getSeqNum(), 1);
});

test('outbound messages are deferred during a rekey and flushed in order afterwards', async () => {
  const f = fixture();
  f.session.client.phase = 'authenticated';
  f.session.client.encryptor = {};
  const sent: number[] = [];
  f.session.client.sendEncryptedRaw = async (payload: Uint8Array) => { sent.push(payload[0]); };
  f.session.client.deferOutbound = true;
  await f.session.client.sendEncrypted(new Uint8Array([94]));
  await f.session.client.sendEncrypted(new Uint8Array([93]));
  assert.deepEqual(sent, []);
  await f.session.client.flushDeferredOutbound();
  assert.deepEqual(sent, [94, 93]);
  assert.equal(f.session.client.deferOutbound, false);
  await f.session.client.sendEncrypted(new Uint8Array([2]));
  assert.deepEqual(sent, [94, 93, 2]);
});

test('unexpected non-KEX messages are rejected during key re-exchange', async () => {
  const f = fixture();
  f.session.client.phase = 'authenticated';
  f.session.client.rekeying = true;
  await assert.rejects(
    f.session.client.handlePacket({ payload: new Uint8Array([94]) }),
    /during key re-exchange/,
  );
});
