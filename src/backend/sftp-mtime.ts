import type { SFTPClient } from '../ssh/sftp';
import { MAX_REMOTE_MTIME_SECONDS } from './sftp-limits';
import { logObservabilityEvent } from '../observability/log';

/** 判断是否为可写入 SFTP v3 ACMODTIME 的 Unix 秒时间戳。 */
export function isValidRemoteMtime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_REMOTE_MTIME_SECONDS;
}

/**
 * 尽力保留远端 mtime：SETSTAT 不支持或权限不足时只记录不含路径的受控结构化日志，
 * 绝不阻断上传/解压等主流程与失败回执。
 */
export async function applyRemoteMtime(
  client: Pick<SFTPClient, 'setstat'>,
  path: string,
  mtime: unknown,
): Promise<boolean> {
  if (!isValidRemoteMtime(mtime)) return false;
  try {
    await client.setstat(path, { atime: mtime, mtime });
    return true;
  } catch {
    logObservabilityEvent({
      event: 'sftp.mtime_preserve_failed',
      level: 'warn',
      stage: 'sftp',
      operation: 'setstat',
      errorKind: 'unsupported',
      errorCode: 'mtime_preserve_failed',
    });
    return false;
  }
}
