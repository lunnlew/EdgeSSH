import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCancelTCPIPForwardRequestPayload,
  buildChannelOpenConfirmationPayload,
  buildChannelOpenFailurePayload,
  buildTCPIPForwardRequestPayload,
  parseChannelOpenHeader,
  parseForwardedTCPIPOpenPayload,
} from '../src/ssh/channel-wire.ts';
import { encodeString, encodeUint32, readSSHString, readUint32 } from '../src/ssh/utils.ts';
import { SSH_MSG_CHANNEL_OPEN, SSH_MSG_GLOBAL_REQUEST } from '../src/types.ts';

function forwardedOpenPayload(
  senderChannelID: number,
  connectedAddress: string,
  connectedPort: number,
  originatorAddress: string,
  originatorPort: number,
): Uint8Array {
  const name = encodeString('forwarded-tcpip');
  const connected = encodeString(connectedAddress);
  const originator = encodeString(originatorAddress);
  const payload = new Uint8Array(1 + name.length + 12 + connected.length + 4 + originator.length + 4);
  payload[0] = SSH_MSG_CHANNEL_OPEN;
  let offset = 1;
  payload.set(name, offset); offset += name.length;
  for (const value of [senderChannelID, 2 * 1024 * 1024, 32 * 1024]) {
    new DataView(payload.buffer).setUint32(offset, value); offset += 4;
  }
  payload.set(connected, offset); offset += connected.length;
  new DataView(payload.buffer).setUint32(offset, connectedPort); offset += 4;
  payload.set(originator, offset); offset += originator.length;
  new DataView(payload.buffer).setUint32(offset, originatorPort);
  return payload;
}

test('tcpip-forward global request payloads carry name, want-reply, address and port', () => {
  const bind = buildTCPIPForwardRequestPayload('127.0.0.1', 8080);
  assert.equal(bind[0], SSH_MSG_GLOBAL_REQUEST);
  assert.equal(readSSHString(bind, 1).value, 'tcpip-forward');
  const wantReplyOffset = 1 + 4 + 'tcpip-forward'.length;
  assert.equal(bind[wantReplyOffset], 1);
  const address = readSSHString(bind, wantReplyOffset + 1);
  assert.equal(address.value, '127.0.0.1');
  assert.equal(readUint32(bind, address.next), 8080);
  assert.equal(address.next + 4, bind.length);

  const cancel = buildCancelTCPIPForwardRequestPayload('localhost', 80);
  assert.equal(readSSHString(cancel, 1).value, 'cancel-tcpip-forward');
  assert.equal(readSSHString(cancel, 1 + 4 + 'cancel-tcpip-forward'.length + 1).value, 'localhost');
  assert.equal(readUint32(cancel, cancel.length - 4), 80);

  for (const [address, port] of [['bad address', 80], ['127.0.0.1', 70000], ['127.0.0.1', -1]] as const) {
    assert.throws(() => buildTCPIPForwardRequestPayload(address, port), /Invalid SSH forwarding/);
    assert.throws(() => buildCancelTCPIPForwardRequestPayload(address, port), /Invalid SSH forwarding/);
  }
  assert.throws(() => buildCancelTCPIPForwardRequestPayload('127.0.0.1', 0), /Invalid SSH forwarding bind port/);
});

test('forwarded-tcpip open payloads parse strictly and reject malformed frames', () => {
  const payload = forwardedOpenPayload(77, '127.0.0.1', 8080, '198.51.100.7', 4444);
  assert.deepEqual(parseChannelOpenHeader(payload), { name: 'forwarded-tcpip', senderChannelID: 77 });
  assert.deepEqual(parseForwardedTCPIPOpenPayload(payload), {
    senderChannelID: 77, initialWindow: 2 * 1024 * 1024, maxPacketSize: 32 * 1024,
    connectedAddress: '127.0.0.1', connectedPort: 8080, originatorAddress: '198.51.100.7', originatorPort: 4444,
  });
  assert.throws(() => parseChannelOpenHeader(new Uint8Array([90, 0, 0, 0])), /Malformed channel open/);
  assert.throws(() => parseForwardedTCPIPOpenPayload(new Uint8Array([90, 0, 0, 0])), /Malformed channel open/);
  // 通道类型不符。
  assert.throws(() => parseForwardedTCPIPOpenPayload(buildSessionLikeOpen('session')), /Unsupported SSH channel open type/);
  // 发送通道号必须为 1..0x7fffffff。
  assert.throws(() => parseChannelOpenHeader(forwardedOpenPayload(0, '127.0.0.1', 80, '127.0.0.1', 1)), /Invalid channel sender id/);
  assert.throws(() => parseChannelOpenHeader(forwardedOpenPayload(0x80000000, '127.0.0.1', 80, '127.0.0.1', 1)), /Invalid channel sender id/);
  // 窗口/包长必须为正。
  const zeroWindow = forwardedOpenPayload(9, '127.0.0.1', 80, '127.0.0.1', 1);
  new DataView(zeroWindow.buffer).setUint32(1 + 4 + 'forwarded-tcpip'.length + 4, 0);
  assert.throws(() => parseForwardedTCPIPOpenPayload(zeroWindow), /initial window/);
  const zeroPacket = forwardedOpenPayload(9, '127.0.0.1', 80, '127.0.0.1', 1);
  new DataView(zeroPacket.buffer).setUint32(1 + 4 + 'forwarded-tcpip'.length + 8, 0);
  assert.throws(() => parseForwardedTCPIPOpenPayload(zeroPacket), /maximum packet size/);
  // 连接端口必须 1..65535。
  assert.throws(() => parseForwardedTCPIPOpenPayload(forwardedOpenPayload(9, '127.0.0.1', 0, '127.0.0.1', 1)), /connected port/);
  assert.throws(() => parseForwardedTCPIPOpenPayload(forwardedOpenPayload(9, '127.0.0.1', 65536, '127.0.0.1', 1)), /connected port/);
  // 地址字段不允许控制字符。
  assert.throws(() => parseForwardedTCPIPOpenPayload(forwardedOpenPayload(9, 'bad host', 80, '127.0.0.1', 1)), /Invalid channel open text field/);
  // 尾部长度不符。
  const trailing = forwardedOpenPayload(9, '127.0.0.1', 80, '127.0.0.1', 1);
  assert.throws(() => parseForwardedTCPIPOpenPayload(new Uint8Array([...trailing, 0])), /Malformed forwarded-tcpip/);
  const truncated = forwardedOpenPayload(9, '127.0.0.1', 80, '127.0.0.1', 1);
  assert.throws(() => parseForwardedTCPIPOpenPayload(truncated.subarray(0, truncated.length - 3)), /Malformed channel open|Malformed forwarded-tcpip/);
});

function buildSessionLikeOpen(name: string): Uint8Array {
  const nameField = encodeString(name);
  const payload = new Uint8Array(1 + nameField.length + 12);
  payload[0] = SSH_MSG_CHANNEL_OPEN;
  payload.set(nameField, 1);
  new DataView(payload.buffer).setUint32(1 + nameField.length, 5);
  return payload;
}

test('channel open confirmation and failure payloads use RFC framing', () => {
  const confirmation = buildChannelOpenConfirmationPayload(77, 0x40000000, 2 * 1024 * 1024, 32768);
  assert.equal(confirmation.length, 17);
  assert.equal(confirmation[0], 91);
  assert.equal(readUint32(confirmation, 1), 77);
  assert.equal(readUint32(confirmation, 5), 0x40000000);
  assert.equal(readUint32(confirmation, 9), 2 * 1024 * 1024);
  assert.equal(readUint32(confirmation, 13), 32768);

  const failure = buildChannelOpenFailurePayload(77, 1, 'No remote forwarding listener matches this port');
  assert.equal(failure[0], 92);
  assert.equal(readUint32(failure, 1), 77);
  assert.equal(readUint32(failure, 5), 1);
  const description = readSSHString(failure, 9);
  assert.equal(description.value, 'No remote forwarding listener matches this port');
  assert.equal(readSSHString(failure, description.next).value, '');
  assert.equal(description.next + 4, failure.length);
  assert.throws(() => buildChannelOpenFailurePayload(77, 0, 'bad'), /Invalid channel open failure reason/);
  assert.throws(() => buildChannelOpenFailurePayload(77, 5, 'bad'), /Invalid channel open failure reason/);
  assert.deepEqual([...encodeUint32(0)].length, 4);
});
