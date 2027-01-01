import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: "export * from './frontend/src/features/processes/logs-model.ts'; export * from './frontend/src/features/processes/process-logs-panel.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  ProcessLogsSession,
  buildLogsRequestMessage,
  clampLines,
  logEndText,
  logErrorText,
  ProcessLogsPanel,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('logs request builder clamps lines and includes path only when needed', () => {
  assert.deepEqual(buildLogsRequestMessage('r1', 42), {
    type: 'process_logs', requestId: 'r1', pid: 42, lines: 200, follow: true, source: 'auto',
  });
  assert.equal(clampLines(undefined), 200);
  assert.equal(clampLines(0), 1);
  assert.equal(clampLines(99_999), 2000);
  assert.equal(clampLines(Number.NaN), 200);
  assert.deepEqual(buildLogsRequestMessage('r2', 7, { source: 'file', path: ' /var/log/syslog ', lines: 50, follow: false }), {
    type: 'process_logs', requestId: 'r2', pid: 7, lines: 50, follow: false, source: 'file', path: '/var/log/syslog',
  });
  assert.equal((buildLogsRequestMessage('r3', 7, { source: 'journal' }) as any).path, undefined);
});

test('logs session handles start/chunk/pause/resume/clear/stop and ignores foreign messages', () => {
  const session = new ProcessLogsSession({ newRequestId: () => 'req-fixed' });
  const message = session.begin(42, { lines: 100, follow: true, source: 'journal' });
  assert.equal(message.type, 'process_logs');
  assert.equal(session.snapshot().status, 'starting');
  assert.equal(session.requestIdValue(), 'req-fixed');

  assert.equal(session.handleMessage({ type: 'process_hello' }), false);
  assert.equal(session.handleMessage({ type: 'process_logs_start', requestId: 'other', target: '/x' }), false);
  assert.equal(session.handleMessage({ type: 'process_logs_start', requestId: 'req-fixed', target: 'journal:_PID=42', follow: true }), true);
  assert.equal(session.snapshot().status, 'streaming');
  assert.equal(session.snapshot().target, 'journal:_PID=42');

  assert.equal(session.handleMessage({ type: 'process_logs_chunk', requestId: 'other', data: 'x' }), false);
  assert.equal(session.handleMessage({ type: 'process_logs_chunk', requestId: 'req-fixed', data: 'line1\n' }), true);
  assert.equal(session.snapshot().text, 'line1\n');

  session.pause();
  assert.equal(session.isPaused(), true);
  session.handleMessage({ type: 'process_logs_chunk', requestId: 'req-fixed', data: 'paused\n' });
  assert.equal(session.snapshot().text, 'line1\n');
  assert.equal(session.snapshot().paused, true);
  session.resume();
  assert.equal(session.snapshot().text, 'line1\npaused\n');
  assert.equal(session.isPaused(), false);

  session.handleMessage({ type: 'process_logs_chunk', requestId: 'req-fixed', data: 'tail', truncated: true });
  assert.equal(session.snapshot().truncated, true);
  session.clear();
  assert.equal(session.snapshot().text, '');
  assert.equal(session.snapshot().truncated, false);

  session.handleMessage({ type: 'process_logs_chunk', requestId: 'req-fixed', data: 'again' });
  const stop = session.stop();
  assert.deepEqual(stop, { type: 'process_logs_stop', requestId: 'req-fixed' });
  assert.equal(session.snapshot().status, 'ended');
  assert.equal(session.snapshot().endReason, 'stopped');
  assert.equal(session.snapshot().text, 'again');
  assert.equal(session.stop(), null);

  session.reset();
  assert.equal(session.snapshot().status, 'idle');
  assert.equal(session.requestIdValue(), null);
});

test('logs session records end/error states and enforces frontend buffer cap', () => {
  const session = new ProcessLogsSession({ newRequestId: () => 'req-2', maxChars: 8 });
  session.begin(9, { follow: false });
  session.handleMessage({ type: 'process_logs_start', requestId: 'req-2', target: '/var/log/syslog' });
  session.handleMessage({ type: 'process_logs_chunk', requestId: 'req-2', data: 'abcdefghij' });
  assert.equal(session.snapshot().text, 'cdefghij');
  assert.equal(session.snapshot().truncated, true);
  session.pause();
  session.handleMessage({ type: 'process_logs_chunk', requestId: 'req-2', data: 'klmnop' });
  assert.equal(session.snapshot().truncated, true);
  session.resume();
  assert.equal(session.snapshot().text, 'ijklmnop');
  session.handleMessage({ type: 'process_logs_end', requestId: 'req-2', reason: 'complete' });
  assert.equal(session.snapshot().status, 'ended');
  assert.equal(session.snapshot().endReason, 'complete');

  session.begin(10, {});
  session.handleMessage({ type: 'process_logs_error', requestId: 'req-2', code: 'tool_missing', message: 'missing' });
  assert.equal(session.snapshot().status, 'error');
  assert.equal(session.snapshot().errorCode, 'tool_missing');
  assert.equal(session.snapshot().errorMessage, 'missing');
  session.handleMessage({ type: 'process_logs_error', requestId: '', code: 'path_not_allowed', message: '' });
  assert.equal(session.snapshot().status, 'error');
  assert.equal(session.snapshot().errorCode, 'path_not_allowed');

  assert.match(logErrorText('path_not_allowed', 'zh-CN'), /\/var\/log\//);
  assert.match(logErrorText('tool_missing', 'en'), /journalctl/);
  assert.match(logErrorText('unknown', 'en'), /Failed/);
  assert.match(logEndText('limit', 'zh-CN'), /上限/);
  assert.match(logEndText('closed', 'en'), /ended/);
});

function fakeElement() {
  const listeners = new Map<string, (event: any) => void>();
  return {
    textContent: '', title: '', value: '', checked: false, disabled: false, hidden: false,
    scrollTop: 0, scrollHeight: 0, open: false, selected: '', command: '',
    addEventListener(type: string, listener: (event: any) => void) { listeners.set(type, listener); },
    emit(type: string) { listeners.get(type)?.({ preventDefault() {} }); },
    showModal() { this.open = true; },
    close() { this.open = false; },
  };
}

test('logs panel opens, sends start, pauses, clears, stops and maps errors', () => {
  const elements: any = {
    dialog: fakeElement(), pid: fakeElement(), command: fakeElement(),
    source: { ...fakeElement(), value: 'auto' }, path: fakeElement(), lines: { ...fakeElement(), value: '200' },
    follow: { ...fakeElement(), checked: true },
    startButton: fakeElement(), pauseButton: fakeElement(), clearButton: fakeElement(),
    stopButton: fakeElement(), closeButton: fakeElement(), status: fakeElement(), error: fakeElement(), output: fakeElement(),
  };
  const sent: any[] = [];
  const toasts: any[] = [];
  let language: 'zh-CN' | 'en' = 'zh-CN';
  const panel = new ProcessLogsPanel({
    elements,
    getLanguage: () => language,
    canSend: () => true,
    send: (message) => sent.push(message),
    toast: (zh, en, kind) => toasts.push({ zh, en, kind }),
  });
  panel.open(42, 'node app.js');
  assert.equal(elements.dialog.open, true);
  assert.equal(elements.pid.textContent, '42');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'process_logs');
  assert.equal(sent[0].pid, 42);
  const requestId = sent[0].requestId;
  assert.equal(panel.handleMessage({ type: 'process_logs_start', requestId, target: 'journal:_PID=42', follow: true }), true);
  assert.match(elements.status.textContent, /正在读取日志/);
  panel.handleMessage({ type: 'process_logs_chunk', requestId, data: 'hello' });
  assert.equal(elements.output.textContent, 'hello');
  elements.pauseButton.emit('click');
  assert.match(elements.pauseButton.textContent, /继续/);
  panel.handleMessage({ type: 'process_logs_chunk', requestId, data: 'world' });
  assert.equal(elements.output.textContent, 'hello');
  elements.pauseButton.emit('click');
  assert.match(elements.pauseButton.textContent, /暂停/);
  assert.equal(elements.output.textContent, 'helloworld');
  elements.clearButton.emit('click');
  assert.equal(elements.output.textContent, '');
  elements.stopButton.emit('click');
  assert.equal(sent.at(-1).type, 'process_logs_stop');
  assert.equal(sent.at(-1).requestId, requestId);

  // 文件来源缺少路径时给出本地错误提示。
  elements.source.value = 'file';
  elements.path.value = '';
  elements.startButton.emit('click');
  assert.equal(elements.error.hidden, false);
  assert.match(elements.error.textContent, /\/var\/log\//);
  elements.path.value = '/var/log/syslog';
  elements.lines.value = '50';
  elements.startButton.emit('click');
  assert.equal(sent.at(-1).source, 'file');
  assert.equal(sent.at(-1).path, '/var/log/syslog');
  assert.equal(sent.at(-1).lines, 50);

  const secondId = sent.at(-1).requestId;
  panel.handleMessage({ type: 'process_logs_error', requestId: secondId, code: 'tool_missing', message: 'missing' });
  assert.equal(elements.error.hidden, false);
  assert.match(elements.error.textContent, /journalctl/);

  language = 'en';
  panel.setLanguage();
  assert.match(elements.pauseButton.textContent, /Pause|Resume/);
  elements.closeButton.emit('click');
  assert.equal(elements.dialog.open, false);
  panel.reset();
  panel.setLanguage();
  panel.handleMessage({ type: 'unknown' });

  const blocked = new ProcessLogsPanel({
    elements,
    getLanguage: () => 'en',
    canSend: () => false,
    send: () => { throw new Error('should not send'); },
    toast: (zh, en, kind) => toasts.push({ zh, en, kind }),
  });
  blocked.open(7, 'x');
  assert.equal(toasts.at(-1).kind, 'error');
  assert.equal(panel.handleMessage({ type: 'process_logs_chunk', requestId: secondId, data: 'late' }), false);
});
