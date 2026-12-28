import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CERTIFICATE_EXPIRY_WARNING_DAYS,
  CERTIFICATE_EXPIRY_WARNING_MS,
  inspectCertificate,
} from '../frontend/src/features/hosts/certificate-expiry.ts';
import { generateSSHCertificate, generateHostCertificate } from './fixtures/ssh-certificates.ts';

const DAY_SECONDS = 86_400n;
const BASE_NOW_MS = 1_800_000_000_000;
const BASE_NOW_SECONDS = BigInt(BASE_NOW_MS / 1000);

function userCert(validAfter: bigint, validBefore: bigint) {
  return generateSSHCertificate('expiry-test', 'ed25519', {}, {
    keyId: 'expiry-key', principals: ['root', 'deploy'], validAfter, validBefore,
  }).certificate;
}

test('有效期内不提示临期；30 天阈值常量可调', () => {
  assert.equal(CERTIFICATE_EXPIRY_WARNING_DAYS, 30);
  assert.equal(CERTIFICATE_EXPIRY_WARNING_MS, 30 * 86_400_000);
  const cert = userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS + 31n * DAY_SECONDS);
  const info = inspectCertificate(cert, BASE_NOW_MS)!;
  assert.equal(info.state, 'valid');
  assert.equal(info.daysRemaining, 31);
  assert.equal(info.keyId, 'expiry-key');
  assert.deepEqual(info.validPrincipals, ['root', 'deploy']);
  assert.equal(info.validAfterMs, Number(BASE_NOW_SECONDS - 60n) * 1000);
  assert.equal(info.validBeforeMs, Number(BASE_NOW_SECONDS + 31n * DAY_SECONDS) * 1000);
  // 自定义阈值收紧后同一证书变为临期。
  assert.equal(inspectCertificate(cert, BASE_NOW_MS, 32 * 86_400_000)?.state, 'expiring');
});

test('临期边界：恰好 30 天算临期，超过 30 天算有效', () => {
  const exactly30 = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS + 30n * DAY_SECONDS), BASE_NOW_MS)!;
  assert.equal(exactly30.state, 'expiring');
  assert.equal(exactly30.daysRemaining, 30);

  const over30 = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS + 30n * DAY_SECONDS + 1n), BASE_NOW_MS)!;
  assert.equal(over30.state, 'valid');

  const oneDay = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS + DAY_SECONDS), BASE_NOW_MS)!;
  assert.equal(oneDay.state, 'expiring');
  assert.equal(oneDay.daysRemaining, 1);
  // 剩余一小段时间向上取整为 1 天。
  const partial = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS + 1n), BASE_NOW_MS)!;
  assert.equal(partial.state, 'expiring');
  assert.equal(partial.daysRemaining, 1);
});

test('过期边界：validBefore 当刻起过期', () => {
  const atBoundary = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS), BASE_NOW_MS)!;
  assert.equal(atBoundary.state, 'expired');
  assert.equal(atBoundary.daysRemaining, 0);

  const afterBoundary = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS - 1n), BASE_NOW_MS)!;
  assert.equal(afterBoundary.state, 'expired');

  const justBefore = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, BASE_NOW_SECONDS + 1n), BASE_NOW_MS)!;
  assert.equal(justBefore.state, 'expiring');
});

test('尚未生效：now 早于 validAfter', () => {
  const info = inspectCertificate(userCert(BASE_NOW_SECONDS + 30n, BASE_NOW_SECONDS + 40n * DAY_SECONDS), BASE_NOW_MS)!;
  assert.equal(info.state, 'not-yet-valid');
  assert.equal(info.daysRemaining, 40);
  const atStart = inspectCertificate(userCert(BASE_NOW_SECONDS, BASE_NOW_SECONDS + 40n * DAY_SECONDS), BASE_NOW_MS)!;
  assert.equal(atStart.state, 'valid');
});

test('forever 证书（validBefore 为 uint64 最大值）始终有效', () => {
  const forever = 0xffffffffffffffffn;
  const info = inspectCertificate(userCert(BASE_NOW_SECONDS - 60n, forever), BASE_NOW_MS)!;
  assert.equal(info.state, 'valid');
  assert.equal(info.validBeforeMs, undefined);
  assert.equal(info.daysRemaining, undefined);
});

test('空值与非法证书：无效或拒绝主机证书，不抛出异常', () => {
  assert.equal(inspectCertificate(''), undefined);
  assert.equal(inspectCertificate('   '), undefined);
  assert.equal(inspectCertificate(undefined), undefined);
  const invalid = inspectCertificate('not a certificate')!;
  assert.equal(invalid.state, 'invalid');
  assert.ok(invalid.error);
  const hostCert = generateHostCertificate().certificate;
  const hostInfo = inspectCertificate(hostCert, BASE_NOW_MS)!;
  assert.equal(hostInfo.state, 'invalid');
});
