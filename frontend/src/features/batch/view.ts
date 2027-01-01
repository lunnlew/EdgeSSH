import { bilingual } from '../../shared/i18n.ts';
import {
  batchHistorySourceLabel, batchJobStatus, batchJobStatusLabel, batchJobSummaryLine,
  formatDuration, formatHistoryTime, hostStatus, hostStatusLabel, isHostTruncated,
  mapHistoryHost,
  type BatchHistoryDetailResponse, type BatchJobHistoryEntry,
  type BatchHostResult, type BatchStepResult,
} from './model';

export function batchPageTemplate(): string {
  return `
    <header class="batch-heading">
      <div><p class="home-eyebrow">BATCH EXECUTION · RUNBOOK</p>
        <h1 id="batch-heading" tabindex="-1"><span data-i18n-zh="批量执行与 Runbook" data-i18n-en="Batch execution &amp; Runbook">批量执行与 Runbook</span></h1>
        <p><span data-i18n-zh="选择 1–20 台主机，并行执行内联命令或已保存的参数化 Runbook；输出、退出码与耗时按主机展示，可导出 CSV/JSON。" data-i18n-en="Select 1–20 hosts and run an inline command or a saved parameterized Runbook in parallel; output, exit codes and duration are shown per host and can be exported as CSV/JSON.">选择 1–20 台主机，并行执行内联命令或已保存的参数化 Runbook；输出、退出码与耗时按主机展示，可导出 CSV/JSON。</span></p></div>
      <p class="batch-security-note" id="batch-security-hint" role="status"></p>
    </header>
    <p class="batch-status" id="batch-status" role="status" aria-live="polite"><span data-i18n-zh="准备就绪。" data-i18n-en="Ready.">准备就绪。</span></p>
    <div class="batch-tabs" role="tablist" aria-label="批量执行视图" data-i18n-aria-label-zh="批量执行视图" data-i18n-aria-label-en="Batch views">
      <button type="button" class="batch-tab is-active" id="batch-tab-exec" role="tab" aria-selected="true" aria-controls="batch-exec-view"><span data-i18n-zh="执行" data-i18n-en="Run">执行</span></button>
      <button type="button" class="batch-tab" id="batch-tab-history" role="tab" aria-selected="false" aria-controls="batch-history-view"><span data-i18n-zh="历史" data-i18n-en="History">历史</span></button>
    </div>
    <div id="batch-exec-view" role="tabpanel" aria-label="批量执行" data-i18n-aria-label-zh="批量执行" data-i18n-aria-label-en="Batch execution">
    <form class="batch-form" id="batch-form" autocomplete="off" novalidate>
      <fieldset class="batch-section">
        <legend><span data-i18n-zh="1. 选择目标主机" data-i18n-en="1. Select target hosts">1. 选择目标主机</span> <span id="batch-host-count" class="batch-count">0 / 20</span></legend>
        <div class="batch-host-toolbar">
          <input type="search" id="batch-host-search" placeholder="搜索名称、地址或分组" data-i18n-placeholder-zh="搜索名称、地址或分组" data-i18n-placeholder-en="Search name, address or group" aria-label="搜索目标主机" data-i18n-aria-label-zh="搜索目标主机" data-i18n-aria-label-en="Search target hosts">
          <button type="button" class="home-button" id="batch-select-all"><span data-i18n-zh="全选" data-i18n-en="Select all">全选</span></button>
          <button type="button" class="home-button" id="batch-select-none"><span data-i18n-zh="清空" data-i18n-en="Clear">清空</span></button>
        </div>
        <div class="batch-host-list" id="batch-host-list" role="group" aria-label="目标主机列表" data-i18n-aria-label-zh="目标主机列表" data-i18n-aria-label-en="Target hosts"></div>
      </fieldset>
      <fieldset class="batch-section">
        <legend><span data-i18n-zh="2. 执行来源" data-i18n-en="2. Source">2. 执行来源</span></legend>
        <div class="batch-source-options">
          <label><input type="radio" name="batch-source" value="command" checked> <span data-i18n-zh="内联命令" data-i18n-en="Inline command">内联命令</span></label>
          <label><input type="radio" name="batch-source" value="runbook"> <span data-i18n-zh="已保存 Runbook" data-i18n-en="Saved Runbook">已保存 Runbook</span></label>
        </div>
        <div id="batch-command-panel">
          <label class="batch-field"><span data-i18n-zh="命令" data-i18n-en="Command">命令</span><textarea id="batch-command" rows="4" maxlength="8192" spellcheck="false" placeholder="例如：uname -a 或 df -h {{mount}}" data-i18n-placeholder-zh="例如：uname -a 或 df -h {{mount}}" data-i18n-placeholder-en="e.g. uname -a or df -h {{mount}}"></textarea></label>
          <p class="batch-field-hint"><span data-i18n-zh="支持 {{param}} 参数占位符；危险命令提交前需 step-up 二次验证或显式确认。" data-i18n-en="Supports {{param}} placeholders; dangerous commands require step-up verification or explicit confirmation before submission.">支持 {{param}} 参数占位符；危险命令提交前需 step-up 二次验证或显式确认。</span></p>
        </div>
        <div id="batch-runbook-panel" hidden>
          <label class="batch-field">Runbook<select id="batch-runbook-select"></select></label>
          <p class="batch-field-hint" id="batch-runbook-desc"></p>
        </div>
        <div class="batch-params" id="batch-params" hidden></div>
      </fieldset>
      <fieldset class="batch-section">
        <legend><span data-i18n-zh="3. 执行选项" data-i18n-en="3. Execution options">3. 执行选项</span></legend>
        <div class="batch-options">
          <label><span data-i18n-zh="并发数" data-i18n-en="Concurrency">并发数</span><input type="number" id="batch-concurrency" min="1" max="5" step="1" value="4"></label>
          <label><span data-i18n-zh="总超时（秒）" data-i18n-en="Total timeout (s)">总超时（秒）</span><input type="number" id="batch-timeout" min="1" max="600" step="1" value="120"></label>
          <label><span data-i18n-zh="单命令超时（秒）" data-i18n-en="Per-command timeout (s)">单命令超时（秒）</span><input type="number" id="batch-task-timeout" min="1" max="300" step="1" value="30"></label>
          <label><span data-i18n-zh="输出上限（KiB）" data-i18n-en="Output limit (KiB)">输出上限（KiB）</span><input type="number" id="batch-max-output" min="1" max="256" step="1" value="64"></label>
        </div>
        <p class="batch-danger-warning" id="batch-danger-warning" role="alert" hidden></p>
        <div class="batch-form-actions">
          <button type="submit" class="home-button primary" id="batch-run"><span data-i18n-zh="执行批量任务" data-i18n-en="Run batch task">执行批量任务</span></button>
        </div>
      </fieldset>
    </form>
    <section class="batch-results" id="batch-results" aria-label="批量执行结果" data-i18n-aria-label-zh="批量执行结果" data-i18n-aria-label-en="Batch results" hidden>
      <div class="batch-results-head">
        <div><h2><span data-i18n-zh="执行结果" data-i18n-en="Results">执行结果</span></h2><p class="batch-summary" id="batch-summary"></p></div>
        <div class="batch-results-actions">
          <button type="button" class="home-button" id="batch-export-csv"><span data-i18n-zh="导出 CSV" data-i18n-en="Export CSV">导出 CSV</span></button>
          <button type="button" class="home-button" id="batch-export-json"><span data-i18n-zh="导出 JSON" data-i18n-en="Export JSON">导出 JSON</span></button>
        </div>
      </div>
      <ul class="batch-alerts" id="batch-alerts" role="alert" hidden></ul>
      <div class="batch-result-list" id="batch-result-list"></div>
      <details class="batch-audit" id="batch-audit" hidden>
        <summary id="batch-audit-summary"><span data-i18n-zh="审计记录" data-i18n-en="Audit entries">审计记录</span></summary>
        <ul id="batch-audit-list"></ul>
      </details>
    </section>
    </div>
    <section class="batch-history" id="batch-history-view" role="tabpanel" aria-label="批量执行历史" data-i18n-aria-label-zh="批量执行历史" data-i18n-aria-label-en="Batch history" hidden>
      <div class="batch-history-toolbar">
        <p class="batch-summary" id="batch-history-summary" role="status"><span data-i18n-zh="保留期内的批量任务会自动记录，可展开复核每台主机的退出码与输出摘要。" data-i18n-en="Batch tasks within the retention window are recorded automatically; expand one to review each host's exit code and output summary.">保留期内的批量任务会自动记录，可展开复核每台主机的退出码与输出摘要。</span></p>
        <div class="batch-results-actions">
          <button type="button" class="home-button" id="batch-history-export-csv"><span data-i18n-zh="导出 CSV" data-i18n-en="Export CSV">导出 CSV</span></button>
          <button type="button" class="home-button" id="batch-history-refresh"><span data-i18n-zh="刷新" data-i18n-en="Refresh">刷新</span></button>
        </div>
      </div>
      <p class="batch-status" id="batch-history-status" role="status" aria-live="polite" hidden></p>
      <div class="batch-history-list" id="batch-history-list"></div>
      <div class="batch-history-more">
        <button type="button" class="home-button" id="batch-history-more" hidden><span data-i18n-zh="加载更多" data-i18n-en="Load more">加载更多</span></button>
      </div>
    </section>
    <dialog class="batch-dialog" id="batch-danger-dialog" aria-labelledby="batch-danger-title">
      <form id="batch-danger-form" autocomplete="off">
        <h2 id="batch-danger-title"><span data-i18n-zh="危险命令确认" data-i18n-en="Dangerous command confirmation">危险命令确认</span></h2>
        <p id="batch-danger-reason"></p>
        <p><span data-i18n-zh="当前未启用 TOTP/Passkey 二次验证。请核对命令内容与目标主机，确认后才允许执行。" data-i18n-en="TOTP/Passkey verification is not enabled. Review the command and target hosts; execution is allowed only after you confirm.">当前未启用 TOTP/Passkey 二次验证。请核对命令内容与目标主机，确认后才允许执行。</span></p>
        <label class="batch-danger-ack"><input type="checkbox" id="batch-danger-ack" required> <span data-i18n-zh="我已核对命令与所选主机，确认继续执行" data-i18n-en="I have reviewed the command and selected hosts and confirm execution">我已核对命令与所选主机，确认继续执行</span></label>
        <p class="batch-danger-error" id="batch-danger-error" role="alert" hidden></p>
        <div class="batch-dialog-actions">
          <button type="button" class="home-button" id="batch-danger-cancel"><span data-i18n-zh="取消" data-i18n-en="Cancel">取消</span></button>
          <button type="submit" class="home-button primary" id="batch-danger-confirm"><span data-i18n-zh="确认执行" data-i18n-en="Confirm and run">确认执行</span></button>
        </div>
      </form>
    </dialog>`;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderStep(step: BatchStepResult): HTMLElement {
  const row = element('div', `batch-step${step.ok ? '' : ' is-error'}`);
  const label = step.name ? `${step.name} (${step.id})` : step.id;
  const meta = [
    step.kind === 'parallel' ? bilingual('并行', "Parallel") : bilingual('命令', "Command"),
    bilingual(`退出码 ${step.exitCode ?? '—'}`, `Exit code ${step.exitCode ?? '—'}`),
    formatDuration(step.durationMs),
  ];
  if (step.timedOut) meta.push(bilingual('超时', "Timed out"));
  if (step.truncated) meta.push(bilingual('输出已截断', "Output truncated"));
  if (step.error) meta.push(step.error);
  row.append(element('strong', '', label), element('span', 'batch-step-meta', meta.join(' · ')));
  if (step.command) row.append(element('pre', 'batch-step-command', step.command));
  return row;
}

/** 按主机渲染输出、退出码、耗时、状态、截断/超时/失败提示与步骤详情。 */
export function renderHostResult(result: BatchHostResult, options: { truncated?: boolean } = {}): HTMLElement {
  const status = hostStatus(result);
  const truncated = options.truncated === true || isHostTruncated(result);
  const card = element('article', `batch-result-card is-${status}`);
  card.dataset.hostId = result.hostId;
  card.dataset.status = status;
  card.dataset.truncated = String(truncated);
  const head = element('header', 'batch-result-head');
  const identity = element('div', 'batch-result-identity');
  identity.append(element('strong', 'batch-result-name', result.name), element('small', 'batch-result-id', result.hostId));
  const meta = element('div', 'batch-result-meta');
  meta.append(
    element('span', `batch-status-badge is-${status}`, hostStatusLabel(status)),
    element('span', 'batch-exit', bilingual(`退出码 ${result.exitCode ?? '—'}`, `Exit code ${result.exitCode ?? '—'}`)),
    element('span', 'batch-duration', bilingual(`耗时 ${formatDuration(result.durationMs)}`, `Duration ${formatDuration(result.durationMs)}`)),
  );
  if (truncated) meta.append(element('span', 'batch-truncated-badge', bilingual('输出已截断', "Output truncated")));
  if (result.corrupted) meta.append(element('span', 'batch-truncated-badge', bilingual('数据损坏（部分字段无法解密）', "Corrupted data (some fields could not be decrypted)")));
  head.append(identity, meta);
  card.append(head);

  if (result.error) card.append(element('p', 'batch-result-error', result.error));
  if (result.timedOut) card.append(element('p', 'batch-result-timeout', bilingual('该主机执行超时，命令已中止。', "This host timed out and the command was aborted.")));

  const outputs = element('div', 'batch-result-outputs');
  const stdout = element('section', 'batch-output');
  stdout.append(element('h3', '', bilingual('标准输出', "Standard output")), element('pre', 'batch-stdout', result.stdout || bilingual('（无输出）', "(no output)")));
  outputs.append(stdout);
  if (result.stderr) {
    const stderr = element('section', 'batch-output');
    stderr.append(element('h3', '', bilingual('标准错误', "Standard error")), element('pre', 'batch-stderr', result.stderr));
    outputs.append(stderr);
  }
  card.append(outputs);

  if (result.steps.length > 0) {
    const details = element('details', 'batch-steps');
    details.append(element('summary', '', bilingual(`步骤详情（${result.steps.length}）`, `Step details (${result.steps.length})`)));
    const list = element('div', 'batch-step-list');
    for (const step of result.steps) list.append(renderStep(step));
    details.append(list);
    card.append(details);
  }
  if (result.skipped.length > 0) {
    const details = element('details', 'batch-skipped');
    details.append(element('summary', '', bilingual(`条件跳过（${result.skipped.length}）`, `Conditionally skipped (${result.skipped.length})`)));
    const list = element('ul');
    for (const skipped of result.skipped) {
      list.append(element('li', '', skipped.name ? `${skipped.name} (${skipped.id}) · ${skipped.reason ?? 'condition'}` : `${skipped.id} · ${skipped.reason ?? 'condition'}`));
    }
    details.append(list);
    card.append(details);
  }
  return card;
}

export interface BatchHistoryItemNodes {
  item: HTMLElement;
  detail: HTMLElement;
  toggle: HTMLButtonElement;
}

/** 历史列表单行：任务摘要 + 「查看」展开按钮 + 可折叠的每主机结果容器。 */
export function renderHistoryJobItem(job: BatchJobHistoryEntry): BatchHistoryItemNodes {
  const status = batchJobStatus(job);
  const item = element('article', 'batch-history-item');
  item.dataset.jobId = job.jobId;
  item.dataset.status = status;
  const head = element('header', 'batch-history-head');
  const identity = element('div', 'batch-history-identity');
  identity.append(
    element('strong', 'batch-history-name', job.commandName || batchHistorySourceLabel(job.source)),
    element('small', 'batch-history-id', `${job.jobId.slice(0, 8)} · ${batchHistorySourceLabel(job.source)} · ${formatHistoryTime(job.createdAt)}`),
  );
  const meta = element('div', 'batch-history-meta');
  if (job.scheduledJobId) meta.append(element('span', 'batch-status-badge is-scheduled', bilingual('定时', "Scheduled")));
  if (job.corrupted) meta.append(element('span', 'batch-truncated-badge', bilingual('数据损坏', "Corrupted data")));
  meta.append(
    element('span', `batch-status-badge is-${status}`, batchJobStatusLabel(status)),
    element('span', 'batch-history-counts', batchJobSummaryLine(job)),
  );
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'home-button';
  toggle.dataset.historyJob = job.jobId;
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = bilingual('查看', "View");
  meta.append(toggle);
  head.append(identity, meta);
  const detail = element('div', 'batch-history-detail');
  detail.hidden = true;
  item.append(head, detail);
  return { item, detail, toggle };
}

/** 展开单任务：任务时间摘要 + 复用现有结果卡片渲染的每主机输出/退出码/耗时。 */
export function renderHistoryDetail(detail: BatchHistoryDetailResponse): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const summary = element('p', 'batch-summary', bilingual(`任务 ${detail.job.jobId} · 执行时间 ${formatHistoryTime(detail.job.createdAt)} · `, `Task ${detail.job.jobId} · started ${formatHistoryTime(detail.job.createdAt)} · `) +
    batchJobSummaryLine(detail.job));
  fragment.append(summary);
  const list = element('div', 'batch-result-list');
  for (const host of detail.hosts) list.append(renderHostResult(mapHistoryHost(host), { truncated: host.truncated }));
  fragment.append(list);
  return fragment;
}
