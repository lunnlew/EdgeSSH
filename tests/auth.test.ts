import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessToken } from '../src/accounts/access-token.ts';
import { hasValidWebSocketOrigin, httpsRedirect, isProductionHttp } from '../src/http-security.ts';

test('Access JWT can fall back to the browser authorization cookie', async () => {
  const request = new Request('https://edgessh.example.workers.dev/api/auth/me', {
    headers: { Cookie: 'unrelated=value; CF_Authorization=not-a-jwt; another=value' },
  });
  assert.equal(accessToken(request), 'not-a-jwt');
});

test('missing Access header and cookie is reported as unauthenticated', async () => {
  const request = new Request('https://edgessh.example.workers.dev/api/auth/me');
  assert.equal(accessToken(request), null);
});

test('Access assertion header takes precedence over the browser cookie', async () => {
  const request = new Request('https://edgessh.example.workers.dev/api/auth/me', {
    headers: {
      'Cf-Access-Jwt-Assertion': 'header-token',
      Cookie: 'CF_Authorization=cookie-token',
    },
  });
  assert.equal(accessToken(request), 'header-token');
});

test('WebSocket upgrades require an explicit same-origin browser header', () => {
  const url = 'https://ssh.example.com/api/ssh';
  assert.equal(hasValidWebSocketOrigin(new Request(url)), false);
  assert.equal(hasValidWebSocketOrigin(new Request(url, { headers: { Origin: 'https://other.example.com' } })), false);
  assert.equal(hasValidWebSocketOrigin(new Request(url, { headers: { Origin: 'https://ssh.example.com' } })), true);
});

test('Wrangler 本地回环 HTTP 请求即使带有 CF-Connecting-IP 也不强制跳转 HTTPS', () => {
  const localUrls = [
    'http://localhost:8787/',
    'http://app.localhost:8787/',
    'http://127.0.0.1:8787/',
    'http://127.12.34.56:8787/',
    'http://[::1]:8787/',
    'http://[::ffff:127.0.0.1]:8787/',
  ];
  for (const url of localUrls) {
    assert.equal(
      isProductionHttp(new Request(url, { headers: { 'CF-Connecting-IP': '203.0.113.10' } })),
      false,
      url,
    );
  }
  assert.equal(isProductionHttp(new Request('http://localhost:8787/', {
    headers: { 'CF-Connecting-IP': '127.0.0.1' },
  })), false);
});

test('生产域名 HTTP 请求仍重定向到 HTTPS', () => {
  const request = new Request('http://ssh.example.com/workspace?x=1', {
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
  });
  assert.equal(isProductionHttp(request), true);
  const redirect = httpsRedirect(request);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('Location'), 'https://ssh.example.com/workspace?x=1');
  assert.equal(isProductionHttp(new Request('http://ssh.example.com/')), false);
  assert.equal(isProductionHttp(new Request('https://ssh.example.com/', {
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
  })), false);
});
