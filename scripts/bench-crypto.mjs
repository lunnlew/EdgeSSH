/**
 * 纯 TS / WebCrypto 加密路径 CPU 基准（T-08）。
 *
 * 运行（Node >= 22.12，需要 --experimental-strip-types 才能直接加载 src/**\/*.ts）：
 *   node --experimental-strip-types scripts/bench-crypto.mjs
 *   node --experimental-strip-types scripts/bench-crypto.mjs --workerd   # 额外在本地 workerd（Miniflare）里测一遍
 *   node --experimental-strip-types scripts/bench-crypto.mjs --rounds-scan
 *   node --experimental-strip-types scripts/bench-crypto.mjs --json
 *
 * 夹具全部运行时现场生成（ssh-keygen / Node crypto），用完即删，不落盘任何长期私钥。
 * 输出为多次重复的中位数/平均值，并对照 Cloudflare Workers Free 每请求 10ms CPU 限制给出倍数。
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { aes } from '../src/ssh/aes.ts';
import { bcryptPbkdf } from '../src/ssh/bcrypt-pbkdf.ts';
import { SSHAESCTRCipher, SSHAESGCMCipher } from '../src/ssh/crypto.ts';
import { parseOpenSSHPrivateKeyEnvelope } from '../src/ssh/openssh-key.ts';
import { parsePEMPrivateKey } from '../src/ssh/pem-key.ts';
import { encryptHost, decryptHost } from '../src/accounts/crypto.ts';

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const WITH_WORKERD = args.has('--workerd');
const ROUNDS_SCAN = args.has('--rounds-scan');
const MIB = 1024 * 1024;
const FREE_CPU_MS = 10;

// ---------------------------------------------------------------- 工具函数

function readArgNumber(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((value) => value.startsWith(prefix));
  return hit ? Number(hit.slice(prefix.length)) : fallback;
}

async function bench(fn, { iterations = 15, warmup = 2, bytes } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const sum = times.reduce((acc, value) => acc + value, 0);
  const median = times[Math.floor(times.length / 2)];
  return {
    iterations,
    median,
    mean: sum / times.length,
    min: times[0],
    max: times[times.length - 1],
    ...(bytes ? { mbPerSec: bytes / MIB / (median / 1000) } : {}),
  };
}

function parseOpenSSHContainer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const raw = Buffer.from(b64, 'base64');
  const magic = Buffer.from('openssh-key-v1\0');
  if (!raw.subarray(0, magic.length).equals(magic)) throw new Error('not an OpenSSH private key');
  let offset = magic.length;
  const readString = () => {
    const length = raw.readUInt32BE(offset);
    offset += 4;
    const value = raw.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  const cipher = readString().toString('utf8');
  const kdf = readString().toString('utf8');
  const kdfOptions = readString();
  offset += 4; // number of keys
  readString(); // public key
  const privSection = new Uint8Array(readString());
  const saltLength = kdfOptions.readUInt32BE(0);
  const salt = new Uint8Array(kdfOptions.subarray(4, 4 + saltLength));
  const rounds = kdfOptions.readUInt32BE(4 + saltLength);
  return { cipher, kdf, salt, rounds, privSection };
}

function generateOpenSSHKey(typeArgs, cipher, comment = '') {
  const passphrase = 'bench-' + randomBytes(6).toString('hex');
  const directory = mkdtempSync(join(tmpdir(), 'edgessh-bench-key-'));
  const file = join(directory, 'id');
  try {
    // 显式指定 -a 16：任务基准取 rounds=16；部分新版 OpenSSH 的默认轮数已改为 24。
    execFileSync('ssh-keygen', [...typeArgs, '-Z', cipher, '-a', '16', '-N', passphrase, '-C', comment, '-f', file, '-q'], {
      stdio: 'ignore',
    });
    const pem = readFileSync(file, 'utf8').trim();
    return { pem, passphrase, ...parseOpenSSHContainer(pem) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function generateEncryptedPKCS8(algorithm, options = {}) {
  const passphrase = 'bench-' + randomBytes(6).toString('hex');
  const { iterations, prf = 'hmacWithSHA256', cipher = 'aes-256-cbc' } = options;
  const keyOptions = algorithm === 'rsa' ? { modulusLength: 2048 } : {};
  const unencrypted = generateKeyPairSync(algorithm, {
    ...keyOptions,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
  if (!iterations) {
    // Node 默认导出：PBES2 + PBKDF2-HMAC-SHA256 + 2048 次迭代。
    const encrypted = generateKeyPairSync(algorithm, {
      ...keyOptions,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher, passphrase },
    }).privateKey;
    return { pem: encrypted, passphrase };
  }
  const pem = execFileSync('openssl', [
    'pkcs8', '-topk8', '-outform', 'PEM', '-v2', cipher, '-v2prf', prf,
    '-iter', String(iterations), '-passout', `pass:${passphrase}`,
  ], { input: unencrypted, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
  return { pem, passphrase };
}

const OPENSSH_CIPHER_KEY_BYTES = { aes128: 16, aes192: 24, aes256: 32 };
function keyBytesForCipher(cipher) {
  return OPENSSH_CIPHER_KEY_BYTES[cipher.slice(0, 6)];
}

/** 用纯 TS aes-js 按 PKCS#7 加密，生成给定大小的 CBC 密文（用于单独测 AES-CBC 解密本身）。 */
function makePkcs7CbcCiphertext(key, iv, plaintextLength) {
  const plaintext = new Uint8Array(plaintextLength).fill(0x41);
  const padded = aes.padding.pkcs7.pad(plaintext);
  return { plaintext, ciphertext: new Uint8Array(new aes.ModeOfOperation.cbc(key, iv).encrypt(padded)) };
}

async function subtleImport(algorithm, key, usages) {
  return crypto.subtle.importKey('raw', key, algorithm, false, usages);
}

function formatMs(value) {
  if (value >= 100) return value.toFixed(1);
  if (value >= 10) return value.toFixed(2);
  if (value >= 1) return value.toFixed(3);
  return value.toFixed(4);
}

function verdict(median) {
  const ratio = median / FREE_CPU_MS;
  return `${ratio.toFixed(ratio < 10 ? 2 : 1)}× Free 10ms`;
}

function printTable(title, rows) {
  console.log(`\n=== ${title} ===`);
  console.log('项目 | 平均 ms | 中位 ms | 最小 ms | 吞吐/说明 | 对照 10ms CPU');
  console.log('--- | ---: | ---: | ---: | --- | ---');
  for (const row of rows) {
    const throughput = row.mbPerSec !== undefined
      ? `${row.mbPerSec.toFixed(1)} MiB/s`
      : (row.note ?? '');
    console.log(`${row.name} | ${formatMs(row.mean)} | ${formatMs(row.median)} | ${formatMs(row.min)} | ${throughput} | ${verdict(row.median)}`);
  }
}

// ---------------------------------------------------------------- Node 基准

async function runNodeBench() {
  const rows = [];
  const raw = {};

  // 1) OpenSSH 新格式加密私钥
  const opensshCtr = generateOpenSSHKey(['-t', 'ed25519'], 'aes256-ctr');
  const opensshCbc = generateOpenSSHKey(['-t', 'ed25519'], 'aes256-cbc');
  const opensshRsaCtr = generateOpenSSHKey(['-t', 'rsa', '-b', '2048'], 'aes256-ctr');
  raw.opensshRounds = opensshCtr.rounds;

  const ctrKeyBytes = keyBytesForCipher(opensshCtr.cipher);
  const ctrDerived = await bcryptPbkdf(opensshCtr.passphrase, opensshCtr.salt, ctrKeyBytes + 16, opensshCtr.rounds);
  const ctrKey = ctrDerived.slice(0, ctrKeyBytes);
  const ctrIv = ctrDerived.slice(ctrKeyBytes, ctrKeyBytes + 16);

  const cbcKeyBytes = keyBytesForCipher(opensshCbc.cipher);
  const cbcDerived = await bcryptPbkdf(opensshCbc.passphrase, opensshCbc.salt, cbcKeyBytes + 16, opensshCbc.rounds);
  const cbcKey = cbcDerived.slice(0, cbcKeyBytes);
  const cbcIv = cbcDerived.slice(cbcKeyBytes, cbcKeyBytes + 16);

  const bcryptIters = readArgNumber('bcrypt-iterations', 5);
  const bcrypt = await bench(
    () => bcryptPbkdf(opensshCtr.passphrase, opensshCtr.salt, 48, opensshCtr.rounds),
    { iterations: bcryptIters, warmup: 1 },
  );
  rows.push({ name: `bcrypt-pbkdf（rounds=${opensshCtr.rounds}，导出 48B，KDF 部分）`, ...bcrypt });

  if (ROUNDS_SCAN) {
    for (const rounds of [1, 2, 4, 8, 16]) {
      const result = await bench(
        () => bcryptPbkdf(opensshCtr.passphrase, opensshCtr.salt, 48, rounds),
        { iterations: rounds >= 8 ? 3 : 5, warmup: 1 },
      );
      rows.push({ name: `bcrypt-pbkdf（rounds=${rounds}，导出 48B）`, ...result });
    }
  }

  const ctrSubtleKey = await subtleImport('AES-CTR', ctrKey, ['encrypt', 'decrypt']);
  const ctrSection = opensshCtr.privSection;
  const aesKeyIters = readArgNumber('aes-iterations', 100);

  const pureCtrSection = await bench(
    () => new aes.ModeOfOperation.ctr(ctrKey, new aes.Counter(ctrIv)).decrypt(ctrSection),
    { iterations: aesKeyIters, warmup: 5, bytes: ctrSection.length },
  );
  const wcCtrSection = await bench(
    () => crypto.subtle.decrypt({ name: 'AES-CTR', counter: ctrIv, length: 128 }, ctrSubtleKey, ctrSection),
    { iterations: aesKeyIters, warmup: 5, bytes: ctrSection.length },
  );
  // 语义确认：WebCrypto 与纯 TS 逐字节一致
  const pureCtrOut = new aes.ModeOfOperation.ctr(ctrKey, new aes.Counter(ctrIv)).decrypt(ctrSection);
  const wcCtrOut = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: ctrIv, length: 128 }, ctrSubtleKey, ctrSection));
  raw.opensshCtrAesEqual = Buffer.compare(Buffer.from(pureCtrOut), Buffer.from(wcCtrOut)) === 0;

  const pureCbcSection = await bench(
    () => new aes.ModeOfOperation.cbc(cbcKey, cbcIv).decrypt(opensshCbc.privSection),
    { iterations: aesKeyIters, warmup: 5, bytes: opensshCbc.privSection.length },
  );

  const opensshCtrParseIters = readArgNumber('openssh-iterations', 5);
  const opensshCtrFull = await bench(
    () => parseOpenSSHPrivateKeyEnvelope(opensshCtr.pem, opensshCtr.passphrase),
    { iterations: opensshCtrParseIters, warmup: 1 },
  );
  rows.push({ name: `OpenSSH 加密私钥完整解析（ed25519 · aes256-ctr，${ctrSection.length}B 私钥段）`, ...opensshCtrFull });

  const opensshRsaParseIters = readArgNumber('openssh-iterations', 5);
  const opensshRsaCtrFull = await bench(
    () => parseOpenSSHPrivateKeyEnvelope(opensshRsaCtr.pem, opensshRsaCtr.passphrase),
    { iterations: opensshRsaParseIters, warmup: 1 },
  );
  rows.push({ name: `OpenSSH 加密私钥完整解析（RSA-2048 · aes256-ctr，${opensshRsaCtr.privSection.length}B 私钥段）`, ...opensshRsaCtrFull });

  const opensshCbcFull = await bench(
    () => parseOpenSSHPrivateKeyEnvelope(opensshCbc.pem, opensshCbc.passphrase),
    { iterations: opensshCtrParseIters, warmup: 1 },
  );
  rows.push({ name: `OpenSSH 加密私钥完整解析（ed25519 · aes256-cbc，${opensshCbc.privSection.length}B 私钥段）`, ...opensshCbcFull });

  rows.push({ name: `OpenSSH aes256-ctr 私钥段 AES 解密：纯 TS aes-js（${ctrSection.length}B）`, ...pureCtrSection, note: `${ctrSection.length} B/次` });
  rows.push({ name: `OpenSSH aes256-ctr 私钥段 AES 解密：WebCrypto AES-CTR（${ctrSection.length}B）`, ...wcCtrSection, note: `${ctrSection.length} B/次` });
  rows.push({ name: `OpenSSH aes256-cbc 私钥段 AES 解密：纯 TS aes-js（${opensshCbc.privSection.length}B，自定义填充）`, ...pureCbcSection, note: `${opensshCbc.privSection.length} B/次` });

  // 2) SSH 传输加密（1 MiB）
  const transportKey = randomBytes(16);
  const transportIv = randomBytes(16);
  const payload = new Uint8Array(MIB);
  crypto.getRandomValues(payload.subarray(0, 65536));
  const transportIters = readArgNumber('transport-iterations', 7);

  const ctrInit = await bench(async () => {
    const cipher = new SSHAESCTRCipher(transportKey, transportIv);
    await cipher.init();
  }, { iterations: 100, warmup: 3 });
  rows.push({ name: 'SSHAESCTRCipher.init（AES-128-CTR importKey）', ...ctrInit, note: '单次初始化' });

  const ctrCipher = new SSHAESCTRCipher(transportKey, transportIv);
  await ctrCipher.init();
  const ctrEnc = await bench(() => ctrCipher.encrypt(payload), { iterations: transportIters, warmup: 1, bytes: MIB });
  const ctrCipher2 = new SSHAESCTRCipher(transportKey, transportIv);
  await ctrCipher2.init();
  const ctrCiphertext = await ctrCipher2.encrypt(payload);
  const ctrDec = await bench(() => ctrCipher2.decrypt(ctrCiphertext), { iterations: transportIters, warmup: 1, bytes: MIB });
  rows.push({ name: 'SSHAESCTRCipher.encrypt 1 MiB（WebCrypto）', ...ctrEnc });
  rows.push({ name: 'SSHAESCTRCipher.decrypt 1 MiB（WebCrypto）', ...ctrDec });

  const gcmInit = await bench(async () => {
    const cipher = new SSHAESGCMCipher(randomBytes(16), randomBytes(12));
    await cipher.init();
  }, { iterations: 100, warmup: 3 });
  rows.push({ name: 'SSHAESGCMCipher.init（AES-128-GCM importKey）', ...gcmInit, note: '单次初始化' });
  const gcmCipher = new SSHAESGCMCipher(randomBytes(16), randomBytes(12));
  await gcmCipher.init();
  const gcmEnc = await bench(() => gcmCipher.encrypt(payload), { iterations: transportIters, warmup: 1, bytes: MIB });
  const gcmCipher2 = new SSHAESGCMCipher(randomBytes(16), randomBytes(12));
  await gcmCipher2.init();
  const gcmCiphertext = await gcmCipher2.encrypt(payload);
  const gcmDec = await bench(() => gcmCipher2.decrypt(gcmCiphertext), { iterations: transportIters, warmup: 1, bytes: MIB });
  rows.push({ name: 'SSHAESGCMCipher.encrypt 1 MiB（WebCrypto）', ...gcmEnc });
  rows.push({ name: 'SSHAESGCMCipher.decrypt 1 MiB（WebCrypto）', ...gcmDec });

  const bigCtrKey = randomBytes(16);
  const bigCtrIv = randomBytes(16);
  const pureBigCtrEnc = await bench(
    () => new aes.ModeOfOperation.ctr(bigCtrKey, new aes.Counter(bigCtrIv)).encrypt(payload),
    { iterations: 3, warmup: 1, bytes: MIB },
  );
  rows.push({ name: '纯 TS aes-js CTR 1 MiB（对照：未用于传输）', ...pureBigCtrEnc });

  // 3) PKCS#8 / PEM 加密私钥（PBES2 + PBKDF2 + AES-CBC）
  const pkcs8Ed = generateEncryptedPKCS8('ed25519');
  const pkcs8Rsa = generateEncryptedPKCS8('rsa');
  const pkcs8Rsa100k = generateEncryptedPKCS8('rsa', { iterations: 100000 });
  const pkcs8Iters = readArgNumber('pkcs8-iterations', 15);
  const pkcs8EdParse = await bench(
    () => parsePEMPrivateKey(pkcs8Ed.pem, 'ENCRYPTED PRIVATE KEY', pkcs8Ed.passphrase),
    { iterations: pkcs8Iters, warmup: 2 },
  );
  rows.push({ name: '加密 PKCS#8 解析（ed25519 · AES-256-CBC · PBKDF2 2048×SHA-256）', ...pkcs8EdParse });
  const pkcs8RsaParse = await bench(
    () => parsePEMPrivateKey(pkcs8Rsa.pem, 'ENCRYPTED PRIVATE KEY', pkcs8Rsa.passphrase),
    { iterations: pkcs8Iters, warmup: 2 },
  );
  rows.push({ name: '加密 PKCS#8 解析（RSA-2048 · AES-256-CBC · PBKDF2 2048×SHA-256）', ...pkcs8RsaParse });

  // PBKDF2 单独计时（与 Node 默认导出一致的 2048 次 SHA-256）
  const pbkdf2Key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pkcs8Ed.passphrase), 'PBKDF2', false, ['deriveBits']);
  const pbkdf2 = await bench(
    () => crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: new Uint8Array(16), iterations: 2048, hash: 'SHA-256' },
      pbkdf2Key, 256,
    ),
    { iterations: pkcs8Iters, warmup: 2 },
  );
  rows.push({ name: 'PBKDF2-HMAC-SHA256（2048 次，派生 32B，等效 KDF 部分）', ...pbkdf2 });

  const pkcs8Rsa100kParse = await bench(
    () => parsePEMPrivateKey(pkcs8Rsa100k.pem, 'ENCRYPTED PRIVATE KEY', pkcs8Rsa100k.passphrase),
    { iterations: 3, warmup: 1 },
  );
  rows.push({ name: '加密 PKCS#8 解析（RSA-2048 · AES-256-CBC · PBKDF2 100000×SHA-256）', ...pkcs8Rsa100kParse });

  // AES-CBC 解密本身：纯 TS vs WebCrypto（以 48B ed25519 与 1232B RSA 典型密文长度）
  const cbcSampleKey = randomBytes(32);
  const cbcSampleIv = randomBytes(16);
  const cbcCtxSubtleKey = await subtleImport('AES-CBC', cbcSampleKey, ['decrypt']);
  // ed25519 PKCS#8 明文字节约 48B，密文 64B；RSA-2048 明文约 1218B，密文 1232B
  for (const [label, plaintextLength] of [['64B（ed25519 典型）', 48], ['1232B（RSA-2048 典型）', 1218]]) {
    const { plaintext, ciphertext } = makePkcs7CbcCiphertext(cbcSampleKey, cbcSampleIv, plaintextLength);
    const pure = await bench(
      () => new aes.ModeOfOperation.cbc(cbcSampleKey, cbcSampleIv).decrypt(ciphertext),
      { iterations: aesKeyIters, warmup: 5, bytes: ciphertext.length },
    );
    const wc = await bench(
      () => crypto.subtle.decrypt({ name: 'AES-CBC', iv: cbcSampleIv }, cbcCtxSubtleKey, ciphertext),
      { iterations: aesKeyIters, warmup: 5, bytes: ciphertext.length },
    );
    const wcPlain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: cbcSampleIv }, cbcCtxSubtleKey, ciphertext));
    raw.pkcs8CbcEqual = raw.pkcs8CbcEqual !== false && Buffer.compare(Buffer.from(wcPlain), Buffer.from(plaintext)) === 0;
    rows.push({ name: `AES-CBC 解密 ${label}：纯 TS aes-js（${ciphertext.length}B）`, ...pure, note: `${ciphertext.length} B/次` });
    rows.push({ name: `AES-CBC 解密 ${label}：WebCrypto AES-CBC（${ciphertext.length}B）`, ...wc, note: `${ciphertext.length} B/次` });
  }

  // 4) 每账户加密元数据索引（S-1）：200 台主机 + 100 把密钥的索引一次 AES-GCM 加解密。
  //    列表路径只解密这一份索引；对比逐条解密 200 个主机载荷的 CPU 开销。
  //    索引形状与 src/accounts/metadata-index.ts 的 AccountMetadataIndex 一致（内联构造以独立运行基准）。
  const index = { v: 1, hosts: {}, keychain: {} };
  const secret = Buffer.alloc(32, 21).toString('base64');
  for (let i = 0; i < 200; i++) {
    const id = crypto.randomUUID();
    index.hosts[id] = {
      updatedAt: 1_700_000_000_000 + i,
      metadata: {
        name: `主机 ${i}`, group: '运维', host: `10.0.${Math.floor(i / 254)}.${(i % 254) + 1}`, port: 22,
        username: 'ops', authMethod: 'publickey', keychainId: crypto.randomUUID(),
        initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
        fingerprint: `SHA256:${Buffer.alloc(32, i + 1).toString('base64').replace(/=+$/, '')}`,
        sessionPlacement: 'auto', hasCredential: true,
      },
      keychainRefs: [crypto.randomUUID()],
      locationCheckedAt: null,
    };
  }
  for (let i = 0; i < 100; i++) {
    const id = crypto.randomUUID();
    index.keychain[id] = {
      updatedAt: 1_700_000_000_000 + i,
      metadata: {
        name: `密钥 ${i}`, publicKey: `ssh-ed25519 ${Buffer.alloc(32, i + 1).toString('base64')}`,
        fingerprint: `SHA256:${Buffer.alloc(32, i + 2).toString('base64').replace(/=+$/, '')}`,
      },
    };
  }
  const indexJson = JSON.stringify(index);
  raw.metadataIndexJsonBytes = indexJson.length;
  const indexKey = await subtleImport('AES-GCM', Buffer.from(secret, 'base64'), ['encrypt', 'decrypt']);
  const indexIv = randomBytes(12);
  const indexCipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: indexIv }, indexKey, new TextEncoder().encode(indexJson)));
  raw.metadataIndexCiphertextBytes = indexCipher.length;
  const indexDecrypt = await bench(
    () => crypto.subtle.decrypt({ name: 'AES-GCM', iv: indexIv }, indexKey, indexCipher),
    { iterations: aesKeyIters, warmup: 5, bytes: indexCipher.length },
  );
  rows.push({ name: `加密元数据索引单次 AES-GCM 解密（200 主机 + 100 密钥，${indexJson.length}B 明文 / ${indexCipher.length}B 密文）`, ...indexDecrypt, note: `${indexJson.length} B/次` });

  // 对照：逐条解密 200 个主机载荷（每个载荷是含证书/跳板机的典型 v2 密文）。
  const perHostIv = randomBytes(12);
  const perHostKey = await subtleImport('AES-GCM', Buffer.from(secret, 'base64'), ['encrypt', 'decrypt']);
  const perHostPayload = new TextEncoder().encode(JSON.stringify({
    name: '主机', group: '运维', host: '10.0.0.5', port: 22, username: 'ops', authMethod: 'publickey',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----mock-----END OPENSSH PRIVATE KEY-----',
    certificate: 'ssh-ed25519-cert-v01 MOCK',
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: 'SHA256:mock', sessionPlacement: 'auto',
    jump: { host: '1.1.1.1', port: 2222, username: 'jump', authMethod: 'password', password: 'x', fingerprint: '' },
  }));
  const perHostCipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: perHostIv }, perHostKey, perHostPayload));
  const perHostDecrypt = await bench(
    () => Promise.all(Array.from({ length: 200 }, () =>
      crypto.subtle.decrypt({ name: 'AES-GCM', iv: perHostIv }, perHostKey, perHostCipher))),
    { iterations: aesKeyIters, warmup: 5, bytes: perHostCipher.length * 200 },
  );
  rows.push({ name: `逐条解密 200 个主机载荷（各 ${perHostCipher.length}B 密文，共 ${perHostCipher.length * 200}B）`, ...perHostDecrypt, note: `${perHostCipher.length * 200} B/次` });

  return { rows, raw };
}

// ---------------------------------------------------------------- workerd（Miniflare）基准

const WORKER_SOURCE = `
import { aes } from './src/ssh/aes.ts';
import { bcryptPbkdf } from './src/ssh/bcrypt-pbkdf.ts';
import { SSHAESCTRCipher } from './src/ssh/crypto.ts';
import { parseOpenSSHPrivateKeyEnvelope } from './src/ssh/openssh-key.ts';
import { parsePEMPrivateKey } from './src/ssh/pem-key.ts';

// workerd 的 performance.now 分辨率较粗（毫秒级），小操作按 repeat 批量计时再取平均。
async function bench(fn, { iterations = 3, warmup = 1, repeat = 1 } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    for (let r = 0; r < repeat; r++) await fn();
    times.push((performance.now() - start) / repeat);
  }
  times.sort((a, b) => a - b);
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  return { iterations: iterations * repeat, mean, median: times[Math.floor(times.length / 2)], min: times[0] };
}
function decode(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export default {
  async fetch(request) {
    const input = await request.json();
    const rows = [];
    const salt = decode(input.salt);
    const ctrKey = decode(input.ctrKey);
    const ctrIv = decode(input.ctrIv);
    const privSection = decode(input.privSection);
    const rounds = input.rounds;
    const bigKey = new Uint8Array(16).fill(3);
    const bigIv = new Uint8Array(16).fill(5);
    const payload = new Uint8Array(1024 * 1024);
    payload[0] = 1; payload[1000] = 2; payload[payload.length - 1] = 3;

    rows.push({ name: 'bcrypt-pbkdf（rounds=' + rounds + '，导出 48B，KDF 部分）',
      ...(await bench(() => bcryptPbkdf(input.opensshCtrPass, salt, 48, rounds), { iterations: 3 })) });
    rows.push({ name: 'OpenSSH 加密私钥完整解析（ed25519 · aes256-ctr）',
      ...(await bench(() => parseOpenSSHPrivateKeyEnvelope(input.opensshCtrPem, input.opensshCtrPass), { iterations: 3 })) });
    rows.push({ name: 'OpenSSH 加密私钥完整解析（ed25519 · aes256-cbc）',
      ...(await bench(() => parseOpenSSHPrivateKeyEnvelope(input.opensshCbcPem, input.opensshCbcPass), { iterations: 3 })) });

    const subtleKey = await crypto.subtle.importKey('raw', ctrKey, 'AES-CTR', false, ['encrypt', 'decrypt']);
    rows.push({ name: 'OpenSSH aes256-ctr 私钥段 AES 解密：纯 TS aes-js',
      ...(await bench(() => new aes.ModeOfOperation.ctr(ctrKey, new aes.Counter(ctrIv)).decrypt(privSection), { iterations: 5, repeat: 500 })) });
    rows.push({ name: 'OpenSSH aes256-ctr 私钥段 AES 解密：WebCrypto AES-CTR',
      ...(await bench(() => crypto.subtle.decrypt({ name: 'AES-CTR', counter: ctrIv, length: 128 }, subtleKey, privSection), { iterations: 5, repeat: 500 })) });

    const cipherEnc = new SSHAESCTRCipher(bigKey, bigIv);
    await cipherEnc.init();
    rows.push({ name: 'SSHAESCTRCipher.encrypt 1 MiB（WebCrypto）',
      ...(await bench(() => cipherEnc.encrypt(payload), { iterations: 3 })) });
    const cipherCiphertext = await cipherEnc.encrypt(payload);
    const cipherDec = new SSHAESCTRCipher(bigKey, bigIv);
    await cipherDec.init();
    rows.push({ name: 'SSHAESCTRCipher.decrypt 1 MiB（WebCrypto）',
      ...(await bench(() => cipherDec.decrypt(cipherCiphertext), { iterations: 3 })) });
    rows.push({ name: '纯 TS aes-js CTR 1 MiB（对照：未用于传输）',
      ...(await bench(() => new aes.ModeOfOperation.ctr(bigKey, new aes.Counter(bigIv)).encrypt(payload), { iterations: 2 })) });

    rows.push({ name: '加密 PKCS#8 解析（RSA-2048 · AES-256-CBC · PBKDF2 2048×SHA-256）',
      ...(await bench(() => parsePEMPrivateKey(input.pkcs8Pem, 'ENCRYPTED PRIVATE KEY', input.pkcs8Pass), { iterations: 5, repeat: 5 })) });

    return Response.json({ rows });
  }
};`;

async function runWorkerdBench(fixtures) {
  const [{ build }, { Miniflare }] = await Promise.all([import('esbuild'), import('miniflare')]);
  const bundle = await build({
    stdin: { contents: WORKER_SOURCE, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const mf = new Miniflare({ workers: [{ config: {
    name: 'bench-crypto',
    compatibilityDate: '2026-07-01',
    manifest: {
      mainModule: 'worker.js',
      modulesRoot: process.cwd(),
      modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } },
    },
  } }] });
  try {
    const response = await mf.dispatchFetch('https://bench.example/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fixtures),
    });
    if (!response.ok) throw new Error(`workerd benchmark failed: ${response.status} ${await response.text()}`);
    const { rows } = await response.json();
    return rows;
  } finally {
    await mf.dispose();
  }
}

// ---------------------------------------------------------------- 主流程

async function main() {
  if (typeof crypto?.subtle?.decrypt !== 'function') {
    throw new Error('需要 Node.js >= 22.12（或支持 WebCrypto 的 Node 18+）');
  }
  const { rows, raw } = await runNodeBench();
  if (!JSON_OUT) {
    printTable(`Node.js ${process.version} · ${process.platform}/${process.arch}（${process.env.PROCESSOR_ARCHITECTURE ?? 'unknown'}）`, rows);
    console.log(`\n语义校验：WebCrypto/纯 TS OpenSSH CTR 输出一致=${raw.opensshCtrAesEqual}，PKCS#7 CBC 输出一致=${raw.pkcs8CbcEqual}，OpenSSH benchmark KDF rounds=${raw.opensshRounds}`);
    if (raw.metadataIndexJsonBytes) {
      console.log(`加密元数据索引：200 主机 + 100 密钥 => ${raw.metadataIndexJsonBytes}B 明文 / ${raw.metadataIndexCiphertextBytes}B 密文；列表路径只解密这一份（对比逐条 200 个主机载荷）。`);
    }
    console.log('说明：Workers Free 单请求 CPU 上限约 10ms；表中倍数为中位数 / 10ms。bcrypt 是故意昂贵的口令 KDF，纯 JS 下 rounds=16 已远超该预算（新版 OpenSSH 默认 24 轮更甚）。');
  }

  let workerdRows;
  if (WITH_WORKERD) {
    const opensshCtr = generateOpenSSHKey(['-t', 'ed25519'], 'aes256-ctr');
    const opensshCbc = generateOpenSSHKey(['-t', 'ed25519'], 'aes256-cbc');
    const keyBytes = keyBytesForCipher(opensshCtr.cipher);
    const derived = await bcryptPbkdf(opensshCtr.passphrase, opensshCtr.salt, keyBytes + 16, opensshCtr.rounds);
    const pkcs8Rsa = generateEncryptedPKCS8('rsa');
    workerdRows = await runWorkerdBench({
      opensshCtrPem: opensshCtr.pem,
      opensshCtrPass: opensshCtr.passphrase,
      opensshCbcPem: opensshCbc.pem,
      opensshCbcPass: opensshCbc.passphrase,
      pkcs8Pem: pkcs8Rsa.pem,
      pkcs8Pass: pkcs8Rsa.passphrase,
      salt: Buffer.from(opensshCtr.salt).toString('base64'),
      passBytes: Buffer.from(opensshCtr.passphrase).toString('base64'),
      ctrKey: Buffer.from(derived.slice(0, keyBytes)).toString('base64'),
      ctrIv: Buffer.from(derived.slice(keyBytes, keyBytes + 16)).toString('base64'),
      privSection: Buffer.from(opensshCtr.privSection).toString('base64'),
      rounds: opensshCtr.rounds,
    });
    if (!JSON_OUT) {
      printTable('workerd（本地 Miniflare，同 wrangler dev 运行时）· 近似测量', workerdRows);
      console.log('说明：workerd HTTP 计时为本地墙钟时间（含 WebCrypto 异步调度与跨请求边界），不代表 Cloudflare 生产 CPU 计量，仅用于观察 Node 与 workerd 的同量级差异。');
    }
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ node: { version: process.version, rows, checks: raw }, ...(workerdRows ? { workerd: workerdRows } : {}) }, null, 2));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
