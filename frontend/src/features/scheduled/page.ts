import './page.css';
import { bilingual } from '../../shared/i18n.ts';
import { api, APIError } from '../../shared/cloud-api';
import { RunbookStore } from '../snippets/store';
import { parseRunbookParams } from '../batch/model';
import { detectDangerousCommand } from '../../../../src/accounts/dangerous-command';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { Snippet } from '../../../../src/accounts/snippet-data';
import {
  buildScheduledJobsQuery, buildScheduledPayload, extractInlineParams,
  runSummaryText, scheduleToForm, SCHEDULED_LIMITS,
  type ScheduledJobDetail, type ScheduledJobsResponse, type ScheduledJobView,
  type ScheduleFormOptions, type ScheduleMode, type ScheduledRunSummary,
} from './model';
import { renderScheduledJob, renderScheduledRuns, scheduledPageTemplate } from './view';

type StatusKind = 'info' | 'ok' | 'error';

interface ScheduledPageOptions {
  navigate?: (name: 'batch') => Promise<boolean> | boolean;
}

/** 定时任务页（C3）：创建/编辑/启停定时批量任务，最近结果跳转批量执行历史。 */
export class ScheduledJobsPage {
  readonly root = document.createElement('section');
  private readonly runbooks = new RunbookStore();
  private readonly navigate: ScheduledPageOptions['navigate'];
  private hosts: CloudHost[] = [];
  private readonly selected = new Set<string>();
  private readonly paramDrafts = new Map<string, string>();
  private hostFilter = '';
  private editingId: string | null = null;
  private editingDangerous = false;
  private jobs: ScheduledJobView[] = [];
  private total = 0;
  private nextOffset: number | null = null;
  private loading = false;
  private readonly loadToken = { value: 0 };
  private readonly expandedRuns = new Set<string>();
  private submitting = false;

  constructor(options: ScheduledPageOptions = {}) {
    this.navigate = options.navigate;
    this.root.id = 'scheduled-page';
    this.root.className = 'scheduled-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'scheduled-heading');
    this.root.innerHTML = scheduledPageTemplate();
    this.bindEvents();
    this.runbooks.addEventListener('change', () => this.renderRunbookOptions());
    window.addEventListener('auth-required', () => this.clear());
    window.addEventListener('edgessh:language-change', () => { if (!this.root.hidden) this.show(); });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  private bindEvents(): void {
    this.get<HTMLInputElement>('#sched-host-search').addEventListener('input', (event) => {
      this.hostFilter = (event.target as HTMLInputElement).value.trim().toLowerCase();
      this.renderHostList();
    });
    this.get('#sched-select-all').addEventListener('click', () => {
      for (const host of this.filteredHosts()) {
        if (this.selected.size >= SCHEDULED_LIMITS.maxHosts) break;
        this.selected.add(host.id);
      }
      this.renderHostList();
    });
    this.get('#sched-select-none').addEventListener('click', () => {
      this.selected.clear();
      this.renderHostList();
    });
    for (const radio of this.root.querySelectorAll<HTMLInputElement>('input[name="sched-source"]')) {
      radio.addEventListener('change', () => this.toggleSource());
    }
    this.get<HTMLTextAreaElement>('#sched-command').addEventListener('input', () => this.renderParams());
    this.get<HTMLSelectElement>('#sched-runbook-select').addEventListener('change', () => this.renderParams());
    this.get<HTMLSelectElement>('#sched-schedule-mode').addEventListener('change', () => this.renderScheduleFields());
    this.get<HTMLFormElement>('#sched-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });
    this.get('#sched-cancel-edit').addEventListener('click', () => this.resetForm());
    this.get('#sched-refresh').addEventListener('click', () => { void this.loadJobs(true); });
    this.get('#sched-more').addEventListener('click', () => { void this.loadJobs(false); });
    this.get('#sched-job-list').addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-sched-action]');
      if (button) this.handleJobAction(button);
    });
  }

  show(): void {
    this.root.hidden = false;
    this.get<HTMLElement>('h1').focus({ preventScroll: true });
    void this.loadJobs(true);
    void this.runbooks.load(true);
  }

  hide(): void {
    this.root.hidden = true;
  }

  clear(): void {
    this.hosts = [];
    this.selected.clear();
    this.paramDrafts.clear();
    this.jobs = [];
    this.total = 0;
    this.nextOffset = null;
    this.expandedRuns.clear();
    this.loadToken.value++;
    this.resetForm();
    this.get('#sched-job-list').replaceChildren();
    this.get<HTMLButtonElement>('#sched-more').hidden = true;
    this.get('#sched-jobs-summary').textContent = bilingual('尚未创建定时任务。', "No scheduled tasks yet.");
    this.setStatus(bilingual('登录状态已失效，请重新登录。', "Your session has expired. Please sign in again."), 'error');
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    this.renderHostList();
  }

  private setStatus(message: string, kind: StatusKind = 'info'): void {
    const node = this.get('#sched-status');
    node.textContent = message;
    node.dataset.kind = kind;
  }

  private async refreshHosts(): Promise<void> {
    try {
      const { hosts } = await api<{ hosts: CloudHost[] }>('/api/hosts');
      if (this.root.hidden) return;
      this.hosts = hosts;
      for (const id of [...this.selected]) {
        if (!hosts.some((host) => host.id === id)) this.selected.delete(id);
      }
      this.renderHostList();
    } catch {
      // 主机列表加载失败不阻塞表单，用户仍可查看任务列表。
    }
  }

  private filteredHosts(): CloudHost[] {
    if (!this.hostFilter) return this.hosts;
    return this.hosts.filter((host) =>
      [host.name, host.host, host.group, host.username ?? ''].some((field) => field.toLowerCase().includes(this.hostFilter)));
  }

  private renderHostList(): void {
    const list = this.get('#sched-host-list');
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
      checkbox.disabled = !checkbox.checked && this.selected.size >= SCHEDULED_LIMITS.maxHosts;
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
    this.get('#sched-host-count').textContent = `${this.selected.size} / ${SCHEDULED_LIMITS.maxHosts}`;
  }

  private source(): 'command' | 'runbook' {
    const checked = this.root.querySelector<HTMLInputElement>('input[name="sched-source"]:checked');
    return checked?.value === 'runbook' ? 'runbook' : 'command';
  }

  private toggleSource(): void {
    const isRunbook = this.source() === 'runbook';
    this.get('#sched-command-panel').hidden = isRunbook;
    this.get('#sched-runbook-panel').hidden = !isRunbook;
    this.renderParams();
  }

  private renderRunbookOptions(): void {
    const select = this.get<HTMLSelectElement>('#sched-runbook-select');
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
    const id = this.get<HTMLSelectElement>('#sched-runbook-select').value;
    return this.runbooks.items.find((item) => item.id === id);
  }

  private currentParams(): Array<{ name: string; required: boolean; defaultValue?: string }> {
    if (this.source() === 'command') {
      const command = this.get<HTMLTextAreaElement>('#sched-command').value;
      return extractInlineParams(command).map((name) => ({ name, required: true }));
    }
    const snippet = this.selectedRunbook();
    if (!snippet) return [];
    return parseRunbookParams(snippet.runbook ?? snippet.command);
  }

  private renderParams(): void {
    const container = this.get('#sched-params');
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
      container.append(label);
    }
    this.renderDangerWarning();
  }

  /** 当前来源命中的危险命令特征（与批量执行页同一检测实现）。 */
  private dangerReasons(): string[] {
    if (this.source() === 'command') {
      return detectDangerousCommand(this.get<HTMLTextAreaElement>('#sched-command').value);
    }
    const snippet = this.selectedRunbook();
    return snippet ? detectDangerousCommand(snippet.runbook ?? snippet.command) : [];
  }

  private renderDangerWarning(): void {
    const reasons = this.dangerReasons();
    const warning = this.get('#sched-danger-warning');
    warning.hidden = reasons.length === 0;
    warning.textContent = reasons.length
      ? bilingual(`检测到危险命令特征（${reasons.join('、')}）：定时场景没有在线确认环节，需要勾选下方显式确认（或启用 TOTP 或 Passkey 后通过 step-up 验证）。`, `Dangerous command pattern detected (${reasons.join(', ')}): scheduled runs have no interactive confirmation, so tick the explicit confirmation below (or enable TOTP or Passkey for step-up verification).`)
      : '';
    this.editingDangerous = reasons.length > 0 && this.editingId !== null;
    const ackRow = this.get('#sched-danger-ack-row');
    ackRow.hidden = !(reasons.length > 0 && !this.editingDangerous);
  }

  private renderScheduleFields(): void {
    const mode = this.get<HTMLSelectElement>('#sched-schedule-mode').value as ScheduleMode;
    const show = (id: string, visible: boolean): void => { this.get(id).hidden = !visible; };
    show('#sched-field-interval', mode === 'interval');
    show('#sched-field-daily', mode === 'daily');
    show('#sched-field-weekly', mode === 'weekly');
    show('#sched-field-weekly-time', mode === 'weekly');
    show('#sched-field-custom', mode === 'custom');
    show('#sched-field-once', mode === 'once');
  }

  private numberField(selector: string): number {
    return Number(this.get<HTMLInputElement>(selector).value);
  }

  private collectSchedule(): ScheduleFormOptions {
    const mode = this.get<HTMLSelectElement>('#sched-schedule-mode').value as ScheduleMode;
    return {
      mode,
      intervalMinutes: this.numberField('#sched-interval'),
      dailyTime: this.get<HTMLInputElement>('#sched-daily-time').value || '09:00',
      weeklyDay: Number(this.get<HTMLSelectElement>('#sched-weekly-day').value),
      weeklyTime: this.get<HTMLInputElement>('#sched-weekly-time').value || '09:00',
      customCron: this.get<HTMLInputElement>('#sched-custom-cron').value,
      runAt: this.get<HTMLInputElement>('#sched-run-at').value,
    };
  }

  private collectParams(): Record<string, string> {
    const params: Record<string, string> = {};
    for (const input of this.root.querySelectorAll<HTMLInputElement>('#sched-params input[data-param-name]')) {
      this.paramDrafts.set(input.dataset.paramName!, input.value);
      params[input.dataset.paramName!] = input.value;
    }
    return params;
  }

  private resetForm(): void {
    this.editingId = null;
    this.editingDangerous = false;
    const form = this.get<HTMLFormElement>('#sched-form');
    form.reset();
    this.selected.clear();
    this.paramDrafts.clear();
    (form.querySelector<HTMLInputElement>('input[name="sched-source"][value="command"]')!).checked = true;
    this.toggleSource();
    this.renderScheduleFields();
    this.renderHostList();
    this.get<HTMLButtonElement>('#sched-submit').textContent = bilingual('创建定时任务', "Create scheduled task");
    this.get('#sched-cancel-edit').hidden = true;
    this.get<HTMLInputElement>('#sched-danger-ack').checked = false;
    this.renderParams();
  }

  private async submit(): Promise<void> {
    if (this.submitting) return;
    let payload: Record<string, unknown>;
    try {
      payload = buildScheduledPayload({
        name: this.get<HTMLInputElement>('#sched-name').value,
        hosts: [...this.selected],
        source: this.source(),
        command: this.get<HTMLTextAreaElement>('#sched-command').value,
        runbookId: this.get<HTMLSelectElement>('#sched-runbook-select').value,
        params: this.collectParams(),
        schedule: this.collectSchedule(),
        enabled: this.get<HTMLInputElement>('#sched-enabled').checked,
        concurrency: this.numberField('#sched-concurrency'),
        timeoutSeconds: this.numberField('#sched-timeout'),
        taskTimeoutSeconds: this.numberField('#sched-task-timeout'),
        maxOutputKiB: this.numberField('#sched-max-output'),
        confirmDangerous: this.get<HTMLInputElement>('#sched-danger-ack').checked,
      });
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : bilingual('请检查定时任务参数。', "Check the scheduled task parameters."), 'error');
      return;
    }
    this.submitting = true;
    const editing = this.editingId;
    this.get<HTMLButtonElement>('#sched-submit').disabled = true;
    try {
      if (editing) {
        await api(`/api/scheduled/jobs/${encodeURIComponent(editing)}`, 'PUT', payload);
        this.setStatus(bilingual('定时任务已更新。', "Scheduled task updated."), 'ok');
        this.resetForm();
      } else {
        await api('/api/scheduled/jobs', 'POST', payload);
        this.setStatus(bilingual('定时任务已创建，到期后将自动执行并写入批量执行历史。', "Scheduled task created; it will run automatically when due and appear in batch history."), 'ok');
        this.resetForm();
      }
      await this.loadJobs(true);
    } catch (error) {
      if (error instanceof APIError && error.status === 403 && error.code === 'dangerous_command_confirmation_required') {
        this.get<HTMLInputElement>('#sched-danger-ack').checked = false;
        this.get('#sched-danger-ack-row').hidden = false;
      }
      this.setStatus(bilingual(`${editing ? '更新' : '创建'}失败：${error instanceof Error ? error.message : '请重试。'}`, `Failed to ${editing ? 'update' : 'create'}: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    } finally {
      this.submitting = false;
      this.get<HTMLButtonElement>('#sched-submit').disabled = false;
    }
  }

  private async loadJobs(reset: boolean): Promise<void> {
    if (this.loading) return;
    const offset = reset ? 0 : this.nextOffset ?? -1;
    if (!reset && offset < 0) return;
    const token = ++this.loadToken.value;
    this.loading = true;
    this.get<HTMLButtonElement>('#sched-more').disabled = true;
    try {
      const page = await api<ScheduledJobsResponse>(buildScheduledJobsQuery(offset));
      if (token !== this.loadToken.value) return;
      const list = this.get('#sched-job-list');
      if (reset) {
        list.replaceChildren();
        this.jobs = [];
        this.expandedRuns.clear();
      }
      this.jobs = [...this.jobs, ...page.jobs];
      for (const job of page.jobs) list.append(renderScheduledJob(job));
      this.total = page.total;
      this.nextOffset = page.nextOffset;
      const summary = this.get('#sched-jobs-summary');
      summary.textContent = this.total === 0
        ? bilingual('尚未创建定时任务。创建后由 Cloudflare Cron 每 5 分钟检查到期任务，实际执行在调度 Durable Object 的 alarm 内完成。', "No scheduled tasks yet. After creation, Cloudflare Cron checks due tasks every 5 minutes and execution happens in the scheduler Durable Object alarm.")
        : bilingual(`共 ${this.total} 个任务 · 结果写入「批量执行」历史，可按任务内最近结果跳转查看。`, `${this.total} task${this.total === 1 ? '' : 's'} · results are written to Batch execution history and can be opened from each task's latest result.`);
      const more = this.get<HTMLButtonElement>('#sched-more');
      more.hidden = page.nextOffset === null;
      more.disabled = false;
    } catch (error) {
      if (token !== this.loadToken.value) return;
      this.setStatus(bilingual(`任务列表加载失败：${error instanceof Error ? error.message : '请重试。'}`, `Failed to load tasks: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    } finally {
      if (token === this.loadToken.value) {
        this.loading = false;
        this.get<HTMLButtonElement>('#sched-more').disabled = false;
      }
    }
  }

  private async toggleJobRuns(id: string): Promise<void> {
    const item = this.get('#sched-job-list').querySelector<HTMLElement>(`.sched-job-item[data-job-id="${CSS.escape(id)}"]`);
    const container = item?.querySelector<HTMLElement>('.sched-job-runs');
    if (!item || !container) return;
    if (this.expandedRuns.has(id)) {
      this.expandedRuns.delete(id);
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    this.expandedRuns.add(id);
    container.hidden = false;
    container.replaceChildren(document.createTextNode(bilingual('运行记录加载中…', "Loading run history…")));
    try {
      const detail = await api<ScheduledJobDetail>(`/api/scheduled/jobs/${encodeURIComponent(id)}`);
      if (!this.expandedRuns.has(id)) return;
      container.replaceChildren(renderScheduledRuns(detail.recentRuns, detail.stats7d));
    } catch (error) {
      if (!this.expandedRuns.has(id)) return;
      container.replaceChildren(document.createTextNode(error instanceof Error ? error.message : bilingual('运行记录加载失败，请重试。', "Failed to load run history. Please try again.")));
    }
  }

  private jobById(id: string): ScheduledJobView | undefined {
    return this.jobs.find((job) => job.id === id);
  }

  private handleJobAction(button: HTMLButtonElement): void {
    const action = button.dataset.schedAction!;
    const id = button.dataset.schedId!;
    if (action === 'result') {
      void this.navigate?.('batch');
      this.setStatus(bilingual('已跳转到批量执行页，可在「历史」标签回溯最近结果。', "Switched to Batch execution; open the History tab to review recent results."), 'info');
      return;
    }
    if (action === 'history') {
      void this.toggleJobRuns(id);
      return;
    }
    if (action === 'toggle') {
      const job = this.jobById(id);
      if (!job) return;
      void this.toggleJob(id, !job.enabled);
      return;
    }
    if (action === 'run') void this.runNow(id);
    if (action === 'edit') void this.beginEdit(id);
    if (action === 'delete') void this.deleteJob(id);
  }

  private async toggleJob(id: string, enabled: boolean): Promise<void> {
    try {
      await api(`/api/scheduled/jobs/${encodeURIComponent(id)}/toggle`, 'POST', { enabled });
      this.setStatus(enabled
        ? bilingual('任务已启用，将按计划自动执行。', "Task enabled; it will run automatically on schedule.")
        : bilingual('任务已停用。', "Task disabled."), 'ok');
      await this.loadJobs(true);
    } catch (error) {
      this.setStatus(bilingual(`操作失败：${error instanceof Error ? error.message : '请重试。'}`, `Action failed: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    }
  }

  private async deleteJob(id: string): Promise<void> {
    if (!confirm(bilingual('删除该定时任务？已产生的批量执行历史会保留。', "Delete this scheduled task? Existing batch history is kept."))) return;
    try {
      await api(`/api/scheduled/jobs/${encodeURIComponent(id)}`, 'DELETE');
      this.setStatus(bilingual('定时任务已删除。', "Scheduled task deleted."), 'ok');
      if (this.editingId === id) this.resetForm();
      await this.loadJobs(true);
    } catch (error) {
      this.setStatus(bilingual(`删除失败：${error instanceof Error ? error.message : '请重试。'}`, `Delete failed: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    }
  }

  private async runNow(id: string): Promise<void> {
    const job = this.jobById(id);
    this.setStatus(bilingual('手动执行中，请稍候…', "Running manually, please wait…"), 'info');
    try {
      const summary = await api<ScheduledRunSummary>(`/api/scheduled/jobs/${encodeURIComponent(id)}/run`, 'POST', {});
      this.setStatus(`${job?.name ?? bilingual('任务', "Task")}：${runSummaryText(summary)}`, summary.status === 'ok' ? 'ok' : 'error');
      await this.loadJobs(true);
    } catch (error) {
      this.setStatus(bilingual(`手动执行失败：${error instanceof Error ? error.message : '请重试。'}`, `Manual run failed: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    }
  }

  private async beginEdit(id: string): Promise<void> {
    try {
      const detail = await api<ScheduledJobDetail>(`/api/scheduled/jobs/${encodeURIComponent(id)}`);
      this.editingId = detail.id;
      this.get<HTMLInputElement>('#sched-name').value = detail.name;
      const commandRadio = this.root.querySelector<HTMLInputElement>('input[name="sched-source"][value="command"]')!;
      const runbookRadio = this.root.querySelector<HTMLInputElement>('input[name="sched-source"][value="runbook"]')!;
      if (detail.command !== undefined) {
        commandRadio.checked = true;
        this.get<HTMLTextAreaElement>('#sched-command').value = detail.command;
      } else {
        runbookRadio.checked = true;
        await this.runbooks.load(true);
        this.get<HTMLSelectElement>('#sched-runbook-select').value = detail.runbookId ?? '';
      }
      this.toggleSource();
      this.paramDrafts.clear();
      for (const [key, value] of Object.entries(detail.params ?? {})) this.paramDrafts.set(key, value);
      this.selected.clear();
      for (const hostId of detail.hostIds) {
        if (this.hosts.some((host) => host.id === hostId) || !this.hosts.length) this.selected.add(hostId);
      }
      const schedule = scheduleToForm(detail.schedule);
      this.get<HTMLSelectElement>('#sched-schedule-mode').value = schedule.mode;
      this.get<HTMLInputElement>('#sched-interval').value = String(schedule.intervalMinutes);
      this.get<HTMLInputElement>('#sched-daily-time').value = schedule.dailyTime;
      this.get<HTMLSelectElement>('#sched-weekly-day').value = String(schedule.weeklyDay);
      this.get<HTMLInputElement>('#sched-weekly-time').value = schedule.weeklyTime;
      this.get<HTMLInputElement>('#sched-custom-cron').value = schedule.customCron;
      this.get<HTMLInputElement>('#sched-run-at').value = schedule.runAt;
      this.renderScheduleFields();
      this.get<HTMLInputElement>('#sched-concurrency').value = String(detail.concurrency);
      this.get<HTMLInputElement>('#sched-timeout').value = String(Math.round(detail.timeoutMs / 1000));
      this.get<HTMLInputElement>('#sched-task-timeout').value = String(Math.round(detail.taskTimeoutMs / 1000));
      this.get<HTMLInputElement>('#sched-max-output').value = String(Math.round(detail.maxOutputBytes / 1024));
      this.get<HTMLInputElement>('#sched-enabled').checked = detail.enabled;
      this.get<HTMLInputElement>('#sched-danger-ack').checked = false;
      this.renderHostList();
      this.renderParams();
      this.get<HTMLButtonElement>('#sched-submit').textContent = bilingual('保存修改', "Save changes");
      this.get('#sched-cancel-edit').hidden = false;
      this.root.scrollIntoView({ block: 'start', behavior: 'smooth' });
      this.setStatus(bilingual(`正在编辑「${detail.name}」。保存后按新计划重新计算下次执行时间。`, `Editing "${detail.name}". After saving, the next run time is recalculated from the new schedule.`), 'info');
    } catch (error) {
      this.setStatus(bilingual(`读取任务失败：${error instanceof Error ? error.message : '请重试。'}`, `Failed to load task: ${error instanceof Error ? error.message : 'Please try again.'}`), 'error');
    }
  }
}
