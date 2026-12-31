/**
 * 定时批量执行（C3）的记录级标识：任务密文的 AAD 上下文与 cron_state 任务键。
 *
 * 独立成模块是为了让只读路径（例如云端备份快照 src/backups/snapshot.ts）复用同一套标识，
 * 而不必引入调度 Durable Object 及其整条依赖链（批量执行、SSH、cron 派发）。
 * 标识格式一旦变化，历史密文将无法解密：只能新增前缀，不能修改既有取值。
 */

/** 任务载荷加密上下文：AAD 绑定 `scheduled:<jobId>`，与其他密文用途隔离。 */
export function scheduledJobPayloadContext(jobId: string): string {
  return `scheduled:${jobId}`;
}

/** cron_state 键：每个定时任务的最近运行状态（last_status/last_summary）。 */
export function scheduledCronStateTask(jobId: string): string {
  return `scheduled:${jobId}`;
}
