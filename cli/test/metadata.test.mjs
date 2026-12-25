import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseModeSpec, parseOwnershipSpec } from '../lib/operations.mjs';

test('parseModeSpec accepts 1-4 octal digits within 0..7777', () => {
  assert.equal(parseModeSpec('7'), 0o7);
  assert.equal(parseModeSpec('644'), 0o644);
  assert.equal(parseModeSpec('0644'), 0o644);
  assert.equal(parseModeSpec('4755'), 0o4755);
  assert.equal(parseModeSpec('0000'), 0);
  for (const invalid of ['', '8', '888', '06444', '77777', '0o644', '-1', '64 4', ' 644', '644 ', 'abc']) {
    assert.throws(() => parseModeSpec(invalid), /Invalid mode/);
  }
});

test('parseOwnershipSpec accepts uid, uid:gid and :gid numeric pairs', () => {
  assert.deepEqual(parseOwnershipSpec('1000'), { uid: 1000, gid: undefined });
  assert.deepEqual(parseOwnershipSpec('1000:2000'), { uid: 1000, gid: 2000 });
  assert.deepEqual(parseOwnershipSpec(':2000'), { uid: undefined, gid: 2000 });
  assert.deepEqual(parseOwnershipSpec('0:0'), { uid: 0, gid: 0 });
  assert.deepEqual(parseOwnershipSpec('1000:'), { uid: 1000, gid: undefined });
  assert.deepEqual(parseOwnershipSpec('1:'), { uid: 1, gid: undefined });
  assert.deepEqual(parseOwnershipSpec('4294967295'), { uid: 4294967295, gid: undefined });
  for (const invalid of ['', ':', 'abc', '1:2:3', '4294967296', '1:x', ':x', '-1', '1.5']) {
    assert.throws(() => parseOwnershipSpec(invalid), /Invalid ownership|Invalid uid|Invalid gid/);
  }
});
