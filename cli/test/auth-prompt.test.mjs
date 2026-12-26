import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { answerAuthPrompt } from '../lib/operations.mjs';

class FakeInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  paused = true;
  rawModes = [];
  setRawMode(value) { this.isRaw = value; this.rawModes.push(value); }
  resume() { this.paused = false; }
  pause() { this.paused = true; }
}

function fakeStderr(writable = true) {
  return { isTTY: writable, writes: [], write(value) { this.writes.push(String(value)); return true; } };
}

function fakeChannel() {
  return { sent: [], send(message) { this.sent.push(message); } };
}

const host = { name: 'internal' };
const challenge = {
  type: 'auth_prompt', id: 'prompt-1', name: 'MFA', instruction: 'Enter code',
  prompts: [{ text: 'Code: ', echo: false }, { text: 'Label: ', echo: true }],
};

test('interactive CLI prompts read multiple fields without echoing secrets', async () => {
  const stdin = new FakeInput();
  const stderr = fakeStderr();
  const channel = fakeChannel();
  const pending = answerAuthPrompt(channel, challenge, undefined, host, undefined, { stdin, stderr });
  assert.equal(stdin.listenerCount('data'), 1);
  assert.equal(stdin.isRaw, true);
  stdin.emit('data', Buffer.from('123\x7f4\r'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stdin.listenerCount('data'), 1);
  stdin.emit('data', Buffer.from('abc\x1b[A\r'));
  await pending;
  assert.deepEqual(channel.sent, [
    { type: 'auth_response', id: 'prompt-1', responses: ['124', 'abc'] },
  ]);
  const output = stderr.writes.join('');
  assert.match(output, /internal requires additional SSH authentication\./);
  assert.match(output, /MFA/);
  assert.match(output, /Enter code/);
  assert.match(output, /Code: /);
  assert.match(output, /Label: abc/);
  assert.equal(stdin.isRaw, false);
  assert.equal(stdin.listenerCount('data'), 0);
  assert.equal(stdin.paused, true);
});

test('Ctrl+C aborts an interactive CLI prompt without sending a response', async () => {
  const stdin = new FakeInput();
  const stderr = fakeStderr();
  const channel = fakeChannel();
  const pending = answerAuthPrompt(channel, challenge, undefined, host, undefined, { stdin, stderr });
  stdin.emit('data', Buffer.from('\x03'));
  await assert.rejects(pending, /Interrupted/);
  assert.equal(channel.sent.length, 0);
  assert.equal(stdin.isRaw, false);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('non-interactive CLI modes and non-TTY streams fail before reading input', async () => {
  const stdin = new FakeInput();
  const stderr = fakeStderr();
  const channel = fakeChannel();
  await assert.rejects(
    answerAuthPrompt(channel, challenge, 'exec', host, undefined, { stdin, stderr }),
    error => error.kind === 'auth' && /Interactive SSH authentication is required by internal; use "edgessh connect" in a terminal or the web terminal/.test(error.message),
  );
  await assert.rejects(
    answerAuthPrompt(channel, challenge, undefined, host, undefined, { stdin: { isTTY: false }, stderr: fakeStderr(false) }),
    error => error.kind === 'auth' && /Interactive SSH authentication is required by internal/.test(error.message),
  );
  assert.equal(channel.sent.length, 0);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('jump-host prompts identify the jump host and strip terminal control sequences', async () => {
  const stdin = new FakeInput();
  const stderr = fakeStderr();
  const channel = fakeChannel();
  const pending = answerAuthPrompt(channel, {
    type: 'auth_prompt', hop: 'jump', id: 'jump-1', name: 'MFA\x1b[31m', instruction: 'Jump verification',
    prompts: [{ text: 'Code\x07: ', echo: false }],
  }, undefined, host, { host: 'jump.example', port: 2200 }, { stdin, stderr });
  stdin.emit('data', Buffer.from('654321\r'));
  await pending;
  assert.deepEqual(channel.sent, [
    { type: 'auth_response', id: 'jump-1', responses: ['654321'] },
  ]);
  const output = stderr.writes.join('');
  assert.match(output, /jump host jump\.example:2200 \(internal\) requires additional SSH authentication\./);
  assert.ok(!output.includes('\x1b'));
  assert.ok(!output.includes('\x07'));
});

test('invalid auth_prompt frames are rejected before prompting', async () => {
  const channel = fakeChannel();
  for (const message of [
    null,
    { id: 'bad id', prompts: [{ text: 'OTP: ', echo: false }] },
    { id: 'p1', prompts: [] },
    { id: 'p1', prompts: Array.from({ length: 17 }, () => ({ text: 'OTP: ', echo: false })) },
    { id: 'p1', prompts: [{ text: '', echo: false }] },
    { id: 'p1', prompts: [{ text: 'OTP: ', echo: 'no' }] },
    { id: 'p1', name: 'a'.repeat(4097), prompts: [{ text: 'OTP: ', echo: false }] },
  ]) {
    await assert.rejects(
      answerAuthPrompt(channel, message, undefined, host, undefined, { stdin: new FakeInput(), stderr: fakeStderr() }),
      /Invalid SSH authentication prompt/,
      JSON.stringify(message),
    );
  }
  assert.equal(channel.sent.length, 0);
});
