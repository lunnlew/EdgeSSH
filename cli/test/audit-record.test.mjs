import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { CLI_COMMANDS, CLI_OPTIONS, COMPLETION_SHELLS, completionsScript } from '../lib/completions.mjs';
import { connect } from '../lib/operations.mjs';
import { formatAuditVerify } from '../lib/queries.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const cliToken = 'edgessh_cli_' + 'B'.repeat(43);

function spawnCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (value) => { stdout += value; });
    child.stderr.on('data', (value) => { stderr += value; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('audit verify calls /api/audit/verify, exits 0 on valid chain and 4 with stderr notice on tampering', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  let valid = true;
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    const json = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/api/health') return json({ status: 'ok', authProvider: 'github' });
    if (request.url === '/api/auth/me') return json({ provider: 'github', account: { id: 'admin', username: 'administrator' } });
    if (request.url === '/api/audit/verify') {
      assert.equal(request.headers.authorization, `Bearer ${cliToken}`);
      return json(valid
        ? {
          valid: true, checked: 2, chained: 2, legacy: 0, trimmed: false, startSeq: 1, endSeq: 2, tampered: [],
          anchor: { bound: true, source: 'storage', seq: 2, hash: 'h2', matches: true },
        }
        : { valid: false, checked: 2, chained: 2, legacy: 0, trimmed: false, startSeq: 1, endSeq: 2, tampered: [{ id: 'a1', seq: 1, reason: 'hash_mismatch' }] });
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const login = await spawnCli(['--url', origin, 'login', '--token', cliToken], env);
  assert.equal(login.code, 0, login.stderr);

  const ok = await spawnCli(['audit', 'verify', '--json'], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stderr, '');
  const okBody = JSON.parse(ok.stdout);
  assert.equal(okBody.valid, true);
  assert.equal(okBody.checked, 2);
  assert.deepEqual(okBody.anchor, { bound: true, source: 'storage', seq: 2, hash: 'h2', matches: true });

  const human = await spawnCli(['audit', 'verify'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.equal(human.stderr, '');
  assert.match(human.stdout, /^Audit chain: valid/);
  assert.match(human.stdout, /Anchor: DO storage seq=2 matches/);

  valid = false;
  const tampered = await spawnCli(['audit', 'verify', '--json'], env);
  assert.equal(tampered.code, 4);
  assert.match(tampered.stderr, /Audit chain verification failed/);
  const tamperedBody = JSON.parse(tampered.stdout);
  assert.equal(tamperedBody.valid, false);
  assert.equal(tamperedBody.tampered[0].reason, 'hash_mismatch');
  assert.deepEqual(
    requests.filter((item) => item.url === '/api/audit/verify').map((item) => item.method),
    ['GET', 'GET', 'GET'],
  );
});

test('formatAuditVerify 输出锚定状态行（storage/d1/genesis/unavailable/未绑定）', () => {
  const base = { valid: true, checked: 2, chained: 2, legacy: 0, trimmed: false, startSeq: 1, endSeq: 2, head: { seq: 2, hash: 'h2' }, tampered: [] };
  assert.match(formatAuditVerify({ ...base, anchor: { bound: true, source: 'storage', seq: 2, hash: 'h2', matches: true } }), /Anchor: DO storage seq=2 matches/);
  assert.match(formatAuditVerify({ ...base, anchor: { bound: true, source: 'storage', seq: 2, hash: 'h2', matches: false } }), /Anchor: DO storage seq=2 MISMATCH/);
  assert.match(formatAuditVerify({ ...base, anchor: { bound: true, source: 'd1', seq: 2, hash: 'h2', matches: true } }), /Anchor: not anchored yet \(DO storage empty, D1 fallback seq=2\)/);
  assert.match(formatAuditVerify({ ...base, anchor: { bound: true, source: 'genesis', seq: 0, hash: '0', matches: true } }), /Anchor: not anchored yet \(genesis\)/);
  assert.match(formatAuditVerify({ ...base, anchor: { bound: true, source: 'unavailable', seq: null, hash: null, matches: true } }), /Anchor: unavailable \(DO unreachable\)/);
  assert.match(formatAuditVerify(base), /Anchor: not bound/);
});

test('audit verify exits 4 and reports legacy row count when unchained legacy rows fail verification', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-audit-legacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const server = createServer((request, response) => {
    const json = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/api/health') return json({ status: 'ok', authProvider: 'github' });
    if (request.url === '/api/auth/me') return json({ provider: 'github', account: { id: 'admin', username: 'administrator' } });
    if (request.url === '/api/audit/verify') {
      assert.equal(request.headers.authorization, `Bearer ${cliToken}`);
      return json({
        valid: false, needsAttention: true, reason: 'legacy_rows:2', checked: 2, chained: 2, legacy: 2,
        trimmed: false, startSeq: 1, endSeq: 2, tampered: [],
      });
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const login = await spawnCli(['--url', origin, 'login', '--token', cliToken], env);
  assert.equal(login.code, 0, login.stderr);

  const legacy = await spawnCli(['audit', 'verify', '--json'], env);
  assert.equal(legacy.code, 4);
  assert.match(legacy.stderr, /Audit chain verification failed/);
  assert.match(legacy.stderr, /legacy_rows:2/);
  const body = JSON.parse(legacy.stdout);
  assert.equal(body.valid, false);
  assert.equal(body.needsAttention, true);
  assert.equal(body.legacy, 2);
});

test('audit verify 参数校验在访问网络前失败：缺少/未知子命令与错误选项均退出 2', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-audit-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'missing.json') };
  for (const args of [
    ['audit'],
    ['audit', 'status'],
    ['audit', 'verify', '--record'],
    ['audit', 'verify', '--agent'],
    ['hosts', '--record'],
    ['status', '--record'],
  ]) {
    const result = await spawnCli(args, env);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /^edgessh: \[usage\]/);
  }
});

test('connect 仅在终端/exec 且 --record 显式开启时发送 record=true', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-cli-record-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env.EDGESSH_CONFIG;
  process.env.EDGESSH_CONFIG = join(directory, 'config.json');
  t.after(() => {
    if (previous === undefined) delete process.env.EDGESSH_CONFIG;
    else process.env.EDGESSH_CONFIG = previous;
  });
  const host = {
    id: '11111111-1111-4111-8111-111111111111', name: 'test', host: 'example.com', port: 22,
    username: 'root', authMethod: 'password', fingerprint: `SHA256:${'C'.repeat(43)}`,
  };
  const sent = [];
  const requests = [];
  const client = {
    origin: 'https://ssh.example.com',
    async request(path) {
      requests.push(path);
      if (path === '/api/connect') return { ticket: 'ticket', sessionId: 'session' };
      throw new Error(`unexpected request ${path}`);
    },
    async open() {
      return {
        send(message) { sent.push(message); },
        async until() {},
      };
    },
  };
  const baseOptions = { timeout: 60, 'max-output': 1024, 'max-stdin': 1024 };

  await connect(client, host, { ...baseOptions, record: true }, undefined, undefined);
  assert.equal(sent.at(-1).record, true);
  assert.equal('mode' in sent.at(-1), false);
  assert.equal(sent.at(-1).hostId, host.id);
  assert.equal(requests.every((path) => path === '/api/connect'), true);

  await connect(client, host, { ...baseOptions, record: true }, 'exec', 'true');
  assert.equal(sent.at(-1).record, true);
  assert.equal(sent.at(-1).mode, 'exec');

  await connect(client, host, { ...baseOptions }, undefined, undefined);
  assert.equal('record' in sent.at(-1), false);

  await connect(client, host, { ...baseOptions, record: true }, 'sftp', undefined);
  assert.equal('record' in sent.at(-1), false);
});

test('补全脚本包含 audit verify 与 --record', () => {
  assert.ok(CLI_COMMANDS.includes('audit'));
  assert.ok(CLI_OPTIONS.includes('--record'));
  for (const shell of COMPLETION_SHELLS) {
    const script = completionsScript(shell);
    assert.ok(script.includes('audit'), `${shell} missing audit`);
    assert.ok(script.includes('verify'), `${shell} missing verify`);
    assert.ok(script.includes(shell === 'fish' ? '-l record' : '--record'), `${shell} missing --record`);
  }
});
