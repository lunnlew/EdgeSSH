import test from 'node:test';
import assert from 'node:assert/strict';
import { PathHistory } from '../frontend/src/features/files/path-history.ts';

test('PathHistory initializes home and current directory together', () => {
  const history = new PathHistory();
  assert.equal(history.currentPath, '/');
  assert.equal(history.homePath, '/');
  assert.equal(history.canGoUp, false);
  history.initialize('/home/user');
  assert.equal(history.currentPath, '/home/user');
  assert.equal(history.homePath, '/home/user');
  assert.equal(history.atHome, true);
  assert.equal(history.canGoUp, true);
  assert.equal(history.canGoBack, false);
});

test('PathHistory push truncates forward history and index navigation restores entries', () => {
  const history = new PathHistory();
  history.initialize('/home/user');
  history.commit('/home/user/docs', 'push');
  history.commit('/home/user/docs/a', 'push');
  history.commit('/home/user/docs/b', 'push');
  assert.equal(history.currentPath, '/home/user/docs/b');
  assert.equal(history.canGoBack, true);
  assert.equal(history.previousEntry, '/home/user/docs/a');
  history.commit('/home/user/docs/a', 'index', 2);
  assert.equal(history.currentPath, '/home/user/docs/a');
  history.commit('/etc', 'push');
  assert.equal(history.previousEntry, '/home/user/docs/a');
  assert.equal(history.canGoBack, true);
  history.commit('/home/user', 'index', 0);
  assert.equal(history.canGoBack, false);
  assert.equal(history.atHome, true);
});

test('PathHistory ignores same-path push and resets state', () => {
  const history = new PathHistory();
  history.initialize('/home/user');
  history.commit('/home/user/docs', 'push');
  history.commit('/home/user/docs', 'push');
  assert.equal(history.previousEntry, '/home/user');
  history.commit('/etc', 'none');
  assert.equal(history.currentPath, '/etc');
  assert.equal(history.previousEntry, '/home/user');
  history.reset();
  assert.equal(history.currentPath, '/');
  assert.equal(history.homePath, '/');
  assert.equal(history.canGoBack, false);
  assert.equal(history.canGoUp, false);
});
