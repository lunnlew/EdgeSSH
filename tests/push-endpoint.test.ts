import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isSupportedPushEndpointHost,
  validatePushEndpointValue,
} from '../src/notifications/push-endpoint.ts';

test('推送端点校验：主流浏览器推送服务 HTTPS endpoint 通过', () => {
  const valid = [
    'https://fcm.googleapis.com/fcm/send/abc123',
    'https://android.googleapis.com/gcm/send/legacy-token',
    'https://web.push.apple.com/QGx0ZXN0dG9rZW4',
    'https://updates.push.services.mozilla.com/wpush/v2/token-1',
    'https://wns2-bl2p.notify.windows.com/WNS/v3/abc?token=%2Bxyz',
    'https://db5p.notify.windows.com/w/?token=abc',
    'https://fcm.googleapis.com:443/fcm/send/explicit-default-port',
    'https://FCM.GOOGLEAPIS.COM/fcm/send/uppercase-host',
  ];
  for (const endpoint of valid) {
    const result = validatePushEndpointValue(endpoint);
    assert.equal(result.ok, true, `expected ${endpoint} to be accepted`);
    if (result.ok) {
      assert.equal(result.endpoint, endpoint);
      assert.equal(result.url.protocol, 'https:');
    }
  }
  // 主机白名单判断基于 URL 解析后的精确 hostname（精确匹配或点边界后缀），避免子串误导。
  for (const sample of [
    'https://fcm.googleapis.com/fcm/send/abc123',
    'https://android.googleapis.com/gcm/send/legacy-token',
    'https://web.push.apple.com/QGx0ZXN0dG9rZW4',
    'https://updates.push.services.mozilla.com/wpush/v2/token-1',
    'https://wns2-bl2p.notify.windows.com/WNS/v3/abc',
  ]) {
    const parsedHost = new URL(sample).hostname;
    assert.equal(isSupportedPushEndpointHost(parsedHost), true, `expected ${parsedHost} to be supported`);
  }
  assert.equal(isSupportedPushEndpointHost('fcm.googleapis.com'), true);
  assert.equal(isSupportedPushEndpointHost('web.push.apple.com'), true);
  assert.equal(isSupportedPushEndpointHost('fcm.googleapis.com.'), false);
  assert.equal(isSupportedPushEndpointHost('evilpush.apple.com'), false);
  assert.equal(isSupportedPushEndpointHost('push.apple.com.evil.example'), false);
  assert.equal(isSupportedPushEndpointHost('fcm.googleapis.com.evil.example'), false);
});

test('推送端点校验：任意 https 域名、未知服务与畸形地址均拒绝', () => {
  const cases: Array<[unknown, string]> = [
    ['https://evil.example.com/push', 'unsupported_host'],
    ['https://push.example.net/sub', 'unsupported_host'],
    ['https://fcm.googleapis.com.evil.example/fcm/send/x', 'unsupported_host'],
    ['https://evilfcm.googleapis.com/fcm/send/x', 'unsupported_host'],
    ['https://evilpush.apple.com/push', 'unsupported_host'],
    ['https://8.8.8.8/push', 'unsupported_host'],
    ['https://fcm.googleapis.com./fcm/send/trailing-dot', 'unsupported_host'],
    ['https://fcm.googleapis.com/fcm/send/x#fragment', 'fragment'],
    [null, 'invalid'],
    [undefined, 'invalid'],
    [123, 'invalid'],
    ['', 'invalid'],
    ['not a url', 'invalid'],
    ['https://fcm.googleapis.com/fcm/send/space here', 'invalid'],
    ['https://fcm.googleapis.com/fcm/send/new\nline', 'invalid'],
    [`https://fcm.googleapis.com/fcm/send/${'a'.repeat(4096)}`, 'invalid'],
  ];
  for (const [endpoint, reason] of cases) {
    const result = validatePushEndpointValue(endpoint);
    assert.equal(result.ok, false, `expected ${String(endpoint)} to be rejected`);
    if (!result.ok) assert.equal(result.reason, reason, `unexpected reason for ${String(endpoint)}`);
  }
});

test('推送端点校验：非 HTTPS、用户信息与非默认端口拒绝', () => {
  const cases: Array<[string, string]> = [
    ['http://fcm.googleapis.com/fcm/send/abc', 'insecure'],
    ['ws://fcm.googleapis.com/fcm/send/abc', 'insecure'],
    ['ftp://fcm.googleapis.com/fcm/send/abc', 'insecure'],
    ['https://user:pass@fcm.googleapis.com/fcm/send/abc', 'userinfo'],
    ['https://user@web.push.apple.com/token', 'userinfo'],
    ['https://fcm.googleapis.com:8443/fcm/send/abc', 'port'],
    ['https://web.push.apple.com:444/token', 'port'],
  ];
  for (const [endpoint, reason] of cases) {
    const result = validatePushEndpointValue(endpoint);
    assert.equal(result.ok, false, `expected ${endpoint} to be rejected`);
    if (!result.ok) assert.equal(result.reason, reason, `unexpected reason for ${endpoint}`);
  }
});

test('推送端点校验：内网、环回、链路本地、保留 IPv4/IPv6 与内部域名拒绝', () => {
  const endpoints = [
    'https://127.0.0.1/push',
    'https://0x7f.0.0.1/push',
    'https://%31%32%37%2e%30%2e%30%2e%31/push',
    'https://10.0.0.1/push',
    'https://172.16.0.1/push',
    'https://192.168.1.1/push',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.0.1/push',
    'https://0.0.0.0/push',
    'https://localhost/push',
    'https://app.localhost/push',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://service.internal/push',
    'https://[::1]/push',
    'https://[::]/push',
    'https://[fc00::1]/push',
    'https://[fd12:3456::1]/push',
    'https://[fe80::1]/push',
    'https://[2001:db8::1]/push',
    'https://[::ffff:127.0.0.1]/push',
  ];
  for (const endpoint of endpoints) {
    const result = validatePushEndpointValue(endpoint);
    assert.equal(result.ok, false, `expected ${endpoint} to be rejected`);
    if (!result.ok) {
      assert.equal(result.reason, 'private', `unexpected reason for ${endpoint}`);
      assert.match(result.message, /内网|保留地址/);
    }
  }
});
