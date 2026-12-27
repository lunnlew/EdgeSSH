const MAX_CONCURRENT_SFTP_READS = 8;

export interface SftpTaskSchedulerHost {
  sendError(operation: string, message: string, requestId?: string): void;
}

/** SFTP 请求调度：变更类请求串行排队，只读请求按有界并发槽执行。 */
export class SftpTaskScheduler {
  private taskChain: Promise<void> = Promise.resolve();
  private concurrentReads = 0;
  private readonly readWaiters: Array<() => void> = [];
  private readonly host: SftpTaskSchedulerHost;

  constructor(host: SftpTaskSchedulerHost) {
    this.host = host;
  }

  async queue(operation: string, requestId: string | undefined, task: () => Promise<void>): Promise<void> {
    const run = this.taskChain.then(task);
    const handled = run.catch((error) => {
      this.host.sendError(operation, error instanceof Error ? error.message : String(error), requestId);
    });
    this.taskChain = handled;
    await handled;
  }

  concurrent(operation: string, requestId: string | undefined, task: () => Promise<void>): void {
    void (async () => {
      await new Promise<void>((resolve) => {
        if (this.concurrentReads < MAX_CONCURRENT_SFTP_READS) {
          this.concurrentReads++;
          resolve();
        } else {
          this.readWaiters.push(resolve);
        }
      });
      try {
        await task();
      } catch (error) {
        this.host.sendError(operation, error instanceof Error ? error.message : String(error), requestId);
      } finally {
        const next = this.readWaiters.shift();
        if (next) next();
        else this.concurrentReads = Math.max(0, this.concurrentReads - 1);
      }
    })();
  }
}
