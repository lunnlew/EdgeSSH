import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { SSHAuth } from '../src/ssh/auth.ts';
import { parseSSHCertificate, SSH_RSA_SHA2_256_CERT, SSH_RSA_SHA2_512_CERT } from '../src/ssh/certificate.ts';
import { parseConnectMessage } from '../src/types.ts';
import {
  SSH_CERTIFICATE_VARIANTS,
  sshCertificateFixture,
  type SSHCertificateVariant,
} from './fixtures/ssh-certificates.ts';

function readSSHString(data: Uint8Array, offset: number): { value: Uint8Array; offset: number } {
  assert.ok(offset + 4 <= data.length, 'truncated SSH string length');
  const length = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset);
  offset += 4;
  assert.ok(offset + length <= data.length, 'truncated SSH string data');
  return { value: data.slice(offset, offset + length), offset: offset + length };
}

function utf8(data: Uint8Array): string {
  return new TextDecoder().decode(data);
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(arrays.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of arrays) {
    result.set(item, offset);
    offset += item.length;
  }
  return result;
}

function stripLeadingZeros(value: Uint8Array): Uint8Array {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  return value.slice(start);
}

function base64url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

interface ParsedRequest {
  requestAlgorithm: string;
  publicKeyBlob: Uint8Array;
  signatureAlgorithm: string;
  signature: Uint8Array;
  requestBody: Uint8Array;
}

function parseAuthRequest(request: Uint8Array): ParsedRequest {
  assert.equal(request[0], 50);
  let offset = 1;
  offset = readSSHString(request, offset).offset; // username
  offset = readSSHString(request, offset).offset; // service
  offset = readSSHString(request, offset).offset; // method
  assert.equal(request[offset++], 1);
  const algorithm = readSSHString(request, offset);
  offset = algorithm.offset;
  const publicKeyBlob = readSSHString(request, offset);
  offset = publicKeyBlob.offset;
  const requestBody = request.slice(0, offset);
  const signatureBlob = readSSHString(request, offset);
  assert.equal(signatureBlob.offset, request.length);
  const signatureAlgorithm = readSSHString(signatureBlob.value, 0);
  const signature = readSSHString(signatureBlob.value, signatureAlgorithm.offset);
  assert.equal(signature.offset, signatureBlob.value.length);
  return {
    requestAlgorithm: utf8(algorithm.value),
    publicKeyBlob: publicKeyBlob.value,
    signatureAlgorithm: utf8(signatureAlgorithm.value),
    signature: signature.value,
    requestBody,
  };
}

async function verifyAuthRequest(request: Uint8Array, publicKeyBlob: Uint8Array, sessionId: Uint8Array): Promise<boolean> {
  const parsed = parseAuthRequest(request);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, sessionId.length);
  const data = concatBytes(length, sessionId, parsed.requestBody);

  const keyTypeField = readSSHString(publicKeyBlob, 0);
  const type = utf8(keyTypeField.value);
  if (type === 'ssh-ed25519') {
    const pub = readSSHString(publicKeyBlob, keyTypeField.offset).value;
    const key = await crypto.subtle.importKey('raw', pub, 'Ed25519', false, ['verify']);
    return crypto.subtle.verify('Ed25519', key, parsed.signature, data);
  }
  if (type === 'ssh-rsa') {
    const e = readSSHString(publicKeyBlob, keyTypeField.offset);
    const n = readSSHString(publicKeyBlob, e.offset);
    const hash = parsed.signatureAlgorithm === 'rsa-sha2-512' ? 'SHA-512' : 'SHA-256';
    const key = await crypto.subtle.importKey('jwk', {
      kty: 'RSA', n: base64url(stripLeadingZeros(n.value)), e: base64url(stripLeadingZeros(e.value)), ext: true,
    }, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
    return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5', hash }, key, parsed.signature, data);
  }
  if (type.startsWith('ecdsa-sha2-')) {
    const curve = readSSHString(publicKeyBlob, keyTypeField.offset);
    const point = readSSHString(publicKeyBlob, curve.offset).value;
    const namedCurve = type === 'ecdsa-sha2-nistp256' ? 'P-256' : type === 'ecdsa-sha2-nistp384' ? 'P-384' : 'P-521';
    const hash = type === 'ecdsa-sha2-nistp256' ? 'SHA-256' : type === 'ecdsa-sha2-nistp384' ? 'SHA-384' : 'SHA-512';
    const coordBytes = namedCurve === 'P-256' ? 32 : namedCurve === 'P-384' ? 48 : 66;
    const key = await crypto.subtle.importKey('raw', point, { name: 'ECDSA', namedCurve }, false, ['verify']);
    const rField = readSSHString(parsed.signature, 0);
    const sField = readSSHString(parsed.signature, rField.offset);
    assert.equal(sField.offset, parsed.signature.length);
    const r = stripLeadingZeros(rField.value);
    const s = stripLeadingZeros(sField.value);
    const raw = new Uint8Array(coordBytes * 2);
    raw.set(r, coordBytes - r.length);
    raw.set(s, coordBytes * 2 - s.length);
    return crypto.subtle.verify({ name: 'ECDSA', hash }, key, raw, data);
  }
  throw new Error(`unexpected key type: ${type}`);
}

(Object.keys(SSH_CERTIFICATE_VARIANTS) as SSHCertificateVariant[])
  .filter((variant) => variant !== 'ed25519Host')
  .forEach((variant) => {
    const label = sshCertificateFixture(variant).label;
    const fixture = () => sshCertificateFixture(variant);

    test(`SSH 用户证书（${label}）: 解析、匹配私钥并生成可验证的认证请求`, async () => {
      const cert = fixture();
      const parsed = parseSSHCertificate(cert.certificate);
      assert.equal(parsed.keyType, cert.keyType);
      assert.equal(parsed.certType, cert.certType);
      assert.deepEqual(Buffer.from(parsed.publicKeyBlob), cert.publicKeyBlob);
      assert.deepEqual(Buffer.from(parsed.blob), cert.certificateBlob);
      assert.equal(parsed.keyId, 'edgessh-test');
      assert.deepEqual(parsed.validPrincipals, ['root']);

      const info = await SSHAuth.publicKeyInfo(cert.privateKeyPem, cert.passphrase, cert.certificate);
      assert.equal(info.publicKey, cert.publicKey);
      assert.equal(info.fingerprint, cert.fingerprint);

      const sessionId = crypto.getRandomValues(new Uint8Array(32));
      const request = await SSHAuth.buildPublicKeyAuthRequest(
        'root', cert.privateKeyPem, sessionId, ['rsa-sha2-512', 'rsa-sha2-256'], cert.passphrase, cert.certificate,
      );
      const parsedRequest = parseAuthRequest(request);
      assert.deepEqual(Buffer.from(parsedRequest.publicKeyBlob), cert.certificateBlob);
      if (cert.keyType === 'ssh-rsa') {
        assert.equal(parsedRequest.requestAlgorithm, SSH_RSA_SHA2_512_CERT);
        assert.equal(parsedRequest.signatureAlgorithm, 'rsa-sha2-512');
      } else {
        assert.equal(parsedRequest.requestAlgorithm, cert.certType);
        assert.equal(parsedRequest.signatureAlgorithm, cert.keyType);
      }
      assert.equal(await verifyAuthRequest(request, cert.publicKeyBlob, sessionId), true);
    });
  });

test('RSA 证书根据 server-sig-algs 选择 rsa-sha2-256 证书算法', async () => {
  const cert = sshCertificateFixture('rsa');
  const sessionId = new Uint8Array(32).fill(9);
  for (const [serverAlgs, expectedRequestAlgo, expectedSignatureAlgo] of [
    [['rsa-sha2-256'], SSH_RSA_SHA2_256_CERT, 'rsa-sha2-256'],
    [undefined, SSH_RSA_SHA2_256_CERT, 'rsa-sha2-256'],
  ] as const) {
    const request = await SSHAuth.buildPublicKeyAuthRequest(
      'root', cert.privateKeyPem, sessionId, serverAlgs as string[] | undefined, undefined, cert.certificate,
    );
    const parsed = parseAuthRequest(request);
    assert.equal(parsed.requestAlgorithm, expectedRequestAlgo);
    assert.equal(parsed.signatureAlgorithm, expectedSignatureAlgo);
    assert.equal(await verifyAuthRequest(request, cert.publicKeyBlob, sessionId), true);
  }
  await assert.rejects(
    () => SSHAuth.buildPublicKeyAuthRequest('root', cert.privateKeyPem, sessionId, ['ssh-rsa'], undefined, cert.certificate),
    /no_supported_rsa_signature_algorithm/,
  );
});

test('证书与私钥不匹配或使用主机证书时明确拒绝', async () => {
  const cert = sshCertificateFixture('ed25519');
  const other = sshCertificateFixture('ecdsaP256');
  const hostCert = sshCertificateFixture('ed25519Host');
  const sessionId = new Uint8Array(32).fill(1);

  await assert.rejects(() => SSHAuth.publicKeyInfo(other.privateKeyPem, undefined, cert.certificate), /certificate does not match the private key/);
  await assert.rejects(
    () => SSHAuth.buildPublicKeyAuthRequest('root', other.privateKeyPem, sessionId, undefined, undefined, cert.certificate),
    /certificate does not match the private key/,
  );
  assert.throws(() => parseSSHCertificate(hostCert.certificate), /Host SSH certificates/);
  await assert.rejects(() => SSHAuth.publicKeyInfo(hostCert.privateKeyPem, undefined, hostCert.certificate), /Host SSH certificates/);
  await assert.rejects(
    () => SSHAuth.buildPublicKeyAuthRequest('root', hostCert.privateKeyPem, sessionId, undefined, undefined, hostCert.certificate),
    /Host SSH certificates/,
  );
});

test('损坏的 OpenSSH 证书给出明确错误', () => {
  const cert = sshCertificateFixture('ed25519');
  const [type, blob] = cert.certificate.split(/\s+/);
  const raw = Buffer.from(blob, 'base64');
  const encode = (data: Buffer, header = type) => `${header} ${data.toString('base64')}`;

  assert.throws(() => parseSSHCertificate(''), /single certificate line/);
  assert.throws(() => parseSSHCertificate(`${cert.certificate}\n${cert.certificate}`), /single certificate line/);
  assert.throws(() => parseSSHCertificate(`${type} not-base64!`), /Base64/);
  assert.throws(() => parseSSHCertificate(`${type} AAAA`), /Malformed SSH certificate/);
  assert.throws(() => parseSSHCertificate(encode(Buffer.concat([raw, Buffer.from([0])]))), /Trailing data/);
  assert.throws(() => parseSSHCertificate(encode(raw.subarray(0, raw.length - 4))), /Malformed SSH certificate/);
  assert.throws(
    () => parseSSHCertificate(`-cert-v01@openssh.com ${blob}`),
    /Unsupported SSH certificate type/,
  );
  // 证书 blob 内部首字段是证书类型，必须与外层公钥行一致。
  const wrongHeader = Buffer.from(raw);
  const headerStart = 4;
  assert.equal(wrongHeader.subarray(headerStart, headerStart + type.length).toString('utf8'), type);
  wrongHeader[headerStart + type.length - 1] ^= 1;
  assert.throws(() => parseSSHCertificate(encode(wrongHeader)), /does not match its key header/);
});

test('parseConnectMessage 支持可选 SSH 证书并拒绝与密码或缺失私钥混用', () => {
  const cert = sshCertificateFixture('ed25519');
  const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
  const base = {
    type: 'connect' as const, host: 'host.example.com', port: 22, username: 'root',
    authMethod: 'publickey' as const, privateKey,
  };
  const parsed = parseConnectMessage({ ...base, certificate: `  ${cert.certificate}  ` });
  assert.equal(parsed.certificate, cert.certificate);
  assert.equal(parseConnectMessage({ ...base, certificate: '' }).certificate, undefined);
  assert.equal(parseConnectMessage({ ...base, certificate: '   ' }).certificate, undefined);

  const keychain = parseConnectMessage({
    type: 'connect', host: 'host.example.com', port: 22, username: 'root', authMethod: 'publickey',
    keychainId: crypto.randomUUID(), certificate: cert.certificate,
  });
  assert.equal(keychain.certificate, cert.certificate);

  for (const bad of [
    { certificate: `${cert.certificate.split(/\s+/)[0]}\n${cert.certificate.split(/\s+/)[1]}` },
    { certificate: 'ssh-dss-cert-v01@openssh.com AAAA' },
    { certificate: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
    { certificate: 123 },
    { certificate: ` ${'A'.repeat(70_000)}` },
  ]) {
    assert.throws(() => parseConnectMessage({ ...base, ...bad }), /Invalid SSH certificate/);
  }
  assert.throws(() => parseConnectMessage({
    type: 'connect', host: 'host.example.com', port: 22, username: 'root', authMethod: 'password', password: 'secret', certificate: cert.certificate,
  }), /certificate requires public-key authentication/);
  assert.throws(() => parseConnectMessage({
    type: 'connect', host: 'host.example.com', port: 22, username: 'root', authMethod: 'publickey', certificate: cert.certificate,
  }), /private key is required/);

  const jump = parseConnectMessage({
    type: 'connect', host: '10.0.0.5', port: 22, username: 'root', authMethod: 'publickey', privateKey,
    jump: {
      host: 'jump.example.com', port: 22, username: 'jump', authMethod: 'publickey', privateKey: privateKey.replace('AAAA', 'BBBB'),
      certificate: cert.certificate,
    },
  });
  assert.equal(jump.jump?.certificate, cert.certificate);
});

test('真实 workerd 支持 OpenSSH 用户证书解析与认证签名', async () => {
  const bundle = await build({
    stdin: { contents: `
      import { SSHAuth } from './src/ssh/auth.ts';
      export default { async fetch(request) {
        const { cases } = await request.json();
        const results = [];
        for (const item of cases) {
          const info = await SSHAuth.publicKeyInfo(item.privateKeyPem, undefined, item.certificate);
          const packet = await SSHAuth.buildPublicKeyAuthRequest(
            'root', item.privateKeyPem, new Uint8Array(32).fill(7), ['rsa-sha2-512', 'rsa-sha2-256'], undefined, item.certificate,
          );
          results.push({ ...info, signed: packet.length > 100 });
        }
        return Response.json({ results });
      } };`,
    resolveDir: process.cwd(), loader: 'ts',
  }, bundle: true, format: 'esm', platform: 'neutral', write: false });
  const mf = new Miniflare({ workers: [{ config: {
    name: 'ssh-certificate-test', compatibilityDate: '2026-07-01',
    manifest: { mainModule: 'worker.js', modulesRoot: process.cwd(), modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
  } }] });
  try {
    const certs = ['ed25519', 'ecdsaP256', 'rsa'].map((variant) => sshCertificateFixture(variant as SSHCertificateVariant));
    const response = await mf.dispatchFetch('https://test.example', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cases: certs.map((cert) => ({ privateKeyPem: cert.privateKeyPem, certificate: cert.certificate })) }),
    });
    assert.equal(response.status, 200);
    const { results } = await response.json() as { results: { publicKey: string; fingerprint: string; signed: boolean }[] };
    assert.equal(results.length, certs.length);
    results.forEach((result, index) => {
      assert.equal(result.publicKey, certs[index].publicKey, certs[index].label);
      assert.equal(result.fingerprint, certs[index].fingerprint, certs[index].label);
      assert.equal(result.signed, true, certs[index].label);
    });
  } finally {
    await mf.dispose();
  }
});
