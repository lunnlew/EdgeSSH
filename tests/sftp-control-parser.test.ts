import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseChownRequest, parseDownloadRequest, parseExtractRequest, parseOptionalNonNegativeInteger,
  parsePermissionMode, parseSftpPath, parseSftpRequestId, parseUploadStart,
} from '../src/backend/sftp-control-parser.ts';

test('SFTP request id accepts strings and non-negative integers, rejects malformed values', () => {
  assert.equal(parseSftpRequestId('req-1:a'), 'req-1:a');
  assert.equal(parseSftpRequestId(42), '42');
  assert.equal(parseSftpRequestId(undefined, false), undefined);
  assert.throws(() => parseSftpRequestId(''), /Invalid SFTP request identifier/);
  assert.throws(() => parseSftpRequestId(-1), /Invalid SFTP request identifier/);
  assert.throws(() => parseSftpRequestId({}), /Invalid SFTP request identifier/);
});

test('SFTP path and optional non-negative integer validators reject invalid values', () => {
  assert.equal(parseSftpPath('/tmp/file'), '/tmp/file');
  assert.throws(() => parseSftpPath(null), /Invalid remote path/);
  assert.equal(parseOptionalNonNegativeInteger(undefined, 'download size'), undefined);
  assert.equal(parseOptionalNonNegativeInteger(null, 'download size'), undefined);
  assert.equal(parseOptionalNonNegativeInteger(0, 'download size'), 0);
  assert.throws(() => parseOptionalNonNegativeInteger(-1, 'download size'), /Invalid download size/);
  assert.throws(() => parseOptionalNonNegativeInteger(1.5, 'download size'), /Invalid download size/);
});

test('SFTP download parsing defaults offset and validates expected metadata', () => {
  assert.deepEqual(parseDownloadRequest({}), { offset: 0, expectedSize: undefined, expectedMtime: undefined });
  assert.deepEqual(parseDownloadRequest({ offset: 1024, expectedSize: 2048, expectedMtime: 1700000000 }), {
    offset: 1024, expectedSize: 2048, expectedMtime: 1700000000,
  });
  assert.throws(() => parseDownloadRequest({ offset: -1 }), /Invalid download offset/);
  assert.throws(() => parseDownloadRequest({ offset: 1.5 }), /Invalid download offset/);
  assert.throws(() => parseDownloadRequest({ expectedMtime: -1 }), /Invalid download modification time/);
});

test('SFTP upload start parsing validates flags and resume options', () => {
  assert.deepEqual(parseUploadStart({ size: 10, overwrite: true }), {
    size: 10, overwrite: true, expectedMtime: undefined, options: { uploadId: undefined, resume: false, permissions: undefined },
  });
  assert.deepEqual(parseUploadStart({
    size: 10, overwrite: false, expectedMtime: null, resume: true, uploadId: 'abcdefghijklmnop', permissions: 0o644,
  }), {
    size: 10, overwrite: false, expectedMtime: null, options: { uploadId: 'abcdefghijklmnop', resume: true, permissions: 0o644 },
  });
  assert.throws(() => parseUploadStart({ size: '10', overwrite: true }), /Invalid upload size/);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: 1 }), /Invalid upload overwrite option/);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: true, expectedMtime: -1 }), /Invalid expected modification time/);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: true, resume: 'yes' }), /Invalid upload resume option/);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: true, uploadId: 'short' }), /Invalid upload identifier/);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: true, permissions: 0o1000 }), /Invalid upload permissions/);
  assert.equal(parseUploadStart({ size: 10, overwrite: false, sourceMtime: 1_700_000_000 }).sourceMtime, 1_700_000_000);
  assert.equal(parseUploadStart({ size: 10, overwrite: false }).sourceMtime, undefined);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: false, sourceMtime: -1 }), /Invalid source modification time/);
  assert.throws(() => parseUploadStart({ size: 10, overwrite: false, sourceMtime: 1.5 }), /Invalid source modification time/);
});

test('SFTP chown and extract parsing validate numeric ids, paths and optional target folder', () => {
  assert.deepEqual(parseChownRequest({ uid: 1000, gid: 100 }), { uid: 1000, gid: 100 });
  assert.deepEqual(parseChownRequest({ uid: 0 }), { uid: 0 });
  assert.throws(() => parseChownRequest({}), /Invalid uid or gid/);
  assert.throws(() => parseChownRequest({ uid: -1 }), /Invalid uid/);
  assert.throws(() => parseChownRequest({ gid: 0x1_0000_0000 }), /Invalid gid/);
  assert.deepEqual(parseExtractRequest({ path: '/root/a.zip' }), { path: '/root/a.zip' });
  assert.deepEqual(parseExtractRequest({ path: '/root/a.zip', targetDir: '/root/out' }), { path: '/root/a.zip', targetDir: '/root/out' });
  assert.throws(() => parseExtractRequest({ path: 1 }), /Invalid remote path/);
  assert.throws(() => parseExtractRequest({ path: '/a.zip', targetDir: 1 }), /Invalid remote path/);
});

test('SFTP chmod mode requires a number', () => {
  assert.equal(parsePermissionMode(0o755), 0o755);
  assert.throws(() => parsePermissionMode('755'), /Invalid permission mode/);
});
