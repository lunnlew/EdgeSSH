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
        <h1 id="batch-heading" tabindex="-1">批量执行与 Runbook</h1>
        <p>选择 1–20 台主机，并行执行内联命令或已保存的参数化 Runbook；输出、退出码与耗时按主机展示，可导出 CSV/JSON。</p></div>
      <p class="batch-security-note" id="batch-security-hint" role="status"></p>
    </header>
    <p class="batch-status" id="batch-status" role="status" aria-live="polite">准备就绪。</p>
    <div class="batch-tabs" role="tablist" aria-label="批量执行视图">
      <button type="button" class="batch-tab is-active" id="batch-tab-exec" role="tab" aria-selected="true" aria-controls="batch-exec-view">执行</button>
      <button type="button" class="batch-tab" id="batch-tab-history" role="tab" aria-selected="false" aria-controls="batch-history-view">历史</button>
    </div>
    <div id="batch-exec-view" role="tabpanel" aria-label="批量执行">
    <form class="batch-form" id="batch-form" autocomplete="off" novalidate>
      <fieldset class="batch-section">
        <legend>1. 选择目标主机 <span id="batch-host-count" class="batch-count">0 / 20</span></legend>
        <div class="batch-host-toolbar">
          <input type="search" id="batch-host-search" placeholder="搜索名称、地址或分组" aria-label="搜索目标主机">
          <button type="button" class="home-button" id="batch-select-all">全选</button>
          <button type="button" class="home-button" id="batch-select-none">清空</button>
        </div>
        <div class="batch-host-list" id="batch-host-list" role="group" aria-label="目标主机列表"></div>
      </fieldset>
      <fieldset class="batch-section">
        <legend>2. 执行来源</legend>
        <div class="batch-source-options">
          <label><input type="radio" name="batch-source" value="command" checked> 内联命令</label>
          <label><input type="radio" name="batch-source" value="runbook"> 已保存 Runbook</label>
        </div>
        <div id="batch-command-panel">
          <label class="batch-field">命令<textarea id="batch-command" rows="4" maxlength="8192" spellcheck="false" placeholder="例如：uname -a 或 df -h {{mount}}"></textarea></label>
          <p class="batch-field-hint">支持 {{param}} 参数占位符；危险命令提交前需 step-up 二次验证或显式确认。</p>
        </div>
        <div id="batch-runbook-panel" hidden>
          <label class="batch-field">Runbook<select id="batch-runbook-select"></select></label>
          <p class="batch-field-hint" id="batch-runbook-desc"></p>
        </div>
        <div class="batch-params" id="batch-params" hidden></div>
      </fieldset>
      <fieldset class="batch-section">
        <legend>3. 执行选项</legend>
        <div class="batch-options">
          <label>并发数<input type="number" id="batch-concurrency" min="1" max="5" step="1" value="4"></label>
          <label>总超时（秒）<input type="number" id="batch-timeout" min="1" max="600" step="1" value="120"></label>
          <label>单命令超时（秒）<input type="number" id="batch-task-timeout" min="1" max="300" step="1" value="30"></label>
          <label>输出上限（KiB）<input type="number" id="batch-max-output" min="1" max="256" step="1" value="64"></label>
        </div>
        <p class="batch-danger-warning" id="batch-danger-warning" role="alert" hidden></p>
        <div class="batch-form-actions">
          <button type="submit" class="home-button primary" id="batch-run">执行批量任务</button>
        </div>
      </fieldset>
    </form>
    <section class="batch-results" id="batch-results" aria-label="批量执行结果" hidden>
      <div class="batch-results-head">
        <div><h2>执行结果</h2><p class="batch-summary" id="batch-summary"></p></div>
        <div class="batch-results-actions">
          <button type="button" class="home-button" id="batch-export-csv">导出 CSV</button>
          <button type="button" class="home-button" id="batch-export-json">导出 JSON</button>
        </div>
      </div>
      <ul class="batch-alerts" id="batch-alerts" role="alert" hidden></ul>
      <div class="batch-result-list" id="batch-result-list"></div>
      <details class="batch-audit" id="batch-audit" hidden>
        <summary id="batch-audit-summary">审计记录</summary>
        <ul id="batch-audit-list"></ul>
      </details>
    </section>
    </div>
    <section class="batch-history" id="batch-history-view" role="tabpanel" aria-label="批量执行历史" hidden>
      <div class="batch-history-toolbar">
        <p class="batch-summary" id="batch-history-summary" role="status">保留期内的批量任务会自动记录，可展开复核每台主机的退出码与输出摘要。</p>
        <div class="batch-results-actions">
          <button type="button" class="home-button" id="batch-history-export-csv">导出 CSV</button>
          <button type="button" class="home-button" id="batch-history-refresh">刷新</button>
        </div>
      </div>
      <p class="batch-status" id="batch-history-status" role="status" aria-live="polite" hidden></p>
      <div class="batch-history-list" id="batch-history-list"></div>
      <div class="batch-history-more">
        <button type="button" class="home-button" id="batch-history-more" hidden>加载更多</button>
      </div>
    </section>
    <dialog class="batch-dialog" id="batch-danger-dialog" aria-labelledby="batch-danger-title">
      <form id="batch-danger-form" autocomplete="off">
        <h2 id="batch-danger-title">危险命令确认</h2>
        <p id="batch-danger-reason"></p>
        <p>当前未启用 TOTP/Passkey 二次验证。请核对命令内容与目标主机，确认后才允许执行。</p>
        <label class="batch-danger-ack"><input type="checkbox" id="batch-danger-ack" required> 我已核对命令与所选主机，确认继续执行</label>
        <p class="batch-danger-error" id="batch-danger-error" role="alert" hidden></p>
        <div class="batch-dialog-actions">
          <button type="button" class="home-button" id="batch-danger-cancel">取消</button>
          <button type="submit" class="home-button primary" id="batch-danger-confirm">确认执行</button>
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
    step.kind === 'parallel' ? '并行' : '命令',
    `退出码 ${step.exitCode ?? '—'}`,
    formatDuration(step.durationMs),
  ];
  if (step.timedOut) meta.push('超时');
  if (step.truncated) meta.push('输出已截断');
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
    element('span', 'batch-exit', `退出码 ${result.exitCode ?? '—'}`),
    element('span', 'batch-duration', `耗时 ${formatDuration(result.durationMs)}`),
  );
  if (truncated) meta.append(element('span', 'batch-truncated-badge', '输出已截断'));
  if (result.corrupted) meta.append(element('span', 'batch-truncated-badge', '数据损坏（部分字段无法解密）'));
  head.append(identity, meta);
  card.append(head);

  if (result.error) card.append(element('p', 'batch-result-error', result.error));
  if (result.timedOut) card.append(element('p', 'batch-result-timeout', '该主机执行超时，命令已中止。'));

  const outputs = element('div', 'batch-result-outputs');
  const stdout = element('section', 'batch-output');
  stdout.append(element('h3', '', '标准输出'), element('pre', 'batch-stdout', result.stdout || '（无输出）'));
  outputs.append(stdout);
  if (result.stderr) {
    const stderr = element('section', 'batch-output');
    stderr.append(element('h3', '', '标准错误'), element('pre', 'batch-stderr', result.stderr));
    outputs.append(stderr);
  }
  card.append(outputs);

  if (result.steps.length > 0) {
    const details = element('details', 'batch-steps');
    details.append(element('summary', '', `步骤详情（${result.steps.length}）`));
    const list = element('div', 'batch-step-list');
    for (const step of result.steps) list.append(renderStep(step));
    details.append(list);
    card.append(details);
  }
  if (result.skipped.length > 0) {
    const details = element('details', 'batch-skipped');
    details.append(element('summary', '', `条件跳过（${result.skipped.length}）`));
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
  if (job.scheduledJobId) meta.append(element('span', 'batch-status-badge is-scheduled', '定时'));
  if (job.corrupted) meta.append(element('span', 'batch-truncated-badge', '数据损坏'));
  meta.append(
    element('span', `batch-status-badge is-${status}`, batchJobStatusLabel(status)),
    element('span', 'batch-history-counts', batchJobSummaryLine(job)),
  );
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'home-button';
  toggle.dataset.historyJob = job.jobId;
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = '查看';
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
  const summary = element('p', 'batch-summary', `任务 ${detail.job.jobId} · 执行时间 ${formatHistoryTime(detail.job.createdAt)} · ` +
    batchJobSummaryLine(detail.job));
  fragment.append(summary);
  const list = element('div', 'batch-result-list');
  for (const host of detail.hosts) list.append(renderHostResult(mapHistoryHost(host), { truncated: host.truncated }));
  fragment.append(list);
  return fragment;
}
