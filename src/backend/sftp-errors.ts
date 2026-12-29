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
