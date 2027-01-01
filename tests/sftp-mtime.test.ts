import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtemp, open, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { download, upload } from '../cli/lib/transfer.mjs';

const bundle = await build({
  stdin: {
    contents: [
      "export { SFTPHandler } from './src/backend/sftp-handler.ts';",
      "export { SFTPStatusError } from './src/ssh/sftp.ts';",
      "export { applyRemoteMtime, isValidRemoteMtime } from './src/backend/sftp-mtime.ts';",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  SFTPHandler, SFTPStatusError: HandlerStatusError, applyRemoteMtime, isValidRemoteMtime,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

class UploadFakeClient {
  readonly setstatCalls: Array<{ path: string; attrs: Record<string, unknown> }> = [];
  readonly renames: Array<[string, string]> = [];
  readonly opened: Array<{ path: string; flags: number }> = [];
  setstatError: Error | null = null;
  statMtime = 1_700_000_000;

  async lstat() { throw new HandlerStatusError(2, 1, 'No such file', ''); }
  async openFile(path: string, flags: number) { this.opened.push({ path, flags }); return new Uint8Array([1]); }
  async closeHandle() { /* no-op */ }
  async rename(from: string, to: string) { this.renames.push([from, to]); }
  async setstat(path: string, attrs: Record<string, unknown>) {
    this.setstatCalls.push({ path, attrs });
    if (this.setstatError) throw this.setstatError;
  }
  async stat() { return { flags: 4, permissions: 0o100644, size: 0, mtime: this.statMtime }; }
  async removeFile() { /* no-op */ }
  dispose() { /* no-op */ }
}

function setup() {
  const client = new UploadFakeClient();
  const messages: Array<Record<string, any>> = [];
  const handler = new SFTPHandler(
    {} as any, async () => {}, (message: Record<string, any>) => messages.push(message), () => {},
  );
  (handler as any).client = client;
  (handler as any).ready = true;
  return { client, messages, handler };
}

test('mtime helper validates Unix seconds and treats SETSTAT failures as best-effort', async () => {
  assert.equal(isValidRemoteMtime(0), true);
  assert.equal(isValidRemoteMtime(0xffffffff), true);
  for (const value of [-1, 1.5, 0x1_0000_0000, '1', NaN, null, undefined]) {
    assert.equal(isValidRemoteMtime(value), false, String(value));
  }
  const calls: Array<{ path: string; attrs: Record<string, unknown> }> = [];
  let failure: Error | null = null;
  const client = {
    async setstat(path: string, attrs: Record<string, unknown>) {
      calls.push({ path, attrs });
      if (failure) throw failure;
    },
  };
  assert.equal(await applyRemoteMtime(client, '/a', 1_700_000_000), true);
  assert.deepEqual(calls, [{ path: '/a', attrs: { atime: 1_700_000_000, mtime: 1_700_000_000 } }]);
  assert.equal(await applyRemoteMtime(client, '/a', -5), false);
  assert.equal(calls.length, 1);
  failure = new Error('SETSTAT unsupported');
  assert.equal(await applyRemoteMtime(client, '/a', 1_700_000_000), false);
});

test('upload applies sourceMtime after atomic rename and reports the resulting mtime', async () => {
  const { client, messages, handler } = setup();
  await handler.startUpload('u1', '/root/new.txt', 0, false, undefined, {}, 1_650_000_000);
  assert.equal(messages.at(-1)!.type, 'sftp_upload_ready');
  await handler.finishUpload('u1');
  assert.equal(client.setstatCalls.length, 1);
  assert.deepEqual(client.setstatCalls[0], { path: '/root/new.txt', attrs: { atime: 1_650_000_000, mtime: 1_650_000_000 } });
  assert.equal(messages.at(-1)!.type, 'sftp_upload_complete');
  assert.equal(messages.at(-1)!.mtime, 1_700_000_000);
});

test('upload mtime preservation failure does not block completion; invalid sourceMtime rejected early', async () => {
  const { client, messages, handler } = setup();
  client.setstatError = new Error('Permission denied');
  await handler.startUpload('u2', '/root/new.txt', 0, false, undefined, {}, 1_650_000_000);
  await handler.finishUpload('u2');
  assert.equal(messages.at(-1)!.type, 'sftp_upload_complete');
  assert.equal(messages.some((message) => message.type === 'sftp_error'), false);
  assert.equal((handler as any).uploads.current, null);

  client.opened.length = 0;
  await handler.startUpload('u3', '/root/new.txt', 0, false, undefined, {}, -1);
  assert.equal(messages.at(-1)!.type, 'sftp_error');
  assert.match(messages.at(-1)!.message, /Invalid source modification time/);
  assert.equal(client.opened.length, 0);
});

test('CLI upload forwards source mtime by default and omits it with preserveMtime disabled', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-mtime-upload-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'source.txt');
  const file = await open(path, 'w');
  await file.writeFile('hello');
  await file.close();
  const fixed = new Date(1_660_000_000 * 1000);
  await utimes(path, fixed, fixed);

  const starts: Array<Record<string, any>> = [];
  const makeChannel = () => {
    let started: Record<string, any> | null = null;
    return {
      send(message: Record<string, any>) {
        if (message.type === 'sftp_upload_start') { started = message; starts.push(message); }
        else if (message.type === 'sftp_upload_end') { /* commit */ }
      },
      async until(type: string) {
        if (type === 'sftp_upload_ready') return { offset: 0, maxInFlightChunks: 1 };
        if (type === 'sftp_upload_progress') return { loaded: started?.size ?? 0 };
        if (type === 'sftp_upload_complete') return { type, path: started?.path, size: started?.size };
        throw new Error(`unexpected ${type}`);
      },
    };
  };
  await upload(makeChannel(), path, '/remote.txt', false);
  assert.equal(starts[0]!.sourceMtime, 1_660_000_000);
  assert.equal((await stat(path)).mtimeMs > 1_600_000_000_000, true);

  await upload(makeChannel(), path, '/remote.txt', false, false);
  assert.equal('sourceMtime' in starts[1]!, false);
});

test('CLI download restores local mtime by default and can disable it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-mtime-download-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = Buffer.from('download-content');
  const remoteMtime = 1_640_000_000;
  const channel = () => {
    const sent: Array<Record<string, any>> = [];
    return {
      sent,
      send(message: Record<string, any>) { sent.push(message); },
      async until(type: string, onMessage: (message: Record<string, any> | Buffer) => Promise<void>) {
        assert.equal(type, 'sftp_download_done');
        await onMessage({ type: 'sftp_download_start', filename: 'remote.txt', offset: 0, size: content.length, mtime: remoteMtime });
        await onMessage(content);
        return { type: 'sftp_download_done', size: content.length };
      },
    };
  };
  const local = join(directory, 'a.txt');
  await download(channel(), '/remote.txt', local, false);
  const preserved = await stat(local);
  assert.equal(Math.abs(preserved.mtimeMs - remoteMtime * 1000) < 2000, true);

  const localNoMtime = join(directory, 'b.txt');
  await download(channel(), '/remote.txt', localNoMtime, false, false);
  const plain = await stat(localNoMtime);
  assert.equal(plain.mtimeMs > remoteMtime * 1000 + 60_000, true);
});
