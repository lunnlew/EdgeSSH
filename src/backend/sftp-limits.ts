export const MAX_PATH_BYTES = 4096;
export const MAX_DIRECTORY_ENTRIES = 2000;
export const MAX_DIRECTORY_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_FILENAME_BYTES = 1024;
export const MAX_RMTREE_ENTRIES = 10_000;
export const MAX_RMTREE_DEPTH = 64;
export const MAX_DOWNLOAD_SIZE = 64 * 1024 * 1024;
export const MAX_UPLOAD_SIZE = 2 * 1024 * 1024 * 1024;
export const TRANSFER_CHUNK_SIZE = 64 * 1024;
// 最多 512 KiB 在途，留出 session 的 1 MiB 上传队列余量。
export const UPLOAD_WINDOW_CHUNKS = 8;
// 下载端同样保持有界预读窗口，按顺序向客户端发送，协议语义不变。
export const DOWNLOAD_WINDOW_CHUNKS = 8;
export const RMTREE_CONCURRENCY = 16;
export const MAX_KNOWN_DIRECTORIES = 4096;
export const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
