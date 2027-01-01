import './page.css';
import { bilingual } from '../../shared/i18n.ts';
import { api, APIError, securityOtpStatus, type AuditListResponse } from '../../shared/cloud-api';
import { clearStepUpToken, requestStepUpToken } from '../../shared/step-up';
import { buildAuditQueryString } from '../../shared/audit-query';
import { auditActionLabel, auditSourceLabel, auditTargetLabel } from '../security/audit-format';
import { RunbookStore } from '../snippets/store';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { Snippet } from '../../../../src/accounts/snippet-data';
import { detectDangerousCommand } from '../../../../src/accounts/dangerous-command';
import {
  BATCH_LIMITS, batchAlerts, batchCsv, batchJson, buildBatchHistoryExportPath, buildBatchHistoryQuery,
  buildBatchPayload, extractInlineParams, formatDuration, parseRunbookParams, summarize,
  type BatchExecApiResponse, type BatchExecPayload, type BatchHistoryDetailResponse,
  type BatchHistoryListResponse, type BatchJobHistoryEntry, type BatchParamView,
} from './model';
import { batchPageTemplate, renderHistoryDetail, renderHistoryJobItem, renderHostResult } from './view';

type StatusKind = 'info' | 'ok' | 'error';

/** 网页批量执行与 Runbook 控制台：仅在进入 /batch 路由时动态加载。 */
export class BatchConsolePage {
  readonly root = document.createElement('section');
  private readonly runbooks = new RunbookStore();
  private hosts: CloudHost[] = [];
  private readonly selected = new Set<string>();
  private readonly paramDrafts = new Map<string, string>();
  private hostFilter = '';
  private running = false;
  private lastResponse: BatchExecApiResponse | null = null;
  private lastPayload: Partial<BatchExecPayload> = {};
  private pendingDangerousPayload: BatchExecPayload | null = null;
  private mfaEnabled: boolean | null = null;
  private loadToken = 0;
  // 批量执行历史（C2）：分页状态与展开中的任务。
  private historyTotal = 0;
  private historyNextOffset: number | null = null;
  private historyLoading = false;
  private historyLoaded = false;
  private historyDirty = true;
  private historyLoadToken = 0;
  private readonly expandedJobs = new Set<string>();

  constructor() {
    this.root.id = 'batch-page';
    this.root.className = 'batch-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'batch-heading');
    this.root.innerHTML = batchPageTemplate();
    this.bindEvents();
    this.runbooks.addEventListener('change', () => this.renderRunbookOptions());
    window.addEventListener('auth-required', () => this.clear());
    window.addEventListener('edgessh:language-change', () => { if (!this.root.hidden) this.show(); });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  private bindEvents(): void {
    this.get<HTMLInputElement>('#batch-host-search').addEventListener('input', (event) => {
      this.hostFilter = (event.target as HTMLInputElement).value.trim().toLowerCase();
      this.renderHostList();
    });
    this.get('#batch-select-all').addEventListener('click', () => {
      for (const host of this.filteredHosts()) {
        if (this.selected.size >= BATCH_LIMITS.maxHosts) break;
        this.selected.add(host.id);
      }
      this.renderHostList();
    });
    this.get('#batch-select-none').addEventListener('click', () => {
      this.selected.clear();
      this.renderHostList();
    });
    for (const radio of this.root.querySelectorAll<HTMLInputElement>('input[name="batch-source"]')) {
      radio.addEventListener('change', () => this.toggleSource());
    }
    this.get<HTMLTextAreaElement>('#batch-command').addEventListener('input', () => this.renderParams());
    this.get<HTMLSelectElement>('#batch-runbook-select').addEventListener('change', () => this.renderParams());
    this.get<HTMLFormElement>('#batch-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void this.execute();
    });
    this.get('#batch-export-csv').addEventListener('click', () => this.exportResults('csv'));
    this.get('#batch-export-json').addEventListener('click', () => this.exportResults('json'));
    this.get('#batch-danger-cancel').addEventListener('click', () => {
      this.pendingDangerousPayload = null;
      this.closeDangerDialog();
      this.setStatus(bilingual('已取消危险命令确认，批量任务未执行。', "Dangerous command confirmation was cancelled; the batch task was not executed."), 'error');
    });
    this.get<HTMLFormElement>('#batch-danger-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void this.confirmDangerous();
    });
    this.get('#batch-tab-exec').addEventListener('click', () => this.showTab('exec'));
    this.get('#batch-tab-history').addEventListener('click', () => this.showTab('history'));
    this.get('#batch-history-refresh').addEventListener('click', () => { void this.loadHistory(true); });
    this.get('#batch-history-export-csv').addEventListener('click', () => { void this.exportHistory(); });
    this.get('#batch-history-more').addEventListener('click', () => { void this.loadHistory(false); });
    this.get('#batch-history-list').addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-history-job]');
      if (button) void this.toggleHistoryJob(button);
    });
  }

  /** 执行 / 历史两个视图切换：历史仅在进入时按需加载（historyDirty 后强制刷新第一页）。 */
  private showTab(tab: 'exec' | 'history'): void {
    const isHistory = tab === 'history';
    this.get('#batch-tab-exec').classList.toggle('is-active', !isHistory);
    this.get('#batch-tab-history').classList.toggle('is-active', isHistory);
    const execTab = this.get<HTMLButtonElement>('#batch-tab-exec');
    const historyTab = this.get<HTMLButtonElement>('#batch-tab-history');
    execTab.setAttribute('aria-selected', String(!isHistory));
    historyTab.setAttribute('aria-selected', String(isHistory));
    this.get('#batch-exec-view').hidden = isHistory;
    this.get('#batch-history-view').hidden = !isHistory;
    if (isHistory && (this.historyDirty || !this.historyLoaded)) void this.loadHistory(true);
    this.get<HTMLElement>('h1').focus({ preventScroll: true });
  }

  show(): void {
    this.root.hidden = false;
    this.get<HTMLElement>('h1').focus({ preventScroll: true });
    void this.refreshHosts();
    void this.runbooks.load(true);
    void this.refreshSecurityHint();
  }

  hide(): void {
    this.root.hidden = true;
    if (this.get<HTMLDialogElement>('#batch-danger-dialog').open) this.closeDangerDialog();
  }

  clear(): void {
    this.hosts = [];
    this.selected.clear();
    this.paramDrafts.clear();
    this.lastResponse = null;
    this.lastPayload = {};
    this.pendingDangerousPayload = null;
    this.mfaEnabled = null;
    this.runbooks.clear();
    this.historyTotal = 0;
    this.historyNextOffset = null;
    this.historyLoaded = false;
    this.historyDirty = true;
    this.historyLoadToken++;
    this.expandedJobs.clear();
    this.get('#batch-history-list').replaceChildren();
    this.get<HTMLButtonElement>('#batch-history-more').hidden = true;
    this.get('#batch-history-status').hidden = true;
    this.get('#batch-results').hidden = true;
    this.get('#batch-result-list').replaceChildren();
    this.closeDangerDialog();
    this.renderHostList();
    this.renderRunbookOptions();
    this.setStatus(bilingual('登录状态已失效，请重新登录。', "Your session has expired. Please sign in again."), 'error');
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.renderHostList();
  }

  private setStatus(message: string, kind: StatusKind = 'info'): void {
    const node = this.get('#batch-status');
    node.textContent = message;
    node.dataset.kind = kind;
    delete node.dataset.stepUp;
  }

  private async refreshHosts(): Promise<void> {
    const token = ++this.loadToken;
    try {
      const { hosts } = await api<{ hosts: CloudHost[] }>('/api/hosts');
      if (token !== this.loadToken || this.root.hidden) return;
      this.hosts = hosts;
      for (const id of [...this.selected]) {
        if (!hosts.some((host) => host.id === id)) this.selected.delete(id);
      }
      this.renderHostList();
    } catch (error) {
      if (token !== this.loadToken) return;
      this.setStatus(bilingual(`主机列表加载失败：${error instanceof Error ? error.message : '请重试。'}`, `Failed to load hosts: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    }
  }

  private async refreshSecurityHint(): Promise<void> {
    const hint = this.get('#batch-security-hint');
    try {
      const status = await securityOtpStatus();
      const enabled = status.enabled || (status.passkeys?.length ?? 0) > 0;
      this.mfaEnabled = enabled;
      hint.textContent = enabled
        ? bilingual('已启用 TOTP 或 Passkey：危险命令需 step-up 二次验证。', "TOTP or Passkey is enabled: dangerous commands require step-up verification.")
        : bilingual('未启用 MFA（TOTP 或 Passkey）：危险命令需显式勾选确认。', "MFA (TOTP or Passkey) is not enabled: dangerous commands require explicit confirmation.");
    } catch {
      hint.textContent = bilingual('危险命令执行前需 step-up 二次验证或显式确认。', "Dangerous commands require step-up verification or explicit confirmation.");
    }
  }

  private filteredHosts(): CloudHost[] {
    if (!this.hostFilter) return this.hosts;
    return this.hosts.filter((host) =>
      [host.name, host.host, host.group, host.username ?? ''].some((field) => field.toLowerCase().includes(this.hostFilter)));
  }

  private renderHostList(): void {
    const list = this.get('#batch-host-list');
    list.replaceChildren();
    const visible = this.filteredHosts();
    if (visible.length === 0) {
      list.append(document.createTextNode(this.hosts.length === 0
        ? bilingual('暂无可用主机，请先在总览添加主机。', "No hosts available. Add a host from the overview first.")
        : bilingual('没有匹配的主机。', "No matching hosts.")));
    }
    for (const host of visible) {
      const label = document.createElement('label');
      label.className = 'batch-host-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = host.id;
      checkbox.checked = this.selected.has(host.id);
      checkbox.disabled = !checkbox.checked && this.selected.size >= BATCH_LIMITS.maxHosts;
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) this.selected.add(host.id);
        else this.selected.delete(host.id);
        this.renderHostList();
      });
      const identity = document.createElement('span');
      identity.className = 'batch-host-identity';
      identity.append(document.createTextNode(host.name));
      const detail = document.createElement('small');
      detail.textContent = `${host.host}:${host.port}${host.group ? ` · ${host.group}` : ''}`;
      identity.append(detail);
      label.append(checkbox, identity);
      list.append(label);
    }
    this.get('#batch-host-count').textContent = `${this.selected.size} / ${BATCH_LIMITS.maxHosts}`;
  }

  private source(): 'command' | 'runbook' {
    const checked = this.root.querySelector<HTMLInputElement>('input[name="batch-source"]:checked');
    return checked?.value === 'runbook' ? 'runbook' : 'command';
  }

  private toggleSource(): void {
    const isRunbook = this.source() === 'runbook';
    this.get('#batch-command-panel').hidden = isRunbook;
    this.get('#batch-runbook-panel').hidden = !isRunbook;
    this.renderParams();
  }

  private renderRunbookOptions(): void {
    const select = this.get<HTMLSelectElement>('#batch-runbook-select');
    const previous = select.value;
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = bilingual('选择 Runbook…', "Select Runbook…");
    select.append(placeholder);
    for (const item of this.runbooks.items) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name;
      select.append(option);
    }
    if (this.runbooks.items.some((item) => item.id === previous)) select.value = previous;
    else select.value = '';
    this.renderParams();
  }

  private selectedRunbook(): Snippet | undefined {
    const id = this.get<HTMLSelectElement>('#batch-runbook-select').value;
    return this.runbooks.items.find((item) => item.id === id);
  }

  private currentParams(): BatchParamView[] {
    if (this.source() === 'command') {
      const command = this.get<HTMLTextAreaElement>('#batch-command').value;
      return extractInlineParams(command).map((name) => ({ name, required: true }));
    }
    const snippet = this.selectedRunbook();
    if (!snippet) return [];
    return parseRunbookParams(snippet.runbook ?? snippet.command);
  }

  private renderParams(): void {
    const container = this.get('#batch-params');
    container.replaceChildren();
    const params = this.currentParams();
    container.hidden = params.length === 0;
    for (const param of params) {
      const label = document.createElement('label');
      label.className = 'batch-param';
      const title = document.createElement('span');
      title.textContent = `${param.name}${param.required ? ' *' : ''}`;
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.paramName = param.name;
      input.required = param.required;
      input.value = this.paramDrafts.get(param.name) ?? param.defaultValue ?? '';
      input.addEventListener('input', () => { this.paramDrafts.set(param.name, input.value); });
      label.append(title, input);
      if (param.description) {
        const description = document.createElement('small');
        description.textContent = param.description;
        label.append(description);
      }
      container.append(label);
    }
    this.renderDangerWarning();
  }

  private collectParams(): Record<string, string> {
    const params: Record<string, string> = {};
    for (const input of this.root.querySelectorAll<HTMLInputElement>('#batch-params input[data-param-name]')) {
      this.paramDrafts.set(input.dataset.paramName!, input.value);
      params[input.dataset.paramName!] = input.value;
    }
    return params;
  }

  /** 当前执行来源（内联命令或已选 Runbook 模板）命中的危险命令特征。 */
  private dangerReasons(): string[] {
    if (this.source() === 'command') {
      return detectDangerousCommand(this.get<HTMLTextAreaElement>('#batch-command').value);
    }
    const snippet = this.selectedRunbook();
    return snippet ? detectDangerousCommand(snippet.runbook ?? snippet.command) : [];
  }

  private renderDangerWarning(): void {
    const warning = this.get('#batch-danger-warning');
    const reasons = this.dangerReasons();
    warning.hidden = reasons.length === 0;
    warning.textContent = reasons.length
      ? bilingual(`检测到危险命令特征（${reasons.join('、')}）：提交后将要求 step-up 二次验证或显式确认。`, `Dangerous command pattern detected (${reasons.join(', ')}): submitting will require step-up verification or explicit confirmation.`)
      : '';
  }

  private numberField(selector: string): number {
    return Number(this.get<HTMLInputElement>(selector).value);
  }

  private markStepUpCancelled(): void {
    const status = this.get('#batch-status');
    status.textContent = bilingual('已取消二次验证（step-up 中断），批量任务未执行。', "Verification was cancelled (step-up interrupted); the batch task was not executed.");
    status.dataset.kind = 'error';
    status.dataset.stepUp = 'cancelled';
  }

  private async execute(): Promise<void> {
    if (this.running) return;
    let payload: BatchExecPayload;
    try {
      payload = buildBatchPayload({
        hosts: [...this.selected],
        source: this.source(),
        command: this.get<HTMLTextAreaElement>('#batch-command').value,
        runbookId: this.get<HTMLSelectElement>('#batch-runbook-select').value,
        params: this.collectParams(),
        requiredParams: this.currentParams().filter((param) => param.required).map((param) => param.name),
        concurrency: this.numberField('#batch-concurrency'),
        timeoutSeconds: this.numberField('#batch-timeout'),
        taskTimeoutSeconds: this.numberField('#batch-task-timeout'),
        maxOutputKiB: this.numberField('#batch-max-output'),
      });
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : bilingual('请检查批量执行参数。', "Check the batch execution parameters."), 'error');
      return;
    }
    this.lastPayload = payload;
    // step-up 令牌为单次使用，每次提交前清除缓存，避免重放已消费的令牌。
    clearStepUpToken();
    this.running = true;
    this.get<HTMLButtonElement>('#batch-run').disabled = true;
    try {
      // 前端先做危险命令预检：在真正调用 API 前完成 step-up 或显式确认（后端仍强制校验兜底）。
      const reasons = this.dangerReasons();
      if (reasons.length > 0) {
        if (this.mfaEnabled === null) await this.refreshSecurityHint();
        if (this.mfaEnabled) {
          this.setStatus(bilingual('危险命令需要二次验证，请完成 step-up 验证…', "Dangerous commands require verification. Complete step-up verification…"), 'info');
          const token = await requestStepUpToken().catch(() => null);
          if (!token) {
            this.markStepUpCancelled();
            return;
          }
        } else {
          this.pendingDangerousPayload = payload;
          this.get('#batch-danger-reason').textContent =
            bilingual(`检测到危险命令（${reasons.join('、')}），当前未启用 TOTP/Passkey 二次验证，需显式确认后才会执行。`, `Dangerous command detected (${reasons.join(', ')}). TOTP/Passkey step-up is not enabled, so explicit confirmation is required before running.`);
          this.get<HTMLInputElement>('#batch-danger-ack').checked = false;
          this.get('#batch-danger-error').hidden = true;
          this.get<HTMLDialogElement>('#batch-danger-dialog').showModal();
          this.setStatus(bilingual('危险命令需要显式确认，尚未执行。', "Dangerous commands require explicit confirmation and have not run yet."), 'error');
          return;
        }
      }
      this.setStatus(bilingual('正在执行批量任务，请稍候…', "Running batch task, please wait…"), 'info');
      try {
        const response = await api<BatchExecApiResponse>('/api/batch/exec', 'POST', payload);
        clearStepUpToken();
        this.renderResults(response);
      } catch (error) {
        clearStepUpToken();
        this.handleExecutionError(error, payload);
      }
    } finally {
      this.running = false;
      this.get<HTMLButtonElement>('#batch-run').disabled = false;
    }
  }

  private handleExecutionError(error: unknown, payload: BatchExecPayload): void {
    const message = error instanceof Error ? error.message : bilingual('批量执行失败，请重试。', "Batch execution failed. Please try again.");
    if (error instanceof APIError && error.status === 403 && error.code === 'dangerous_command_confirmation_required') {
      this.pendingDangerousPayload = payload;
      this.get('#batch-danger-reason').textContent = message;
      this.get<HTMLInputElement>('#batch-danger-ack').checked = false;
      this.get('#batch-danger-error').hidden = true;
      this.get<HTMLDialogElement>('#batch-danger-dialog').showModal();
      this.setStatus(bilingual('危险命令需要显式确认，尚未执行。', "Dangerous commands require explicit confirmation and have not run yet."), 'error');
      return;
    }
    if (message.includes(bilingual('已取消二次验证', "Verification cancelled"))) {
      this.markStepUpCancelled();
      return;
    }
    this.setStatus(bilingual(`批量执行失败：${message}`, `Batch execution failed: ${message}`), 'error');
  }

  private async confirmDangerous(): Promise<void> {
    const payload = this.pendingDangerousPayload;
    if (!payload || this.running) return;
    this.closeDangerDialog();
    this.pendingDangerousPayload = null;
    this.running = true;
    this.get<HTMLButtonElement>('#batch-run').disabled = true;
    this.setStatus(bilingual('已确认危险命令，正在重新提交…', "Dangerous command confirmed; resubmitting…"), 'info');
    try {
      const response = await api<BatchExecApiResponse>('/api/batch/exec', 'POST', { ...payload, confirmDangerous: true });
      clearStepUpToken();
      this.renderResults(response);
    } catch (error) {
      clearStepUpToken();
      this.setStatus(bilingual(`批量执行失败：${error instanceof Error ? error.message : '请重试。'}`, `Batch execution failed: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    } finally {
      this.running = false;
      this.get<HTMLButtonElement>('#batch-run').disabled = false;
    }
  }

  private closeDangerDialog(): void {
    const dialog = this.get<HTMLDialogElement>('#batch-danger-dialog');
    if (dialog.open) dialog.close();
  }

  private renderResults(response: BatchExecApiResponse): void {
    this.lastResponse = response;
    const summary = summarize(response);
    const panel = this.get('#batch-results');
    panel.hidden = false;
    this.get('#batch-summary').textContent =
      bilingual(`任务 ${summary.jobId} · 共 ${summary.total} 台 · 成功 ${summary.ok} · 失败 ${summary.failed}`, `Task ${summary.jobId} · ${summary.total} hosts · ${summary.ok} succeeded · ${summary.failed} failed`) +
      bilingual(` · 条件跳过 ${summary.skipped} · 总耗时 ${formatDuration(summary.durationMs)}`, ` · conditionally skipped ${summary.skipped} · total ${formatDuration(summary.durationMs)}`);
    const alerts = batchAlerts(response);
    const alertList = this.get<HTMLUListElement>('#batch-alerts');
    alertList.replaceChildren();
    alertList.hidden = alerts.length === 0;
    for (const text of alerts) {
      const item = document.createElement('li');
      item.textContent = text;
      alertList.append(item);
    }
    const list = this.get('#batch-result-list');
    list.replaceChildren();
    for (const result of response.results) list.append(renderHostResult(result));
    this.setStatus(
      bilingual(`批量执行完成：成功 ${summary.ok} / ${summary.total}${summary.failed ? `，失败 ${summary.failed}` : ''}${summary.timedOut ? '，批次已超时' : ''}。`, `Batch complete: ${summary.ok} of ${summary.total} succeeded${summary.failed ? `, ${summary.failed} failed` : ''}${summary.timedOut ? ', the batch timed out' : ''}.`),
      summary.failed > 0 || summary.timedOut ? 'error' : 'ok',
    );
    // 本次执行已落历史库：切到历史标签时强制刷新第一页。
    this.historyDirty = true;
    void this.loadAudit(response.jobId, response.results.map((result) => result.hostId));
  }

  private async loadAudit(jobId: string, hostIds: string[]): Promise<void> {
    const details = this.get<HTMLDetailsElement>('#batch-audit');
    const list = this.get<HTMLUListElement>('#batch-audit-list');
    details.hidden = false;
    details.open = false;
    this.get('#batch-audit-summary').textContent = bilingual('审计记录（加载中…）', "Audit entries (loading…)");
    list.replaceChildren();
    const query = buildAuditQueryString({
      actions: ['batch.exec', 'batch.exec.host_ok', 'batch.exec.host_failed', 'dangerous_command'],
      limit: 200,
    });
    try {
      const { entries } = await api<AuditListResponse>(`/api/audit${query}`);
      const related = entries.filter((entry) => entry.targetId === jobId || (entry.targetId !== null && hostIds.includes(entry.targetId)));
      this.get('#batch-audit-summary').textContent = bilingual(`审计记录（${related.length} 条）`, `Audit entries (${related.length})`);
      if (related.length === 0) {
        list.append(document.createTextNode(bilingual('暂无匹配的审计记录。', "No matching audit entries.")));
        return;
      }
      for (const entry of related) {
        const item = document.createElement('li');
        item.dataset.action = entry.action;
        item.textContent = `${auditActionLabel(entry.action)} · ${auditTargetLabel(entry.targetType, entry.targetId)} · ${auditSourceLabel(entry.source)} · ${new Date(entry.createdAt).toLocaleString()}`;
        list.append(item);
      }
    } catch (error) {
      this.get('#batch-audit-summary').textContent = bilingual('审计记录（暂不可用）', "Audit entries (unavailable)");
      list.append(document.createTextNode(error instanceof Error ? error.message : bilingual('无法读取审计记录。', "Could not load audit entries.")));
    }
  }

  private setHistoryStatus(message: string, kind: StatusKind = 'info'): void {
    const node = this.get('#batch-history-status');
    node.textContent = message;
    node.dataset.kind = kind;
    node.hidden = !message;
  }

  /** 拉取批量执行历史（C2）：reset=true 从第一页开始，否则追加下一页。 */
  private async loadHistory(reset: boolean): Promise<void> {
    if (this.historyLoading) return;
    const offset = reset ? 0 : this.historyNextOffset ?? -1;
    if (!reset && offset < 0) return;
    const token = ++this.historyLoadToken;
    this.historyLoading = true;
    this.get<HTMLButtonElement>('#batch-history-more').disabled = true;
    if (reset) this.setHistoryStatus(bilingual('历史加载中…', "Loading history…"), 'info');
    try {
      const page = await api<BatchHistoryListResponse>(buildBatchHistoryQuery(offset));
      if (token !== this.historyLoadToken || this.get('#batch-history-view').hidden) return;
      const list = this.get('#batch-history-list');
      if (reset) {
        this.expandedJobs.clear();
        list.replaceChildren();
      }
      for (const job of page.jobs) list.append(renderHistoryJobItem(job).item);
      this.historyTotal = page.total;
      this.historyNextOffset = page.nextOffset;
      this.historyLoaded = true;
      this.historyDirty = false;
      const summary = this.get('#batch-history-summary');
      summary.textContent = page.jobs.length === 0 && page.total === 0
        ? bilingual('保留期内暂无批量执行历史。', "No batch execution history within the retention window.")
        : bilingual(`共 ${page.total} 条任务 · 保留期 ${page.retentionDays} 天 · 每页 ${page.limit} 条。`, `${page.total} job${page.total === 1 ? '' : 's'} · ${page.retentionDays}-day retention · ${page.limit} per page.`);
      const more = this.get<HTMLButtonElement>('#batch-history-more');
      more.hidden = page.nextOffset === null;
      more.disabled = false;
      this.setHistoryStatus(page.jobs.length === 0 && page.total > 0 ? bilingual('当前页没有任务。', "No jobs on this page.") : '', 'info');
    } catch (error) {
      if (token !== this.historyLoadToken) return;
      this.setHistoryStatus(bilingual(`历史加载失败：${error instanceof Error ? error.message : '请重试。'}`, `Failed to load history: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    } finally {
      if (token === this.historyLoadToken) {
        this.historyLoading = false;
        const more = this.get<HTMLButtonElement>('#batch-history-more');
        more.disabled = false;
      }
    }
  }

  /** 展开/收起单个历史任务：每次展开重新拉取详情，收起即清空。 */
  private async toggleHistoryJob(button: HTMLButtonElement): Promise<void> {
    const jobId = button.dataset.historyJob!;
    const item = button.closest<HTMLElement>('.batch-history-item')!;
    const container = item.querySelector<HTMLElement>('.batch-history-detail')!;
    if (this.expandedJobs.has(jobId)) {
      this.expandedJobs.delete(jobId);
      container.hidden = true;
      container.replaceChildren();
      button.textContent = bilingual('查看', "View");
      button.setAttribute('aria-expanded', 'false');
      return;
    }
    // 收起其它已展开任务，保持列表可读。
    for (const openJobId of [...this.expandedJobs]) {
      const openItem = this.get('#batch-history-list').querySelector<HTMLElement>(`.batch-history-item[data-job-id="${CSS.escape(openJobId)}"]`);
      if (!openItem) continue;
      openItem.querySelector<HTMLElement>('.batch-history-detail')!.hidden = true;
      openItem.querySelector<HTMLElement>('.batch-history-detail')!.replaceChildren();
      const openButton = openItem.querySelector<HTMLButtonElement>('button[data-history-job]');
      if (openButton) {
        openButton.textContent = bilingual('查看', "View");
        openButton.setAttribute('aria-expanded', 'false');
      }
      this.expandedJobs.delete(openJobId);
    }
    button.textContent = bilingual('收起', "Collapse");
    button.setAttribute('aria-expanded', 'true');
    this.expandedJobs.add(jobId);
    container.hidden = false;
    container.replaceChildren(document.createTextNode(bilingual('结果加载中…', "Loading results…")));
    try {
      const detail = await api<BatchHistoryDetailResponse>(`/api/batch/history/${encodeURIComponent(jobId)}`);
      if (!this.expandedJobs.has(jobId)) return;
      container.replaceChildren(renderHistoryDetail(detail));
    } catch (error) {
      if (!this.expandedJobs.has(jobId)) return;
      container.replaceChildren(document.createTextNode(error instanceof Error ? error.message : bilingual('结果加载失败，请重试。', "Failed to load results. Please try again.")));
    }
  }

  /** B6：下载服务端导出的批量历史 CSV（按当前账号与令牌主机范围过滤）。 */
  private async exportHistory(): Promise<void> {
    this.setHistoryStatus(bilingual('正在导出批量历史 CSV…', "Exporting batch history CSV…"), 'info');
    try {
      const response = await fetch(buildBatchHistoryExportPath(), { credentials: 'same-origin' });
      if (!response.ok) {
        let message = bilingual('导出批量历史失败，请重试。', "Failed to export batch history. Please try again.");
        try {
          const data = await response.json() as { error?: string };
          if (typeof data.error === 'string' && data.error) message = data.error;
        } catch { /* 非 JSON 错误响应沿用默认文案。 */ }
        if (response.status === 401) window.dispatchEvent(new Event('auth-required'));
        throw new Error(message);
      }
      const disposition = response.headers.get('Content-Disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(disposition);
      const filename = match?.[1] ?? 'edgessh-batch-history.csv';
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      this.setHistoryStatus(bilingual('已导出批量历史 CSV。', "Batch history CSV exported."), 'info');
    } catch (error) {
      this.setHistoryStatus(bilingual(`导出失败：${error instanceof Error ? error.message : '请重试。'}`, `Export failed: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    }
  }

  private exportResults(format: 'csv' | 'json'): void {
    if (!this.lastResponse) return;
    const content = format === 'csv' ? batchCsv(this.lastResponse) : batchJson(this.lastResponse, this.lastPayload);
    const blob = new Blob([content], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `edgessh-batch-${this.lastResponse.jobId.slice(0, 8)}.${format}`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    this.setStatus(bilingual(`已导出 ${format.toUpperCase()} 结果。`, `Exported ${format.toUpperCase()} results.`), 'info');
  }
}
