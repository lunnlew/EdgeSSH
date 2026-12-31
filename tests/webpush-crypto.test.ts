import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WEBPUSH_MAX_PAYLOAD_BYTES,
  WEBPUSH_RECORD_SIZE,
  WEBPUSH_VAPID_TOKEN_SECONDS,
  base64UrlDecode,
  base64UrlEncode,
  buildVapidJwt,
  concatBytes,
  decodeUtf8,
  encodeWebPushPayload,
  encryptWebPush,
  encryptWebPushPayload,
  isWebPushEnabled,
  notifyWebPush,
  parseVapidConfig,
  sendWebPush,
  toBytes,
  utf8,
  webPushPublicConfig,
} from '../src/notifications/webpush.ts';

// RFC 8291 Appendix A 测试向量（换行仅用于文档排版，这里移除空白）。
const RFC8291 = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  authSecret: 'BTBZMqHH6r4Tts7J_aSIgg',
  header: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  ciphertext: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
} as const;

function jwkFromRawPrivate(privateKey: string, publicKey: string): JsonWebKey {
  const pub = base64UrlDecode(publicKey);
  return {
    kty: 'EC', crv: 'P-256',
    x: base64UrlEncode(pub.slice(1, 33)),
    y: base64UrlEncode(pub.slice(33, 65)),
    d: privateKey,
  };
}

/** 测试用接收端解密：反向执行 RFC 8291/8188 单记录解密。 */
async function decryptWebPush(body: Uint8Array, uaPrivate: string, uaPublic: string, authSecret: string): Promise<Uint8Array> {
  assert.ok(body.length > 86);
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16, false);
  assert.equal(rs, WEBPUSH_RECORD_SIZE);
  const idLength = body[20];
  assert.equal(idLength, 65);
  const senderPublic = body.slice(21, 86);
  const ciphertext = body.slice(86);
  const uaPubBytes = base64UrlDecode(uaPublic);
  const jwk = jwkFromRawPrivate(uaPrivate, uaPublic);
  const uaPrivateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const senderKey = await crypto.subtle.importKey('raw', senderPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = toBytes(await crypto.subtle.deriveBits({ name: 'ECDH', public: senderKey }, uaPrivateKey, 256));
  const hmac = async (key: Uint8Array, data: Uint8Array) => {
    const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return toBytes(await crypto.subtle.sign('HMAC', cryptoKey, data));
  };
  const expand = async (prk: Uint8Array, info: Uint8Array, length: number) =>
    (await hmac(prk, concatBytes(info, new Uint8Array([1])))).slice(0, length);
  const prkKey = await hmac(base64UrlDecode(authSecret), ecdhSecret);
  const ikm = await expand(prkKey, concatBytes(utf8('WebPush: info\0'), uaPubBytes, senderPublic), 32);
  const prk = await hmac(salt, ikm);
  const cek = await expand(prk, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await expand(prk, utf8('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const record = toBytes(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, ciphertext));
  assert.equal(record[record.length - 1], 0x02);
  return record.slice(0, -1);
}

async function generateVapidKeys(): Promise<{ env: Record<string, string>; publicJwk: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const x = base64UrlDecode(publicJwk.x!);
  const y = base64UrlDecode(publicJwk.y!);
  const publicKey = base64UrlEncode(concatBytes(new Uint8Array([0x04]), x, y));
  return {
    env: { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateJwk.d!, VAPID_SUBJECT: 'mailto:ops@example.com' },
    publicJwk,
  };
}

test('RFC 8291 Appendix A：aes128gcm 加密输出与测试向量字节一致', async () => {
  const plaintext = base64UrlDecode(RFC8291.plaintext);
  assert.equal(decodeUtf8(plaintext), 'When I grow up, I want to be a watermelon');
  const encrypted = await encryptWebPushPayload({
    plaintext,
    uaPublicKey: base64UrlDecode(RFC8291.uaPublic),
    authSecret: base64UrlDecode(RFC8291.authSecret),
    salt: base64UrlDecode(RFC8291.salt),
    senderPrivateKeyJwk: jwkFromRawPrivate(RFC8291.asPrivate, RFC8291.asPublic),
    senderPublicKey: base64UrlDecode(RFC8291.asPublic),
  });
  const expectedHeader = base64UrlDecode(RFC8291.header);
  const expectedCiphertext = base64UrlDecode(RFC8291.ciphertext);
  assert.equal(encrypted.length, 86 + expectedCiphertext.length);
  assert.deepEqual([...encrypted.slice(0, 86)], [...expectedHeader]);
  assert.deepEqual([...encrypted.slice(86)], [...expectedCiphertext]);
  assert.deepEqual([...encrypted], [...concatBytes(expectedHeader, expectedCiphertext)]);

  // 向量可被浏览器私钥解开。
  const decrypted = await decryptWebPush(encrypted, RFC8291.uaPrivate, RFC8291.uaPublic, RFC8291.authSecret);
  assert.equal(decodeUtf8(decrypted), 'When I grow up, I want to be a watermelon');
});

test('随机发送端密钥加密后可被订阅私钥解密，并校验载荷大小与格式边界', async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  )) as CryptoKeyPair;
  const uaPublicBytes = toBytes(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaPrivateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const uaPublic = base64UrlEncode(uaPublicBytes);
  const uaPrivate = uaPrivateJwk.d!;
  const authSecret = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const plaintext = utf8('{"title":"EdgeSSH 定时巡检","counts":{"offline":1}}');
  const encrypted = await encryptWebPush(plaintext, uaPublic, authSecret);
  assert.equal(encrypted.length, 86 + plaintext.length + 1 + 16);
  const decrypted = await decryptWebPush(encrypted, uaPrivate, uaPublic, authSecret);
  assert.deepEqual([...decrypted], [...plaintext]);

  await assert.rejects(() => encryptWebPushPayload({
    plaintext: new Uint8Array(WEBPUSH_RECORD_SIZE), uaPublicKey: uaPublicBytes, authSecret: base64UrlDecode(authSecret),
  }), /Payload too large/);
  await assert.rejects(() => encryptWebPush(plaintext, uaPublic, base64UrlEncode(new Uint8Array(15))), /Invalid auth secret/);
  await assert.rejects(() => encryptWebPush(plaintext, base64UrlEncode(new Uint8Array(64)), authSecret), /Invalid p256dh/);
  assert.throws(() => base64UrlDecode('not-base64!'), /Invalid base64url/);
});

test('VAPID JWT 符合 RFC 8292：ES256、aud 为端点 origin、exp≤24h、sub 为联系 URI', async () => {
  const { env, publicJwk } = await generateVapidKeys();
  const config = parseVapidConfig(env as any);
  assert.ok(config);
  const now = 1_800_000_000_000;
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc123';
  const token = await buildVapidJwt(config, endpoint, now);
  const [headerPart, payloadPart, signaturePart] = token.split('.');
  assert.equal(headerPart.split('.').length, 1);
  const header = JSON.parse(decodeUtf8(base64UrlDecode(headerPart)));
  const payload = JSON.parse(decodeUtf8(base64UrlDecode(payloadPart)));
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(payload, {
    aud: 'https://fcm.googleapis.com',
    exp: Math.floor(now / 1000) + WEBPUSH_VAPID_TOKEN_SECONDS,
    sub: 'mailto:ops@example.com',
  });
  assert.ok(WEBPUSH_VAPID_TOKEN_SECONDS <= 24 * 3600);
  const verifyKey = await crypto.subtle.importKey(
    'jwk', { kty: 'EC', crv: 'P-256', x: publicJwk.x!, y: publicJwk.y! },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
  );
  const valid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, verifyKey,
    base64UrlDecode(signaturePart), utf8(`${headerPart}.${payloadPart}`),
  );
  assert.equal(valid, true);
  assert.equal(base64UrlDecode(signaturePart).length, 64);

  // RFC 8292 示例 JWT 的形态与本实现一致（aud/exp/sub 三段声明）。
  const rfcToken = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.'
    + 'eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.'
    + 'i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA';
  const [rfcHeader, rfcPayload] = rfcToken.split('.');
  assert.deepEqual(JSON.parse(decodeUtf8(base64UrlDecode(rfcHeader))), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(decodeUtf8(base64UrlDecode(rfcPayload))), {
    aud: 'https://push.example.net', exp: 1453523768, sub: 'mailto:push@example.com',
  });

  // 未配置/格式错误时整体关闭；公钥配置不泄露私钥。
  assert.equal(isWebPushEnabled({}), false);
  assert.equal(isWebPushEnabled({ VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY }), false);
  assert.equal(isWebPushEnabled({ VAPID_PUBLIC_KEY: 'invalid', VAPID_PRIVATE_KEY: 'invalid' }), false);
  assert.deepEqual(webPushPublicConfig({}), { enabled: false });
  assert.deepEqual(webPushPublicConfig(env as any), { enabled: true, publicKey: env.VAPID_PUBLIC_KEY });
  assert.equal(parseVapidConfig({ VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, APP_ORIGIN: 'https://ssh.example.com' })?.subject, 'https://ssh.example.com');
});

test('未配置 VAPID 时 sendWebPush 静默跳过且不发起请求', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response('ok', { status: 201 });
  }) as typeof fetch;
  const result = await sendWebPush({}, {
    endpoint: 'https://fcm.googleapis.com/fcm/send/not-configured', p256dh: RFC8291.uaPublic, auth: RFC8291.authSecret,
  }, '{"title":"x"}', { fetchImpl });
  assert.equal(result.sent, false);
  assert.equal(result.skipped, 'not_configured');
  assert.equal(calls, 0);
});

test('发送前校验端点：非法/内网地址跳过、重定向拒绝且使用 redirect manual', async () => {
  const { env } = await generateVapidKeys();
  const p256dh = RFC8291.uaPublic;
  const auth = RFC8291.authSecret;

  // 绕过创建接口写入的历史订阅行/非法地址：发送前再次校验并跳过，不发起请求。
  for (const endpoint of [
    'https://evil.example.com/push',
    'https://127.0.0.1/push',
    'https://[::1]/push',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'http://fcm.googleapis.com/fcm/send/abc',
  ]) {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('ok', { status: 201 });
    }) as typeof fetch;
    const result = await sendWebPush(env as any, { endpoint, p256dh, auth }, '{"title":"x"}', { fetchImpl });
    assert.equal(result.sent, false, endpoint);
    assert.equal(result.skipped, 'invalid_endpoint', endpoint);
    assert.equal(calls, 0, endpoint);
  }

  // 合法主流端点：正常发送且禁止自动跟随重定向。
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc123';
  const requests: Array<{ url: string; init: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    requests.push({ url: String(url), init });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const sent = await sendWebPush(env as any, { endpoint, p256dh, auth }, '{"title":"x"}', { fetchImpl });
  assert.equal(sent.sent, true);
  assert.equal(sent.status, 201);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, endpoint);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.redirect, 'manual');

  // 3xx 不被跟随，也不视为成功或失效清理。
  let redirectCalls = 0;
  const redirectFetch = (async (_url: any, init: any) => {
    redirectCalls += 1;
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
  }) as typeof fetch;
  const redirected = await sendWebPush(env as any, { endpoint, p256dh, auth }, '{"title":"x"}', {
    fetchImpl: redirectFetch,
  });
  assert.equal(redirected.sent, false);
  assert.equal(redirected.status, 302);
  assert.equal(redirected.gone, false);
  assert.equal(redirected.skipped, 'redirect_blocked');
  assert.equal(redirectCalls, 1);

  // notifyWebPush 读取到历史非法端点时跳过该行，仅向合法端点发送且不抛出未捕获错误。
  const rows = [
    { id: 'bad', account_id: 'owner', endpoint: 'https://10.0.0.1/push', p256dh, auth },
    { id: 'good', account_id: 'owner', endpoint, p256dh, auth },
  ];
  const envWithDb = {
    ...env,
    DB: {
      prepare() {
        return {
          bind() { return this; },
          async all() { return { results: rows }; },
          async run() { return { meta: { changes: 0 } }; },
        };
      },
    },
  };
  let notifyCalls = 0;
  const notifyResult = await notifyWebPush(envWithDb as any, { title: 'x' }, {
    fetchImpl: (async (url: any) => {
      notifyCalls += 1;
      assert.equal(String(url), endpoint);
      return new Response(null, { status: 201 });
    }) as typeof fetch,
  });
  assert.deepEqual(notifyResult, { enabled: true, attempted: 2, sent: 1, failed: 0, removed: 0, gone: 0 });
  assert.equal(notifyCalls, 1);
});

test('encodeWebPushPayload 将超长正文截断到预算内，并保留计数与哈希字段', () => {
  const payload = {
    source: 'edgessh', event: 'cron.summary', title: 'EdgeSSH 定时巡检',
    body: '离线主机与证书临期摘要'.repeat(200),
    counts: { offline: 2, certExpiring: 1 }, hosts: ['0123456789abcdef'], timestamp: 1_800_000_000_000, url: '/',
  };
  const encoded = encodeWebPushPayload(payload);
  assert.equal(encoded.tooLarge, false);
  assert.ok(encoded.bytes.length <= WEBPUSH_MAX_PAYLOAD_BYTES);
  const parsed = JSON.parse(decodeUtf8(encoded.bytes));
  assert.deepEqual(parsed.counts, payload.counts);
  assert.deepEqual(parsed.hosts, payload.hosts);
  assert.equal(parsed.body.length < payload.body.length, true);
  const impossible = encodeWebPushPayload({ body: 'x', counts: { big: 'y'.repeat(WEBPUSH_MAX_PAYLOAD_BYTES + 100) } });
  assert.equal(impossible.tooLarge, true);
});
