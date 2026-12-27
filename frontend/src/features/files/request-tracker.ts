export interface PendingRequest {
  generation: number;
  operation: string;
  path: string;
  historyMode?: 'push' | 'none' | 'index';
  historyIndex?: number;
  /** 这是「恢复上次目录」的请求；失败时回落 / 并提示，而不是当普通错误。 */
  restorePath?: boolean;
}

/** 带连接代际的 SFTP 请求 ID 分配与待处理请求表。 */
export class FileRequestTracker {
  private sequence = 0;
  private readonly pending = new Map<string, PendingRequest>();

  create(generation: number, operation: string, path: string, extra: Partial<PendingRequest> = {}): string {
    const requestId = `${generation}-${++this.sequence}`;
    this.pending.set(requestId, { generation, operation, path, ...extra });
    return requestId;
  }

  allocateTreeId(generation: number): string {
    return `tree-${generation}-${++this.sequence}`;
  }

  get(requestId: string): PendingRequest | undefined {
    return this.pending.get(requestId);
  }

  is(requestId: string, pending: PendingRequest): boolean {
    return this.pending.get(requestId) === pending;
  }

  delete(requestId: string): void {
    this.pending.delete(requestId);
  }

  clear(): void {
    this.pending.clear();
  }
}
