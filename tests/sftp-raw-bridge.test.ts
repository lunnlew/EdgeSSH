import test from 'node:test';
import assert from 'node:assert/strict';
import { RawSftpBridge, RAW_SFTP_WINDOW_BYTES } from '../src/backend/sftp-raw-bridge.ts';
import { SSHChannel } from '../src/ssh/channel.ts';
import {
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
} from '../src/types.ts';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function openChannel(remoteWindow = 128 * 1024): Promise<SSHChannel> {
  const channel = new SSHChannel();
  channel.buildOpenSession(7);
  const confirmation = new Uint8Array(17);
  confirmation[0] = SSH_MSG_CHANNEL_OPEN_CONFIRMATION;
  const view = new DataView(confirmation.buffer);
  view.setUint32(1, 7);
  view.setUint32(5, 55);
  view.setUint32(9, remoteWindow);
  view.setUint32(13, 32 * 1024);
  channel.handleOpenConfirmation(confirmation);
  return channel;
}

function fakeHost() {
  const json: Record<string, unknown>[] = [];
  const binary: Uint8Array[] = [];
  const encrypted: Uint8Array[] = [];
  const channelData: Uint8Array[] = [];
  const failures: Error[] = [];
  return {
    json, binary, encrypted, channelData, failures,
    sendJson: (value: unknown) => { json.push(value as Record<string, unknown>); },
    sendBinary: (data: Uint8Array) => { binary.push(Uint8Array.from(data)); },
    sendChannelData: async (_channel: SSHChannel, chunk: { source: Uint8Array; sourceOffset: number; bytesConsumed: number }) => {
      channelData.push(chunk.source.slice(chunk.sourceOffset, chunk.sourceOffset + chunk.bytesConsumed));
    },
    sendEncrypted: async (payload: Uint8Array) => { encrypted.push(Uint8Array.from(payload)); },
    fail: (error: Error) => { failures.push(error); },
  };
}

function channelDataPayload(localID: number, data: Uint8Array): Uint8Array {
  const payload = new Uint8Array(9 + data.length);
  payload[0] = SSH_MSG_CHANNEL_DATA;
  new DataView(payload.buffer).setUint32(1, localID);
  new DataView(payload.buffer).setUint32(5, data.length);
  payload.set(data, 9);
  return payload;
}

test('RawSftpBridge announces credit, streams data within the window, and adjusts on cumulative ack', async () => {
  const channel = await openChannel();
  const host = fakeHost();
  const bridge = new RawSftpBridge(channel, host);
  bridge.markReady();
  assert.deepEqual(host.json, [{ type: 'sftp_raw_ready', creditBytes: RAW_SFTP_WINDOW_BYTES }]);

  const output = channel.handleChannelData(channelDataPayload(7, new Uint8Array([1, 2, 3, 4, 5])));
  bridge.handleData(output);
  assert.deepEqual(host.binary, [new Uint8Array([1, 2, 3, 4, 5])]);
  assert.equal(host.encrypted.length, 0);

  bridge.acknowledge({ bytes: 3 });
  await tick();
  assert.equal(host.encrypted.length, 1);
  assert.equal(host.encrypted[0][0], SSH_MSG_CHANNEL_WINDOW_ADJUST);
  assert.equal(new DataView(host.encrypted[0].buffer).getUint32(5), 3);
  bridge.acknowledge({ bytes: 5 });
  await tick();
  assert.equal(new DataView(host.encrypted[1].buffer).getUint32(5), 2);
  assert.deepEqual(host.failures, []);
});

test('RawSftpBridge counts extended data in acknowledgements and rejects invalid acknowledgements', async () => {
  const channel = await openChannel();
  const host = fakeHost();
  const bridge = new RawSftpBridge(channel, host);
  bridge.markReady();
  const data = channel.handleChannelData(channelDataPayload(7, new Uint8Array([9, 8])));
  bridge.handleData(data);
  const packet = new Uint8Array(13 + 3);
  packet[0] = 95;
  new DataView(packet.buffer).setUint32(1, 7);
  new DataView(packet.buffer).setUint32(5, 1);
  new DataView(packet.buffer).setUint32(9, 3);
  packet.set([101, 114, 114], 13);
  const extendedOutput = channel.handleExtendedData(packet);
  bridge.handleExtendedData(extendedOutput);
  assert.deepEqual(host.json.at(-1), {
    type: 'sftp_raw_stderr', data: Buffer.from('err').toString('base64'), bytes: 3,
  });
  bridge.acknowledge({ bytes: 5 });
  await tick();
  assert.equal(new DataView(host.encrypted[0].buffer).getUint32(5), 5);
  assert.deepEqual(host.failures, []);

  bridge.acknowledge({ bytes: 4 });
  assert.equal(host.failures.length, 1);
  assert.match(host.failures[0].message, /Invalid SFTP output acknowledgement/);
});

test('RawSftpBridge relays input with credits, enforces windows and chunk size, and sends EOF last', async () => {
  const channel = await openChannel();
  const host = fakeHost();
  const bridge = new RawSftpBridge(channel, host);
  bridge.markReady();
  bridge.handleInput(new Uint8Array([1, 2, 3, 4]).buffer);
  bridge.endInput();
  bridge.endInput();
  await tick();
  await tick();
  assert.deepEqual(host.channelData, [new Uint8Array([1, 2, 3, 4])]);
  assert.deepEqual(host.json.at(-1), { type: 'sftp_raw_credit', bytes: 4 });
  assert.equal(host.encrypted.length, 1);
  assert.equal(host.encrypted[0][0], SSH_MSG_CHANNEL_EOF);
  assert.deepEqual(host.failures, []);

  const oversizedHost = fakeHost();
  const oversized = new RawSftpBridge(await openChannel(), oversizedHost);
  oversized.markReady();
  oversized.handleInput(new ArrayBuffer(64 * 1024 + 1));
  assert.equal(oversizedHost.failures.length, 1);

  const overflowHost = fakeHost();
  const overflow = new RawSftpBridge(await openChannel(), overflowHost);
  overflow.markReady();
  for (let index = 0; index < RAW_SFTP_WINDOW_BYTES / (64 * 1024); index++) {
    overflow.handleInput(new ArrayBuffer(64 * 1024));
  }
  overflow.handleInput(new ArrayBuffer(1));
  assert.equal(overflowHost.failures.length, 1);
  assert.match(overflowHost.failures[0].message, /receive window/);
});

test('RawSftpBridge reports exit status, emits EOF/close once, and wakes blocked writers on dispose', async () => {
  const channel = await openChannel();
  const host = fakeHost();
  const bridge = new RawSftpBridge(channel, host);
  bridge.markReady();
  bridge.setExitStatus(9, null);
  bridge.notifyEof();
  bridge.notifyEof();
  bridge.notifyClose();
  bridge.notifyClose();
  assert.deepEqual(host.json.slice(1), [
    { type: 'sftp_raw_eof' },
    { type: 'sftp_raw_close', exitCode: 9 },
  ]);

  const zeroWindowChannel = await openChannel(0);
  const blockedHost = fakeHost();
  const blocked = new RawSftpBridge(zeroWindowChannel, blockedHost);
  blocked.markReady();
  blocked.handleInput(new Uint8Array([1, 2]).buffer);
  await tick();
  blocked.dispose();
  await tick();
  assert.equal(blockedHost.channelData.length, 0);

  const defaultHost = fakeHost();
  const defaultBridge = new RawSftpBridge(await openChannel(), defaultHost);
  defaultBridge.notifyClose();
  assert.deepEqual(defaultHost.json.at(-1), { type: 'sftp_raw_close', exitCode: 0 });
});
