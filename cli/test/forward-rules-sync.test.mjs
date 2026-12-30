import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseForwardRulesBundle, serializeForwardRulesBundle, validateForwardRuleEntry } from '../lib/forward.mjs';

const cliToken = 'edgessh_cli_' + 'D'.repeat(43);
const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));
const HOST_UUID = '00000000-0000-4000-8000-000000000001';
const MISSING_UUID = '00000000-0000-4000-8000-000000000099';

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-forward-sync-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function cleanEnv(configPath) {
  const env = { ...process.env, EDGESSH_CONFIG: configPath };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  return env;
}

function runBin(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

async function startApi(initialRules = []) {
  const rules = initialRules.map(rule => ({ ...rule }));
  const requests = [];
  const listener = createHttpServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url });
      const json = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.url === '/api/health') return json(200, { authProvider: 'github' });
      if (request.url === '/api/hosts') return json(200, { hosts: [
        { id: HOST_UUID, name: 'prod', host: '10.0.0.1', port: 22, username: 'root', authMethod: 'publickey' },
      ] });
      if (request.url === '/api/forward-rules' && request.method === 'GET') return json(200, { rules });
      if (request.url === '/api/forward-rules/import' && request.method === 'POST') {
        const payload = JSON.parse(body || '{}');
        const results = payload.rules.map(entry => {
          if (entry.hostId !== HOST_UUID) return { name: entry.name, ok: false, error: '所选主机不存在，请刷新主机列表。' };
          const rule = { id: `id-${rules.length + 1}`, ...entry, updatedAt: Date.now() };
          rules.push(rule);
          return { name: entry.name, ok: true, id: rule.id };
        });
        const imported = results.filter(item => item.ok).length;
        return json(imported > 0 ? 201 : 200, { imported, results });
      }
      if (request.url.startsWith('/api/forward-rules/') && request.method === 'POST') {
        const entry = JSON.parse(body || '{}');
        const rule = { id: `id-${rules.length + 1}`, ...entry, updatedAt: Date.now() };
        rules.push(rule);
        return json(201, { rule });
      }
      return json(404, { error: 'not found' });
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {
    origin: `http://127.0.0.1:${listener.address().port}`,
    rules, requests,
    close: async () => { listener.closeAllConnections?.(); await new Promise(resolve => listener.close(resolve)); },
  };
}

test('forward rule bundle helpers validate entries and round-trip the v1 format', () => {
  const entry = validateForwardRuleEntry({ name: ' Web ', hostId: HOST_UUID, port: 8080, mode: 'trusted', host: 'prod', updatedAt: 123 });
  assert.deepEqual(entry, { name: 'Web', hostId: HOST_UUID, port: 8080, mode: 'trusted', host: 'prod', updatedAt: 123 });
  for (const bad of [
    { name: '', hostId: HOST_UUID, port: 8080, mode: 'trusted' },
    { name: 'x\n', hostId: HOST_UUID, port: 8080, mode: 'trusted' },
    { name: 'A'.repeat(81), hostId: HOST_UUID, port: 8080, mode: 'trusted' },
    { name: 'Web', hostId: 'not-a-host', port: 8080, mode: 'trusted' },
    { name: 'Web', hostId: HOST_UUID, port: 0, mode: 'trusted' },
    { name: 'Web', hostId: HOST_UUID, port: 8080, mode: 'other' },
  ]) assert.throws(() => validateForwardRuleEntry(bad), error => error.kind === 'usage');

  const bundle = parseForwardRulesBundle(serializeForwardRulesBundle([entry]));
  assert.equal(bundle.format, 'edgessh-forward-rules');
  assert.equal(bundle.version, 1);
  assert.equal(bundle.rules.length, 1);
  assert.equal(bundle.rules[0].name, 'Web');

  assert.throws(() => parseForwardRulesBundle('{"format":"edgessh-forward-rules","version":2,"rules":[]}'), error => error.kind === 'usage');
  assert.throws(() => parseForwardRulesBundle('not json'), error => error.kind === 'usage');
  assert.throws(() => parseForwardRulesBundle('{"format":"other","version":1,"rules":[entry]}'), error => error.kind === 'usage');
});

test('forward export pulls cloud rules into a validated interchange file', async t => {
  const directory = await tempDir(t);
  const configPath = join(directory, 'config.json');
  const env = cleanEnv(configPath);
  const api = await startApi([
    { id: 'r1', name: '开发服务', hostId: HOST_UUID, port: 8080, mode: 'trusted', updatedAt: 10 },
    { id: 'r2', name: '管理台', hostId: HOST_UUID, port: 3000, mode: 'isolated', updatedAt: 11 },
  ]);
  t.after(() => api.close());
  await writeFile(configPath, JSON.stringify({ origin: api.origin, tokens: { [api.origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });

  const file = join(directory, 'rules.json');
  const result = await runBin(['--url', api.origin, 'forward', 'export', file], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify({ ok: true, exported: 2, file }) + '\n');
  const bundle = parseForwardRulesBundle(await readFile(file, 'utf8'));
  assert.equal(bundle.rules.length, 2);
  assert.equal(bundle.rules[0].host, 'prod');
  assert.equal(bundle.rules[0].hostId, HOST_UUID);
  assert.equal(bundle.rules[0].port, 8080);
  assert.deepEqual(api.requests.map(request => request.url).filter(url => url === '/api/forward-rules'), ['/api/forward-rules']);

  const stdout = await runBin(['--url', api.origin, 'forward', 'export', '-'], env);
  assert.equal(stdout.status, 0, stdout.stderr);
  assert.equal(parseForwardRulesBundle(stdout.stdout).rules.length, 2);
});

test('forward import validates a bundle and creates cloud rules, failing per item', async t => {
  const directory = await tempDir(t);
  const configPath = join(directory, 'config.json');
  const env = cleanEnv(configPath);
  const api = await startApi();
  t.after(() => api.close());
  await writeFile(configPath, JSON.stringify({ origin: api.origin, tokens: { [api.origin]: cliToken }, knownHosts: {} }), { mode: 0o600 });

  const file = join(directory, 'import.json');
  await writeFile(file, serializeForwardRulesBundle([
    { name: '开发服务', hostId: HOST_UUID, port: 8080, mode: 'trusted' },
    { name: '越权服务', hostId: MISSING_UUID, port: 8080, mode: 'trusted' },
  ]));
  const result = await runBin(['--url', api.origin, 'forward', 'import', file], env);
  assert.equal(result.status, 4, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.imported, 1);
  assert.deepEqual(report.results.map(item => item.ok), [true, false]);
  assert.match(result.stderr, /failed item/);
  assert.equal(api.rules.length, 1);
  assert.equal(api.rules[0].name, '开发服务');

  const invalid = join(directory, 'invalid.json');
  await writeFile(invalid, '{"format":"edgessh-forward-rules","version":2,"rules":[]}');
  const bad = await runBin(['--url', api.origin, 'forward', 'import', invalid], env);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^edgessh: \[usage\] /);
  assert.equal(api.rules.length, 1);

  const missing = join(directory, 'missing.json');
  const missingRun = await runBin(['--url', api.origin, 'forward', 'import', missing], env);
  assert.equal(missingRun.status, 2);
  assert.match(missingRun.stderr, /^edgessh: \[usage\] /);
});

test('forward export/import reject bad arguments without contacting the API', async t => {
  const directory = await tempDir(t);
  const configPath = join(directory, 'config.json');
  const env = cleanEnv(configPath);
  await writeFile(configPath, JSON.stringify({ origin: 'https://ssh.example.com', knownHosts: {} }), { mode: 0o600 });
  const run = (args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });
  const result = run(['forward', 'export']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^edgessh: \[usage\] /);
});
