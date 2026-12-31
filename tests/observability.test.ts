import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hostHash,
  logObservabilityEvent,
  OBSERVABILITY_SAMPLE_EVERY,
  OBSERVABILITY_STRUCTURED_LOGS,
  resetObservabilitySamplingForTests,
  sanitizeObservabilityFields,
  shouldSample,
} from '../src/observability/log.ts';
import {
  classifyForwardError,
  classifySftpError,
  classifySftpMessage,
  classifySshError,
  classifyWebSocketClose,
  classifyWorkerError,
  normalizeSftpOperation,
  sshFailureStage,
} from '../src/observability/classify.ts';

function namedError(name: string, message: string, extra: Record<string, unknown> = {}): Error {
  const error = new Error(message);
  error.name = name;
  Object.assign(error, extra);
  return error;
}

test('结构化记录按白名单构造，主机标识只输出不可逆哈希', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const record = sanitizeObservabilityFields({
    event: 'ssh.connection_failed',
    level: 'error',
    stage: 'kex',
    phase: 'kex',
    hostId,
    errorKind: 'kex',
    errorCode: 'kex_failed',
    retryable: false,
    durationMs: 12.6,
    dnsMs: 3.2,
    tcpMs: 4,
    kexMs: 5.5,
    authMs: 6,
    channelMs: 7,
    totalMs: 12.6,
    closeCode: 4001,
    mode: 'sftp',
    authMethod: 'publickey',
    role: 'target',
    kex: 'curve25519-sha256',
    cipherC2S: 'aes256-gcm@openssh.com',
    cipherS2C: 'chacha20-poly1305@openssh.com',
    hostKeyAlgorithm: 'ssh-ed25519',
    statusCode: 502,
    route: 'api',
  });
  assert.deepEqual(record, {
    event: 'ssh.connection_failed',
    level: 'error',
    stage: 'kex',
    phase: 'kex',
    errorKind: 'kex',
    errorCode: 'kex_failed',
    retryable: false,
    durationMs: 13,
    dnsMs: 3,
    tcpMs: 4,
    kexMs: 6,
    authMs: 6,
    channelMs: 7,
    totalMs: 13,
    closeCode: 4001,
    statusCode: 502,
    mode: 'sftp',
    authMethod: 'publickey',
    role: 'target',
    kex: 'curve25519-sha256',
    cipherC2S: 'aes256-gcm@openssh.com',
    cipherS2C: 'chacha20-poly1305@openssh.com',
    hostKeyAlgorithm: 'ssh-ed25519',
    route: 'api',
    hostHash: hostHash(hostId),
  });
  assert.match(String(record?.hostHash), /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(record).includes(hostId), false);
  assert.equal(JSON.stringify(record).includes('1111-4111'), false);
  assert.notEqual(hostHash(hostId), hostId);
  assert.notEqual(hostHash('Host.Example.com'), hostHash('host2.example.com'));
  assert.equal(hostHash('Host.Example.com'), hostHash('host.example.com'));
});

test('敏感字段与非白名单字段一律丢弃，非法令牌值也不会输出', () => {
  const secrets = [
    'test-only', '-----BEGIN OPENSSH PRIVATE KEY-----', 'edgessh_cli_secret',
    'rm -rf /home/admin', '/home/admin/secret.txt', '203.0.113.77', 'secret.internal.example',
    'session=abc123', 'Bearer access-token', 'root', '10.0.0.8',
  ];
  const record = sanitizeObservabilityFields({
    event: 'worker.request_failed',
    level: 'error',
    password: secrets[0],
    privateKey: secrets[1],
    token: secrets[2],
    command: secrets[3],
    path: secrets[4],
    host: secrets[5],
    hostname: secrets[6],
    cookie: 'session=abc123',
    authorization: 'Bearer access-token',
    username: secrets[9],
    port: 22,
    hostId: secrets[10],
    headers: { cookie: secrets[7] },
    env: { SECRET: secrets[0] },
    message: `connect ECONNREFUSED ${secrets[4]}`,
    nested: { password: secrets[0] },
    unknownField: secrets[5],
    errorKind: 'network',
    errorCode: '/etc/passwd',
    stage: 'line\nbreak',
    operation: 'has space',
    closeReason: 'ssh auth failed',
    retryable: 'no',
    durationMs: -5,
    dnsMs: '3',
    tcpMs: -1,
    closeCode: 99,
    statusCode: 99,
  });
  assert.ok(record);
  const serialized = JSON.stringify(record);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, secret);
  for (const key of [
    'password', 'privateKey', 'token', 'command', 'path', 'host', 'hostname', 'cookie', 'authorization',
    'username', 'port', 'headers', 'env', 'message', 'nested', 'unknownField',
  ]) {
    assert.equal(key in record, false, key);
  }
  assert.equal(record.errorKind, 'network');
  assert.equal(record.hostHash, hostHash(secrets[10]));
  assert.equal('errorCode' in record, false);
  assert.equal('stage' in record, false);
  assert.equal('operation' in record, false);
  assert.equal('closeReason' in record, false);
  assert.equal('retryable' in record, false);
  assert.equal('durationMs' in record, false);
  assert.equal('dnsMs' in record, false);
  assert.equal('tcpMs' in record, false);
  assert.equal('closeCode' in record, false);
  assert.equal('statusCode' in record, false);
  assert.equal(sanitizeObservabilityFields({ event: 'INVALID EVENT' }), null);
  assert.equal(sanitizeObservabilityFields({ event: 'worker.request_rejected', level: 'debug' })?.level, 'info');
});

test('日志输出单行 JSON，兼容 console.error/console.log，并支持关闭开关与采样', () => {
  assert.equal(OBSERVABILITY_STRUCTURED_LOGS, true);
  assert.deepEqual(OBSERVABILITY_SAMPLE_EVERY, { authFailure: 5, sftpSuccess: 20 });

  resetObservabilitySamplingForTests();
  const errorLines: string[] = [];
  const logLines: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => { errorLines.push(String(args[0])); };
  console.log = (...args: unknown[]) => { logLines.push(String(args[0])); };
  try {
    logObservabilityEvent({
      event: 'ssh.connection_failed',
      level: 'error',
      errorKind: 'auth',
      errorCode: 'auth_failed',
      hostId: 'secret-host.example.com',
      retryable: false,
    });
    logObservabilityEvent({ event: 'worker.request_rejected', level: 'info' });
    logObservabilityEvent({ event: 'worker.request_rejected', level: 'info' }, { enabled: false });
    logObservabilityEvent({ event: 'invalid event', level: 'error' });
    assert.equal(errorLines.length, 1);
    assert.equal(logLines.length, 1);
    const parsed = JSON.parse(errorLines[0]);
    assert.equal(parsed.event, 'ssh.connection_failed');
    assert.equal(parsed.level, 'error');
    assert.equal(parsed.hostHash, hostHash('secret-host.example.com'));
    assert.equal(errorLines[0].includes('secret-host.example.com'), false);
    assert.equal(errorLines[0].includes('\n'), false);
    assert.equal(JSON.parse(logLines[0]).event, 'worker.request_rejected');
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }

  resetObservabilitySamplingForTests();
  const lines: string[] = [];
  const sink = (_level: string, line: string) => { lines.push(line); };
  for (let index = 0; index < 7; index++) {
    logObservabilityEvent(
      { event: 'sftp.operation_completed', level: 'info', operation: 'download' },
      { sink: sink as never, sampleEvery: 3, sampleKey: 'test-sampling' },
    );
  }
  assert.equal(lines.length, 3);
  for (const line of lines) assert.equal(JSON.parse(line).sampled, true);
  assert.equal(shouldSample('other-key', 1), true);
  resetObservabilitySamplingForTests();
  assert.deepEqual(Array.from({ length: 4 }, () => shouldSample('seq', 2)), [true, false, true, false]);
});

test('SSH 错误分类覆盖认证、主机密钥、KEX、超时、策略与网络且不泄露原始消息', () => {
  assert.deepEqual(
    classifySshError(namedError('SSHAuthDefectError', 'SSH authentication failed'), 'auth'),
    { errorKind: 'auth', errorCode: 'auth_failed', retryable: false },
  );
  assert.deepEqual(
    classifySshError(namedError('SSHAuthDefectError', 'Host key was not accepted'), 'host-confirm'),
    { errorKind: 'host_key', errorCode: 'host_key_rejected', retryable: false },
  );
  assert.deepEqual(
    classifySshError(namedError('SSHKeyExchangeError', 'Duplicate SSH KEXINIT'), 'kex'),
    { errorKind: 'kex', errorCode: 'kex_failed', retryable: false },
  );
  assert.deepEqual(
    classifySshError(new Error('TCP connection timed out'), 'version'),
    { errorKind: 'timeout', errorCode: 'connect_timeout', retryable: true },
  );
  assert.deepEqual(
    classifySshError(new Error('Private and reserved SSH targets are disabled'), 'connect'),
    { errorKind: 'policy', errorCode: 'target_not_allowed', retryable: false },
  );
  assert.deepEqual(
    classifySshError(new Error('Jump host requires a private internal target'), 'connect'),
    { errorKind: 'policy', errorCode: 'target_not_allowed', retryable: false },
  );
  assert.deepEqual(
    classifySshError(new Error('Cloudflare Workers cannot connect to outbound TCP port 25'), 'connect'),
    { errorKind: 'policy', errorCode: 'port_blocked', retryable: false },
  );
  assert.deepEqual(
    classifySshError(new Error('No verified target address is available'), 'connect'),
    { errorKind: 'network', errorCode: 'connect_failed', retryable: true },
  );
  assert.deepEqual(
    classifySshError(new Error('SSH connection attempt was cancelled'), 'connect'),
    { errorKind: 'cancelled', errorCode: 'connect_cancelled', retryable: true },
  );
  assert.deepEqual(
    classifySshError(new Error('SSH keepalive timed out'), 'authenticated', 'keepalive_timeout'),
    { errorKind: 'timeout', errorCode: 'keepalive_timeout', retryable: true },
  );
  assert.deepEqual(
    classifySshError(namedError('SSHAuthDefectError', '密钥不存在，请重新选择密钥链。'), 'connect'),
    { errorKind: 'keychain', errorCode: 'keychain_unavailable', retryable: false },
  );
  assert.equal(sshFailureStage('version'), 'version_exchange');
  assert.equal(sshFailureStage('host-confirm'), 'host_key');
  assert.equal(sshFailureStage('auth'), 'auth');
  assert.equal(sshFailureStage('authenticated', 'keepalive_timeout'), 'keepalive');
  assert.equal(sshFailureStage(undefined), 'connect');
});

test('SFTP、转发、Worker 错误与关闭码分类为受控枚举', () => {
  assert.deepEqual(classifySftpMessage('SFTP request 7 failed with status 4: permission denied'), {
    errorKind: 'sftp_status', errorCode: 'status_4', retryable: false,
  });
  assert.deepEqual(classifySftpMessage('SFTP request 3 failed with status 7'), {
    errorKind: 'sftp_status', errorCode: 'status_7', retryable: true,
  });
  assert.deepEqual(classifySftpMessage('SFTP request 1 timed out'), {
    errorKind: 'timeout', errorCode: 'sftp_timeout', retryable: true,
  });
  assert.deepEqual(classifySftpMessage('The remote file changed since it was opened'), {
    errorKind: 'conflict', errorCode: 'file_changed', retryable: false,
  });
  assert.deepEqual(classifySftpMessage('Invalid SFTP control message'), {
    errorKind: 'protocol', errorCode: 'protocol_error', retryable: false,
  });
  assert.deepEqual(classifySftpError(namedError('SFTPStatusError', 'x', { code: 3 })), {
    errorKind: 'sftp_status', errorCode: 'status_3', retryable: false,
  });
  assert.deepEqual(classifySftpError(namedError('SFTPTimeoutError', 'x')), {
    errorKind: 'timeout', errorCode: 'sftp_timeout', retryable: true,
  });
  assert.equal(normalizeSftpOperation('download'), 'download');
  assert.equal(normalizeSftpOperation('/secret/path'), 'other');
  assert.equal(normalizeSftpOperation(undefined), 'protocol');

  assert.deepEqual(classifyForwardError(new Error('Forwarding channel timed out')), {
    errorKind: 'timeout', errorCode: 'forward_timeout', retryable: true,
  });
  assert.deepEqual(classifyForwardError(new Error('SSH server rejected port forwarding')), {
    errorKind: 'rejected', errorCode: 'forward_rejected', retryable: true,
  });
  assert.deepEqual(classifyForwardError(new Error('Too many forwarding channels (max 24)')), {
    errorKind: 'limit', errorCode: 'channel_limit', retryable: false,
  });

  assert.deepEqual(classifyWorkerError(Object.assign(new Error('unauthorized'), { status: 401 })), {
    errorKind: 'auth', errorCode: 'unauthorized', retryable: false, statusCode: 401,
  });
  assert.deepEqual(classifyWorkerError(Object.assign(new Error('down'), { status: 502 })), {
    errorKind: 'dependency', errorCode: 'http_502', retryable: true, statusCode: 502,
  });
  assert.deepEqual(classifyWorkerError(new Error('boom')), {
    errorKind: 'internal', errorCode: 'unhandled_error', retryable: true, statusCode: 500,
  });

  assert.equal(classifyWebSocketClose(1000), 'normal');
  assert.equal(classifyWebSocketClose(1006), 'abnormal');
  assert.equal(classifyWebSocketClose(1012), 'service_restart');
  assert.equal(classifyWebSocketClose(4001), 'auth_defect');
  assert.equal(classifyWebSocketClose(undefined), 'unknown');
});
