import test from 'node:test';
import assert from 'node:assert/strict';
import previewWorker from '../src/preview-worker.ts';
import { PREVIEW_COOKIE } from '../src/forwarding/security.ts';

const sessionId = 'b'.repeat(64);
const token = '00000000-0000-4000-8000-000000000001';
const previewOrigin = 'https://preview.other.test';

function makeEnv() {
  const calls: Request[] = [];
  const env = {
    PREVIEW_ORIGIN: previewOrigin,
    SSH_SESSIONS: {
      idFromString(id: string) { return id; },
      get() {
        return { fetch(request: Request) { calls.push(request); return Promise.resolve(new Response('ok')); } };
      },
    },
  } as never;
  return { env, calls };
}

test('preview worker forwards WebSocket upgrades with cookie capability and strips forged internal headers', async () => {
  const { env, calls } = makeEnv();
  const controller = new AbortController();
  controller.abort();
  const request = new Request(`${previewOrigin}/ws?x=1`, {
    headers: {
      Cookie: `${PREVIEW_COOKIE}=${sessionId}.${token}; other=1`,
      Upgrade: 'websocket', Connection: 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13',
      Origin: previewOrigin,
      'x-preview-token': 'forged', 'x-preview-origin': 'https://evil.test', 'x-account-id': 'forged',
    },
    signal: controller.signal,
  });
  const response = await previewWorker.fetch(request, env);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  const forwarded = calls[0];
  assert.equal(forwarded.headers.get('x-preview-token'), token);
  assert.equal(forwarded.headers.get('x-preview-origin'), previewOrigin);
  assert.equal(forwarded.headers.get('x-preview-path'), '/ws?x=1');
  assert.equal(forwarded.headers.get('x-account-id'), null);
  assert.equal(forwarded.headers.get('upgrade'), 'websocket');
  assert.equal(forwarded.headers.get('connection'), 'Upgrade');
  assert.equal(forwarded.headers.get('sec-websocket-key'), 'dGhlIHNhbXBsZSBub25jZQ==');
  assert.equal(forwarded.signal.aborted, false);
  assert.equal(forwarded.body, null);
});

test('preview worker keeps HTTP signal forwarding, requires the preview cookie and rejects service workers', async () => {
  const { env, calls } = makeEnv();
  const plainController = new AbortController();
  plainController.abort();
  const plain = await previewWorker.fetch(new Request(`${previewOrigin}/page`, {
    headers: { Cookie: `${PREVIEW_COOKIE}=${sessionId}.${token}` },
    signal: plainController.signal,
  }), env);
  assert.equal(plain.status, 200);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[0].headers.get('x-preview-path'), '/page');

  const missing = await previewWorker.fetch(new Request(`${previewOrigin}/ws`, {
    headers: {
      Upgrade: 'websocket', Connection: 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13',
    },
  }), env);
  assert.equal(missing.status, 401);

  const serviceWorker = await previewWorker.fetch(new Request(`${previewOrigin}/ws`, {
    headers: {
      Cookie: `${PREVIEW_COOKIE}=${sessionId}.${token}`, 'Service-Worker': 'script',
    },
  }), env);
  assert.equal(serviceWorker.status, 403);
  assert.equal(calls.length, 1);
});
