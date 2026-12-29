import './page.css';
import { api, APIError, type AuditListResponse } from '../../shared/cloud-api';
import { clearStepUpToken, requestStepUpToken } from '../../shared/step-up';
import { buildAuditQueryString } from '../../shared/audit-query';
import { auditActionLabel, auditSourceLabel, auditTargetLabel } from '../security/audit-format';
import { RunbookStore } from '../snippets/store';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { Snippet } from '../../../../src/accounts/snippet-data';
import { detectDangerousCommand } from '../../../../src/accounts/dangerous-command';
import {
  BATCH_LIMITS, batchAlerts, batchCsv, batchJson, buildBatchPayload,
  extractInlineParams, formatDuration, parseRunbookParams, summarize,
  type BatchExecApiResponse, type BatchExecPayload, type BatchParamView,
} from './model';
import { batchPageTemplate, renderHostResult } from './view';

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
  private otpEnabled: boolean | null = null;
  private loadToken = 0;

  constructor() {
    this.root.id = 'batch-page';
    this.root.className = 'batch-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'batch-heading');
    this.root.innerHTML = batchPageTemplate();
    this.bindEvents();
    this.runbooks.addEventListener('change', () => this.renderRunbookOptions());
    window.addEventListener('auth-required', () => this.clear());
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
      this.setStatus('已取消危险命令确认，批量任务未执行。', 'error');
    });
    this.get<HTMLFormElement>('#batch-danger-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void this.confirmDangerous();
    });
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
    this.otpEnabled = null;
    this.runbooks.clear();
    this.get('#batch-results').hidden = true;
    this.get('#batch-result-list').replaceChildren();
    this.closeDangerDialog();
    this.renderHostList();
    this.renderRunbookOptions();
    this.setStatus('登录状态已失效，请重新登录。', 'error');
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
      this.setStatus(`主机列表加载失败：${error instanceof Error ? error.message : '请重试。'}`, 'error');
    }
  }

  private async refreshSecurityHint(): Promise<void> {
    const hint = this.get('#batch-security-hint');
    try {
      const { enabled } = await api<{ enabled: boolean }>('/api/security/otp');
      this.otpEnabled = enabled;
      hint.textContent = enabled
        ? '已启用 TOTP / Passkey：危险命令需 step-up 二次验证。'
        : '未启用二次验证：危险命令需显式勾选确认。';
    } catch {
      hint.textContent = '危险命令执行前需 step-up 二次验证或显式确认。';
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
      list.append(document.createTextNode(this.hosts.length === 0 ? '暂无可用主机，请先在总览添加主机。' : '没有匹配的主机。'));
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
    placeholder.textContent = '选择 Runbook…';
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
      ? `检测到危险命令特征（${reasons.join('、')}）：提交后将要求 step-up 二次验证或显式确认。`
      : '';
  }

  private numberField(selector: string): number {
    return Number(this.get<HTMLInputElement>(selector).value);
  }

  private markStepUpCancelled(): void {
    const status = this.get('#batch-status');
    status.textContent = '已取消二次验证（step-up 中断），批量任务未执行。';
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
      this.setStatus(error instanceof Error ? error.message : '请检查批量执行参数。', 'error');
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
        if (this.otpEnabled === null) await this.refreshSecurityHint();
        if (this.otpEnabled) {
          this.setStatus('危险命令需要二次验证，请完成 step-up 验证…', 'info');
          const token = await requestStepUpToken().catch(() => null);
          if (!token) {
            this.markStepUpCancelled();
            return;
          }
        } else {
          this.pendingDangerousPayload = payload;
          this.get('#batch-danger-reason').textContent =
            `检测到危险命令（${reasons.join('、')}），当前未启用 TOTP/Passkey 二次验证，需显式确认后才会执行。`;
          this.get<HTMLInputElement>('#batch-danger-ack').checked = false;
          this.get('#batch-danger-error').hidden = true;
          this.get<HTMLDialogElement>('#batch-danger-dialog').showModal();
          this.setStatus('危险命令需要显式确认，尚未执行。', 'error');
          return;
        }
      }
      this.setStatus('正在执行批量任务，请稍候…', 'info');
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
    const message = error instanceof Error ? error.message : '批量执行失败，请重试。';
    if (error instanceof APIError && error.status === 403 && error.code === 'dangerous_command_confirmation_required') {
      this.pendingDangerousPayload = payload;
      this.get('#batch-danger-reason').textContent = message;
      this.get<HTMLInputElement>('#batch-danger-ack').checked = false;
      this.get('#batch-danger-error').hidden = true;
      this.get<HTMLDialogElement>('#batch-danger-dialog').showModal();
      this.setStatus('危险命令需要显式确认，尚未执行。', 'error');
      return;
    }
    if (message.includes('已取消二次验证')) {
      this.markStepUpCancelled();
      return;
    }
    this.setStatus(`批量执行失败：${message}`, 'error');
  }

  private async confirmDangerous(): Promise<void> {
    const payload = this.pendingDangerousPayload;
    if (!payload || this.running) return;
    this.closeDangerDialog();
    this.pendingDangerousPayload = null;
    this.running = true;
    this.get<HTMLButtonElement>('#batch-run').disabled = true;
    this.setStatus('已确认危险命令，正在重新提交…', 'info');
    try {
      const response = await api<BatchExecApiResponse>('/api/batch/exec', 'POST', { ...payload, confirmDangerous: true });
      clearStepUpToken();
      this.renderResults(response);
    } catch (error) {
      clearStepUpToken();
      this.setStatus(`批量执行失败：${error instanceof Error ? error.message : '请重试。'}`, 'error');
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
      `任务 ${summary.jobId} · 共 ${summary.total} 台 · 成功 ${summary.ok} · 失败 ${summary.failed}` +
      ` · 条件跳过 ${summary.skipped} · 总耗时 ${formatDuration(summary.durationMs)}`;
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
      `批量执行完成：成功 ${summary.ok} / ${summary.total}${summary.failed ? `，失败 ${summary.failed}` : ''}${summary.timedOut ? '，批次已超时' : ''}。`,
      summary.failed > 0 || summary.timedOut ? 'error' : 'ok',
    );
    void this.loadAudit(response.jobId, response.results.map((result) => result.hostId));
  }

  private async loadAudit(jobId: string, hostIds: string[]): Promise<void> {
    const details = this.get<HTMLDetailsElement>('#batch-audit');
    const list = this.get<HTMLUListElement>('#batch-audit-list');
    details.hidden = false;
    details.open = false;
    this.get('#batch-audit-summary').textContent = '审计记录（加载中…）';
    list.replaceChildren();
    const query = buildAuditQueryString({
      actions: ['batch.exec', 'batch.exec.host_ok', 'batch.exec.host_failed', 'dangerous_command'],
      limit: 200,
    });
    try {
      const { entries } = await api<AuditListResponse>(`/api/audit${query}`);
      const related = entries.filter((entry) => entry.targetId === jobId || (entry.targetId !== null && hostIds.includes(entry.targetId)));
      this.get('#batch-audit-summary').textContent = `审计记录（${related.length} 条）`;
      if (related.length === 0) {
        list.append(document.createTextNode('暂无匹配的审计记录。'));
        return;
      }
      for (const entry of related) {
        const item = document.createElement('li');
        item.dataset.action = entry.action;
        item.textContent = `${auditActionLabel(entry.action)} · ${auditTargetLabel(entry.targetType, entry.targetId)} · ${auditSourceLabel(entry.source)} · ${new Date(entry.createdAt).toLocaleString()}`;
        list.append(item);
      }
    } catch (error) {
      this.get('#batch-audit-summary').textContent = '审计记录（暂不可用）';
      list.append(document.createTextNode(error instanceof Error ? error.message : '无法读取审计记录。'));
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
    this.setStatus(`已导出 ${format.toUpperCase()} 结果。`, 'info');
  }
}
