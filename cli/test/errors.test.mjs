import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cliError, commandErrorKind, ERROR_EXIT_CODES, exitCodeForKind, withErrorKind } from '../lib/errors.mjs';

test('CLI error kinds map to distinct non-zero exit codes and stay stable', () => {
  assert.deepEqual(ERROR_EXIT_CODES, { usage: 2, auth: 3, remote: 4, transfer: 5 });
  for (const [kind, code] of Object.entries(ERROR_EXIT_CODES)) {
    const error = cliError(kind, `${kind} failure`);
    assert.equal(error.kind, kind);
    assert.equal(exitCodeForKind(kind), code);
    assert.equal(commandErrorKind(error, 'exec'), kind);
  }
});

test('command context classifies transfer and backup input failures', () => {
  assert.equal(commandErrorKind(new Error('plain'), 'exec'), 'remote');
  assert.equal(commandErrorKind(new Error('plain'), 'get'), 'transfer');
  assert.equal(commandErrorKind(new Error('plain'), 'put'), 'transfer');
  assert.equal(commandErrorKind(new Error('plain'), 'export'), 'usage');
  assert.equal(commandErrorKind(new Error('plain'), 'import'), 'usage');
  assert.equal(commandErrorKind(cliError('remote', 'sftp rejected', { sftp: true }), 'get'), 'transfer');
  assert.equal(commandErrorKind(cliError('remote', 'connection closed', { retryable: true }), 'put'), 'transfer');
  assert.equal(commandErrorKind(cliError('remote', 'sftp rejected', { sftp: true }), 'ls'), 'remote');
  assert.equal(commandErrorKind(cliError('remote', 'HTTP 500'), 'get'), 'remote');
  assert.equal(commandErrorKind(cliError('auth', 'login expired'), 'get'), 'auth');
  assert.equal(commandErrorKind(cliError('usage', 'bad option'), 'put'), 'usage');
});

test('withErrorKind preserves explicit kinds and wraps non-Error values', () => {
  const classified = cliError('auth', 'already classified');
  assert.equal(withErrorKind(classified, 'usage'), classified);
  assert.equal(classified.kind, 'auth');

  const plain = new Error('plain');
  assert.equal(withErrorKind(plain, 'usage'), plain);
  assert.equal(plain.kind, 'usage');

  const raw = withErrorKind('raw failure', 'transfer');
  assert.equal(raw.message, 'raw failure');
  assert.equal(raw.kind, 'transfer');
  assert.throws(() => withErrorKind(new Error('bad'), 'unknown'), /Unknown CLI error kind/);
});
