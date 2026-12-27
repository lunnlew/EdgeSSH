import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { KEXInitBuilder, parseKEXInit } from '../src/ssh/kex.ts';
import {
  HOST_CERTIFICATE_ALGORITHMS,
  hostCertificateSignatureAlgorithm,
  isHostCertificateAlgorithmCompatible,
  parseHostCaKey,
  parseSSHHostCertificateBlob,
} from '../src/ssh/host-certificate.ts';
import { verifyHostCertificate } from '../src/ssh/host-certificate-verify.ts';
import { parseConnectMessage } from '../src/types.ts';
import {
  createCertificateAuthority,
  generateHostCertificate,
  type CertificateKeyAlgorithm,
  type GeneratedHostCertificate,
} from './fixtures/ssh-certificates.ts';

const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = BigInt(NOW_MS / 1000);

function parseAndVerify(cert: GeneratedHostCertificate) {
  return verifyHostCertificate({
    certificate: parseSSHHostCertificateBlob(cert.certificateBlob),
    caKey: parseHostCaKey(cert.caPublicKey),
    hostname: 'host.example.com',
    nowMs: NOW_MS,
  });
}

test('parseHostCaKey accepts modern plain CA public keys and rejects certificates or legacy keys', () => {
  const kinds: CertificateKeyAlgorithm[] = ['ed25519', 'ecdsa-p256', 'ecdsa-p384', 'ecdsa-p521', 'rsa'];
  for (const kind of kinds) {
    const ca = createCertificateAuthority(kind);
    const parsed = parseHostCaKey(`  ${ca.publicKey}  `);
    assert.equal(parsed.type, ca.keyType, kind);
    assert.deepEqual(Buffer.from(parsed.blob), ca.blob, kind);
  }

  const cert = generateHostCertificate({ validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n });
  const wrongType = `ecdsa-sha2-nistp256 ${cert.hostPublicKeyBlob.toString('base64')}`;
  const legacyDsaBlob = Buffer.concat([
    Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-dss'),
  ]).toString('base64');
  for (const invalid of [
    '',
    '   ',
    `${cert.caPublicKey}\n${cert.caPublicKey}`,
    `@cert-authority *.example.com ${cert.caPublicKey}`,
    cert.certificate,
    `ssh-dss ${legacyDsaBlob}`,
    wrongType,
    'ssh-ed25519 not-base64!',
    `ssh-ed25519 ${Buffer.alloc(16).toString('base64')}`,
  ]) {
    assert.throws(() => parseHostCaKey(invalid), undefined, JSON.stringify(invalid));
  }
});

test('host certificates verify with Ed25519, ECDSA and RSA SHA-2 CA signatures', async () => {
  const ed25519Ca = createCertificateAuthority('ed25519');
  const ecdsaP256Ca = createCertificateAuthority('ecdsa-p256');
  const ecdsaP384Ca = createCertificateAuthority('ecdsa-p384');
  const ecdsaP521Ca = createCertificateAuthority('ecdsa-p521');
  const rsaCa = createCertificateAuthority('rsa');
  const cases: Array<{ label: string; cert: GeneratedHostCertificate }> = [
    { label: 'Ed25519 CA / Ed25519 host', cert: generateHostCertificate({ ca: ed25519Ca, validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'Ed25519 CA / ECDSA P-256 host', cert: generateHostCertificate({ ca: ed25519Ca, hostAlgorithm: 'ecdsa-p256', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'Ed25519 CA / ECDSA P-384 host', cert: generateHostCertificate({ ca: ed25519Ca, hostAlgorithm: 'ecdsa-p384', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'Ed25519 CA / RSA host', cert: generateHostCertificate({ ca: ed25519Ca, hostAlgorithm: 'rsa', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'ECDSA P-256 CA', cert: generateHostCertificate({ ca: ecdsaP256Ca, hostAlgorithm: 'ecdsa-p256', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'ECDSA P-384 CA', cert: generateHostCertificate({ ca: ecdsaP384Ca, hostAlgorithm: 'ed25519', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'ECDSA P-521 CA', cert: generateHostCertificate({ ca: ecdsaP521Ca, hostAlgorithm: 'ed25519', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'RSA CA / SHA-512', cert: generateHostCertificate({ ca: rsaCa, hostAlgorithm: 'rsa', signatureAlgorithm: 'rsa-sha2-512', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
    { label: 'RSA CA / SHA-256', cert: generateHostCertificate({ ca: rsaCa, hostAlgorithm: 'rsa', signatureAlgorithm: 'rsa-sha2-256', validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n }) },
  ];
  for (const { label, cert } of cases) {
    const parsed = parseSSHHostCertificateBlob(cert.certificateBlob);
    assert.equal(parsed.certType, cert.certType, label);
    assert.equal(parsed.keyType, cert.keyType, label);
    assert.deepEqual(Buffer.from(parsed.publicKeyBlob), cert.hostPublicKeyBlob, label);
    assert.equal(parsed.keyId, 'edgessh-host-test', label);
    assert.deepEqual(parsed.validPrincipals, ['host.example.com'], label);
    const fingerprint = `SHA256:${createHash('sha256').update(cert.hostPublicKeyBlob).digest('base64').replace(/=+$/, '')}`;
    assert.equal(cert.fingerprint, fingerprint, label);
    await assert.doesNotReject(() => parseAndVerify(cert), label);
  }
});

test('host certificate principal matching supports case, trailing dot and wildcards', async () => {
  const cert = generateHostCertificate({
    principals: ['*.example.com', 'db?.internal', 'Exact.Example'],
    validAfter: NOW_SECONDS - 60n,
    validBefore: NOW_SECONDS + 60n,
  });
  const parsed = parseSSHHostCertificateBlob(cert.certificateBlob);
  const caKey = parseHostCaKey(cert.caPublicKey);
  for (const hostname of ['web1.example.com', 'WEB2.Example.COM.', 'db1.internal', 'exact.example']) {
    await assert.doesNotReject(() => verifyHostCertificate({ certificate: parsed, caKey, hostname, nowMs: NOW_MS }), hostname);
  }
  for (const hostname of ['example.com', 'web1.example.net', 'db10.internal', 'other.example']) {
    await assert.rejects(() => verifyHostCertificate({ certificate: parsed, caKey, hostname, nowMs: NOW_MS }), /not valid for/, hostname);
  }
  const empty = generateHostCertificate({ principals: [], validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n });
  await assert.rejects(
    () => verifyHostCertificate({
      certificate: parseSSHHostCertificateBlob(empty.certificateBlob),
      caKey: parseHostCaKey(empty.caPublicKey),
      hostname: 'host.example.com',
      nowMs: NOW_MS,
    }),
    /not valid for/,
  );
});

test('host certificate validity window is enforced', async () => {
  const cert = generateHostCertificate({ validAfter: NOW_SECONDS, validBefore: NOW_SECONDS + 60n });
  const parsed = parseSSHHostCertificateBlob(cert.certificateBlob);
  const caKey = parseHostCaKey(cert.caPublicKey);
  await assert.doesNotReject(() => verifyHostCertificate({ certificate: parsed, caKey, hostname: 'host.example.com', nowMs: NOW_MS }));
  await assert.rejects(
    () => verifyHostCertificate({ certificate: parsed, caKey, hostname: 'host.example.com', nowMs: NOW_MS - 1000 }),
    /not yet valid/,
  );
  await assert.rejects(
    () => verifyHostCertificate({ certificate: parsed, caKey, hostname: 'host.example.com', nowMs: NOW_MS + 60_000 }),
    /expired/,
  );
  await assert.doesNotReject(() => verifyHostCertificate({ certificate: parsed, caKey, hostname: 'host.example.com', nowMs: NOW_MS + 59_000 }));
});

test('host certificate critical options are rejected and extensions are accepted', async () => {
  const withExtensions = generateHostCertificate({
    extensions: [{ name: 'permit-pty', data: '' }, { name: 'permit-port-forwarding', data: '' }],
    validAfter: NOW_SECONDS - 60n,
    validBefore: NOW_SECONDS + 60n,
  });
  await assert.doesNotReject(() => parseAndVerify(withExtensions));

  const withCritical = generateHostCertificate({
    criticalOptions: [{ name: 'force-command', data: '/bin/false' }],
    validAfter: NOW_SECONDS - 60n,
    validBefore: NOW_SECONDS + 60n,
  });
  await assert.rejects(() => parseAndVerify(withCritical), /critical option: force-command/);
});

test('host certificates reject wrong CA, bad signature, SHA-1 RSA signatures and user certs', async () => {
  const cert = generateHostCertificate({ validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n });
  const parsed = parseSSHHostCertificateBlob(cert.certificateBlob);
  const otherCa = createCertificateAuthority('ed25519');
  await assert.rejects(
    () => verifyHostCertificate({ certificate: parsed, caKey: parseHostCaKey(otherCa.publicKey), hostname: 'host.example.com', nowMs: NOW_MS }),
    /not signed by the configured CA key/,
  );

  const corrupted = generateHostCertificate({ corruptSignature: true, validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n });
  await assert.rejects(() => parseAndVerify(corrupted), /signature verification failed/);

  const rsaCa = createCertificateAuthority('rsa');
  const sha1 = generateHostCertificate({
    ca: rsaCa,
    hostAlgorithm: 'rsa',
    signatureAlgorithm: 'ssh-rsa',
    validAfter: NOW_SECONDS - 60n,
    validBefore: NOW_SECONDS + 60n,
  });
  await assert.rejects(() => parseAndVerify(sha1), /SHA-1 RSA host certificate signatures are not supported/);

  const userCert = generateHostCertificate({
    certificateType: 1,
    validAfter: NOW_SECONDS - 60n,
    validBefore: NOW_SECONDS + 60n,
  });
  assert.throws(() => parseSSHHostCertificateBlob(userCert.certificateBlob), /User SSH certificates cannot be used as host certificates/);
});

test('host certificate KEX algorithms are offered only when enabled', () => {
  const without = parseKEXInit(KEXInitBuilder.build(false, false)).hostKeyAlgorithms;
  assert.deepEqual(without, [
    'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256',
  ]);
  const withCerts = parseKEXInit(KEXInitBuilder.build(false, false, true)).hostKeyAlgorithms;
  assert.deepEqual(withCerts.slice(0, HOST_CERTIFICATE_ALGORITHMS.length), [...HOST_CERTIFICATE_ALGORITHMS]);
  assert.deepEqual(withCerts.slice(HOST_CERTIFICATE_ALGORITHMS.length), without);
  assert.equal(HOST_CERTIFICATE_ALGORITHMS.some((name) => name.includes('ssh-rsa-cert') && !name.includes('rsa-sha2')), false);
  assert.equal(isHostCertificateAlgorithmCompatible('rsa-sha2-512-cert-v01@openssh.com', 'ssh-rsa-cert-v01@openssh.com'), true);
  assert.equal(isHostCertificateAlgorithmCompatible('rsa-sha2-256-cert-v01@openssh.com', 'ssh-rsa-cert-v01@openssh.com'), true);
  assert.equal(isHostCertificateAlgorithmCompatible('ssh-ed25519-cert-v01@openssh.com', 'ecdsa-sha2-nistp256-cert-v01@openssh.com'), false);
  assert.equal(isHostCertificateAlgorithmCompatible('ssh-ed25519', 'ssh-ed25519-cert-v01@openssh.com'), false);
  assert.equal(hostCertificateSignatureAlgorithm('rsa-sha2-512-cert-v01@openssh.com'), 'rsa-sha2-512');
  assert.equal(hostCertificateSignatureAlgorithm('rsa-sha2-256-cert-v01@openssh.com'), 'rsa-sha2-256');
  assert.equal(hostCertificateSignatureAlgorithm('ssh-ed25519-cert-v01@openssh.com'), 'ssh-ed25519');
  assert.equal(hostCertificateSignatureAlgorithm('ssh-ed25519'), null);
});

test('parseConnectMessage validates hostCaKey for targets and jump hosts', () => {
  const ca = createCertificateAuthority('ed25519');
  const cert = generateHostCertificate({ validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n });
  const base = {
    type: 'connect' as const, host: 'host.example.com', port: 22, username: 'root',
    authMethod: 'password' as const, password: 'secret', cols: 120, rows: 40,
  };
  assert.equal(parseConnectMessage({ ...base, hostCaKey: `  ${ca.publicKey}  ` }).hostCaKey, ca.publicKey);
  assert.equal(parseConnectMessage({ ...base, hostCaKey: '' }).hostCaKey, undefined);
  assert.equal(parseConnectMessage({ ...base, hostCaKey: '   ' }).hostCaKey, undefined);

  const withJump = parseConnectMessage({
    ...base, host: '10.0.0.5',
    jump: {
      host: 'jump.example.com', port: 22, username: 'root', authMethod: 'password', password: 'jump-secret',
      hostCaKey: ca.publicKey,
    },
  });
  assert.equal(withJump.jump?.hostCaKey, ca.publicKey);
  assert.equal(withJump.hostCaKey, undefined);

  for (const hostCaKey of [cert.certificate, `${ca.publicKey}\n${ca.publicKey}`, '@cert-authority *.example.com ' + ca.publicKey, 42]) {
    assert.throws(() => parseConnectMessage({ ...base, hostCaKey }), /host CA key/i);
  }
  assert.throws(() => parseConnectMessage({
    ...base, host: '10.0.0.5',
    jump: { host: 'jump.example.com', port: 22, username: 'root', authMethod: 'password', password: 'x', hostCaKey: cert.certificate },
  }), /host CA key/i);
});

test('真实 workerd 支持主机证书解析与 CA 签名校验', async () => {
  const bundle = await build({
    stdin: { contents: `
      import { parseHostCaKey, parseSSHHostCertificateBlob } from './src/ssh/host-certificate.ts';
      import { verifyHostCertificate } from './src/ssh/host-certificate-verify.ts';
      export default { async fetch(request) {
        const { cases } = await request.json();
        const results = [];
        for (const item of cases) {
          try {
            const binary = atob(item.certificate);
            const blob = Uint8Array.from(binary, (char) => char.charCodeAt(0));
            await verifyHostCertificate({
              certificate: parseSSHHostCertificateBlob(blob),
              caKey: parseHostCaKey(item.caPublicKey),
              hostname: item.hostname,
              nowMs: item.nowMs,
            });
            results.push({ ok: true });
          } catch (error) {
            results.push({ ok: false, message: String(error) });
          }
        }
        return Response.json({ results });
      } };`,
    resolveDir: process.cwd(), loader: 'ts',
  }, bundle: true, format: 'esm', platform: 'neutral', write: false });
  const mf = new Miniflare({ workers: [{ config: {
    name: 'ssh-host-certificate-test', compatibilityDate: '2026-07-01',
    manifest: { mainModule: 'worker.js', modulesRoot: process.cwd(), modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
  } }] });
  try {
    const validWindow = { validAfter: NOW_SECONDS - 60n, validBefore: NOW_SECONDS + 60n };
    const otherCa = createCertificateAuthority('ed25519');
    const rsaCa = createCertificateAuthority('rsa');
    const cases = [
      { label: 'ed25519', expected: true, cert: generateHostCertificate({ ...validWindow }) },
      { label: 'ecdsa-p256', expected: true, cert: generateHostCertificate({ ...validWindow, ca: createCertificateAuthority('ecdsa-p256') }) },
      { label: 'ecdsa-p384', expected: true, cert: generateHostCertificate({ ...validWindow, ca: createCertificateAuthority('ecdsa-p384') }) },
      { label: 'ecdsa-p521', expected: true, cert: generateHostCertificate({ ...validWindow, ca: createCertificateAuthority('ecdsa-p521') }) },
      { label: 'rsa-sha2-512', expected: true, cert: generateHostCertificate({ ...validWindow, ca: rsaCa }) },
      { label: 'rsa-sha2-256', expected: true, cert: generateHostCertificate({ ...validWindow, ca: rsaCa, signatureAlgorithm: 'rsa-sha2-256' }) },
      { label: 'rsa-sha1', expected: false, cert: generateHostCertificate({ ...validWindow, ca: rsaCa, signatureAlgorithm: 'ssh-rsa' }) },
      { label: 'wrong-ca', expected: false, cert: generateHostCertificate({ ...validWindow }), caPublicKey: otherCa.publicKey },
    ];
    const response = await mf.dispatchFetch('https://test.example', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cases: cases.map((item) => ({
          label: item.label, certificate: item.cert.certificateBlob.toString('base64'),
          caPublicKey: item.caPublicKey ?? item.cert.caPublicKey, hostname: 'host.example.com', nowMs: NOW_MS,
        })),
      }),
    });
    assert.equal(response.status, 200);
    const { results } = await response.json() as { results: { ok: boolean; message?: string }[] };
    cases.forEach((item, index) => {
      assert.equal(results[index].ok, item.expected, `${item.label}: ${results[index].message ?? ''}`);
    });
  } finally {
    await mf.dispose();
  }
});
