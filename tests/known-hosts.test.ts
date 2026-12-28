import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  exportKnownHosts,
  fingerprintFromKeyBlob,
  fingerprintFromPublicKeyLine,
  formatKnownHostsTarget,
  knownHostEntryMatchesTarget,
  MAX_KNOWN_HOSTS_BYTES,
  parseKnownHostPublicKeyLine,
  parseKnownHosts,
  planKnownHostsImport,
} from '../frontend/src/features/hosts/known-hosts.ts';
import { createCertificateAuthority, sshCertificateFixture } from './fixtures/ssh-certificates.ts';

const hostKey = sshCertificateFixture('ed25519').publicKey;
const otherHostKey = sshCertificateFixture('ecdsaP256').publicKey;
const ca = createCertificateAuthority('ed25519');
const caKey = `${ca.keyType} ${ca.blob.toString('base64')}`;
const otherCa = createCertificateAuthority('ed25519');
const otherCaKey = `${otherCa.keyType} ${otherCa.blob.toString('base64')}`;

function keyBlob(publicKey: string): Buffer {
  return Buffer.from(publicKey.split(/\s+/)[1]!, 'base64');
}

function nodeFingerprint(publicKey: string): string {
  return `SHA256:${createHash('sha256').update(keyBlob(publicKey)).digest('base64').replace(/=+$/, '')}`;
}

function hashedHost(hostToken: string): string {
  const salt = Buffer.from('0123456789abcdef');
  const hash = createHmac('sha1', salt).update(hostToken).digest('base64');
  return `|1|${salt.toString('base64')}|${hash}`;
}

test('解析普通主机行、多别名、[host]:port、注释与 CRLF', async () => {
  const source = [
    '# comment line',
    '',
    `web.example.com ${hostKey}`,
    `alias1.example.com,alias2.example.com ${otherHostKey} multi alias`,
    `[git.example.com]:2222 ${hostKey} git server`,
    `[2001:db8::10]:2200 ${otherHostKey}`,
  ].join('\r\n') + '\r\n';
  const parsed = await parseKnownHosts(source);
  assert.equal(parsed.warnings.length, 0);
  assert.equal(parsed.skippedLines, 0);
  assert.equal(parsed.entries.length, 4);
  assert.equal(parsed.hostEntries, 4);
  assert.equal(parsed.caEntries, 0);

  const first = parsed.entries[0]!;
  assert.equal(first.line, 3);
  assert.equal(first.marker, 'host');
  assert.deepEqual(first.patterns, [{ host: 'web.example.com', port: 22, isWildcard: false, negated: false }]);
  assert.equal(first.keyType, hostKey.split(' ')[0]);
  assert.equal(first.publicKey, `${hostKey.split(' ')[0]} ${hostKey.split(' ')[1]}`);
  assert.equal(first.fingerprint, nodeFingerprint(hostKey));
  assert.match(first.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(first.comment, undefined);

  const aliasEntry = parsed.entries[1]!;
  assert.equal(aliasEntry.line, 4);
  assert.deepEqual(aliasEntry.patterns.map((pattern) => [pattern.host, pattern.port]), [
    ['alias1.example.com', 22], ['alias2.example.com', 22],
  ]);
  assert.equal(aliasEntry.comment, 'multi alias');

  const portEntry = parsed.entries[2]!;
  assert.equal(portEntry.line, 5);
  assert.deepEqual(portEntry.patterns, [{ host: 'git.example.com', port: 2222, isWildcard: false, negated: false }]);
  assert.equal(portEntry.comment, 'git server');

  const ipv6Entry = parsed.entries[3]!;
  assert.deepEqual(ipv6Entry.patterns, [{ host: '2001:db8::10', port: 2200, isWildcard: false, negated: false }]);
});

test('解析 @cert-authority 与 @revoked，宽容畸形行并给出警告', async () => {
  const source = [
    `@cert-authority *.example.com ${caKey} corp ca`,
    `@revoked *.bad.example.com ${hostKey}`,
    `@unknown-marker host.example.com ${hostKey}`,
    `only-two-tokens ${hostKey.split(' ')[0]}`,
    `badkey.example.com ${hostKey.split(' ')[0]} not-base64!!!`,
    `wrongtype.example.com ssh-dss ${Buffer.from([0, 0, 0, 7, 115, 115, 104, 45, 100, 115, 115, 0, 0, 0, 0]).toString('base64')}`,
    `mismatch.example.com ${hostKey.split(' ')[0]} ${keyBlob(otherHostKey).toString('base64')}`,
    `[broken.example.com ${hostKey}`,
    `[port.example.com]:70000 ${hostKey}`,
    `! ${hostKey}`,
    `valid.example.com ${hostKey} kept`,
  ].join('\n');
  const parsed = await parseKnownHosts(source);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.hostEntries, 1);
  assert.equal(parsed.caEntries, 1);
  const caEntry = parsed.entries[0]!;
  assert.equal(caEntry.marker, 'cert-authority');
  assert.equal(caEntry.patterns[0]!.host, '*.example.com');
  assert.equal(caEntry.patterns[0]!.isWildcard, true);
  assert.equal(caEntry.fingerprint, nodeFingerprint(caKey));
  assert.equal(caEntry.comment, 'corp ca');
  assert.equal(parsed.entries[1]!.publicKey, `${hostKey.split(' ')[0]} ${hostKey.split(' ')[1]}`);
  const codes = parsed.warnings.map((warning) => warning.code);
  assert.deepEqual(codes, [
    'revoked-unsupported', 'unsupported-marker', 'malformed-line', 'invalid-key-data',
    'unsupported-key-type', 'invalid-key-data', 'invalid-host-pattern', 'invalid-host-pattern',
    'invalid-host-pattern',
  ]);
  assert.equal(parsed.skippedLines, 9);
  assert.equal(parsed.warnings[0]!.line, 2);
  assert.equal(parsed.warnings[1]!.detail, '@unknown-marker');
  assert.equal(parsed.warnings[4]!.detail, 'ssh-dss');
});

test('通配符、取反与端口匹配', async () => {
  const parsed = await parseKnownHosts(
    `*.example.com,!bad.example.com ${hostKey}\n[web.example.com]:2222 ${otherHostKey}`,
  );
  const wildcard = parsed.entries[0]!;
  assert.equal(knownHostEntryMatchesTarget(wildcard, { host: 'api.example.com', port: 22 }), true);
  assert.equal(knownHostEntryMatchesTarget(wildcard, { host: 'API.EXAMPLE.COM', port: 22 }), true);
  assert.equal(knownHostEntryMatchesTarget(wildcard, { host: 'bad.example.com', port: 22 }), false);
  assert.equal(knownHostEntryMatchesTarget(wildcard, { host: 'api.example.com', port: 2222 }), false);
  const exact = parsed.entries[1]!;
  assert.equal(knownHostEntryMatchesTarget(exact, { host: 'web.example.com', port: 2222 }), true);
  assert.equal(knownHostEntryMatchesTarget(exact, { host: 'web.example.com', port: 22 }), false);
});

test('哈希主机行按候选主机 HMAC-SHA1 本地匹配，未匹配时明确跳过', async () => {
  const defaultHash = hashedHost('db.example.com');
  const portHash = hashedHost('[alt.example.com]:2222');
  const source = [
    `${defaultHash} ${hostKey}`,
    `${portHash} ${otherHostKey}`,
    `${hashedHost('unknown.example.com')} ${hostKey}`,
    `|1|bad|bad ${hostKey}`,
  ].join('\n');
  const parsed = await parseKnownHosts(source, {
    knownHosts: [
      { host: 'db.example.com', port: 22 },
      { host: 'alt.example.com', port: 2222 },
      { host: 'other.example.com', port: 22 },
    ],
  });
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.hashedEntries, 2);
  assert.equal(parsed.entries[0]!.hashed, true);
  assert.deepEqual(parsed.entries[0]!.resolvedTargets, [{ host: 'db.example.com', port: 22 }]);
  assert.deepEqual(parsed.entries[0]!.patterns, [{ host: 'db.example.com', port: 22, isWildcard: false, negated: false }]);
  assert.deepEqual(parsed.entries[1]!.resolvedTargets, [{ host: 'alt.example.com', port: 2222 }]);
  assert.deepEqual(parsed.warnings.map((warning) => warning.code), ['hashed-unresolved', 'malformed-line']);
  assert.equal(parsed.skippedLines, 2);
});

test('指纹格式转换与公钥行校验', async () => {
  const parsedKey = parseKnownHostPublicKeyLine(hostKey)!;
  assert.ok(parsedKey);
  assert.equal(parsedKey.keyType, 'ssh-ed25519');
  assert.equal(await fingerprintFromKeyBlob(parsedKey.blob), nodeFingerprint(hostKey));
  assert.equal(await fingerprintFromPublicKeyLine(`${hostKey} comment`), nodeFingerprint(hostKey));
  assert.equal(await fingerprintFromPublicKeyLine(`${caKey}`), nodeFingerprint(caKey));
  assert.equal(parseKnownHostPublicKeyLine(''), null);
  assert.equal(parseKnownHostPublicKeyLine(`${hostKey}\nsecond line`), null);
  assert.equal(parseKnownHostPublicKeyLine(`${hostKey.split(' ')[0]} ${keyBlob(otherHostKey).toString('base64')}`), null);
  assert.equal(parseKnownHostPublicKeyLine(`ssh-dss ${Buffer.from([0, 0, 0, 7, 115, 115, 104, 45, 100, 115, 115]).toString('base64')}`), null);
  assert.equal(await fingerprintFromPublicKeyLine('not-a-key'), null);
  assert.equal(formatKnownHostsTarget(' example.com ', 22), 'example.com');
  assert.equal(formatKnownHostsTarget('example.com', 2222), '[example.com]:2222');
  assert.equal(formatKnownHostsTarget('[example.com]', 2200), '[example.com]:2200');
});

test('导入匹配计划：填充、匹配、冲突（不自动覆盖）与多值歧义', async () => {
  const thirdKey = sshCertificateFixture('ecdsaP384').publicKey;
  const source = [
    `new.example.com ${hostKey}`,
    `same.example.com ${hostKey}`,
    `conflict.example.com ${hostKey}`,
    `ambig.example.com ${hostKey}`,
    `ambig.example.com ${otherHostKey}`,
    `@cert-authority *.example.com ${caKey}`,
  ].join('\n');
  const parsed = await parseKnownHosts(source);
  const hosts = [
    { id: 'h1', name: 'new', host: 'new.example.com', port: 22 },
    { id: 'h2', name: 'same', host: 'same.example.com', port: 22, fingerprint: nodeFingerprint(hostKey) },
    { id: 'h3', name: 'conflict', host: 'conflict.example.com', port: 22, fingerprint: nodeFingerprint(thirdKey) },
    { id: 'h4', name: 'ambig', host: 'ambig.example.com', port: 22, hostCaKey: caKey },
  ];
  const plan = planKnownHostsImport(parsed.entries, hosts);
  assert.equal(plan.matchedHosts, 4);
  assert.equal(plan.unmatchedHostEntries, 0);
  assert.equal(plan.unmatchedCaEntries, 0);
  const [fill, match, conflict, ambig] = plan.suggestions;
  assert.equal(fill!.fingerprintStatus, 'fill');
  assert.equal(fill!.importedFingerprint, nodeFingerprint(hostKey));
  assert.equal(fill!.importedHostPublicKey, `${hostKey.split(' ')[0]} ${hostKey.split(' ')[1]}`);
  assert.equal(fill!.caStatus, 'fill');
  assert.equal(fill!.importedHostCaKey, `${caKey.split(' ')[0]} ${caKey.split(' ')[1]}`);
  assert.equal(match!.fingerprintStatus, 'match');
  assert.equal(conflict!.fingerprintStatus, 'conflict');
  assert.equal(conflict!.importedFingerprint, nodeFingerprint(hostKey));
  assert.equal(conflict!.importedHostPublicKey, `${hostKey.split(' ')[0]} ${hostKey.split(' ')[1]}`);
  assert.equal(ambig!.fingerprintStatus, 'ambiguous');
  assert.equal(ambig!.importedFingerprint, undefined);
  assert.equal(ambig!.caStatus, 'match');
  assert.equal(plan.conflicts, 1);
  // 计划只是建议，原主机对象保持不变，不会自动覆盖已有指纹。
  assert.equal(hosts[2]!.fingerprint, nodeFingerprint(thirdKey));
  assert.equal((hosts[0] as { fingerprint?: string }).fingerprint, undefined);
});

test('导出 known_hosts 并能在再次解析后还原主机与 CA', async () => {
  const exported = await exportKnownHosts([
    { host: 'web.example.com', port: 22, hostPublicKey: hostKey, hostCaKey: caKey, fingerprint: nodeFingerprint(hostKey) },
    { host: 'git.example.com', port: 2222, hostPublicKey: otherHostKey, fingerprint: nodeFingerprint(otherHostKey) },
    { host: 'web.example.com', port: 22, hostPublicKey: hostKey, hostCaKey: caKey, fingerprint: nodeFingerprint(hostKey) },
    { host: 'fp-only.example.com', port: 22, fingerprint: nodeFingerprint(hostKey) },
    { host: 'bad-key.example.com', port: 22, hostPublicKey: 'ssh-ed25519 not-base64!!!' },
    { host: 'mismatch.example.com', port: 22, hostPublicKey: hostKey, fingerprint: nodeFingerprint(otherHostKey) },
  ]);
  assert.equal(exported.hostLines, 2);
  assert.equal(exported.caLines, 1);
  assert.equal(exported.skippedHosts, 3);
  assert.equal(exported.skippedFingerprintOnly, 1);
  assert.equal(exported.skippedInvalidKeys, 1);
  assert.equal(exported.skippedMismatchedKeys, 1);
  const lines = exported.text.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  const hostType = hostKey.split(' ')[0];
  assert.ok(lines.includes(`web.example.com ${hostType} ${keyBlob(hostKey).toString('base64')}`));
  assert.ok(lines.includes(`[git.example.com]:2222 ${otherHostKey.split(' ')[0]} ${keyBlob(otherHostKey).toString('base64')}`));
  assert.ok(lines.some((line) => line.startsWith('@cert-authority web.example.com ') && line.endsWith(keyBlob(caKey).toString('base64'))));
  assert.ok(exported.text.endsWith('\n'));

  const reparsed = await parseKnownHosts(exported.text);
  assert.equal(reparsed.warnings.length, 0);
  assert.equal(reparsed.hostEntries, 2);
  assert.equal(reparsed.caEntries, 1);
  const web = reparsed.entries.find((entry) => entry.marker === 'host' && entry.patterns[0]!.host === 'web.example.com')!;
  assert.equal(web.fingerprint, nodeFingerprint(hostKey));
  assert.equal(web.publicKey, `${hostKey.split(' ')[0]} ${keyBlob(hostKey).toString('base64')}`);
  const git = reparsed.entries.find((entry) => entry.marker === 'host' && entry.patterns[0]!.host === 'git.example.com')!;
  assert.equal(git.patterns[0]!.port, 2222);
  assert.equal(git.fingerprint, nodeFingerprint(otherHostKey));
  const caEntry = reparsed.entries.find((entry) => entry.marker === 'cert-authority')!;
  assert.equal(caEntry.fingerprint, nodeFingerprint(caKey));
  assert.ok(knownHostEntryMatchesTarget(caEntry, { host: 'web.example.com', port: 22 }));
  assert.ok(!knownHostEntryMatchesTarget(caEntry, { host: 'web.example.com', port: 2222 }));

  const plan = planKnownHostsImport(reparsed.entries, [
    { id: 'web', name: 'web', host: 'web.example.com', port: 22 },
    { id: 'git', name: 'git', host: 'git.example.com', port: 2222 },
  ]);
  assert.equal(plan.suggestions[0]!.importedFingerprint, nodeFingerprint(hostKey));
  assert.equal(plan.suggestions[0]!.importedHostPublicKey, `${hostKey.split(' ')[0]} ${keyBlob(hostKey).toString('base64')}`);
  assert.equal(plan.suggestions[0]!.importedHostCaKey, `${caKey.split(' ')[0]} ${keyBlob(caKey).toString('base64')}`);
  assert.equal(plan.suggestions[1]!.importedFingerprint, nodeFingerprint(otherHostKey));
});

test('导出时主机公钥指纹与保存指纹一致，无主机公钥时跳过并计时', async () => {
  const onlyCa = await exportKnownHosts([{ host: 'ca-only.example.com', port: 22, hostCaKey: caKey }]);
  assert.equal(onlyCa.hostLines, 0);
  assert.equal(onlyCa.caLines, 1);
  assert.equal(onlyCa.skippedHosts, 0);
  const empty = await exportKnownHosts([{ host: 'nothing.example.com', port: 22, fingerprint: nodeFingerprint(otherHostKey) }]);
  assert.equal(empty.text, '');
  assert.equal(empty.skippedHosts, 1);
  assert.equal(empty.skippedFingerprintOnly, 1);
  const otherCaNormalized = await exportKnownHosts([{ host: 'ca-only.example.com', port: 22, hostCaKey: otherCaKey }]);
  assert.ok(otherCaNormalized.text.includes('@cert-authority ca-only.example.com '));
});

test('解析大小与条目上限', async () => {
  const tooLarge = await parseKnownHosts('a'.repeat(MAX_KNOWN_HOSTS_BYTES + 1));
  assert.equal(tooLarge.entries.length, 0);
  assert.deepEqual(tooLarge.warnings.map((warning) => warning.code), ['too-large']);
});
