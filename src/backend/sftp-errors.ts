/** 打开时的远端 mtime 已变；拒绝写入，由前端提示用户决定是否覆盖。 */
export class SFTPConflictError extends Error {
  constructor(message = 'The remote file changed since it was opened') {
    super(message);
    this.name = 'SFTPConflictError';
  }
}
