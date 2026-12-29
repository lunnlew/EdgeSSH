import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

// 与 Worker 构建一致，解析无扩展名导入，并在内存中测试真实接入点的日志输出。
const bundle = await build({
  stdin: {
    contents: `export { default as worker } from './src/worker.ts';
      export { SSHSessionDO } from './src/backend/durable-object.ts';
      export * from './src/backend/session.ts';
      export * from './src/backend/sftp-controller.ts';
      export * from './src/backend/forward-bridge.ts';
      export * from './src/observability/log.ts';
      export { parseConnectMessage } from './src/types.ts';
      export { SSHAuthDefectError } from './src/ssh/client.ts';
      export { KEXInitBuilder } from './src/ssh/kex.ts';
      export { concat, encodeString } from './src/ssh/utils.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  plugins: [{
    name: 'stub-sockets', setup(build) {
      build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
      build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
        contents: 'export function connect(...args) { const stub = globalThis.__EDGESSH_TEST_CONNECT__; if (!stub) throw new Error("Real sockets forbidden"); return stub(...args); }',
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  worker,
  SSHSession,
  SSHSessionDO,
  SftpController,
  ForwardBridge,
  SSHAuthDefectError,
  hostHash,
  parseConnectMessage,
  KEXInitBuilder,
  concat,
  encodeString,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function captureConsole() {
  const lines: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => { lines.push(String(args[0])); };
  console.log = (...args: unknown[]) => { lines.push(String(args[0])); };
  return {
    lines,
    records: () => lines.map((line) => JSON.parse(line)),
    find: (event: string) => lines.map((line) => JSON.parse(line)).find((record) => record.event === event),
    raw: () => lines.join('\n'),
    restore() {
      console.error = originalError;
      console.log = originalLog;
    },
  };
}

/** DO 定时吊销检查需要的最小存储接口；测试中不触发真实 alarm 调度。 */
const fakeDoStorage = {
  get: async () => undefined, put: async () => undefined, delete: async () => undefined,
  setAlarm: async () => undefined, deleteAlarm: async () => undefined,
};

function sessionFixture(configOverrides: Record<string, unknown> = {}, hostId?: string, withWebSocket = true) {
  const sent: any[] = [];
  const closes: Array<{ code?: number; reason?: string }> = [];
  let tcpClosed = false;
  const ws = withWebSocket
    ? {
      readyState: WebSocket.OPEN,
      send: (raw: string | Uint8Array) => { if (typeof raw === 'string') sent.push(JSON.parse(raw)); },
      close: (code?: number, reason?: string) => { closes.push({ code, reason }); },
    }
    : null;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const socket = {
    readable: new ReadableStream<Uint8Array>({ start(value) { controller = value; } }),
    writable: new WritableStream(),
    close() { tcpClosed = true; },
  };
  const config = parseConnectMessage({
    type: 'connect', host: '203.0.113.77', port: 22, username: 'alice',
    authMethod: 'password', password: 'fixture-password-9137', ...configOverrides,
  });
  const session = new SSHSession(ws, socket, config, undefined, hostId ? { hostId } : undefined);
  session.client.sendEncrypted = async () => {};
  return { session, config, sent, closes, push: (data: Uint8Array) => controller!.enqueue(data), tcpClosed: () => tcpClosed };
}

test('SSH 连接失败记录阶段与原因分类，且不泄露主机、主机标识、口令或原始错误', async () => {
  const hostId = '88888888-8888-4888-8888-888888888888';
  const capture = captureConsole();
  try {
    const f = sessionFixture({}, hostId);
    f.session.client.phase = 'host-confirm';
    (f.session as any).fail(new SSHAuthDefectError('Host key was not accepted'), 'read_error');
    const failure = capture.find('ssh.connection_failed');
    assert.ok(failure);
    assert.equal(failure.level, 'error');
    assert.equal(failure.stage, 'host_key');
    assert.equal(failure.phase, 'host-confirm');
    assert.equal(failure.errorKind, 'host_key');
    assert.equal(failure.errorCode, 'host_key_rejected');
    assert.equal(failure.retryable, false);
    assert.equal(failure.closeCode, 4001);
    assert.equal(failure.mode, 'connect');
    assert.equal(failure.authMethod, 'password');
    assert.equal(failure.role, 'target');
    assert.equal(failure.hostHash, hostHash(hostId));
    assert.equal(typeof failure.durationMs, 'number');
    const closed = capture.find('ssh.session_closed');
    assert.ok(closed);
    assert.equal(closed.level, 'error');
    assert.equal(closed.closeReason, 'host_key_rejected');
    assert.equal(closed.closeCode, 4001);
    assert.equal(closed.errorKind, 'host_key');
    assert.equal(closed.errorCode, 'host_key_rejected');
    const raw = capture.raw();
    for (const secret of [hostId, '203.0.113.77', 'alice', 'fixture-password-9137', 'Host key was not accepted']) {
      assert.equal(raw.includes(secret), false, secret);
    }
    assert.deepEqual(f.closes, [{ code: 4001, reason: 'SSH session failed' }]);
  } finally {
    capture.restore();
  }
});

test('SSH 认证成功只记录协商算法名与主机哈希', async () => {
  const hostId = '66666666-6666-4666-8666-666666666666';
  const capture = captureConsole();
  try {
    const f = sessionFixture({}, hostId);
    const client = f.session.client;
    client.phase = 'kex';
    client.localKex = KEXInitBuilder.build();
    client.sendEcdhInit = async () => {};
    const lists = ['curve25519-sha256', 'ssh-ed25519', 'aes128-ctr', 'aes128-ctr', 'hmac-sha2-256', 'hmac-sha2-256', 'none', 'none', '', ''];
    const payload = concat(client.localKex.slice(0, 17), ...lists.map((value: string) => encodeString(value)), new Uint8Array(5));
    await client.handlePacket({ payload });
    (f.session as any).markTransportReady();
    const ready = capture.find('ssh.connection_ready');
    assert.ok(ready);
    assert.equal(ready.level, 'info');
    assert.equal(ready.stage, 'ready');
    assert.equal(ready.phase, 'authenticated');
    assert.equal(ready.kex, 'curve25519-sha256');
    assert.equal(ready.hostKeyAlgorithm, 'ssh-ed25519');
    assert.equal(ready.cipherC2S, 'aes128-ctr');
    assert.equal(ready.cipherS2C, 'aes128-ctr');
    assert.equal(ready.macC2S, 'hmac-sha2-256');
    assert.equal(ready.macS2C, 'hmac-sha2-256');
    assert.equal(ready.hostHash, hostHash(hostId));
    assert.equal(ready.mode, 'connect');
    assert.equal(ready.authMethod, 'password');
    assert.equal(ready.role, 'target');
    assert.equal(typeof ready.durationMs, 'number');
    const raw = capture.raw();
    for (const secret of [hostId, '203.0.113.77', 'alice', 'fixture-password-9137']) {
      assert.equal(raw.includes(secret), false, secret);
    }
    f.session.close(true, 1000, 'test_complete');
  } finally {
    capture.restore();
  }
});

test('交互终端空闲超时关闭记录 idle_timeout 关闭原因', async () => {
  const capture = captureConsole();
  try {
    const f = sessionFixture();
    (f.session as any).interactiveIdleTimeoutMs = 30;
    (f.session as any).markReady();
    await new Promise((resolve) => setTimeout(resolve, 90));
    const closed = capture.find('ssh.session_closed');
    assert.ok(closed);
    assert.equal(closed.level, 'info');
    assert.equal(closed.closeReason, 'idle_timeout');
    assert.equal(closed.closeCode, 1000);
    assert.equal(f.closes[0]?.code, 1000);
  } finally {
    capture.restore();
  }
});

test('Durable Object 重启与 WebSocket 断开按关闭码分类', async () => {
  const capture = captureConsole();
  try {
    const staleCloses: Array<{ code?: number; reason?: string }> = [];
    const stale = {
      deserializeAttachment: () => ({ role: 'main', phase: 'connected' }),
      close: (code?: number, reason?: string) => { staleCloses.push({ code, reason }); },
    };
    const state = { getWebSockets: () => [stale], storage: fakeDoStorage };
    new SSHSessionDO(state, { SSH_SESSIONS: {} });
    const restart = capture.find('ws.closed');
    assert.ok(restart);
    assert.equal(restart.level, 'info');
    assert.equal(restart.stage, 'do_restart');
    assert.equal(restart.closeCode, 1012);
    assert.equal(restart.closeReason, 'service_restart');
    assert.equal(restart.role, 'main');
    assert.equal(staleCloses[0]?.code, 1012);

    const object = new SSHSessionDO({ getWebSockets: () => [], storage: fakeDoStorage }, { SSH_SESSIONS: {} });
    const cases: Array<[number | undefined, string]> = [
      [1000, 'normal'], [1012, 'service_restart'], [4001, 'auth_defect'], [undefined, 'unknown'],
    ];
    for (const [code, expected] of cases) {
      const ws = {
        deserializeAttachment: () => ({ role: 'main', phase: 'connected' }),
      };
      await object.webSocketClose(ws, code, 'secret close reason /home/private');
      const record = capture.records().filter((item) => item.event === 'ws.closed' && item.stage === 'websocket').at(-1);
      assert.ok(record, String(code));
      assert.equal(record.closeReason, expected);
      if (code === undefined) assert.equal('closeCode' in record, false);
      else assert.equal(record.closeCode, code);
      assert.equal(record.role, 'main');
    }
    assert.equal(capture.raw().includes('/home/private'), false);
  } finally {
    capture.restore();
  }
});

test('连接建立失败记录主机哈希与受控错误码，不输出目标地址或口令', async () => {
  const hostId = '22222222-2222-4222-8222-222222222222';
  const connectCalls: unknown[] = [];
  (globalThis as any).__EDGESSH_TEST_CONNECT__ = (...args: unknown[]) => {
    connectCalls.push(args);
    throw new Error('Real sockets should not be reached for private targets');
  };
  const capture = captureConsole();
  try {
    const object = new SSHSessionDO({ getWebSockets: () => [], storage: fakeDoStorage }, { SSH_SESSIONS: {} });
    const sent: any[] = [];
    const closes: Array<{ code?: number; reason?: string }> = [];
    const ws = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({ role: 'main', phase: 'waiting', hostId }),
      serializeAttachment: () => {},
      send: (raw: string) => sent.push(JSON.parse(raw)),
      close: (code?: number, reason?: string) => closes.push({ code, reason }),
    };
    await object.webSocketMessage(ws, JSON.stringify({
      type: 'connect', host: '127.0.0.1', port: 22, username: 'alice',
      authMethod: 'password', password: 'fixture-password-9137', cols: 80, rows: 24, term: 'xterm-256color',
    }));
    const failure = capture.find('ssh.connection_failed');
    assert.ok(failure);
    assert.equal(failure.level, 'error');
    assert.equal(failure.stage, 'connection_setup');
    assert.equal(failure.errorKind, 'policy');
    assert.equal(failure.errorCode, 'target_not_allowed');
    assert.equal(failure.retryable, false);
    assert.equal(failure.mode, 'connect');
    assert.equal(failure.authMethod, 'password');
    assert.equal(failure.hostHash, hostHash(hostId));
    assert.equal(typeof failure.durationMs, 'number');
    assert.equal(connectCalls.length, 0);
    const raw = capture.raw();
    for (const secret of [hostId, '127.0.0.1', 'alice', 'fixture-password-9137', 'Private and reserved SSH targets']) {
      assert.equal(raw.includes(secret), false, secret);
    }
    assert.equal(closes[0]?.code, 1011);
    assert.equal(sent[0]?.type, 'error');
  } finally {
    capture.restore();
    delete (globalThis as any).__EDGESSH_TEST_CONNECT__;
  }
});

test('SFTP 与转发失败只记录操作枚举、错误分类与主机哈希', async () => {
  const sftpHostId = '33333333-3333-4333-8333-333333333333';
  const forwardHostId = '44444444-4444-4444-8444-444444444444';
  const capture = captureConsole();
  try {
    const sftp = new SftpController({
      isClosed: () => false,
      isReady: () => false,
      allocateChannelID: () => 0,
      registerChannel: () => {},
      unregisterChannel: () => {},
      sendEncrypted: async () => {},
      sendChannelData: async () => {},
      closeAuxiliaryChannel: async () => {},
      hostId: () => sftpHostId,
    });
    sftp.sendError('download', 'SFTP request 9 failed with status 4: permission denied for /home/private/secret.txt', 'req-9');
    const failed = capture.find('sftp.operation_failed');
    assert.ok(failed);
    assert.equal(failed.level, 'error');
    assert.equal(failed.stage, 'sftp');
    assert.equal(failed.operation, 'download');
    assert.equal(failed.errorKind, 'sftp_status');
    assert.equal(failed.errorCode, 'status_4');
    assert.equal(failed.retryable, false);
    assert.equal(failed.mode, 'sftp');
    assert.equal(failed.hostHash, hostHash(sftpHostId));
    sftp.sendError('/home/private/secret.txt', 'Invalid SFTP control message');
    const protocolIssue = capture.records().filter((item) => item.event === 'sftp.operation_failed').at(-1);
    assert.ok(protocolIssue);
    assert.equal(protocolIssue.operation, 'other');
    assert.equal(protocolIssue.errorKind, 'protocol');
    assert.equal(protocolIssue.errorCode, 'protocol_error');
    assert.equal(protocolIssue.retryable, false);
    assert.equal(protocolIssue.level, 'warn');

    const forward = new ForwardBridge({
      isReady: () => true,
      canSend: () => false,
      hostId: () => forwardHostId,
      openForward: async () => { throw new Error('SSH server rejected port forwarding to db.internal.example:5432'); },
      sendJson: () => {},
      sendBinary: () => {},
    });
    await forward.handleMessage({ type: 'forward_open', id: 1, host: 'db.internal.example', port: 5432 });
    const forwardFailure = capture.find('forward.channel_failed');
    assert.ok(forwardFailure);
    assert.equal(forwardFailure.level, 'error');
    assert.equal(forwardFailure.stage, 'forward');
    assert.equal(forwardFailure.errorKind, 'rejected');
    assert.equal(forwardFailure.errorCode, 'forward_rejected');
    assert.equal(forwardFailure.retryable, true);
    assert.equal(forwardFailure.mode, 'forward');
    assert.equal(forwardFailure.hostHash, hostHash(forwardHostId));

    const raw = capture.raw();
    for (const secret of [
      sftpHostId, forwardHostId, '/home/private/secret.txt', 'permission denied',
      'Invalid SFTP control message', 'db.internal.example', '5432',
    ]) {
      assert.equal(raw.includes(secret), false, secret);
    }
  } finally {
    capture.restore();
  }
});

test('Worker 未捕获异常记录受控错误分类且不输出原始错误内容或请求路径', async () => {
  const capture = captureConsole();
  try {
    const env = {
      AUTH_PROVIDER: 'cloudflare',
      DB: {
        prepare() {
          throw new Error('D1 failed for 203.0.113.99 secret-token /api/auth/me');
        },
      },
    };
    const response = await worker.fetch(new Request('https://example.com/api/auth/me', { method: 'GET' }), env);
    assert.equal(response.status, 500);
    const failure = capture.find('worker.request_failed');
    assert.ok(failure);
    assert.equal(failure.level, 'error');
    assert.equal(failure.stage, 'worker_fetch');
    assert.equal(failure.errorKind, 'internal');
    assert.equal(failure.errorCode, 'unhandled_error');
    assert.equal(failure.retryable, true);
    assert.equal(failure.statusCode, 500);
    assert.equal(failure.route, 'api');
    assert.equal(typeof failure.durationMs, 'number');
    const raw = capture.raw();
    for (const secret of ['203.0.113.99', 'secret-token', '/api/auth/me']) {
      assert.equal(raw.includes(secret), false, secret);
    }
  } finally {
    capture.restore();
  }
});
