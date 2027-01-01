import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_OPTIONS, completionsScript } from '../lib/completions.mjs';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

async function run(t, args) {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-recursive-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, EDGESSH_CONFIG: join(directory, 'missing-config.json') };
  delete env.EDGESSH_TOKEN;
  delete env.EDGESSH_ACCESS_TOKEN;
  return spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 10_000 });
}

test('--recursive is limited to get/put and mutually exclusive with stdout downloads', async t => {
  for (const args of [
    ['ls', 'host', '/tmp', '--recursive'],
    ['exec', 'host', '--recursive', '--', 'ls'],
    ['hosts', '-r'],
    ['get', 'host', '/remote', '-', '--recursive'],
    ['get', 'host', '/remote', '-', '-r', '--force'],
  ]) {
    const result = await run(t, args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /^edgessh: \[usage\] /);
  }
  const other = await run(t, ['ls', 'host', '/tmp', '--recursive']);
  assert.match(other.stderr, /--recursive is only valid with get\/put/);
  const stdout = await run(t, ['get', 'host', '/remote', '-', '--recursive']);
  assert.match(stdout.stderr, /--recursive cannot be used when get writes to stdout/);
});

test('--recursive and -r are accepted by get/put and reach login before any transfer', async t => {
  for (const args of [
    ['get', 'host', '/remote', './local', '--recursive'],
    ['put', 'host', './local', '/remote', '-r'],
    ['get', 'host', '/remote', './local', '-r', '--json', '--force', '--preserve-mtime', '--retries', '2'],
  ]) {
    const result = await run(t, args);
    assert.equal(result.status, 3, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /Run edgessh login/);
  }
});

test('help and completions document --recursive', async t => {
  const help = await run(t, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--recursive, -r/);
  assert.match(help.stdout, /get <host> <remoteDir> <localDir> --recursive/);
  assert.match(help.stdout, /put <host> <localDir> <remoteDir> --recursive/);
  assert.match(help.stdout, /max 5000 files/);
  assert.ok(CLI_OPTIONS.includes('--recursive'));
  for (const shell of ['bash', 'zsh', 'fish']) {
    const script = completionsScript(shell);
    assert.match(script, /recursive/, `${shell} completion missing --recursive`);
  }
  assert.match(completionsScript('zsh'), /\{-r,--recursive\}/);
  assert.match(completionsScript('fish'), /-s r -l recursive/);
});
