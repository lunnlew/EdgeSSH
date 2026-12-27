import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEXInitBuilder, parseKEXInit, parseServerSigAlgs } from '../src/ssh/kex.ts';
import { SSHPacketParser } from '../src/ssh/packet.ts';
import {
  encodeString,
  encodeUint32,
  readSSHBytes,
  readSSHString,
  sshEcdsaSignatureToRaw,
  writeUint32,
} from '../src/ssh/utils.ts';

const identity = (data: Uint8Array) => data;

function frame(packetLength: number, fill?: (packet: Uint8Array) => void): Uint8Array {
  const bytes = new Uint8Array(4 + packetLength);
  writeUint32(bytes, 0, packetLength);
  fill?.(bytes.subarray(4));
  return bytes;
}

test('standard SSH framing rejects impossible lengths before buffering', async () => {
  const parser = new SSHPacketParser();
  for (const [header, message] of [
    [frame(4), /below the SSH minimum/],
    [frame(4 + 256 * 1024), /exceeds maximum allowed size/],
    [frame(21), /not aligned to block size/],
    [frame(19), /not aligned to block size/],
  ] as const) {
    const invalid = new SSHPacketParser();
    invalid.feed(header);
    await assert.rejects(invalid.nextPacket(8, identity), message);
    assert.equal(invalid.getSeqNum(), 0);
  }
  parser.feed(frame(12, (packet) => {
    packet[0] = 3;
    packet.fill(0x7a, 5, 11);
  }));
  await assert.rejects(parser.nextPacket(8, identity), /Invalid padding length 3 for packet length 12/);
});

test('standard SSH framing rejects bad padding, failed decryption and invalid MAC without advancing sequence', async () => {
  const badPadding = frame(12, (packet) => {
    packet[0] = 3;
  });
  const oversizedPadding = frame(12, (packet) => {
    packet[0] = 12;
  });
  for (const [raw, message] of [
    [badPadding, /Invalid padding length 3/],
    [oversizedPadding, /Invalid padding length 12/],
  ] as const) {
    const parser = new SSHPacketParser();
    parser.feed(raw);
    await assert.rejects(parser.nextPacket(8, identity), message);
    assert.equal(parser.getSeqNum(), 0);
  }

  const headerFailure = new SSHPacketParser();
  headerFailure.feed(frame(12));
  await assert.rejects(headerFailure.nextPacket(8, () => null), /header decryption failed/);
  assert.equal(headerFailure.getSeqNum(), 0);

  const bodyFailure = new SSHPacketParser();
  bodyFailure.feed(frame(12));
  let calls = 0;
  await assert.rejects(bodyFailure.nextPacket(8, (data, _seq, _aad, commit) => {
    calls++;
    return commit ? null : data;
  }), /Packet decryption failed/);
  assert.equal(calls, 2);
  assert.equal(bodyFailure.getSeqNum(), 0);

  const badMac = new SSHPacketParser();
  badMac.feed(new Uint8Array([...frame(12, (packet) => { packet[0] = 8; }), 0, 0, 0, 0]));
  await assert.rejects(badMac.nextPacket(8, identity, 'standard', 4, () => false), /Invalid packet MAC/);
  assert.equal(badMac.getSeqNum(), 0);
});

test('standard SSH framing reuses the decrypted header while a packet body is fragmented', async () => {
  const raw = frame(12, (packet) => {
    packet[0] = 4;
    packet.fill(0x51, 1, 8);
  });
  let calls = 0;
  const decrypt = (data: Uint8Array, _seq: number, _aad: Uint8Array | undefined, commit: boolean) => {
    calls++;
    assert.equal(commit, data.length === raw.length);
    return data;
  };
  const parser = new SSHPacketParser();
  parser.feed(raw.subarray(0, 8));
  assert.equal(await parser.nextPacket(8, decrypt), null);
  assert.equal(calls, 1);
  parser.feed(raw.subarray(8, 15));
  assert.equal(await parser.nextPacket(8, decrypt), null);
  assert.equal(calls, 1);
  parser.feed(raw.subarray(15));
  const packet = await parser.nextPacket(8, decrypt);
  assert.deepEqual(packet?.payload, raw.subarray(5, 12));
  assert.equal(calls, 2);
  assert.equal(parser.getSeqNum(), 1);
});

test('standard SSH framing reassembles fragmented packets and survives empty chunk boundaries', async () => {
  const payloads = [new Uint8Array([90, 1, 2]), new Uint8Array(200).fill(0x5a)];
  const frames = payloads.map((payload, seq) => {
    let padding = (8 - ((5 + payload.length) % 8)) % 8;
    if (padding < 4) padding += 8;
    const packetLength = 1 + payload.length + padding;
    const total = 4 + packetLength;
    const raw = new Uint8Array(total);
    writeUint32(raw, 0, packetLength);
    raw[4] = padding;
    raw.set(payload, 5);
    assert.equal(total % 8, 0);
    return raw.map((value) => value ^ ((seq * 0x11) & 0xff));
  });
  const xorDecrypt = (data: Uint8Array, seq: number) => data.map((byte) => byte ^ (seq * 0x11));
  const parser = new SSHPacketParser();
  parser.feed(new Uint8Array(0));
  const stream = new Uint8Array(frames.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of frames) { stream.set(item, offset); offset += item.length; }
  for (let index = 0; index < stream.length; index += 3) {
    parser.feed(stream.subarray(index, Math.min(index + 3, stream.length)));
    if (index === 0) assert.equal(await parser.nextPacket(8, xorDecrypt), null);
  }
  for (let seq = 0; seq < payloads.length; seq++) {
    const packet = await parser.nextPacket(8, xorDecrypt);
    assert.ok(packet);
    assert.deepEqual(packet.payload, payloads[seq]);
    let padding = (8 - ((5 + payloads[seq].length) % 8)) % 8;
    if (padding < 4) padding += 8;
    assert.equal(packet.paddingLength, padding);
    assert.equal(parser.getSeqNum(), seq + 1);
  }
  assert.equal(await parser.nextPacket(8, xorDecrypt), null);
  assert.equal(parser.getBufferLength(), 0);
});

test('EtM and GCM framing reject truncated, misaligned and mismatched packets', async () => {
  const clearEtm = new Uint8Array(4 + 16 + 4);
  writeUint32(clearEtm, 0, 16);
  clearEtm[4] = 4;
  clearEtm.fill(0x33, 5, 16);

  const etm = new SSHPacketParser();
  etm.feed(clearEtm.subarray(0, clearEtm.length - 1));
  assert.equal(await etm.nextPacket(16, identity, 'etm', 4, () => true), null);
  etm.feed(clearEtm.subarray(clearEtm.length - 1));
  const parsed = await etm.nextPacket(16, identity, 'etm', 4, () => true);
  assert.deepEqual(parsed?.payload, clearEtm.subarray(5, 16));
  assert.equal(etm.getSeqNum(), 1);

  for (const [raw, pattern] of [
    [frame(4), /below the SSH minimum/],
    [frame(4 + 256 * 1024), /exceeds maximum allowed size/],
    [frame(20), /not aligned to block size 16/],
  ] as const) {
    const invalid = new SSHPacketParser();
    invalid.feed(raw);
    await assert.rejects(invalid.nextPacket(16, identity, 'etm', 4, () => true), pattern);
  }

  const gcm = new SSHPacketParser();
  const gcmRaw = new Uint8Array(4 + 16 + 16);
  writeUint32(gcmRaw, 0, 16);
  gcm.feed(gcmRaw.subarray(0, gcmRaw.length - 1));
  assert.equal(await gcm.nextPacket(16, (data) => data.subarray(0, 16), 'gcm'), null);
  gcm.feed(gcmRaw.subarray(gcmRaw.length - 1));
  const gcmDecrypted = new Uint8Array(16);
  gcmDecrypted[0] = 4;
  gcmDecrypted.fill(0x44, 1, 12);
  let aad: Uint8Array | undefined;
  const p = await gcm.nextPacket(16, (data, _seq, lengthField) => {
    aad = lengthField;
    assert.equal(data.length, 32);
    return gcmDecrypted;
  }, 'gcm');
  assert.deepEqual(aad, gcmRaw.subarray(0, 4));
  assert.deepEqual(p?.payload, gcmDecrypted.subarray(1, 12));

  const mismatch = new SSHPacketParser();
  mismatch.feed(gcmRaw);
  await assert.rejects(mismatch.nextPacket(16, () => new Uint8Array(15), 'gcm'),
    /does not match packet length 16/);
  assert.equal(mismatch.getSeqNum(), 0);
});

test('KEXINIT parser rejects every truncation and invalid algorithm encoding', () => {
  const valid = KEXInitBuilder.build(false, false, false);
  for (let end = 0; end < valid.length; end++) {
    assert.throws(() => parseKEXInit(valid.subarray(0, end)), /Malformed KEXINIT/, `accepted prefix ${end}`);
  }
  assert.throws(() => parseKEXInit(new Uint8Array([...valid, 0])), /trailing data/);

  const lengthOffset = 1 + 16;
  const huge = valid.slice();
  huge.fill(0xff, lengthOffset, lengthOffset + 4);
  assert.throws(() => parseKEXInit(huge), /exceeds packet boundary/);

  const invalidUtf8 = valid.slice();
  invalidUtf8[lengthOffset + 4] = 0xff;
  assert.throws(() => parseKEXInit(invalidUtf8), /invalid UTF-8/);

  const illegalName = valid.slice();
  illegalName[lengthOffset + 4] = 0x20;
  assert.throws(() => parseKEXInit(illegalName), /algorithm list/);

  const parsed = parseKEXInit(valid);
  assert.equal(parsed.firstKexPacketFollows, false);
});

test('EXT_INFO parser rejects truncation, oversized counts and non-canonical values', () => {
  const extInfo = (count: number, entries: [string, string][] = [['server-sig-algs', 'ssh-ed25519,rsa-sha2-512']]) => {
    const parts = [new Uint8Array([7]), encodeUint32(count)];
    for (const [name, value] of entries) {
      parts.push(encodeString(name), encodeString(value));
    }
    return new Uint8Array(Buffer.concat(parts));
  };
  assert.deepEqual(parseServerSigAlgs(extInfo(1)), ['ssh-ed25519', 'rsa-sha2-512']);
  assert.deepEqual(parseServerSigAlgs(extInfo(0, [])), []);
  assert.deepEqual(parseServerSigAlgs(extInfo(2, [['other', 'x'], ['server-sig-algs', 'ssh-ed25519,bad name']])), ['ssh-ed25519']);
  assert.throws(() => parseServerSigAlgs(new Uint8Array([8])), /message type/);
  assert.throws(() => parseServerSigAlgs(new Uint8Array([7, 0, 0, 0])), /extension count/);
  assert.throws(() => parseServerSigAlgs(extInfo(1025, [])), /too large/);
  assert.throws(() => parseServerSigAlgs(new Uint8Array([7, 0, 0, 0, 1])), /extension name length/);
  for (let end = 0; end < extInfo(1).length; end++) {
    assert.throws(() => parseServerSigAlgs(extInfo(1).subarray(0, end)), /Malformed EXT_INFO/);
  }
  assert.throws(() => parseServerSigAlgs(new Uint8Array([...extInfo(0, []), 0])), /trailing data/);
});

test('SSH field readers and ECDSA signature conversion enforce bounds', () => {
  const trimmed = readSSHBytes(new Uint8Array([0, 0, 0, 1, 0xaa, 0xbb]), 0);
  assert.deepEqual(trimmed, { value: new Uint8Array([0xaa]), next: 5 });
  const all = new Uint8Array([0, 0, 0, 2, 0x61, 0x62]);
  assert.deepEqual(readSSHString(all, 0), { value: 'ab', next: 6 });
  assert.throws(() => readSSHBytes(new Uint8Array([255, 255, 255, 255]), 0), /Malformed SSH key data/);
  assert.throws(() => readSSHBytes(new Uint8Array([0, 0, 0, 5, 0]), 0), /Malformed SSH key data/);
  assert.throws(() => readSSHString(new Uint8Array([0, 0, 0, 1, 0xff]), 0), /Malformed SSH text field/);
  assert.throws(() => readSSHBytes(all, 3), /Malformed SSH key data/);

  const mpint = (value: Uint8Array) => encodeString(value);
  const signature = (r: Uint8Array, s: Uint8Array) => new Uint8Array(Buffer.concat([mpint(r), mpint(s)]));
  assert.deepEqual(
    sshEcdsaSignatureToRaw(signature(new Uint8Array([0x01]), new Uint8Array([0x00, 0x80])), 4),
    new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0x80]),
  );
  for (const invalid of [
    signature(new Uint8Array([0x80]), new Uint8Array([1])),
    signature(new Uint8Array([0, 0x01]), new Uint8Array([1])),
    signature(new Uint8Array([0]), new Uint8Array([1])),
    signature(new Uint8Array([1]), new Uint8Array([1, 2, 3, 4, 5])),
    new Uint8Array([...signature(new Uint8Array([1]), new Uint8Array([1])), 0]),
  ]) {
    assert.throws(() => sshEcdsaSignatureToRaw(invalid, 4));
  }
});
