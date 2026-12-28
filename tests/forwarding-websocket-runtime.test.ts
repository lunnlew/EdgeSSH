import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const sessionId = 'a'.repeat(64);
const origin = 'https://main.test';
const wsUrl = `${origin}/_forward/${sessionId}/ws?x=1`;
const clientKey = 'dGhlIHNhbXBsZSBub25jZQ==';

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface RuntimeSocket {
  accept(): void;
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

function trackSocket(socket: RuntimeSocket) {
  const state = {
    messages: [] as unknown[],
    close: null as { code?: number; reason?: string } | null,
    errors: 0,
  };
  socket.addEventListener('message', (event) => { state.messages.push(event.data); });
  socket.addEventListener('close', (event) => { state.close = { code: event.code, reason: event.reason }; });
  socket.addEventListener('error', () => { state.errors += 1; });
  socket.accept();
  return state;
}

function socketHeaders(extra: Record<string, string> = {}) {
  return {
    Upgrade: 'websocket', Connection: 'Upgrade', Origin: origin,
    'Sec-WebSocket-Key': clientKey, 'Sec-WebSocket-Version': '13',
    Cookie: `ef_${sessionId}_sid=ok; __Host-edgessh-session=main`,
    ...extra,
  };
}

async function withMiniflare(run: (mf: Miniflare) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'edgessh-forward-ws-'));
  const output = join(dir, 'worker.js');
  let mf: Miniflare | undefined;
  try {
    await build({
      entryPoints: [join(process.cwd(), 'tests/fixtures/forwarding-ws-worker.ts')],
      outfile: output,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      sourcemap: false,
    });
    const contents = await readFile(output, 'utf8');
    const options = {
      modules: true,
      script: contents,
      compatibilityDate: '2026-07-01',
      durableObjects: { SESSIONS: { className: 'TestDO', useSQLite: true } },
    };
    mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
    await run(mf);
  } finally {
    await mf?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

test('runtime proxies a WebSocket upgrade through WebSocketPair and the SSH channel bridge', async () => {
  await withMiniflare(async (mf) => {
    const setup = await mf.dispatchFetch(`${origin}/setup`);
    assert.equal(setup.status, 200);

    const response = await mf.dispatchFetch(wsUrl, { headers: socketHeaders({ 'Sec-WebSocket-Protocol': 'chat, superchat' }) });
    assert.equal(response.status, 101);
    assert.equal(response.headers.get('sec-websocket-protocol'), 'chat');
    const socket = response.webSocket as unknown as RuntimeSocket | null;
    assert.ok(socket);
    const client = trackSocket(socket!);

    await waitFor(() => client.messages.length >= 1);
    const info = JSON.parse(String(client.messages[0])) as { line: string; headers: Record<string, string> };
    assert.equal(info.line, 'GET /ws?x=1 HTTP/1.1');
    assert.equal(info.headers.host, '127.0.0.1:8080');
    assert.equal(info.headers.origin, 'http://127.0.0.1:8080');
    assert.equal(info.headers.cookie, 'sid=ok');
    assert.equal(info.headers.connection, 'Upgrade');
    assert.equal(info.headers.upgrade, 'websocket');
    assert.equal(info.headers['sec-websocket-protocol'], 'chat, superchat');
    assert.equal(info.headers['sec-websocket-version'], '13');
    assert.equal(info.headers['sec-websocket-extensions'], undefined);
    assert.equal(info.headers['x-forwarded-prefix'], `/_forward/${sessionId}`);
    assert.equal(info.headers['x-forwarded-host'], 'main.test');
    assert.equal(info.headers['x-forwarded-proto'], 'https');
    assert.equal(info.headers['x-preview-token'], undefined);
    assert.equal(info.headers['cf-connecting-ip'], undefined);

    socket.send('hello');
    await waitFor(() => client.messages.length >= 2);
    assert.equal(client.messages[1], 'echo:hello');

    socket.send(new Uint8Array([1, 2, 3]).buffer);
    await waitFor(() => client.messages.length >= 3);
    const binary = client.messages[2];
    const binaryBytes = binary instanceof ArrayBuffer ? new Uint8Array(binary) : new Uint8Array(binary as ArrayBufferView);
    assert.deepEqual([...binaryBytes], [1, 2, 3]);

    socket.send('server-close');
    await waitFor(() => client.close !== null);
    assert.equal(client.close?.code, 1000);
    assert.equal(client.close?.reason, 'server bye');
    assert.equal(client.errors, 0);
  });
});

test('runtime rejects cross-site WebSocket upgrades and terminates active sockets when the grant stops', async () => {
  await withMiniflare(async (mf) => {
    assert.equal((await mf.dispatchFetch(`${origin}/setup`)).status, 200);
    const crossSite = await mf.dispatchFetch(wsUrl, { headers: socketHeaders({ Origin: 'https://evil.test' }) });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.webSocket, null);
    const crossSiteFetch = await mf.dispatchFetch(wsUrl, { headers: socketHeaders({ 'Sec-Fetch-Site': 'cross-site' }) });
    assert.equal(crossSiteFetch.status, 403);
    const serviceWorker = await mf.dispatchFetch(wsUrl, { headers: socketHeaders({ 'Service-Worker': 'script' }) });
    assert.equal(serviceWorker.status, 403);

    const response = await mf.dispatchFetch(wsUrl, { headers: socketHeaders() });
    assert.equal(response.status, 101);
    const client = trackSocket(response.webSocket as unknown as RuntimeSocket);
    await waitFor(() => client.messages.length >= 1);
    const stopped = await mf.dispatchFetch(`${origin}/stop`);
    assert.equal(stopped.status, 200);
    await waitFor(() => client.close !== null);
    assert.equal(client.close?.code, 1001);
    assert.equal(client.close?.reason, 'forwarding stopped');

    const expired = await mf.dispatchFetch(wsUrl, { headers: socketHeaders() });
    assert.equal(expired.status, 410);
    assert.equal(expired.webSocket, null);
  });
});
