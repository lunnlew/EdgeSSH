import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locateHost } from '../src/accounts/location.ts';
import { getMeshNodeStatus } from '../src/accounts/mesh.ts';

function jsonResponse(url: string, value: unknown, status = 200, contentType = 'application/json'): Response {
  const response = new Response(JSON.stringify(value), { status, headers: { 'Content-Type': contentType } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

test('location lookup falls back when ipwho is rate limited and one DNS family fails', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  const attempts: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    const target = new URL(url);
    if (target.hostname === 'cloudflare-dns.com' && target.searchParams.get('type') === 'A') {
      return jsonResponse(url, { Status: 0, Answer: [{ type: 1, data: '8.8.8.8' }] }, 200, 'application/dns-json');
    }
    if (target.hostname === 'cloudflare-dns.com' && target.searchParams.get('type') === 'AAAA') return new Response(null, { status: 503 });
    attempts.push(url);
    if (target.hostname === 'ipwho.is') return jsonResponse(url, { success: false, message: 'Rate limit exceeded' }, 429);
    return jsonResponse(url, {
      city: 'Mountain View', region: 'California', country: 'United States', country_code: 'us', latitude: '37.386', longitude: '-122.0838',
    });
  };

  assert.deepEqual(await locateHost('example.com'), {
    ip: '8.8.8.8', city: 'Mountain View', region: 'California', country: 'United States',
    countryCode: 'US', latitude: 37.386, longitude: -122.0838,
  });
  assert.equal(attempts.length, 2);
});

test('private targets never reach the location service', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('unexpected request'); };

  assert.equal(await locateHost('127.0.0.1'), null);
  assert.equal(await locateHost('100.96.0.3'), null);
  assert.equal(called, false);
});

test('Mesh node status resolves public origin IP and ignores private origin IPs', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  const nodeId = '11111111-2222-3333-4444-555555555555';
  const clientId = '01a2aab9-1ff0-11b6-8149-94fbd5339e62';
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith(`/warp_connector/${nodeId}`)) {
      return jsonResponse(url, { success: true, result: { id: nodeId, status: 'healthy', connections: [{ client_id: clientId }] } });
    }
    if (url.includes('/devices/registrations')) {
      return jsonResponse(url, { success: true, result: [{ virtual_ipv4: '100.96.0.3' }] });
    }
    if (url.endsWith(`/warp_connector/${nodeId}/connections`)) {
      return jsonResponse(url, { success: true, result: [{ conns: [
        { client_id: clientId, colo_name: 'FRA', origin_ip: '10.1.0.137' },
        { client_id: clientId, colo_name: 'FRA', origin_ip: '8.8.8.8' },
      ] }] });
    }
    throw new Error(`unexpected request: ${url}`);
  };

  const env = { MESH_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'test-account' } as never;
  const status = await getMeshNodeStatus(env, nodeId);
  assert.deepEqual(status, { status: 'healthy', meshIp: '100.96.0.3', originIp: '8.8.8.8', coloName: 'FRA' });
  assert.ok(urls.some((url) => url.endsWith(`/warp_connector/${nodeId}/connections`)));
});
