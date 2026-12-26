import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const result = await build({
  stdin: {
    contents: "export * from './src/backend/sftp-handler.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SFTPHandler } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

class FakeClient {
  setstatCalls: Array<{ path: string; attrs: Record<string, unknown> }> = [];

  async setstat(path: string, attrs: Record<string, unknown>) {
    this.setstatCalls.push({ path, attrs });
  }

  dispose() { /* no-op */ }
}

function setup() {
  const client = new FakeClient();
  const messages: Array<Record<string, any>> = [];
  const handler = new SFTPHandler(
    {} as any,
    async () => { /* unused */ },
    (message: Record<string, any>) => messages.push(message),
    () => { /* unused */ },
  );
  (handler as any).client = client;
  (handler as any).ready = true;
  return { client, messages, handler };
}

test('chmod validates octal modes and calls SETSTAT permissions', async () => {
  const { client, messages, handler } = setup();
  await handler.chmod('c1', '/root/file', 0o640);
  assert.deepEqual(client.setstatCalls, [{ path: '/root/file', attrs: { permissions: 0o640 } }]);
  assert.deepEqual(messages.at(-1), { type: 'sftp_chmod_result', requestId: 'c1', path: '/root/file', mode: 0o640, success: true });
  await handler.chmod('c2', '/root/file', 0o4755);
  assert.equal(messages.at(-1)!.mode, 0o4755);
  for (const mode of [-1, 0o10000, 1.5, '644', Number.NaN]) {
    client.setstatCalls.length = 0;
    await handler.chmod('bad', '/root/file', mode as any);
    assert.equal(messages.at(-1)!.type, 'sftp_error');
    assert.match(messages.at(-1)!.message, /Invalid permission mode/);
    assert.equal(client.setstatCalls.length, 0);
  }
});
