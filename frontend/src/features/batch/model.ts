import { bilingual } from '../../shared/i18n.ts';
/** 与 src/shared/batch-contracts.ts 对齐的前端只读视图，避免把 Worker 专属类型引入浏览器构建。 */
export interface BatchSkippedStep {
  id: string;
  name?: string;
  reason?: string;
}

export interface BatchStepResult {
  id: string;
  name?: string;
  kind: 'command' | 'parallel';
  command?: string;
  dangerous?: boolean;
  ok: boolean;
  exitCode?: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
  truncated?: boolean;
  error?: string;
  children?: BatchStepResult[];
}

export interface BatchHostResult {
  hostId: string;
  name: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  steps: BatchStepResult[];
  skipped: BatchSkippedStep[];
  timedOut?: boolean;
  error?: string;
  /** 历史敏感字段解密失败（密文损坏/密钥不匹配）时后端标记，字段已降级为空。 */
  corrupted?: boolean;
}

export interface BatchExecApiResponse {
  jobId: string;
  results: BatchHostResult[];
  timedOut: boolean;
  durationMs: number;
  summary: { total: number; ok: number; failed: number; skipped: number };
}

export interface BatchParamView {
  name: string;
  required: boolean;
  defaultValue?: string;
  description?: string;
}

export const BATCH_LIMITS = {
  maxHosts: 20,
  minConcurrency: 1,
  maxConcurrency: 5,
  maxTimeoutSeconds: 600,
  maxTaskTimeoutSeconds: 300,
  maxOutputKiB: 256,
  maxCommandBytes: 4096,
} as const;

export interface BatchExecPayload {
  hosts: string[];
  command?: string;
  runbookId?: string;
  params?: Record<string, string>;
  concurrency: number;
  timeoutMs: number;
  taskTimeoutMs: number;
  maxOutputBytes: number;
  confirmDangerous?: boolean;
}

export interface BatchFormOptions {
  hosts: string[];
  source: 'command' | 'runbook';
  command: string;
  runbookId: string;
  params: Record<string, string>;
  requiredParams: readonly string[];
  concurrency: number;
  timeoutSeconds: number;
  taskTimeoutSeconds: number;
  maxOutputKiB: number;
}

export type BatchHostStatus = 'ok' | 'failed' | 'timeout';

export interface BatchAuditSummary {
  jobId: string;
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  durationMs: number;
  timedOut: boolean;
  truncatedHosts: number;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;

/** 内联命令中的 {{param}} 占位符，去重后按出现顺序返回。 */
export function extractInlineParams(command: string): string[] {
  const names: string[] = [];
  for (const match of command.matchAll(PLACEHOLDER)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

function scalar(text: string): string | undefined {
  const value = text.trim();
  if (!value || value === 'null' || value === '~') return undefined;
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function parseParamMetadata(source: string): Map<string, BatchParamView> {
  const result = new Map<string, BatchParamView>();
  const trimmed = source.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return result; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const raw = (parsed as Record<string, unknown>).params;
    const entries: Array<[string, unknown]> = Array.isArray(raw)
      ? raw.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => [String(item.name ?? ''), item])
      : raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : [];
    for (const [name, value] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) continue;
      if (typeof value === 'string') {
        result.set(name, { name, required: false, defaultValue: value });
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const def = value as Record<string, unknown>;
        result.set(name, {
          name,
          required: def.required === true,
          ...(typeof def.default === 'string' ? { defaultValue: def.default } : {}),
          ...(typeof def.description === 'string' ? { description: def.description } : {}),
        });
      }
    }
    return result;
  }
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => /^params:\s*(?:#.*)?$/.test(line));
  if (start < 0) return result;
  let current: BatchParamView | undefined;
  const push = () => { if (current) result.set(current.name, current); current = undefined; };
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index];
    const indent = line.length - line.trimStart().length;
    if (indent === 0 && line.trim()) break;
    const content = line.trim().replace(/\s+#.*$/, '');
    if (!content) continue;
    if (content.startsWith('- ')) {
      push();
      const item = /^-\s+([A-Za-z_][A-Za-z0-9_-]{0,63})\s*:\s*(.*)$/.exec(content);
      if (item && item[1] === 'name' && item[2]) current = { name: scalar(item[2])!, required: false };
      continue;
    }
    const field = /^(required|default|description)\s*:\s*(.*)$/.exec(content);
    if (field && current) {
      if (field[1] === 'required') current.required = field[2].trim().toLowerCase() === 'true';
      else if (field[1] === 'default') {
        const value = scalar(field[2]);
        if (value !== undefined) current.defaultValue = value;
      } else if (field[1] === 'description') {
        const value = scalar(field[2]);
        if (value !== undefined) current.description = value;
      }
      continue;
    }
    const mapping = /^([A-Za-z_][A-Za-z0-9_-]{0,63})\s*:\s*(.*)$/.exec(content);
    if (mapping && indent > 0) {
      push();
      current = { name: mapping[1], required: false, ...(mapping[2] ? { defaultValue: scalar(mapping[2]) } : {}) };
    }
  }
  push();
  return result;
}

/** 从已保存 Runbook 文本中提取参数定义与未声明的 {{param}} 占位符。 */
export function parseRunbookParams(source: string): BatchParamView[] {
  const declared = parseParamMetadata(source);
  const params = [...declared.values()];
  for (const name of extractInlineParams(source)) {
    if (name.includes('.') || declared.has(name)) continue;
    params.push({ name, required: true });
  }
  return params;
}

function integerInRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(bilingual(`${label} 必须为 ${min}..${max} 的整数。`, `${label} must be an integer between ${min} and ${max}.`));
  }
  return value;
}

/** 把表单值校验并转换为 POST /api/batch/exec 请求体。 */
export function buildBatchPayload(form: BatchFormOptions): BatchExecPayload {
  if (form.hosts.length < 1 || form.hosts.length > BATCH_LIMITS.maxHosts) {
    throw new Error(bilingual(`请选择 1..${BATCH_LIMITS.maxHosts} 台主机。`, `Select 1..${BATCH_LIMITS.maxHosts} hosts.`));
  }
  const concurrency = integerInRange(form.concurrency, BATCH_LIMITS.minConcurrency, BATCH_LIMITS.maxConcurrency, bilingual('并发数', "Concurrency"));
  const timeoutSeconds = integerInRange(form.timeoutSeconds, 1, BATCH_LIMITS.maxTimeoutSeconds, bilingual('总超时', "Total timeout"));
  const taskTimeoutSeconds = integerInRange(form.taskTimeoutSeconds, 1, BATCH_LIMITS.maxTaskTimeoutSeconds, bilingual('单命令超时', "Per-command timeout"));
  const maxOutputKiB = integerInRange(form.maxOutputKiB, 1, BATCH_LIMITS.maxOutputKiB, bilingual('输出上限', "Output limit"));
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(form.params)) {
    if (typeof value === 'string' && value.length > 0) params[key] = value;
  }
  for (const name of form.requiredParams) {
    if (!params[name]) throw new Error(bilingual(`请填写必填参数：${name}。`, `Fill in the required parameter: ${name}.`));
  }
  const payload: BatchExecPayload = {
    hosts: [...form.hosts],
    concurrency,
    timeoutMs: timeoutSeconds * 1000,
    taskTimeoutMs: taskTimeoutSeconds * 1000,
    maxOutputBytes: maxOutputKiB * 1024,
  };
  if (Object.keys(params).length > 0) payload.params = params;
  if (form.source === 'command') {
    const command = form.command.trim();
    if (!command) throw new Error(bilingual('请输入要批量执行的命令。', "Enter a command to run in batch."));
    if (new TextEncoder().encode(command).length > BATCH_LIMITS.maxCommandBytes) {
      throw new Error(bilingual(`命令超过 ${BATCH_LIMITS.maxCommandBytes} 字节上限。`, `The command exceeds the ${BATCH_LIMITS.maxCommandBytes}-byte limit.`));
    }
    payload.command = command;
  } else {
    if (!form.runbookId) throw new Error(bilingual('请选择一个已保存的 Runbook。', "Select a saved Runbook."));
    payload.runbookId = form.runbookId;
  }
  return payload;
}

export function hostStatus(result: BatchHostResult): BatchHostStatus {
  if (result.timedOut) return 'timeout';
  return result.ok ? 'ok' : 'failed';
}

export function hostStatusLabel(status: BatchHostStatus): string {
  if (status === 'ok') return bilingual('成功', "OK");
  if (status === 'timeout') return bilingual('超时', "Timed out");
  return bilingual('失败', "Failed");
}

function scanTruncated(steps: readonly BatchStepResult[]): boolean {
  for (const step of steps) {
    if (step.truncated === true || scanTruncated(step.children ?? [])) return true;
  }
  return false;
}

export function isHostTruncated(result: BatchHostResult): boolean {
  return scanTruncated(result.steps);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function summarize(response: BatchExecApiResponse): BatchAuditSummary {
  return {
    jobId: response.jobId,
    total: response.summary.total,
    ok: response.summary.ok,
    failed: response.summary.failed,
    skipped: response.summary.skipped,
    durationMs: response.durationMs,
    timedOut: response.timedOut,
    truncatedHosts: response.results.filter(isHostTruncated).length,
  };
}

/** 批次级告警：总超时、部分主机失败、输出截断与条件跳过均给出明确提示。 */
export function batchAlerts(response: BatchExecApiResponse): string[] {
  const alerts: string[] = [];
  const summary = summarize(response);
  if (summary.timedOut) alerts.push(bilingual('批次总超时已触发，尚未完成的命令已中止，请核查各主机状态。', "The batch total timeout was reached and unfinished commands were aborted. Check each host's status."));
  if (summary.failed > 0) alerts.push(bilingual(`有 ${summary.failed} 台主机执行失败，请展开对应主机查看退出码、错误与输出。`, `${summary.failed} host(s) failed; expand each host to inspect its exit code, error and output.`));
  if (summary.truncatedHosts > 0) {
    alerts.push(bilingual(`有 ${summary.truncatedHosts} 台主机输出达到上限并已截断，导出文件仅包含保留部分。`, `${summary.truncatedHosts} host(s) hit the output limit and were truncated; exported files contain only the retained portion.`));
  }
  if (summary.skipped > 0) alerts.push(bilingual(`${summary.skipped} 个步骤按主机条件跳过。`, `${summary.skipped} step(s) were skipped by per-host conditions.`));
  return alerts;
}

export function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 导出为带 BOM 的 CSV，便于 Excel 正确显示中文与多行输出。 */
export function batchCsv(response: BatchExecApiResponse): string {
  const headers = [
    'jobId', 'hostId', 'hostName', 'status', 'exitCode', 'durationMs',
    'timedOut', 'truncated', 'skipped', 'stdout', 'stderr', 'error',
  ];
  const rows = response.results.map((result) => [
    response.jobId,
    result.hostId,
    result.name,
    hostStatusLabel(hostStatus(result)),
    result.exitCode ?? '',
    result.durationMs,
    result.timedOut ? 'true' : 'false',
    isHostTruncated(result) ? 'true' : 'false',
    result.skipped.length,
    result.stdout,
    result.stderr,
    result.error ?? '',
  ].map(csvCell).join(','));
  return `\uFEFF${[headers.join(','), ...rows].join('\r\n')}\r\n`;
}

export function batchJson(response: BatchExecApiResponse, request?: Partial<BatchExecPayload>): string {
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    ...(request ? { request } : {}),
    ...response,
  }, null, 2);
}

/** 批量执行历史（C2）：/api/batch/history 的只读视图，与 src/accounts/batch-history.ts 对齐。 */
export interface BatchJobHistoryEntry {
  jobId: string;
  source: string;
  commandName: string;
  /** 定时任务来源 ID（Q4）：定时任务运行非空；手动批量执行为 null。 */
  scheduledJobId: string | null;
  hostCount: number;
  okCount: number;
  failedCount: number;
  skippedCount: number;
  timedOut: boolean;
  durationMs: number;
  createdAt: number;
  expiresAt: number;
  /** 敏感字段解密失败时为 true（字段降级为空值）。 */
  corrupted?: boolean;
}

export interface BatchJobHostRecord {
  hostId: string;
  name: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  error: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  skipped: BatchSkippedStep[];
  timedOut: boolean;
  corrupted?: boolean;
}

export interface BatchHistoryListResponse {
  jobs: BatchJobHistoryEntry[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
  retentionDays: number;
}

export interface BatchHistoryDetailResponse {
  job: BatchJobHistoryEntry;
  hosts: BatchJobHostRecord[];
}

export type BatchJobStatus = 'ok' | 'partial' | 'failed' | 'timeout';

/** 任务级状态徽标：超时优先，其次全失败/全成功，其余为部分成功。 */
export function batchJobStatus(job: BatchJobHistoryEntry): BatchJobStatus {
  if (job.timedOut) return 'timeout';
  if (job.failedCount === 0 && job.hostCount > 0) return 'ok';
  if (job.okCount === 0) return 'failed';
  return 'partial';
}

export function batchJobStatusLabel(status: BatchJobStatus): string {
  if (status === 'ok') return bilingual('成功', "OK");
  if (status === 'timeout') return bilingual('超时', "Timed out");
  if (status === 'failed') return bilingual('失败', "Failed");
  return bilingual('部分成功', "Partially succeeded");
}

export const BATCH_HISTORY_PAGE_SIZE = 20;

export function buildBatchHistoryQuery(offset: number): string {
  return `/api/batch/history?limit=${BATCH_HISTORY_PAGE_SIZE}&offset=${Math.max(0, offset)}`;
}

/** B6 批量历史 CSV 导出路径（服务端按账号与 CLI 令牌主机范围过滤）。 */
export function buildBatchHistoryExportPath(): string {
  return '/api/batch/history/export?format=csv';
}

/** 把历史库中的每主机行映射为结果卡片视图模型（steps 为空：历史不落步骤明细）。 */
export function mapHistoryHost(record: BatchJobHostRecord): BatchHostResult {
  return {
    hostId: record.hostId,
    name: record.name,
    ok: record.ok,
    exitCode: record.exitCode,
    stdout: record.stdout,
    stderr: record.stderr,
    durationMs: record.durationMs,
    steps: [],
    skipped: record.skipped,
    ...(record.timedOut ? { timedOut: true } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.corrupted ? { corrupted: true } : {}),
  };
}

export function formatHistoryTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toLocaleString();
}

/** 任务摘要行：jobId 短码、来源、命令/Runbook 名、时间与计数。 */
export function batchJobSummaryLine(job: BatchJobHistoryEntry): string {
  const status = batchJobStatus(job);
  const counts = bilingual(`共 ${job.hostCount} 台 · 成功 ${job.okCount} · 失败 ${job.failedCount}`, `${job.hostCount} hosts · ${job.okCount} succeeded · ${job.failedCount} failed`) +
    (job.skippedCount > 0 ? bilingual(` · 条件跳过 ${job.skippedCount}`, ` · ${job.skippedCount} skipped by condition`) : '');
  return bilingual(`${batchJobStatusLabel(status)} · ${counts} · 总耗时 ${formatDuration(job.durationMs)}`, `${batchJobStatusLabel(status)} · ${counts} · total ${formatDuration(job.durationMs)}`);
}

export function batchHistorySourceLabel(source: string): string {
  if (source === 'command') return bilingual('内联命令', "Inline command");
  if (source === 'runbook') return bilingual('内联 Runbook', "Inline Runbook");
  if (source === 'runbookId' || source === 'runbookName') return 'Runbook';
  return bilingual('批量任务', "Batch task");
}
