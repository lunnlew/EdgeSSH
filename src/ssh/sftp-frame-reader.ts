import { SFTPProtocolError } from './sftp-codec.ts';

/** SFTP 长度前缀分帧：跨 chunk 拼包头/包体，校验长度并逐包回调。 */
export class SFTPFrameReader {
  private readonly header = new Uint8Array(4);
  private headerLength = 0;
  private packetBuffer: Uint8Array | null = null;
  private packetOffset = 0;
  private readonly maxPacketLength: number;
  private readonly maxBufferedBytes: number;
  private readonly onPacket: (packet: Uint8Array) => void;

  constructor(maxPacketLength: number, maxBufferedBytes: number, onPacket: (packet: Uint8Array) => void) {
    this.maxPacketLength = maxPacketLength;
    this.maxBufferedBytes = maxBufferedBytes;
    this.onPacket = onPacket;
  }

  feed(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.packetBuffer) {
        const count = Math.min(this.packetBuffer.length - this.packetOffset, chunk.length - offset);
        this.packetBuffer.set(chunk.subarray(offset, offset + count), this.packetOffset);
        this.packetOffset += count;
        offset += count;
        if (this.packetOffset === this.packetBuffer.length) {
          const packet = this.packetBuffer;
          this.packetBuffer = null;
          this.packetOffset = 0;
          this.onPacket(packet);
        }
        continue;
      }

      if (this.headerLength === 0 && chunk.length - offset >= 4) {
        const length = new DataView(chunk.buffer, chunk.byteOffset + offset, 4).getUint32(0, false);
        this.validatePacketLength(length);
        offset += 4;
        if (chunk.length - offset >= length) {
          this.onPacket(chunk.subarray(offset, offset + length));
          offset += length;
        } else {
          this.packetBuffer = new Uint8Array(length);
          this.packetOffset = chunk.length - offset;
          this.packetBuffer.set(chunk.subarray(offset), 0);
          offset = chunk.length;
        }
        continue;
      }

      const headerBytes = Math.min(4 - this.headerLength, chunk.length - offset);
      this.header.set(chunk.subarray(offset, offset + headerBytes), this.headerLength);
      this.headerLength += headerBytes;
      offset += headerBytes;
      if (this.headerLength === 4) {
        const length = new DataView(this.header.buffer).getUint32(0, false);
        this.headerLength = 0;
        this.validatePacketLength(length);
        this.packetBuffer = new Uint8Array(length);
        this.packetOffset = 0;
      }
    }
  }

  reset(): void {
    this.headerLength = 0;
    this.packetBuffer = null;
    this.packetOffset = 0;
  }

  private validatePacketLength(length: number): void {
    const bufferedPacketLimit = this.maxBufferedBytes - 4;
    if (length < 1 || length > this.maxPacketLength || length > bufferedPacketLimit) {
      throw new SFTPProtocolError(`Invalid or oversized SFTP packet length ${length}`);
    }
  }
}
