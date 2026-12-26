import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  parseKeyboardInteractiveChallenge,
  parseKeyboardInteractiveResponse,
  MAX_KEYBOARD_INTERACTIVE_RESPONSE_LENGTH,
  MAX_KEYBOARD_INTERACTIVE_TOTAL_RESPONSE_LENGTH,
} from '../src/ssh/auth-password.ts';

const result = await build({
  stdin: {
    contents: "export * from './src/backend/session.ts'; export { SSHAuthDefectError } from './src/ssh/client.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession, SSHAuthDefectError } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

const encoder = new TextEncoder();

function concat(...arrays: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(arrays.reduce((total, value) => total + value.length, 0));
  let offset = 0;
  for (const value of arrays) { output.set(value, offset); offset += value.length; }
  return output;
}

function encodeString(value: string): Uint8Array {
  const data = encoder.encode(value);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length, false);
  return concat(length, data);
}

function infoRequest(options: {
  name?: string;
  instruction?: string;
  language?: string;
  prompts?: Array<{ text: string; echo: boolean }>;
} = {}): Uint8Array {
  const prompts = options.prompts ?? [];
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, prompts.length, false);
  return concat(
    new Uint8Array([60]),
    encodeString(options.name ?? ''),
    encodeString(options.instruction ?? ''),
    encodeString(options.language ?? ''),
    count,
    ...prompts.map((prompt) => concat(encodeString(prompt.text), new Uint8Array([prompt.echo ? 1 : 0]))),
  );
}

function authFailure(methods: string, partialSuccess = 0): Uint8Array {
  return concat(new Uint8Array([51]), encodeString(methods), new Uint8Array([partialSuccess]));
}

function authPrompts(messages: any[]) {
  return messages.filter((message) => message.type === 'auth_prompt');
}

function readResponses(payload: Uint8Array): string[] {
  assert.equal(payload[0], 61);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint32(1, false);
  const responses: string[] = [];
  let offset = 5;
  for (let index = 0; index < count; index++) {
    const length = view.getUint32(offset, false);
    offset += 4;
    responses.push(new TextDecoder().decode(payload.subarray(offset, offset + length)));
    offset += length;
  }
  assert.equal(offset, payload.length);
  return responses;
}

function fixture(options: {
  authMethod?: string;
  mode?: string;
  password?: string;
  ws?: boolean;
  hooks?: unknown;
} = {}) {
  const messages: any[] = [];
  const closes: number[] = [];
  const ws = options.ws === false ? null : {
    readyState: WebSocket.OPEN,
    send: (raw: string) => messages.push(JSON.parse(raw)),
    close: (code: number) => closes.push(code),
  };
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const socket = {
    readable: new ReadableStream<Uint8Array>({ start(value) { controller = value; } }),
    close() {},
  };
  const config: any = {
    host: '192.0.2.10',
    port: 22,
    username: 'root',
    authMethod: options.authMethod ?? 'password',
    password: options.password ?? 'test-only',
    privateKey: options.authMethod === 'publickey' ? 'test-only-key' : undefined,
    mode: options.mode,
  };
  const session: any = new SSHSession(ws, socket, config, options.hooks);
  session.client.phase = 'auth';
  session.client.authRequestSent = true;
  const sent: Uint8Array[] = [];
  session.client.sendEncrypted = async (payload: Uint8Array) => { sent.push(payload); };
  return {
    session, config, messages, closes, sent,
    push: (data: Uint8Array) => controller!.enqueue(data),
  };
}

test('keyboard-interactive challenge parser enforces framing, count and byte limits', () => {
  const parsed = parseKeyboardInteractiveChallenge(infoRequest({
    name: 'MFA', instruction: 'Enter code', language: 'en-US',
    prompts: [{ text: 'Verification code: ', echo: false }, { text: 'Backup code: ', echo: true }],
  }));
  assert.deepEqual(parsed, {
    name: 'MFA', instruction: 'Enter code', language: 'en-US',
    prompts: [{ text: 'Verification code: ', echo: false }, { text: 'Backup code: ', echo: true }],
  });
  assert.throws(() => parseKeyboardInteractiveChallenge(new Uint8Array([59])), /message type/);
  const tooMany = infoRequest({ prompts: Array.from({ length: 17 }, () => ({ text: 'Code: ', echo: false })) });
  assert.throws(() => parseKeyboardInteractiveChallenge(tooMany), /too many prompts/);
  const oversizedName = concat(new Uint8Array([60]), encodeString('a'.repeat(4097)), encodeString(''), encodeString(''), new Uint8Array(4));
  assert.throws(() => parseKeyboardInteractiveChallenge(oversizedName), /Malformed/);
  const oversizedInstruction = concat(new Uint8Array([60]), encodeString(''), encodeString('a'.repeat(4097)), encodeString(''), new Uint8Array(4));
  assert.throws(() => parseKeyboardInteractiveChallenge(oversizedInstruction), /Malformed/);
  const oversizedLanguage = concat(new Uint8Array([60]), encodeString(''), encodeString(''), encodeString('a'.repeat(65)), new Uint8Array(4));
  assert.throws(() => parseKeyboardInteractiveChallenge(oversizedLanguage), /Malformed/);
  const oversizedPrompt = infoRequest({ prompts: [{ text: 'a'.repeat(4097), echo: false }] });
  assert.throws(() => parseKeyboardInteractiveChallenge(oversizedPrompt), /Malformed/);
  const emptyPrompt = infoRequest({ prompts: [{ text: '', echo: false }] });
  assert.throws(() => parseKeyboardInteractiveChallenge(emptyPrompt), /Malformed/);
  const invalidEcho = concat(new Uint8Array([60]), encodeString(''), encodeString(''), encodeString(''), new Uint8Array([0, 0, 0, 1]), encodeString('Code: '), new Uint8Array([2]));
  assert.throws(() => parseKeyboardInteractiveChallenge(invalidEcho), /Malformed/);
  assert.throws(() => parseKeyboardInteractiveChallenge(concat(infoRequest(), new Uint8Array([0]))), /trailing data/);
  const truncated = infoRequest({ prompts: [{ text: 'Code: ', echo: false }] }).slice(0, -1);
  assert.throws(() => parseKeyboardInteractiveChallenge(truncated), /Malformed/);
  const invalidUtf8 = concat(new Uint8Array([60]), encodeString(''), encodeString(''), encodeString(''), new Uint8Array([0, 0, 0, 1]), new Uint8Array([0, 0, 0, 2, 0xff, 0xfe, 0]));
  assert.throws(() => parseKeyboardInteractiveChallenge(invalidUtf8), /Malformed SSH keyboard-interactive text/);
});

test('auth_response control frames are validated before reaching the SSH protocol', () => {
  assert.deepEqual(parseKeyboardInteractiveResponse({ type: 'auth_response', id: '1', responses: ['123456'] }, '1', 1), ['123456']);
  assert.deepEqual(parseKeyboardInteractiveResponse({ type: 'auth_response', id: '1', responses: ['a', 'b'], cancelled: false }, '1', 2), ['a', 'b']);
  assert.equal(parseKeyboardInteractiveResponse({ type: 'auth_response', id: '1', cancelled: true }, '1', 2), null);
  for (const [invalid, promptCount] of [
    [null, 1],
    [[], 1],
    [{ type: 'auth_prompt', id: '1', responses: ['a'] }, 1],
    [{ type: 'auth_response', id: '2', responses: ['a'] }, 1],
    [{ type: 'auth_response', id: 1, responses: ['a'] }, 1],
    [{ type: 'auth_response', id: '1' }, 1],
    [{ type: 'auth_response', id: '1', responses: ['a', 'b'] }, 1],
    [{ type: 'auth_response', id: '1', responses: ['a'] }, 2],
    [{ type: 'auth_response', id: '1', responses: [1] }, 1],
    [{ type: 'auth_response', id: '1', cancelled: 'yes', responses: ['a'] }, 1],
    [{ type: 'auth_response', id: '1', cancelled: true, responses: ['a'] }, 1],
    [{ type: 'auth_response', id: '1', responses: ['a'.repeat(MAX_KEYBOARD_INTERACTIVE_RESPONSE_LENGTH + 1)] }, 1],
    [{ type: 'auth_response', id: '1', responses: Array.from({ length: 17 }, () => 'a'.repeat(4096)) }, 17],
  ] as Array<[unknown, number]>) {
    assert.throws(
      () => parseKeyboardInteractiveResponse(invalid, '1', promptCount),
      /Invalid SSH authentication response/,
      JSON.stringify(invalid),
    );
  }
  const maxResponses = Array.from({ length: 16 }, () => 'a'.repeat(4096));
  assert.equal(maxResponses.reduce((total, value) => total + value.length, 0), MAX_KEYBOARD_INTERACTIVE_TOTAL_RESPONSE_LENGTH);
  assert.deepEqual(
    parseKeyboardInteractiveResponse({ type: 'auth_response', id: '1', responses: maxResponses }, '1', 16),
    maxResponses,
  );
});

test('unambiguous password prompts reuse the stored password only once', async () => {
  const f = fixture();
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  await f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'Password: ', echo: false }] }));
  assert.equal(f.messages.length, 0);
  assert.deepEqual(readResponses(f.sent[0]), ['test-only']);
  assert.equal(f.config.password, undefined);

  const pending = f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'Password: ', echo: false }] }));
  assert.equal(authPrompts(f.messages).length, 1);
  assert.equal(authPrompts(f.messages)[0].type, 'auth_prompt');
  await f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: authPrompts(f.messages)[0].id, responses: ['second-factor'] }));
  await pending;
  assert.deepEqual(readResponses(f.sent[1]), ['second-factor']);
});

test('context-specific or echoed password prompts never receive the stored password automatically', async () => {
  for (const challenge of [
    infoRequest({ name: 'OTP', prompts: [{ text: 'Password: ', echo: false }] }),
    infoRequest({ prompts: [{ text: 'Password: ', echo: true }] }),
    infoRequest({ prompts: [{ text: 'One-time code: ', echo: false }] }),
    infoRequest({ prompts: [{ text: 'Password: ', echo: false }, { text: 'OTP: ', echo: false }] }),
  ]) {
    const f = fixture();
    f.session.client.passwordAuthMethod = 'keyboard-interactive';
    const pending = f.session.client.handleAuth(60, challenge);
    const prompt = authPrompts(f.messages)[0];
    assert.equal(authPrompts(f.messages).length, 1);
    assert.equal(prompt.type, 'auth_prompt');
    await f.session.handleClientMessage(JSON.stringify({
      type: 'auth_response', id: prompt.id,
      responses: prompt.prompts.map(() => 'interactive'),
    }));
    await pending;
    assert.equal(f.config.password, undefined);
    assert.ok(!readResponses(f.sent[0]).includes('test-only'));
  }
});

test('multiple keyboard-interactive rounds prompt through the WebSocket with distinct ids', async () => {
  const f = fixture();
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  const first = f.session.client.handleAuth(60, infoRequest({ name: 'MFA', instruction: 'Enter code', prompts: [{ text: 'Verification code: ', echo: false }] }));
  assert.equal(authPrompts(f.messages).length, 1);
  assert.deepEqual(authPrompts(f.messages)[0], {
    type: 'auth_prompt', id: '1', name: 'MFA', instruction: 'Enter code',
    prompts: [{ text: 'Verification code: ', echo: false }],
  });
  await assert.rejects(
    f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: '1', responses: ['a', 'b'] })),
    /Invalid SSH authentication response/,
  );
  assert.ok(f.session.pendingAuthPrompt);
  await f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: '1', responses: ['123456'] }));
  await first;
  assert.deepEqual(readResponses(f.sent[0]), ['123456']);

  const second = f.session.client.handleAuth(60, infoRequest({
    name: 'MFA', instruction: 'Confirm backup',
    prompts: [{ text: 'Backup code: ', echo: true }, { text: 'PIN: ', echo: false }],
  }));
  assert.equal(authPrompts(f.messages).length, 2);
  assert.equal(authPrompts(f.messages)[1].id, '2');
  await f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: '2', responses: ['backup', '9999'], cancelled: false }));
  await second;
  assert.deepEqual(readResponses(f.sent[1]), ['backup', '9999']);
  assert.equal(f.session.pendingAuthPrompt, null);
});

test('zero-prompt keyboard-interactive challenges answer automatically', async () => {
  const f = fixture();
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  await f.session.client.handleAuth(60, infoRequest({ name: 'Banner', instruction: 'Press continue' }));
  assert.equal(f.messages.length, 0);
  assert.deepEqual(readResponses(f.sent[0]), []);
});

test('auth_response before a prompt is rejected and cancelled prompts fail without retrying', async () => {
  const f = fixture();
  await assert.rejects(
    f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: '1', responses: [] })),
    /Unexpected SSH authentication response/,
  );
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  const pending = f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] }));
  const prompt = authPrompts(f.messages)[0];
  await assert.rejects(
    f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: prompt.id, cancelled: true, responses: ['x'] })),
    /Invalid SSH authentication response/,
  );
  await f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: prompt.id, cancelled: true }));
  await assert.rejects(pending, (error: unknown) =>
    error instanceof SSHAuthDefectError && /cancelled or timed out/.test(error.message));
  assert.equal(f.sent.length, 0);
});

test('closing the session releases a pending keyboard-interactive prompt', async () => {
  const f = fixture();
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  const pending = f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] }));
  assert.equal(authPrompts(f.messages).length, 1);
  f.session.close();
  await pending;
  assert.equal(f.session.pendingAuthPrompt, null);
  assert.equal(f.sent.length, 0);
});

test('non-interactive sessions reject keyboard-interactive prompts before contacting the client', async () => {
  for (const options of [{ mode: 'exec' }, { mode: 'sftp' }, { ws: false }]) {
    const f = fixture(options);
    f.session.client.passwordAuthMethod = 'keyboard-interactive';
    await assert.rejects(
      f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] })),
      (error: unknown) => error instanceof SSHAuthDefectError && /requires the interactive terminal/.test(error.message),
    );
    assert.equal(f.messages.length, 0);
    assert.equal(f.sent.length, 0);
  }
});

test('partial password or publickey success with keyboard-interactive continues with interactive MFA', async () => {
  for (const authMethod of ['password', 'publickey']) {
    const f = fixture({ authMethod });
    await f.session.client.handleAuth(51, authFailure('keyboard-interactive', 1));
    assert.equal(f.session.client.passwordAuthMethod, 'keyboard-interactive');
    assert.equal(f.config.password, undefined);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0][0], 50);

    const pending = f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'Password: ', echo: false }] }));
    const prompt = authPrompts(f.messages)[0];
    assert.equal(prompt?.type, 'auth_prompt');
    await f.session.handleClientMessage(JSON.stringify({
      type: 'auth_response', id: prompt.id, responses: ['second-factor'],
    }));
    await pending;
    assert.deepEqual(readResponses(f.sent[1]), ['second-factor']);
  }
});

test('partial success without keyboard-interactive reports an unsupported additional factor', async () => {
  for (const methods of ['publickey', 'password,publickey', '']) {
    const f = fixture();
    await assert.rejects(
      f.session.client.handleAuth(51, authFailure(methods, 1)),
      (error: unknown) => error instanceof SSHAuthDefectError && /unsupported additional factor/.test(error.message),
    );
    assert.equal(f.sent.length, 0);
    assert.equal(f.config.password, undefined);
  }
});

test('keyboard-interactive rounds are capped for both challenges and partial success', async () => {
  const challenged = fixture();
  challenged.session.client.passwordAuthMethod = 'keyboard-interactive';
  challenged.session.client.keyboardInteractiveRounds = 16;
  await assert.rejects(
    challenged.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] })),
    (error: unknown) => error instanceof SSHAuthDefectError && /Too many SSH keyboard-interactive challenge rounds/.test(error.message),
  );

  const partial = fixture();
  partial.session.client.keyboardInteractiveRounds = 16;
  await assert.rejects(
    partial.session.client.handleAuth(51, authFailure('keyboard-interactive', 1)),
    (error: unknown) => error instanceof SSHAuthDefectError && /Too many SSH keyboard-interactive authentication rounds/.test(error.message),
  );
  assert.equal(partial.sent.length, 0);
});

test('jump-host hooks answer prompts without using the WebSocket', async () => {
  const challenges: any[] = [];
  const f = fixture({
    hooks: {
      promptKeyboardInteractive: async (challenge: any) => {
        challenges.push(challenge);
        return ['hook-answer'];
      },
    },
  });
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  await f.session.client.handleAuth(60, infoRequest({ name: 'MFA', instruction: 'Jump', prompts: [{ text: 'OTP: ', echo: false }] }));
  assert.equal(f.messages.length, 0);
  assert.deepEqual(readResponses(f.sent[0]), ['hook-answer']);
  assert.deepEqual(challenges, [{
    name: 'MFA', instruction: 'Jump', language: '',
    prompts: [{ text: 'OTP: ', echo: false }],
  }]);

  const cancelled = fixture({ hooks: { promptKeyboardInteractive: async () => null } });
  cancelled.session.client.passwordAuthMethod = 'keyboard-interactive';
  await assert.rejects(
    cancelled.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] })),
    (error: unknown) => error instanceof SSHAuthDefectError && /cancelled or timed out/.test(error.message),
  );
  assert.equal(cancelled.sent.length, 0);

  const invalid = fixture({ hooks: { promptKeyboardInteractive: async () => ['one', 'two'] } });
  invalid.session.client.passwordAuthMethod = 'keyboard-interactive';
  await assert.rejects(
    invalid.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] })),
    /Invalid SSH keyboard-interactive responses/,
  );
  assert.equal(invalid.sent.length, 0);
});

test('forwarding mode accepts interactive prompts while non-forward session modes do not', async () => {
  const f = fixture({ mode: 'forward' });
  f.session.client.passwordAuthMethod = 'keyboard-interactive';
  const pending = f.session.client.handleAuth(60, infoRequest({ prompts: [{ text: 'OTP: ', echo: false }] }));
  const prompt = authPrompts(f.messages)[0];
  assert.equal(authPrompts(f.messages).length, 1);
  await f.session.handleClientMessage(JSON.stringify({ type: 'auth_response', id: prompt.id, responses: ['123456'] }));
  await pending;
  assert.deepEqual(readResponses(f.sent[0]), ['123456']);
});
