/**
 * 密钥派生 / 导入缓存与 workspace_state 查询开销基准（T-07）。
 *
 * 运行（Node >= 22.12，需要 --experimental-strip-types）：
 *   node --experimental-strip-types scripts/bench-derivation.mjs
 *   node --experimental-strip-types scripts/bench-derivation.mjs --json
 *
 * 对比维度：
 *  1) encryptHost / decryptHost：每请求一次加解密时，AES-GCM CryptoKey importKey 是否被重复执行。
 *     「缓存后」走 src/accounts/crypto.ts 的模块级有界缓存；「缓存前」模拟每次调用重新 importKey。
 *  2) HKDF 签名密钥派生（github-oauth-cookie）：每次请求重新 importKey + deriveBits vs 缓存命中。
 *  3) workspaceState：每次 API 请求的 D1 点查次数（fake D1 计数）与点查耗时量级。
 */
import { performance } from 'node:perf_hooks';
import { clearCryptoKeyCache, decryptHost, deriveSigningKey, encryptHost, encryptionKeyBytes } from '../src/accounts/crypto.ts';
import { workspaceState } from '../src/accounts/workspace.ts';

const JSON_OUT = process.argv.includes('--json');
const ITERATIONS = 2000;
const WARMUP = 200;
const key = Buffer.alloc(32, 7).toString('base64');
const accountId = 'owner';
const hostId = 'host-1';
const secret = { password: 'bench-secret', host: 'server.example', username: 'ops' };

async function bench(fn, iterations = ITERATIONS) {
  for (let i = 0; i < WARMUP; i++) await fn();
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  return { iterations, median, mean, min: times[0], max: times[times.length - 1] };
}

function fmt(value) {
  if (value >= 100) return value.toFixed(1);
  if (value >= 10) return value.toFixed(2);
  if (value >= 1) return value.toFixed(3);
  return value.toFixed(4);
}

function makeWorkspaceRow() {
  return {
    account_id: accountId, auth_provider: 'github', auth_revision: 1,
    access_not_before: 0, access_admin_email: 'admin@example.com',
  };
}

function fakeD1(row = makeWorkspaceRow()) {
  const counts = { select: 0, run: 0 };
  const DB = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes('FROM workspace_state')) counts.select++;
          return row;
        },
        async all() { return { results: [] }; },
        async run() { counts.run++; return { meta: { changes: 0 } }; },
      };
    },
  };
  return { DB, counts };
}

async function main() {
  const rows = [];
  const raw = {};

  // 1) encryptHost / decryptHost —— 当前缓存实现
  const payload = await encryptHost(secret, key, accountId, hostId);
  const cachedEnc = await bench(() => encryptHost(secret, key, accountId, hostId));
  const cachedDec = await bench(() => decryptHost(payload, key, accountId, hostId));
  rows.push({ name: 'encryptHost（缓存命中，无重复 importKey）', ...cachedEnc });
  rows.push({ name: 'decryptHost（缓存命中，无重复 importKey）', ...cachedDec });

  // 模拟改动前：每次调用都重新 importKey（直接构造 CryptoKey），不计加解密本身。
  const uncachedEnc = await bench(async () => {
    const bytes = encryptionKeyBytes(key);
    await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    await crypto.subtle.encrypt({
      name: 'AES-GCM', iv: crypto.getRandomValues(new Uint8Array(12)),
      additionalData: new TextEncoder().encode(`edgessh:v1:${accountId}:${hostId}`),
    }, await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']),
    new TextEncoder().encode(JSON.stringify(secret)));
  });
  rows.push({ name: 'encryptHost（改动前：每次 importKey ×2）', ...uncachedEnc });

  // 2) HKDF 派生签名密钥
  clearCryptoKeyCache();
  const cachedDerive = await bench(() => deriveSigningKey(key, 'github-oauth-cookie'));
  rows.push({ name: 'deriveSigningKey（缓存命中，无重复 importKey/deriveBits）', ...cachedDerive });
  const uncachedDerive = await bench(async () => {
    const bytes = encryptionKeyBytes(key);
    const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveBits']);
    const derived = await crypto.subtle.deriveBits({
      name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('edgessh:v1'),
      info: new TextEncoder().encode('github-oauth-cookie'),
    }, material, 256);
    await crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  });
  rows.push({ name: 'deriveSigningKey（改动前：每次 importKey×2 + deriveBits）', ...uncachedDerive });
  raw.deriveSpeedup = cachedDerive.median / uncachedDerive.median;

  // 3) workspace_state：每次 currentAccount 触发一次点查；给出查询次数与耗时量级。
  const { DB, counts } = fakeD1();
  const state = await workspaceState({ DB });
  const wsBench = await bench(() => workspaceState({ DB }));
  rows.push({ name: 'workspaceState（fake D1，每请求一次点查）', ...wsBench, note: `${counts.select} 次 SELECT` });
  raw.workspaceSelectsPerCall = counts.select;
  raw.workspaceResult = state;

  if (!JSON_OUT) {
    console.log(`\n=== 密钥派生 / 导入缓存与 workspace_state 基准 · Node ${process.version} · ${process.platform}/${process.arch} ===`);
    console.log('项目 | 平均 ms | 中位 ms | 最小 ms | 说明');
    console.log('--- | ---: | ---: | ---: | ---');
    for (const row of rows) {
      console.log(`${row.name} | ${fmt(row.mean)} | ${fmt(row.median)} | ${fmt(row.min)} | ${row.note ?? ''}`);
    }
    console.log(`\n派生缓存加速比（中位）：${raw.deriveSpeedup.toFixed(2)}×`);
    console.log(`workspaceState 每次调用执行 SELECT：${raw.workspaceSelectsPerCall} 次；返回 authRevision=${raw.workspaceResult.authRevision}`);
    console.log('说明：D1 点查是单行主键查询（WHERE id=1），为 D1 最廉价操作；fake D1 只统计次数，不模拟真实网络往返。');
  } else {
    console.log(JSON.stringify({ node: process.version, rows, raw }, null, 2));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
