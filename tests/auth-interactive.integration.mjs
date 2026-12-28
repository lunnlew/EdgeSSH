// Independent ssh2 server integration for keyboard-interactive fallback and MFA partial success.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { build } from 'esbuild';
import ssh2 from '../cli/node_modules/ssh2/lib/index.js';

const { Server, utils } = ssh2;
const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  stdin: { contents: "export * from './src/backend/session.ts'; export { SSHAuthDefectError } from './src/ssh/client.ts';", resolveDir: root, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SSHSession, SSHAuthDefectError } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

async function startServer(onAuthentication) {
  const hostKey = utils.generateKeyPairSync('ed25519');
  const clients = new Set();
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', (context) => {
      try { onAuthentication(context); } catch (error) { context.reject(); throw error; }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    async close() {
      for (const client of [...clients]) client.end();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function connect(port, config, answer = () => null) {
  let session;
  const messages = [];
  const prompts = [];
  const connection = createConnection(port, '127.0.0.1');
  await once(connection, 'connect');
  const ws = {
    readyState: WebSocket.OPEN,
    send(raw) {
      const message = JSON.parse(raw);
      messages.push(message);
      if (message.type === 'host_key') {
        queueMicrotask(() => {
          session.handleClientMessage(JSON.stringify({
            type: 'host_key_decision', fingerprint: message.fingerprint, accept: true,
          })).catch(() => {});
        });
      } else if (message.type === 'auth_prompt') {
        prompts.push(message);
        const responses = answer(message, prompts.length);
        queueMicrotask(() => {
          session.handleClientMessage(JSON.stringify(responses === null
            ? { type: 'auth_response', id: message.id, cancelled: true }
            : { type: 'auth_response', id: message.id, responses })).catch(() => {});
        });
      }
    },
    close() {},
  };
  session = new SSHSession(ws, {
    readable: Readable.toWeb(connection),
    writable: Writable.toWeb(connection),
    close() { connection.destroy(); },
  }, {
    host: '127.0.0.1', port, username: 'root', authMethod: 'password',
    password: 'secret', mode: 'forward', timeoutMs: 20_000, ...config,
  });
  await session.start();
  return {
    session, messages, prompts,
    close() { session.close(); },
  };
}

test('password fallback auto-answers an unambiguous keyboard-interactive password prompt', async () => {
  const seen = [];
  const server = await startServer((context) => {
    if (context.method === 'password') return context.reject(['keyboard-interactive']);
    if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive']);
    context.prompt([{ prompt: 'Password: ', echo: false }], '', '', (answers) => {
      seen.push(answers);
      if (answers[0] === 'secret') context.accept();
      else context.reject(['keyboard-interactive']);
    });
  });
  let client;
  try {
    client = await connect(server.port, {});
    await client.session.ready;
    assert.equal(client.prompts.length, 0);
    assert.deepEqual(seen, [['secret']]);
    assert.equal(client.session.config.password, undefined);
    assert.ok(client.messages.some((message) => message.type === 'ready'));
  } finally {
    client?.close();
    await server.close();
  }
});

test('password partial success continues through multiple interactive keyboard-interactive rounds', async () => {
  const seen = [];
  const server = await startServer((context) => {
    if (context.method === 'password') {
      seen.push(['password', context.password]);
      return context.reject(['keyboard-interactive'], true);
    }
    if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive']);
    context.prompt([{ prompt: 'Verification code: ', echo: false }], 'MFA', 'Enter code', (first) => {
      seen.push(['first', [...first]]);
      if (first[0] !== '654321') return context.reject(['keyboard-interactive']);
      context.prompt([{ prompt: 'Backup code: ', echo: true }], '', '', (second) => {
        seen.push(['second', [...second]]);
        if (second[0] === 'backup') context.accept();
        else context.reject(['keyboard-interactive']);
      });
    });
  });
  let client;
  try {
    client = await connect(server.port, { password: 'first-factor' }, (_message, round) => round === 1 ? ['654321'] : ['backup']);
    await client.session.ready;
    assert.equal(client.prompts.length, 2);
    assert.deepEqual(client.prompts[0], {
      type: 'auth_prompt', id: '1', name: 'MFA', instruction: 'Enter code',
      prompts: [{ text: 'Verification code: ', echo: false }],
    });
    assert.equal(client.prompts[1].id, '2');
    assert.deepEqual(client.prompts[1].prompts, [{ text: 'Backup code: ', echo: true }]);
    assert.deepEqual(seen, [
      ['password', 'first-factor'],
      ['first', ['654321']],
      ['second', ['backup']],
    ]);
    assert.equal(client.session.config.password, undefined);
    assert.ok(client.messages.some((message) => message.type === 'ready'));
  } finally {
    client?.close();
    await server.close();
  }
});

test('publickey partial success requires an interactive keyboard-interactive factor', async () => {
  const userKey = utils.generateKeyPairSync('ed25519');
  const seen = [];
  const server = await startServer((context) => {
    if (context.method === 'publickey') {
      seen.push(['publickey', Boolean(context.signature)]);
      return context.reject(['keyboard-interactive'], true);
    }
    if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive']);
    context.prompt([{ prompt: 'OTP: ', echo: false }], 'MFA', '', (answers) => {
      seen.push(['otp', [...answers]]);
      if (answers[0] === '111222') context.accept();
      else context.reject(['keyboard-interactive']);
    });
  });
  let client;
  try {
    client = await connect(server.port, { authMethod: 'publickey', privateKey: userKey.private }, () => ['111222']);
    await client.session.ready;
    assert.equal(client.prompts.length, 1);
    assert.equal(client.prompts[0].prompts[0].text, 'OTP: ');
    assert.deepEqual(seen, [
      ['publickey', true],
      ['otp', ['111222']],
    ]);
    assert.ok(client.messages.some((message) => message.type === 'ready'));
  } finally {
    client?.close();
    await server.close();
  }
});

test('rejected keyboard-interactive answers stop without retrying or re-sending credentials', async () => {
  let attempts = 0;
  const server = await startServer((context) => {
    if (context.method === 'password') return context.reject(['keyboard-interactive'], true);
    if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive']);
    attempts++;
    context.prompt([{ prompt: 'OTP: ', echo: false }], 'MFA', '', (answers) => {
      if (answers[0] === '000000') context.accept();
      else context.reject(['keyboard-interactive']);
    });
  });
  let client;
  try {
    client = await connect(server.port, {}, () => ['wrong']);
    await assert.rejects(client.session.ready, (error) =>
      error instanceof SSHAuthDefectError && /SSH authentication failed/.test(error.message));
    assert.equal(attempts, 1);
    assert.equal(client.prompts.length, 1);
    const failure = client.messages.find((message) => message.type === 'error');
    assert.equal(failure.retryable, false);
  } finally {
    client?.close();
    await server.close();
  }
});

test('non-interactive exec mode fails before prompting over the WebSocket', async () => {
  const server = await startServer((context) => {
    if (context.method === 'password') return context.reject(['keyboard-interactive'], true);
    if (context.method !== 'keyboard-interactive') return context.reject(['keyboard-interactive']);
    context.prompt([{ prompt: 'OTP: ', echo: false }], 'MFA', '', () => context.reject(['keyboard-interactive']));
  });
  let client;
  try {
    client = await connect(server.port, { mode: 'exec', command: 'true' });
    await assert.rejects(client.session.ready, (error) =>
      error instanceof SSHAuthDefectError && /requires the interactive terminal/.test(error.message));
    assert.equal(client.prompts.length, 0);
    const failure = client.messages.find((message) => message.type === 'error');
    assert.equal(failure.retryable, false);
  } finally {
    client?.close();
    await server.close();
  }
});
