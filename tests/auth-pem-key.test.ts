import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { SSHAuth } from '../src/ssh/auth.ts';
import { parseConnectMessage } from '../src/types.ts';
import { PEM_KEY_VARIANTS, PEM_PASSPHRASE, MISSING_OPENSSL, hasOpenSSL, legacyEncryptedPEM, opensslECNoPublicPEM, opensslEncryptedPKCS8, pemKeyFixture, type PEMKeyVariant } from './fixtures/pem-keys.ts';

/**
 * PEM / PKCS#8 私钥回归测试。夹具全部在运行时由 Node.js crypto 现生成，
 * 期望公钥和指纹同样由 Node.js 独立推导（见 ./fixtures/pem-keys.ts）。
 */

(Object.keys(PEM_KEY_VARIANTS) as PEMKeyVariant[]).forEach((variant) => {
  const { label } = pemKeyFixture(variant);
  const key = () => pemKeyFixture(variant);

  test(`PEM/PKCS#8 私钥（${label}）: 可解出公钥且指纹与独立推导一致`, async () => {
    const info = await SSHAuth.publicKeyInfo(key().pem, key().passphrase);
    assert.equal(info.publicKey, key().publicKey);
    assert.equal(info.fingerprint, key().fingerprint);
  });

  test(`PEM/PKCS#8 私钥（${label}）: 能生成完整的公钥认证请求`, async () => {
    const sessionId = new Uint8Array(32).fill(7);
    const request = await SSHAuth.buildPublicKeyAuthRequest('root', key().pem, sessionId, ['rsa-sha2-512', 'rsa-sha2-256'], key().passphrase);
    assert.ok(request.length > 0, 'request should not be empty');
  });

  if (key().passphrase) {
    test(`加密 PKCS#8 私钥（${label}）: 口令错误应明确报错`, async () => {
      await assert.rejects(() => SSHAuth.publicKeyInfo(key().pem, 'definitely-wrong'), /Incorrect private key passphrase/);
    });

    test(`加密 PKCS#8 私钥（${label}）: 未提供口令应提示需要口令`, async () => {
      await assert.rejects(() => SSHAuth.publicKeyInfo(key().pem), /provide its passphrase/i);
    });

    test(`加密 PKCS#8 私钥（${label}）: 行尾含空白也能解析`, async () => {
      const polluted = key().pem.split('\n').map((line) => (line.includes('-----') ? line : `${line}  `)).join('\n');
      const info = await SSHAuth.publicKeyInfo(polluted, key().passphrase);
      assert.equal(info.fingerprint, key().fingerprint);
    });
  }
});

test('PKCS#8 未加密私钥即使传入口令也能解析', async () => {
  const key = pemKeyFixture('rsaPkcs8');
  const info = await SSHAuth.publicKeyInfo(key.pem, 'unused-passphrase');
  assert.equal(info.fingerprint, key.fingerprint);
});

test('parseConnectMessage 放行 PEM / PKCS#8 私钥标记', () => {
  for (const marker of ['OPENSSH PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'PRIVATE KEY', 'ENCRYPTED PRIVATE KEY']) {
    const privateKey = `-----BEGIN ${marker}-----\nAAAA\n-----END ${marker}-----`;
    const parsed = parseConnectMessage({
      type: 'connect', host: 'host.example.com', port: 22, username: 'root',
      authMethod: 'publickey', privateKey,
    });
    assert.equal(parsed.privateKey, privateKey);
  }
});

test('parseConnectMessage 拒绝不支持的私钥格式', () => {
  assert.throws(() => parseConnectMessage({
    type: 'connect', host: 'host.example.com', port: 22, username: 'root',
    authMethod: 'publickey', privateKey: '-----BEGIN DSA PRIVATE KEY-----\nAAAA\n-----END DSA PRIVATE KEY-----',
  }), /A supported OpenSSH, PEM, or PKCS#8 private key is required/);
});

test('不支持的 PEM 标签给出明确错误', async () => {
  await assert.rejects(
    () => SSHAuth.publicKeyInfo('-----BEGIN DSA PRIVATE KEY-----\nAAAA\n-----END DSA PRIVATE KEY-----'),
    /Unsupported private key format: DSA PRIVATE KEY/,
  );
});

test('旧式 OpenSSL 加密 PEM（Proc-Type / DEK-Info）被明确拒绝', async () => {
  const pem = legacyEncryptedPEM();
  assert.match(pem, /Proc-Type:/);
  await assert.rejects(() => SSHAuth.publicKeyInfo(pem, 'legacy-pass'), /Legacy encrypted PEM private keys are not supported/);
});

test('不支持的 ECDSA 曲线给出明确错误', async () => {
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'secp256k1',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
  } as never) as unknown as { privateKey: string };
  await assert.rejects(() => SSHAuth.publicKeyInfo(pair.privateKey), /Unsupported ECDSA curve: 1\.3\.132\.0\.10/);
});

test('损坏的 PEM / PKCS#8 数据不会静默通过', async () => {
  const key = pemKeyFixture('ecSec1P256');
  const lines = key.pem.trim().split('\n');
  const corrupted = [...lines.slice(0, 2), 'AAAA', ...lines.slice(3)].join('\n');
  await assert.rejects(() => SSHAuth.publicKeyInfo(corrupted), /Malformed|Unsupported/);
  await assert.rejects(() => SSHAuth.publicKeyInfo('not a private key'), /Unsupported private key format/);
  await assert.rejects(
    () => SSHAuth.publicKeyInfo('-----BEGIN PRIVATE KEY-----\n!!!!\n-----END PRIVATE KEY-----'),
    /Malformed PEM private key Base64 data/,
  );
});

test('加密 PKCS#8 默认口令夹具可被解析（口令随机生成）', async () => {
  assert.ok(PEM_PASSPHRASE.length >= 8);
  const key = pemKeyFixture('ed25519Pkcs8Encrypted');
  const info = await SSHAuth.publicKeyInfo(key.pem, key.passphrase);
  assert.equal(info.publicKey, key.publicKey);
});

test('SEC1 私钥不含内嵌公钥时能从私钥推导公钥', async (context) => {
  if (!hasOpenSSL()) return context.skip(MISSING_OPENSSL);
  for (const curve of ['prime256v1', 'secp384r1', 'secp521r1']) {
    const key = opensslECNoPublicPEM(curve);
    assert.match(key.pem, /BEGIN EC PRIVATE KEY/);
    const info = await SSHAuth.publicKeyInfo(key.pem);
    assert.equal(info.publicKey, key.publicKey);
    assert.equal(info.fingerprint, key.fingerprint);
  }
});

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

function readSSHString(data: Uint8Array, offset: number): { value: Uint8Array; offset: number } {
  const length = new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0);
  offset += 4;
  return { value: data.slice(offset, offset + length), offset: offset + length };
}

function utf8(data: Uint8Array): string {
  return new TextDecoder().decode(data);
}

function stripLeadingZeros(data: Uint8Array): Uint8Array {
  let start = 0;
  while (start < data.length - 1 && data[start] === 0) start++;
  return data.subarray(start);
}

function base64url(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function verifyAuthRequest(request: Uint8Array, publicKeyBlob: Uint8Array, sessionId: Uint8Array): Promise<boolean> {
  assert.equal(request[0], 50);
  let offset = 1;
  offset = readSSHString(request, offset).offset; // username
  offset = readSSHString(request, offset).offset; // service
  offset = readSSHString(request, offset).offset; // method
  assert.equal(request[offset++], 1);
  offset = readSSHString(request, offset).offset; // request algorithm
  offset = readSSHString(request, offset).offset; // public key blob
  const requestBody = request.subarray(0, offset);
  const signatureBlob = readSSHString(request, offset);
  assert.equal(signatureBlob.offset, request.length);
  const signatureAlgorithm = readSSHString(signatureBlob.value, 0);
  const signature = readSSHString(signatureBlob.value, signatureAlgorithm.offset);
  assert.equal(signature.offset, signatureBlob.value.length);

  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, sessionId.length);
  const data = concatBytes(length, sessionId, requestBody);

  const keyType = readSSHString(publicKeyBlob, 0);
  const type = utf8(keyType.value);
  if (type === 'ssh-ed25519') {
    const pub = readSSHString(publicKeyBlob, keyType.offset).value;
    const key = await crypto.subtle.importKey('raw', pub, 'Ed25519', false, ['verify']);
    return crypto.subtle.verify('Ed25519', key, signature.value, data);
  }
  if (type === 'ssh-rsa') {
    const e = readSSHString(publicKeyBlob, keyType.offset);
    const n = readSSHString(publicKeyBlob, e.offset);
    const hash = utf8(signatureAlgorithm.value) === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
    const key = await crypto.subtle.importKey('jwk', {
      kty: 'RSA', n: base64url(stripLeadingZeros(n.value)), e: base64url(stripLeadingZeros(e.value)), ext: true,
    }, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
    return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5', hash }, key, signature.value, data);
  }
  if (type.startsWith('ecdsa-sha2-')) {
    const curve = readSSHString(publicKeyBlob, keyType.offset);
    const point = readSSHString(publicKeyBlob, curve.offset).value;
    const namedCurve = type === 'ecdsa-sha2-nistp256' ? 'P-256' : type === 'ecdsa-sha2-nistp384' ? 'P-384' : 'P-521';
    const hash = type === 'ecdsa-sha2-nistp256' ? 'SHA-256' : type === 'ecdsa-sha2-nistp384' ? 'SHA-384' : 'SHA-512';
    const coordBytes = namedCurve === 'P-256' ? 32 : namedCurve === 'P-384' ? 48 : 66;
    const key = await crypto.subtle.importKey('raw', point, { name: 'ECDSA', namedCurve }, false, ['verify']);
    const rField = readSSHString(signature.value, 0);
    const sField = readSSHString(signature.value, rField.offset);
    const r = stripLeadingZeros(rField.value);
    const s = stripLeadingZeros(sField.value);
    assert.equal(sField.offset, signature.value.length);
    const raw = new Uint8Array(coordBytes * 2);
    raw.set(r, coordBytes - r.length);
    raw.set(s, coordBytes * 2 - s.length);
    return crypto.subtle.verify({ name: 'ECDSA', hash }, key, raw, data);
  }
  throw new Error(`unexpected key type: ${type}`);
}

test('PEM / PKCS#8 私钥生成的认证请求签名可被对应公钥验证', async () => {
  for (const variant of ['rsaPkcs1', 'rsaPkcs8Encrypted', 'ecSec1P384', 'ecPkcs8P521', 'ed25519Pkcs8Encrypted'] as PEMKeyVariant[]) {
    const key = pemKeyFixture(variant);
    const sessionId = crypto.getRandomValues(new Uint8Array(32));
    const request = await SSHAuth.buildPublicKeyAuthRequest(
      'root', key.pem, sessionId, ['rsa-sha2-512', 'rsa-sha2-256'], key.passphrase,
    );
    const publicKeyBlob = Uint8Array.from(atob(key.publicKey.split(' ')[1]), (char) => char.charCodeAt(0));
    assert.equal(await verifyAuthRequest(request, publicKeyBlob, sessionId), true, variant);
  }
});

test('真实 workerd 支持 PEM / PKCS#8 私钥解析与签名', async () => {
  const bundle = await build({
    stdin: { contents: `
      import { SSHAuth } from './src/ssh/auth.ts';
      export default { async fetch(request) {
        const { cases } = await request.json();
        const results = [];
        for (const item of cases) {
          const info = await SSHAuth.publicKeyInfo(item.pem, item.passphrase);
          const packet = await SSHAuth.buildPublicKeyAuthRequest(
            'root', item.pem, new Uint8Array(32), ['rsa-sha2-512', 'rsa-sha2-256'], item.passphrase,
          );
          results.push({ ...info, signed: packet.length > 100 });
        }
        return Response.json({ results });
      } };`,
    resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const mf = new Miniflare({ workers: [{ config: {
    name: 'pem-key-test', compatibilityDate: '2026-07-01',
    manifest: { mainModule: 'worker.js', modulesRoot: process.cwd(), modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
  } }] });
  try {
    const variants: PEMKeyVariant[] = ['rsaPkcs1', 'rsaPkcs8Encrypted', 'ecSec1P256', 'ecSec1P384', 'ecPkcs8P521', 'ed25519Pkcs8', 'ed25519Pkcs8Encrypted'];
    const keys = variants.map((variant) => pemKeyFixture(variant));
    if (hasOpenSSL()) keys.push(opensslECNoPublicPEM('prime256v1'));
    const response = await mf.dispatchFetch('https://test.example', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cases: keys.map((key) => ({ pem: key.pem, passphrase: key.passphrase })) }),
    });
    assert.equal(response.status, 200);
    const { results } = await response.json() as { results: { publicKey: string; fingerprint: string; signed: boolean }[] };
    assert.equal(results.length, keys.length);
    results.forEach((result, index) => {
      assert.equal(result.publicKey, keys[index].publicKey, keys[index].label);
      assert.equal(result.fingerprint, keys[index].fingerprint, keys[index].label);
      assert.equal(result.signed, true, keys[index].label);
    });
  } finally {
    await mf.dispose();
  }
});

test('OpenSSL 生成的 PKCS#8：不同 PRF 与迭代次数', async (context) => {
  if (!hasOpenSSL()) return context.skip(MISSING_OPENSSL);
  const source = pemKeyFixture('ecPkcs8P256').pem;
  for (const options of [
    { prf: 'hmacWithSHA1', iterations: 1000 },
    { prf: 'hmacWithSHA256', cipher: 'aes-128-cbc', iterations: 5000 },
    { prf: 'hmacWithSHA512', cipher: 'aes-192-cbc', iterations: 3000 },
  ]) {
    const key = opensslEncryptedPKCS8(source, options);
    const info = await SSHAuth.publicKeyInfo(key.pem, key.passphrase);
    assert.equal(info.publicKey, key.publicKey, key.label);
    await assert.rejects(() => SSHAuth.publicKeyInfo(key.pem, 'wrong'), /Incorrect private key passphrase/);
  }
});
