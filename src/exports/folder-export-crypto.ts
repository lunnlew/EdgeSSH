/**
 * 大目录后台导出（B2 / S3）的流式分块加密格式。
 *
 * 对象布局（全部为网络字节序）：
 *   - 0..63 头部（64 B）：
 *     magic "EDGEXPRT"（8 B）| version=1（1 B）| cipher=1（AES-256-GCM，1 B）| reserved=0（2 B）|
 *     chunkSize（uint32，默认 1 MiB）| plaintextSize（uint64）| salt（4 B 随机）| reserved=0（36 B）
 *   - 其后是 ceil(plaintextSize / chunkSize) 个密文块，每块 = 明文块 + 16 B GCM tag；
 *     除最后一块外，每块明文长度固定为 chunkSize。
 *
 * 每块使用独立 AES-256-GCM：
 *   - 文件密钥为每次导出随机生成的 32 字节，使用现有 `encryptBytes`（v2 信封 / ENCRYPTION_KEYS）
 *     包装后存入 D1 `folder_exports.encryption_key`，R2 对象与响应中不出现密钥；
 *   - nonce = header.salt（4 B）|| uint64_be(chunkIndex)，同一文件密钥下块序号唯一；
 *   - AAD = JSON 数组 `["edgessh:folder-export:v1", accountId, taskId, chunkSize, plaintextSize, chunkIndex]`，
 *     绑定格式版本、账户、导出对象、头部参数与块序号，防止跨对象/跨块重放与头部篡改。
 *
 * 固定 chunkSize 使明文字节偏移到密文块范围可直接计算：
 *   chunk i 密文偏移 = HEADER_SIZE + i * (chunkSize + TAG_SIZE)，
 *   因此 Range 请求只需读取并解密覆盖 [start, end] 的块（首尾块按需切片）。
 */
import { decryptBytes, encryptBytes, type EncryptionKeyInput } from '../accounts/crypto.ts';

const encoder = new TextEncoder();

export const FOLDER_EXPORT_ENCRYPTION_V1 = 'v1';
export const FOLDER_EXPORT_MAGIC = 'EDGEXPRT';
export const FOLDER_EXPORT_FORMAT_VERSION = 1;
export const FOLDER_EXPORT_CIPHER_AES_256_GCM = 1;
export const FOLDER_EXPORT_HEADER_SIZE = 64;
/** 固定明文分块大小：1 MiB（4 GiB 上限约 4096 块，单块内存与 Range 解密成本均受限）。 */
export const FOLDER_EXPORT_CHUNK_SIZE = 1024 * 1024;
export const FOLDER_EXPORT_TAG_SIZE = 16;
export const FOLDER_EXPORT_KEY_SIZE = 32;
export const FOLDER_EXPORT_SALT_SIZE = 4;
const MAX_CHUNK_SIZE = 64 * 1024 * 1024;

export interface FolderExportHeader {
  version: number;
  cipher: number;
  chunkSize: number;
  plaintextSize: number;
  salt: Uint8Array<ArrayBuffer>;
}

/** 包装 per-export 文件密钥时使用的 v2 信封用途上下文（AAD 还绑定 accountId）。 */
export function folderExportKeyContext(taskId: string): string {
  return `folder-export:key:v1:${taskId}`;
}

function chunkAad(
  accountId: string,
  taskId: string,
  chunkSize: number,
  plaintextSize: number,
  index: number,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify([
    'edgessh:folder-export:v1', accountId, taskId, chunkSize, plaintextSize, index,
  ]));
}

function chunkNonce(salt: Uint8Array, index: number): Uint8Array<ArrayBuffer> {
  if (salt.length !== FOLDER_EXPORT_SALT_SIZE) throw new Error('导出加密参数无效。');
  if (!Number.isInteger(index) || index < 0) throw new Error('导出分块序号无效。');
  const nonce = new Uint8Array(12);
  nonce.set(salt, 0);
  const view = new DataView(nonce.buffer);
  // 4 字节随机 salt + 8 字节大端块序号：同一文件密钥下每个块 nonce 唯一。
  view.setUint32(4, Math.floor(index / 0x1_0000_0000), false);
  view.setUint32(8, index >>> 0, false);
  return nonce;
}

function assertPlaintextSize(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('导出大小无效。');
}

function assertChunkSize(value: number): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_CHUNK_SIZE) throw new Error('导出分块大小无效。');
}

export function buildFolderExportHeader(options: {
  plaintextSize: number;
  salt: Uint8Array;
  chunkSize?: number;
}): Uint8Array<ArrayBuffer> {
  const chunkSize = options.chunkSize ?? FOLDER_EXPORT_CHUNK_SIZE;
  assertChunkSize(chunkSize);
  assertPlaintextSize(options.plaintextSize);
  if (options.salt.length !== FOLDER_EXPORT_SALT_SIZE) throw new Error('导出加密参数无效。');
  const header = new Uint8Array(FOLDER_EXPORT_HEADER_SIZE);
  for (let i = 0; i < FOLDER_EXPORT_MAGIC.length; i++) header[i] = FOLDER_EXPORT_MAGIC.charCodeAt(i);
  header[8] = FOLDER_EXPORT_FORMAT_VERSION;
  header[9] = FOLDER_EXPORT_CIPHER_AES_256_GCM;
  const view = new DataView(header.buffer);
  view.setUint32(12, chunkSize, false);
  view.setUint32(16, Math.floor(options.plaintextSize / 0x1_0000_0000), false);
  view.setUint32(20, options.plaintextSize >>> 0, false);
  header.set(options.salt, 24);
  return header;
}

export function parseFolderExportHeader(bytes: Uint8Array): FolderExportHeader {
  if (bytes.length !== FOLDER_EXPORT_HEADER_SIZE) throw new Error('导出文件头部不完整或已损坏。');
  for (let i = 0; i < FOLDER_EXPORT_MAGIC.length; i++) {
    if (bytes[i] !== FOLDER_EXPORT_MAGIC.charCodeAt(i)) throw new Error('导出文件格式不受支持或已损坏。');
  }
  const version = bytes[8];
  if (version !== FOLDER_EXPORT_FORMAT_VERSION) throw new Error(`不支持的导出加密版本：${version}。`);
  const cipher = bytes[9];
  if (cipher !== FOLDER_EXPORT_CIPHER_AES_256_GCM) throw new Error(`不支持的导出加密算法：${cipher}。`);
  if (bytes[10] !== 0 || bytes[11] !== 0) throw new Error('导出文件头部无效。');
  for (let i = 28; i < FOLDER_EXPORT_HEADER_SIZE; i++) {
    if (bytes[i] !== 0) throw new Error('导出文件头部无效。');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunkSize = view.getUint32(12, false);
  assertChunkSize(chunkSize);
  const high = view.getUint32(16, false);
  const low = view.getUint32(20, false);
  const plaintextSize = high * 0x1_0000_0000 + low;
  if (!Number.isSafeInteger(plaintextSize)) throw new Error('导出文件头部无效。');
  const salt = bytes.slice(24, 28);
  return { version, cipher, chunkSize, plaintextSize, salt };
}

export function folderExportChunkCount(plaintextSize: number, chunkSize = FOLDER_EXPORT_CHUNK_SIZE): number {
  assertPlaintextSize(plaintextSize);
  assertChunkSize(chunkSize);
  return Math.ceil(plaintextSize / chunkSize);
}

/** 密文对象总长度：64 B 头部 + 明文总长 + 每块 16 B GCM tag。 */
export function folderExportEncryptedSize(plaintextSize: number, chunkSize = FOLDER_EXPORT_CHUNK_SIZE): number {
  const size = FOLDER_EXPORT_HEADER_SIZE + plaintextSize
    + folderExportChunkCount(plaintextSize, chunkSize) * FOLDER_EXPORT_TAG_SIZE;
  if (!Number.isSafeInteger(size)) throw new Error('导出大小超出支持范围。');
  return size;
}

export function folderExportChunkPlainSize(header: FolderExportHeader, index: number): number {
  if (!Number.isInteger(index) || index < 0) throw new Error('导出分块序号无效。');
  const start = index * header.chunkSize;
  if (start >= header.plaintextSize) return 0;
  return Math.min(header.chunkSize, header.plaintextSize - start);
}

export interface FolderExportCipherRange {
  firstChunk: number;
  lastChunk: number;
  /** 覆盖所需块的首个密文字节偏移。 */
  offset: number;
  /** 覆盖所需块的密文总长度（含块边界 padding 与 GCM tag）。 */
  length: number;
}

/** 把明文 Range [start, end]（闭区间）映射为 R2 上需要读取的密文块范围。 */
export function folderExportCipherRange(
  header: FolderExportHeader,
  start: number,
  end: number,
): FolderExportCipherRange {
  if (!Number.isInteger(start) || !Number.isInteger(end)
    || start < 0 || end < start || end >= header.plaintextSize) {
    throw new Error('导出范围无效。');
  }
  const firstChunk = Math.floor(start / header.chunkSize);
  const lastChunk = Math.floor(end / header.chunkSize);
  const offset = FOLDER_EXPORT_HEADER_SIZE + firstChunk * (header.chunkSize + FOLDER_EXPORT_TAG_SIZE);
  const middleChunks = lastChunk - firstChunk;
  const lastPlain = folderExportChunkPlainSize(header, lastChunk);
  const length = middleChunks * (header.chunkSize + FOLDER_EXPORT_TAG_SIZE)
    + lastPlain + FOLDER_EXPORT_TAG_SIZE;
  return { firstChunk, lastChunk, offset, length };
}

/** 生成随机 per-export 文件密钥（32 B）并用现有 v2 信封包装为可存 D1 的字符串。 */
export async function wrapFolderExportKey(
  fileKey: Uint8Array,
  keys: EncryptionKeyInput,
  accountId: string,
  taskId: string,
): Promise<string> {
  if (fileKey.length !== FOLDER_EXPORT_KEY_SIZE) throw new Error('导出密钥长度无效。');
  return encryptBytes(fileKey, keys, accountId, folderExportKeyContext(taskId));
}

/** 解开 D1 中包装的文件密钥；返回 32 字节原始密钥（调用方用后应清零）。 */
export async function unwrapFolderExportKey(
  wrapped: string,
  keys: EncryptionKeyInput,
  accountId: string,
  taskId: string,
): Promise<Uint8Array> {
  return decryptBytes(wrapped, keys, accountId, folderExportKeyContext(taskId));
}

export async function importFolderExportKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== FOLDER_EXPORT_KEY_SIZE) throw new Error('导出密钥长度无效。');
  return crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptFolderExportChunk(
  plaintext: Uint8Array,
  key: CryptoKey,
  salt: Uint8Array,
  accountId: string,
  taskId: string,
  chunkSize: number,
  plaintextSize: number,
  index: number,
): Promise<Uint8Array> {
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM',
    iv: chunkNonce(salt, index),
    additionalData: chunkAad(accountId, taskId, chunkSize, plaintextSize, index),
  }, key, plaintext as Uint8Array<ArrayBuffer>);
  return new Uint8Array(ciphertext);
}

async function decryptFolderExportChunk(
  ciphertext: Uint8Array,
  key: CryptoKey,
  salt: Uint8Array,
  accountId: string,
  taskId: string,
  chunkSize: number,
  plaintextSize: number,
  index: number,
): Promise<Uint8Array> {
  try {
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM',
      iv: chunkNonce(salt, index),
      additionalData: chunkAad(accountId, taskId, chunkSize, plaintextSize, index),
    }, key, ciphertext as Uint8Array<ArrayBuffer>);
    return new Uint8Array(plaintext);
  } catch {
    throw new Error(`导出数据块 #${index} 校验失败：数据可能被篡改或已损坏。`);
  }
}

export interface FolderExportEncryptOptions {
  key: CryptoKey;
  salt: Uint8Array;
  accountId: string;
  taskId: string;
  plaintextSize: number;
  chunkSize?: number;
}

/**
 * 把明文 ZIP 流转换为密文流（头部 + 分块密文），内存仅保留一个分块缓冲。
 * 输入字节数必须与 plaintextSize 完全一致，否则以「ZIP 输出大小与声明不一致。」失败。
 */
export function createFolderExportEncryptStream(
  source: ReadableStream<Uint8Array>,
  options: FolderExportEncryptOptions,
): ReadableStream<Uint8Array> {
  const chunkSize = options.chunkSize ?? FOLDER_EXPORT_CHUNK_SIZE;
  const plaintextSize = options.plaintextSize;
  const header = buildFolderExportHeader({ plaintextSize, chunkSize, salt: options.salt });
  const totalChunks = folderExportChunkCount(plaintextSize, chunkSize);
  const reader = source.getReader();
  const mismatch = () => new Error('ZIP 输出大小与声明不一致。');
  const buffer = new Uint8Array(chunkSize);
  let buffered = 0;
  let totalRead = 0;
  let chunkIndex = 0;
  let headerSent = false;
  let finished = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(header);
        return;
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            if (totalRead !== plaintextSize) throw mismatch();
            if (buffered > 0) {
              if (chunkIndex >= totalChunks) throw mismatch();
              const plaintext = buffer.slice(0, buffered);
              buffered = 0;
              const ciphertext = await encryptFolderExportChunk(
                plaintext, options.key, options.salt, options.accountId, options.taskId,
                chunkSize, plaintextSize, chunkIndex,
              );
              chunkIndex++;
              if (chunkIndex !== totalChunks) throw mismatch();
              finished = true;
              controller.enqueue(ciphertext);
              controller.close();
              return;
            }
            if (chunkIndex !== totalChunks) throw mismatch();
            finished = true;
            controller.close();
            return;
          }
          if (!value || value.length === 0) continue;
          totalRead += value.length;
          if (totalRead > plaintextSize) throw mismatch();
          let offset = 0;
          let emitted = false;
          while (offset < value.length) {
            const take = Math.min(chunkSize - buffered, value.length - offset);
            buffer.set(value.subarray(offset, offset + take), buffered);
            buffered += take;
            offset += take;
            if (buffered === chunkSize) {
              if (chunkIndex >= totalChunks) throw mismatch();
              const ciphertext = await encryptFolderExportChunk(
                buffer, options.key, options.salt, options.accountId, options.taskId,
                chunkSize, plaintextSize, chunkIndex,
              );
              chunkIndex++;
              buffered = 0;
              emitted = true;
              controller.enqueue(ciphertext);
            }
          }
          if (emitted) return;
        }
      } catch (error) {
        finished = true;
        try { await reader.cancel(); } catch { /* 已关闭 */ }
        try { controller.error(error); } catch { /* 已报错 */ }
      }
    },
    async cancel(reason) {
      finished = true;
      try { await reader.cancel(reason); } catch { /* 已关闭 */ }
    },
  });
}

export interface FolderExportDecryptOptions {
  key: CryptoKey;
  header: FolderExportHeader;
  accountId: string;
  taskId: string;
  /** 请求的明文闭区间。 */
  start: number;
  end: number;
}

/**
 * 把覆盖 [start, end] 的密文块流解密为精确的明文字节流。
 * 校验块 GCM tag/AAD/块序号/块长度与密文总长度；篡改或截断时以明确错误中止，不输出损坏数据。
 */
export function createFolderExportDecryptStream(
  cipherSource: ReadableStream<Uint8Array>,
  options: FolderExportDecryptOptions,
): ReadableStream<Uint8Array> {
  const { header } = options;
  const cipherRange = folderExportCipherRange(header, options.start, options.end);
  const expectedCipherBytes = cipherRange.length;
  const firstChunk = cipherRange.firstChunk;
  const lastChunk = cipherRange.lastChunk;
  const maxChunkCipher = header.chunkSize + FOLDER_EXPORT_TAG_SIZE;
  const reader = cipherSource.getReader();
  const buffer = new Uint8Array(maxChunkCipher);
  let chunkIndex = firstChunk;
  let chunkExpectedCipher = folderExportChunkPlainSize(header, chunkIndex) + FOLDER_EXPORT_TAG_SIZE;
  let buffered = 0;
  let consumed = 0;
  let finished = false;
  let pendingLastSlice: Uint8Array | null = null;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        for (;;) {
          if (pendingLastSlice) {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.length === 0) continue;
              consumed += value.length;
              throw new Error('导出对象数据异常：存在多余密文字节。');
            }
            if (consumed !== expectedCipherBytes) throw new Error('导出对象数据不完整：密文被截断或缺失。');
            finished = true;
            controller.enqueue(pendingLastSlice);
            controller.close();
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            if (chunkIndex <= lastChunk) throw new Error('导出对象数据不完整：密文被截断或缺失。');
            if (consumed !== expectedCipherBytes) throw new Error('导出对象数据不完整：密文被截断或缺失。');
            finished = true;
            controller.close();
            return;
          }
          if (!value || value.length === 0) continue;
          consumed += value.length;
          if (consumed > expectedCipherBytes) throw new Error('导出对象数据异常：密文长度超过声明。');
          let offset = 0;
          let emitted = false;
          while (offset < value.length) {
            const needed = chunkExpectedCipher - buffered;
            const take = Math.min(needed, value.length - offset);
            buffer.set(value.subarray(offset, offset + take), buffered);
            buffered += take;
            offset += take;
            if (buffered === chunkExpectedCipher) {
              const ciphertext = buffer.slice(0, buffered);
              buffered = 0;
              const currentIndex = chunkIndex;
              const plaintext = await decryptFolderExportChunk(
                ciphertext, options.key, header.salt, options.accountId, options.taskId,
                header.chunkSize, header.plaintextSize, currentIndex,
              );
              const expectedPlain = folderExportChunkPlainSize(header, currentIndex);
              if (plaintext.length !== expectedPlain) {
                throw new Error(`导出数据块 #${currentIndex} 长度异常：数据可能已损坏。`);
              }
              const chunkStart = currentIndex * header.chunkSize;
              const from = Math.max(options.start, chunkStart) - chunkStart;
              const to = Math.min(options.end, chunkStart + expectedPlain - 1) - chunkStart;
              const slice = plaintext.slice(from, to + 1);
              chunkIndex++;
              if (chunkIndex <= lastChunk) {
                chunkExpectedCipher = folderExportChunkPlainSize(header, chunkIndex) + FOLDER_EXPORT_TAG_SIZE;
              } else {
                pendingLastSlice = slice;
                break;
              }
              controller.enqueue(slice);
              emitted = true;
            }
          }
          if (pendingLastSlice) continue;
          if (emitted) return;
        }
      } catch (error) {
        finished = true;
        try { await reader.cancel(); } catch { /* 已关闭 */ }
        try { controller.error(error); } catch { /* 已报错 */ }
      }
    },
    async cancel(reason) {
      finished = true;
      try { await reader.cancel(reason); } catch { /* 已关闭 */ }
    },
  });
}
