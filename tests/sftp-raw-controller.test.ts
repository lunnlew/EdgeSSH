import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_OPEN,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
} from '../src/types.ts';

const bundle = await build({
  stdin: {
    contents: "export { SftpController } from './src/backend/sftp-controller.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { SftpController } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function confirmationPayload(localID: number, remoteID: number): Uint8Array {
  const payload = new Uint8Array(17);
  payload[0] = SSH_MSG_CHANNEL_OPEN_CONFIRMATION;
  const view = new DataView(payload.buffer);
  view.setUint32(1, localID);
  view.setUint32(5, remoteID);
  view.setUint32(9, 128 * 1024);
  view.setUint32(13, 32 * 1024);
  return payload;
}

function channelDataPayload(localID: number, data: Uint8Array): Uint8Array {
  const payload = new Uint8Array(9 + data.length);
  payload[0] = SSH_MSG_CHANNEL_DATA;
  new DataView(payload.buffer).setUint32(1, localID);
  new DataView(payload.buffer).setUint32(5, data.length);
  payload.set(data, 9);
  return payload;
}

function exitStatusPayload(localID: number, code: number): Uint8Array {
  const payload = new Uint8Array(25);
  payload[0] = SSH_MSG_CHANNEL_REQUEST;
  const view = new DataView(payload.buffer);
  view.setUint32(1, localID);
  view.setUint32(5, 11);
  payload.set(new TextEncoder().encode('exit-status'), 9);
  payload[20] = 0;
  view.setUint32(21, code);
  return payload;
}

function setup() {
  const registered = new Map<number, any>();
  const encrypted: Uint8Array[] = [];
  const channelData: Uint8Array[] = [];
  const closedChannels: any[] = [];
  const messages: Record<string, any>[] = [];
  const binary: Uint8Array[] = [];
  let nextID = 7;
  const ws = {
    readyState: WebSocket.OPEN,
    send(value: string | Uint8Array) {
      if (typeof value === 'string') messages.push(JSON.parse(value));
      else binary.push(Uint8Array.from(value));
    },
    close() { /* no-op */ },
  };
  const controller = new SftpController({
    isClosed: () => false,
    isReady: () => true,
    allocateChannelID: () => nextID++,
    registerChannel: (id: number, channel: any) => { registered.set(id, channel); },
    unregisterChannel: (id: number) => { registered.delete(id); },
    sendEncrypted: async (payload: Uint8Array) => { encrypted.push(Uint8Array.from(payload)); },
    sendChannelData: async (_channel: any, chunk: any) => {
      channelData.push(chunk.source.slice(chunk.sourceOffset, chunk.sourceOffset + chunk.bytesConsumed));
    },
    closeAuxiliaryChannel: async (channel: any) => { closedChannels.push(channel); },
  });
  controller.attachWebSocket(ws);
  return { controller, registered, encrypted, channelData, closedChannels, messages, binary };
}

async function openRaw(controller: any, registered: Map<number, any>) {
  await controller.handleClientMessage(JSON.stringify({ type: 'sftp_raw_init' }));
  const channel = registered.get(7);
  channel.handleOpenConfirmation(confirmationPayload(7, 55));
  await controller.handleOpenConfirmation(channel);
  controller.handleRequestResult(channel, SSH_MSG_CHANNEL_SUCCESS);
  return channel;
}

test('SftpController raw mode opens the SFTP subsystem, relays bytes, and reports exit status', async () => {
  const state = setup();
  await state.controller.handleClientMessage(JSON.stringify({ type: 'sftp_raw_init' }));
  assert.equal(state.encrypted[0][0], SSH_MSG_CHANNEL_OPEN);
  const channel = state.registered.get(7);
  channel.handleOpenConfirmation(confirmationPayload(7, 55));
  assert.equal(await state.controller.handleOpenConfirmation(channel), true);
  assert.equal(state.encrypted[1][0], SSH_MSG_CHANNEL_REQUEST);
  assert.match(Buffer.from(state.encrypted[1]).toString('latin1'), /sftp/);
  state.controller.handleRequestResult(channel, SSH_MSG_CHANNEL_SUCCESS);
  assert.deepEqual(state.messages[0], { type: 'sftp_raw_ready', creditBytes: 256 * 1024 });

  const output = channel.handleChannelData(channelDataPayload(7, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])));
  assert.equal(await state.controller.handleData(channel, output), true);
  assert.deepEqual(state.binary[0], new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));

  await state.controller.handleClientMessage(JSON.stringify({ type: 'sftp_raw_output_ack', bytes: 10 }));
  await tick();
  const adjust = state.encrypted.at(-1);
  assert.equal(adjust[0], SSH_MSG_CHANNEL_WINDOW_ADJUST);
  assert.equal(new DataView(adjust.buffer, adjust.byteOffset, adjust.byteLength).getUint32(5), 10);

  await state.controller.handleClientMessage(new Uint8Array([11, 12, 13]).buffer);
  await tick();
  assert.deepEqual(state.channelData, [new Uint8Array([11, 12, 13])]);
  assert.deepEqual(state.messages.at(-1), { type: 'sftp_raw_credit', bytes: 3 });

  const eof = new Uint8Array([SSH_MSG_CHANNEL_EOF, 0, 0, 0, 7]);
  channel.handleEof(eof);
  assert.equal(state.controller.handleEof(channel), true);
  await tick();
  assert.equal(state.messages.at(-1)?.type, 'sftp_raw_eof');
  assert.equal(state.encrypted.at(-1)?.[0], SSH_MSG_CHANNEL_EOF);
  // 远端可能在 EOF 之后才发送 exit-status；等到 CHANNEL_CLOSE 再回报退出码。
  assert.equal(await state.controller.handleRequest(channel, exitStatusPayload(7, 9)), true);
  const close = new Uint8Array([SSH_MSG_CHANNEL_CLOSE, 0, 0, 0, 7]);
  channel.handleClose(close);
  assert.equal(state.controller.handleClose(channel), true);
  assert.deepEqual(state.messages.slice(-2), [
    { type: 'sftp_raw_eof' },
    { type: 'sftp_raw_close', exitCode: 9 },
  ]);
  assert.equal(state.closedChannels.length, 0);
  assert.equal(state.controller.matchesRawChannel(channel), false);
});

test('SftpController raw mode rejects early/invalid input and reports raw failures', async () => {
  const state = setup();
  const channel = await openRaw(state.controller, state.registered);
  assert.deepEqual(state.messages.at(-1), { type: 'sftp_raw_ready', creditBytes: 256 * 1024 });
  await state.controller.handleClientMessage(JSON.stringify({ type: 'sftp_raw_output_ack', bytes: 5 }));
  await tick();
  assert.equal(state.messages.at(-1)?.type, 'sftp_error');
  assert.equal(state.messages.at(-1)?.operation, 'raw');
  assert.ok(state.closedChannels.includes(channel));

  const early = setup();
  await early.controller.handleClientMessage(new Uint8Array([1, 2]).buffer);
  await tick();
  assert.equal(early.messages.at(-1)?.type, 'sftp_error');
  assert.equal(early.messages.at(-1)?.operation, 'upload');
});
