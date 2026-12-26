import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const bin = fileURLToPath(new URL('../bin.mjs', import.meta.url));

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args]);
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; });
    child.stderr.on('data', value => { stderr += value; });
    child.once('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

test('mkdir --parents/-p 在帮助中列出且只允许用于 mkdir', async () => {
  const help = await run(['--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /edgessh mkdir <host> <path> \[-p\][ ]+Create directory \(-p: create parents\)/);
  assert.match(help.stdout, /--parents, -p\s+mkdir: create missing parent directories/);

  for (const args of [['ls', '-p', 'host', '/tmp'], ['rm', '--parents', 'host', '/tmp/x'], ['find', 'host', '/tmp', '-p']]) {
    const result = await run(args);
    assert.equal(result.code, 1, `${args.join(' ')} should fail before connecting`);
    assert.match(result.stderr, /--parents is only valid with mkdir/);
  }
});

test('mkdir -p 仍要求准确的 mkdir 参数', async () => {
  const args = await run(['mkdir', '-p', 'host']);
  assert.equal(args.code, 1);
  assert.match(args.stderr, /Invalid command or arguments/);

  const extra = await run(['mkdir', '-p', 'host', '/tmp/a', '/tmp/b']);
  assert.equal(extra.code, 1);
  assert.match(extra.stderr, /Invalid command or arguments/);
});
