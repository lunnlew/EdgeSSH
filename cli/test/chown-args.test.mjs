import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

async function run(t, args) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-chown-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'missing-config.json') };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  return spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });
}

test('chown arguments validate numeric uid/gid before any network access', async (t) => {
  for (const args of [
    ['chown', 'host', '/tmp/file', 'abc'],
    ['chown', 'host', '/tmp/file', '4294967296'],
    ['chown', 'host', '/tmp/file', '1000', '-1'],
    ['chown', 'host', '/tmp/file'],
  ]) {
    const result = await run(t, args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /^edgessh: \[usage\] /);
  }
});

test('preserve-mtime flags are limited to get/put and mutually exclusive', async (t) => {
  const invalid = await run(t, ['ls', 'host', '/tmp', '--preserve-mtime']);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /only valid with get\/put/);

  const both = await run(t, ['put', 'host', '/tmp/a', '/tmp/b', '--preserve-mtime', '--no-preserve-mtime']);
  assert.equal(both.status, 2);
  assert.match(both.stderr, /Use either --preserve-mtime or --no-preserve-mtime/);

  const help = await run(t, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /edgessh chown <host> <path> <uid> \[gid\]/);
  assert.match(help.stdout, /--preserve-mtime/);
});
