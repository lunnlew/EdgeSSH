import type { LocalizedText } from './model';
import { bilingual } from '../../shared/i18n.ts';

/**
 * 与后端 src/backend/sftp-limits.ts 的 MAX_QUEUED_DOWNLOADS 保持一致：
 * 服务端同一会话允许 1 个活跃任务 + 3 个排队任务，多余任务先在浏览器端等待。
 */
export const MAX_DOWNLOAD_QUEUE_LENGTH = 3;
export const MAX_INFLIGHT_DOWNLOADS = MAX_DOWNLOAD_QUEUE_LENGTH + 1;

export type DownloadPhase = 'pending' | 'queued' | 'active' | 'downloading' | 'done' | 'failed' | 'cancelled';

export interface DownloadTaskInput {
  requestId: string;
  path: string;
  name: string;
  kind: 'file' | 'folder';
  folderRoot: string | null;
  expectedSize: number | null;
}

export interface DownloadTask extends DownloadTaskInput {
  phase: DownloadPhase;
  /** 是否已向服务端发出 HTTP 下载请求（浏览器端等待的任务为 false）。 */
  dispatched: boolean;
  /** 服务端排队位置（从 1 开始），仅 phase === 'queued' 时有效。 */
  position: number | null;
  queueLength: number | null;
  loaded: number;
  total: number | null;
  cancelling: boolean;
  cancelSent: boolean;
  error: string | null;
  /** 使用 File System Access API 流式写入；支持断点续传。 */
  streaming: boolean;
  /** 服务端 sftp_download_start 报告的总大小（续传校验用）。 */
  remoteSize: number | null;
  /** 服务端 sftp_download_start 报告的 mtime（续传校验用）。 */
  remoteMtime: number | null;
  /** 已安全写入磁盘的绝对字节偏移（断线后从此偏移续传）。 */
  resumeOffset: number;
  /** 传输已中断并保留已接收字节，等待续传。 */
  interrupted: boolean;
}

export interface DownloadQueueSummary {
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  live: number;
  queued: number;
  active: DownloadTask | null;
  percent: number;
}

export interface DownloadQueueRowView {
  requestId: string;
  name: string;
  status: LocalizedText;
  cancelling: boolean;
  canCancel: boolean;
}

export interface DownloadProgressView {
  name: string;
  label: LocalizedText;
  percent: number;
  cancelling: boolean;
  cancelEnabled: boolean;
  rows: DownloadQueueRowView[];
  showQueue: boolean;
}

export function isLivePhase(phase: DownloadPhase): boolean {
  return phase === 'pending' || phase === 'queued' || phase === 'active' || phase === 'downloading';
}

export function isLiveTask(task: DownloadTask): boolean {
  return isLivePhase(task.phase);
}

export function taskPercent(task: DownloadTask): number {
  if (task.total && task.total > 0) return Math.max(0, Math.min(100, (task.loaded / task.total) * 100));
  return task.phase === 'done' ? 100 : 0;
}

function liveRank(task: DownloadTask): number {
  switch (task.phase) {
    case 'downloading': return 5;
    case 'active': return 4;
    case 'queued': return 3;
    case 'pending': return 2;
    default: return 1;
  }
}

export function preferredLiveTask(tasks: readonly DownloadTask[]): DownloadTask | null {
  let best: DownloadTask | null = null;
  for (const task of tasks) {
    if (!isLiveTask(task)) continue;
    if (!best || liveRank(task) > liveRank(best)) best = task;
  }
  return best;
}

function waitingPositions(tasks: readonly DownloadTask[]): Map<string, number> {
  const positions = new Map<string, number>();
  let position = 0;
  for (const task of tasks) {
    if (isLiveTask(task) && !task.dispatched && task.phase !== 'queued') {
      positions.set(task.requestId, ++position);
    }
  }
  return positions;
}

/** 纯状态机：跟踪一次或一批下载任务的排队、激活、进度与终态。 */
export class DownloadQueueState {
  private tasks: DownloadTask[] = [];

  all(): readonly DownloadTask[] {
    return this.tasks;
  }

  find(requestId: string): DownloadTask | undefined {
    return this.tasks.find((task) => task.requestId === requestId);
  }

  hasLive(): boolean {
    return this.tasks.some(isLiveTask);
  }

  clear(): void {
    this.tasks = [];
  }

  inflightCount(): number {
    return this.tasks.filter((task) => task.dispatched && isLiveTask(task)).length;
  }

  activeTask(): DownloadTask | null {
    return preferredLiveTask(this.tasks);
  }

  /** 上一批任务全部结束后再发起下载时，丢弃旧批次记录。 */
  add(input: DownloadTaskInput): DownloadTask {
    if (!this.hasLive()) this.tasks = [];
    const task: DownloadTask = {
      ...input,
      phase: 'pending',
      dispatched: false,
      position: null,
      queueLength: null,
      loaded: 0,
      total: input.expectedSize,
      cancelling: false,
      cancelSent: false,
      error: null,
      streaming: false,
      remoteSize: null,
      remoteMtime: null,
      resumeOffset: 0,
      interrupted: false,
    };
    this.tasks.push(task);
    return task;
  }

  nextToDispatch(): DownloadTask | null {
    if (this.inflightCount() >= MAX_INFLIGHT_DOWNLOADS) return null;
    return this.tasks.find((task) => isLiveTask(task) && !task.dispatched) ?? null;
  }

  markDispatched(requestId: string): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task) return undefined;
    task.dispatched = true;
    return task;
  }

  markedQueued(requestId: string, position: number, queueLength: number): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.dispatched = true;
    task.phase = 'queued';
    task.position = position;
    task.queueLength = queueLength;
    return task;
  }

  markedActive(requestId: string): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.dispatched = true;
    task.phase = 'active';
    task.position = null;
    task.queueLength = null;
    return task;
  }

  markedStarted(requestId: string, size: number | null, mtime?: number | null): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.dispatched = true;
    task.phase = 'downloading';
    task.position = null;
    task.queueLength = null;
    if (size !== null) {
      task.total = size;
      task.remoteSize = size;
    }
    if (mtime !== undefined && mtime !== null) task.remoteMtime = mtime;
    return task;
  }

  markedProgress(requestId: string, loaded: number, total: number | null): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task) || task.cancelling) return task;
    task.phase = 'downloading';
    task.position = null;
    task.queueLength = null;
    task.loaded = loaded;
    if (total !== null) task.total = total;
    return task;
  }

  /** 标记流式下载中断并保留已写入磁盘的绝对偏移；任务仍存活，等待断线重连后续传。 */
  markedResumePending(requestId: string, offset: number): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.phase = 'downloading';
    task.position = null;
    task.queueLength = null;
    task.interrupted = true;
    task.resumeOffset = Math.max(0, offset);
    task.loaded = task.resumeOffset;
    return task;
  }

  /** 标记中断的流式任务开始续传（保持已接收偏移，进度从该偏移继续）。 */
  markedResumed(requestId: string): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.phase = 'downloading';
    task.position = null;
    task.queueLength = null;
    task.interrupted = false;
    return task;
  }

  markedDone(requestId: string): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.phase = 'done';
    task.position = null;
    task.queueLength = null;
    task.cancelling = false;
    if (task.total !== null) task.loaded = task.total;
    return task;
  }

  markedCancelled(requestId: string): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.phase = 'cancelled';
    task.position = null;
    task.queueLength = null;
    task.cancelling = false;
    return task;
  }

  markedFailed(requestId: string, message: string): DownloadTask | undefined {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return task;
    task.phase = 'failed';
    task.position = null;
    task.queueLength = null;
    task.cancelling = false;
    task.error = message;
    return task;
  }

  /** 标记取消；尚未发往服务端的任务直接本地取消。 */
  requestCancel(requestId: string): { task: DownloadTask; immediate: boolean } | null {
    const task = this.find(requestId);
    if (!task || !isLiveTask(task)) return null;
    if (task.cancelling) return { task, immediate: false };
    task.cancelling = true;
    if (!task.dispatched) {
      this.markedCancelled(requestId);
      return { task, immediate: true };
    }
    return { task, immediate: false };
  }

  summary(): DownloadQueueSummary {
    let done = 0;
    let failed = 0;
    let cancelled = 0;
    let live = 0;
    let queued = 0;
    for (const task of this.tasks) {
      if (task.phase === 'done') done++;
      else if (task.phase === 'failed') failed++;
      else if (task.phase === 'cancelled') cancelled++;
      else {
        live++;
        if (task.phase === 'queued' || (task.phase === 'pending' && !task.dispatched)) queued++;
      }
    }
    const active = preferredLiveTask(this.tasks);
    return {
      total: this.tasks.length,
      done,
      failed,
      cancelled,
      live,
      queued,
      active,
      percent: active ? taskPercent(active) : 0,
    };
  }
}

function percentText(task: DownloadTask): string {
  return String(Math.round(taskPercent(task)));
}

function statusLabel(task: DownloadTask, waiting: Map<string, number>): LocalizedText {
  if (task.cancelling) return { zh: '正在取消…', en: 'Cancelling…' };
  if (task.interrupted) return { zh: '已中断，等待续传', en: 'Interrupted, waiting to resume' };
  const percent = percentText(task);
  switch (task.phase) {
    case 'pending': {
      const position = waiting.get(task.requestId);
      if (!task.dispatched && position !== undefined) {
        return { zh: `等待中 · 第 ${position} 位`, en: `Waiting · position ${position}` };
      }
      return { zh: '准备中…', en: 'Starting…' };
    }
    case 'active':
      return { zh: '准备中…', en: 'Starting…' };
    case 'queued': {
      const position = task.position ?? 1;
      return { zh: `排队中 · 第 ${position} 位`, en: `Queued · position ${position}` };
    }
    case 'downloading':
      return { zh: `下载中 ${percent}%`, en: `Downloading ${percent}%` };
    case 'done':
      return { zh: '已完成', en: 'Done' };
    case 'cancelled':
      return { zh: '已取消', en: 'Cancelled' };
    case 'failed':
      return task.error
        ? { zh: `失败：${task.error}`, en: `Failed: ${task.error}` }
        : { zh: '失败', en: 'Failed' };
    default:
      return { zh: '准备中…', en: 'Starting…' };
  }
}

/** 生成进度条与下载队列面板的纯视图模型；没有进行中的任务时返回 null。 */
export function buildDownloadProgressView(tasks: readonly DownloadTask[]): DownloadProgressView | null {
  const primary = preferredLiveTask(tasks);
  if (!primary) return null;
  const waiting = waitingPositions(tasks);
  const summary = {
    total: tasks.length,
    done: tasks.filter((task) => task.phase === 'done').length,
    failed: tasks.filter((task) => task.phase === 'failed').length,
    cancelled: tasks.filter((task) => task.phase === 'cancelled').length,
  };
  let base: LocalizedText;
  if (primary.cancelling) {
    base = { zh: `正在取消 ${primary.name}…`, en: `Cancelling ${primary.name}…` };
  } else if (primary.interrupted) {
    base = { zh: `下载已中断：${primary.name}，等待续传`, en: `Download interrupted: ${primary.name}; waiting to resume` };
  } else {
    const percent = percentText(primary);
    switch (primary.phase) {
      case 'downloading':
        base = { zh: `下载 ${primary.name} ${percent}%`, en: `Downloading ${primary.name} ${percent}%` };
        break;
      case 'queued': {
        const position = primary.position ?? 1;
        const length = primary.queueLength ?? 1;
        base = {
          zh: `排队中：${primary.name}（第 ${position} 位，共 ${length} 个）`,
          en: `Queued: ${primary.name} (position ${position} of ${length})`,
        };
        break;
      }
      case 'pending': {
        const position = waiting.get(primary.requestId);
        base = !primary.dispatched && position !== undefined
          ? { zh: `等待下载：${primary.name}（第 ${position} 位）`, en: `Waiting to download: ${primary.name} (position ${position})` }
          : { zh: `准备下载 ${primary.name}…`, en: `Preparing to download ${primary.name}…` };
        break;
      }
      default:
        base = { zh: `准备下载 ${primary.name}…`, en: `Preparing to download ${primary.name}…` };
    }
  }
  let label = base;
  if (summary.total > 1) {
    const zhParts = [bilingual(`已完成 ${summary.done}/${summary.total}`, `Done ${summary.done}/${summary.total}`)];
    const enParts = [`${summary.done}/${summary.total} complete`];
    if (summary.failed > 0) {
      zhParts.push(bilingual(`失败 ${summary.failed}`, `Failed ${summary.failed}`));
      enParts.push(`${summary.failed} failed`);
    }
    label = {
      zh: `${base.zh} · ${zhParts.join('，')}`,
      en: `${base.en} · ${enParts.join(', ')}`,
    };
  }
  return {
    name: primary.name,
    label,
    percent: taskPercent(primary),
    cancelling: primary.cancelling,
    cancelEnabled: !primary.cancelling,
    rows: tasks.map((task) => ({
      requestId: task.requestId,
      name: task.name,
      status: statusLabel(task, waiting),
      cancelling: task.cancelling,
      canCancel: isLiveTask(task) && !task.cancelling,
    })),
    showQueue: tasks.length > 1,
  };
}

/** 批次结束后的状态栏文案；单任务失败返回 null，由调用方展示服务端错误。 */
export function finalDownloadStatus(tasks: readonly DownloadTask[]): LocalizedText | null {
  if (tasks.length === 0) return null;
  if (tasks.length === 1) {
    const task = tasks[0];
    if (task.phase === 'failed') return null;
    if (task.phase === 'cancelled') {
      return task.folderRoot
        ? { zh: `已取消下载目录 ${task.folderRoot}`, en: `Download of folder ${task.folderRoot} cancelled` }
        : { zh: '传输已取消', en: 'Transfer cancelled' };
    }
    if (task.phase === 'done') {
      return task.folderRoot
        ? { zh: `已下载目录 ${task.folderRoot}（已打包为 ZIP）`, en: `Downloaded folder ${task.folderRoot} (packaged as ZIP)` }
        : { zh: `已下载 ${task.name}`, en: `Downloaded ${task.name}` };
    }
    return null;
  }
  let done = 0;
  let failed = 0;
  let cancelled = 0;
  for (const task of tasks) {
    if (task.phase === 'done') done++;
    else if (task.phase === 'failed') failed++;
    else if (task.phase === 'cancelled') cancelled++;
  }
  if (failed === 0 && cancelled === 0) {
    return { zh: `已下载 ${done}/${tasks.length} 项`, en: `Downloaded ${done}/${tasks.length} items` };
  }
  const zhParts = [bilingual(`已完成 ${done}/${tasks.length}`, `Done ${done}/${tasks.length}`)];
  const enParts = [`${done}/${tasks.length} complete`];
  if (failed > 0) {
    zhParts.push(bilingual(`失败 ${failed}`, `Failed ${failed}`));
    enParts.push(`${failed} failed`);
  }
  if (cancelled > 0) {
    zhParts.push(bilingual(`已取消 ${cancelled}`, `Cancelled ${cancelled}`));
    enParts.push(`${cancelled} cancelled`);
  }
  return { zh: `下载结束：${zhParts.join('，')}`, en: `Downloads finished: ${enParts.join(', ')}` };
}
