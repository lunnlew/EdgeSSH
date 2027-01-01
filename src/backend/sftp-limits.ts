export const MAX_PATH_BYTES = 4096;
export const MAX_DIRECTORY_ENTRIES = 2000;
export const MAX_DIRECTORY_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_FILENAME_BYTES = 1024;
export const MAX_RMTREE_ENTRIES = 10_000;
export const MAX_RMTREE_DEPTH = 64;
export const MAX_DOWNLOAD_SIZE = 2 * 1024 * 1024 * 1024;
export const MAX_UPLOAD_SIZE = 2 * 1024 * 1024 * 1024;
// 目录 ZIP 需要服务端扫描并流式打包，单独保持 64 MiB 上限以控制免费套餐资源。
export const MAX_FOLDER_DOWNLOAD_SIZE = 64 * 1024 * 1024;
// 单次下载最长存活时间，与 SFTP 会话允许的最长时限一致。
export const MAX_DOWNLOAD_DURATION_MS = 24 * 60 * 60 * 1000;
// 单会话同一时刻只运行 1 个下载/文本读取任务；其余任务最多排队 N 个（不含活跃任务）。
export const MAX_QUEUED_DOWNLOADS = 3;
export const TRANSFER_CHUNK_SIZE = 64 * 1024;
// 最多 512 KiB 在途，留出 session 的 1 MiB 上传队列余量。
export const UPLOAD_WINDOW_CHUNKS = 8;
// 下载端同样保持有界预读窗口，按顺序向客户端发送，协议语义不变。
export const DOWNLOAD_WINDOW_CHUNKS = 8;
export const RMTREE_CONCURRENCY = 16;
export const MAX_KNOWN_DIRECTORIES = 4096;
export const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
// M-3 有界递归搜索：深度从起始目录的 0 层算起，命中/遍历/时限任一超限即明确报错。
export const MAX_SEARCH_DEPTH = 12;
export const MAX_SEARCH_RESULTS = 500;
export const MAX_SEARCH_ENTRIES = 5_000;
export const MAX_SEARCH_DURATION_MS = 15_000;
export const MAX_SEARCH_QUERY_BYTES = 256;
export const SEARCH_PROGRESS_INTERVAL_MS = 250;
// C9 远端 ZIP 解压：压缩包/解压总量/单条目/条目数/目录深度与压缩比均有上限，
// 防止 Worker 内存与 CPU 被 zip bomb 或超大目录耗尽。
export const MAX_ZIP_EXTRACT_ARCHIVE_SIZE = 64 * 1024 * 1024;
export const MAX_ZIP_EXTRACT_TOTAL_SIZE = 64 * 1024 * 1024;
export const MAX_ZIP_EXTRACT_ENTRY_SIZE = 64 * 1024 * 1024;
export const MAX_ZIP_EXTRACT_ENTRIES = 2000;
export const MAX_ZIP_EXTRACT_DEPTH = 64;
export const MAX_ZIP_EXTRACT_RATIO = 100;
export const MAX_ZIP_EXTRACT_CENTRAL_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_ENTRY_NAME_BYTES = 1024;
// 保留 mtime 时 SETSTAT 使用；0 表示未知/不保留。
export const MAX_REMOTE_MTIME_SECONDS = 0xffffffff;
