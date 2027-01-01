export const DOWNLOAD_TIMEOUT_MESSAGE = 'Download exceeded the maximum duration';
export const SEARCH_TIMEOUT_MESSAGE = 'Remote search exceeded the maximum duration';

/** 搜索被客户端显式取消；不按错误提示，发送独立的取消回执。 */
export class SearchCancelledError extends Error {
  constructor() {
    super('Remote search cancelled');
    this.name = 'SearchCancelledError';
  }
}

/** 搜索超出时限；与深度/条数超限一样显式报错而非静默截断。 */
export class SearchTimeoutError extends Error {
  constructor() {
    super(SEARCH_TIMEOUT_MESSAGE);
    this.name = 'SearchTimeoutError';
  }
}

/** 打开时的远端 mtime 已变；拒绝写入，由前端提示用户决定是否覆盖。 */
export class SFTPConflictError extends Error {
  constructor(message = 'The remote file changed since it was opened') {
    super(message);
    this.name = 'SFTPConflictError';
  }
}

/** 带受控错误码的 SFTP 操作错误（不包含远端路径等敏感内容），供前端与日志分类。 */
export class SftpOperationError extends Error {
  readonly errorCode: string;
  readonly code?: number;
  constructor(errorCode: string, message: string, code?: number) {
    super(message);
    this.name = 'SftpOperationError';
    this.errorCode = errorCode;
    this.code = code;
  }
}

/** 浏览器 Range 续传的起始偏移越界（超出文件末尾或 2 GiB 上限）；HTTP 层映射为 416。 */
export class SFTPRangeNotSatisfiableError extends Error {
  readonly size: number | null;
  constructor(size: number | null = null) {
    super('The requested download range is not satisfiable');
    this.name = 'SFTPRangeNotSatisfiableError';
    this.size = size;
  }
}
