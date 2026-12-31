import {
  formatRunDuration, formatSuccessRate, formatTime, scheduledRunStatusLabel,
  type ScheduledJobStats7d, type ScheduledJobView, type ScheduledRunRecord,
} from './model';

export function scheduledPageTemplate(): string {
  return `
    <header class="batch-heading">
      <div><p class="home-eyebrow">SCHEDULED RUNBOOK · C3</p>
        <h1 id="scheduled-heading" tabindex="-1">定时任务</h1>
        <p>把命令或已保存的 Runbook 与主机组绑定，按「每 N 分钟 / 每天 / 每周 / 指定时刻（一次性）」自动批量执行；结果写入批量执行历史，危险命令需在创建时显式确认。</p></div>
    </header>
    <p class="batch-status" id="sched-status" role="status" aria-live="polite">准备就绪。</p>
    <form class="batch-form" id="sched-form" autocomplete="off" novalidate>
      <fieldset class="batch-section">
        <legend>1. 任务与执行来源</legend>
        <label class="batch-field">任务名称<input type="text" id="sched-name" maxlength="80" placeholder="例如：每日本地备份检查"></label>
        <div class="batch-source-options">
          <label><input type="radio" name="sched-source" value="command" checked> 内联命令</label>
          <label><input type="radio" name="sched-source" value="runbook"> 已保存 Runbook</label>
        </div>
        <div id="sched-command-panel">
          <label class="batch-field">命令<textarea id="sched-command" rows="3" maxlength="8192" spellcheck="false" placeholder="例如：df -h /data"></textarea></label>
        </div>
        <div id="sched-runbook-panel" hidden>
          <label class="batch-field">Runbook<select id="sched-runbook-select"></select></label>
        </div>
        <div class="batch-params" id="sched-params" hidden></div>
        <p class="batch-danger-warning" id="sched-danger-warning" role="alert" hidden></p>
        <label class="sched-ack" id="sched-danger-ack-row" hidden>
          <input type="checkbox" id="sched-danger-ack"> 我确认该命令将在无人值守的定时场景执行（创建后到点自动运行，不再二次确认）
        </label>
      </fieldset>
      <fieldset class="batch-section">
        <legend>2. 目标主机 <span id="sched-host-count" class="batch-count">0 / 20</span></legend>
        <div class="batch-host-toolbar">
          <input type="search" id="sched-host-search" placeholder="搜索名称、地址或分组" aria-label="搜索目标主机">
          <button type="button" class="home-button" id="sched-select-all">全选</button>
          <button type="button" class="home-button" id="sched-select-none">清空</button>
        </div>
        <div class="batch-host-list" id="sched-host-list" role="group" aria-label="目标主机列表"></div>
      </fieldset>
      <fieldset class="batch-section">
        <legend>3. 调度与执行选项</legend>
        <div class="sched-schedule-row">
          <label class="batch-field">调度
            <select id="sched-schedule-mode">
              <option value="interval" selected>每 N 分钟</option>
              <option value="daily">每天</option>
              <option value="weekly">每周</option>
              <option value="custom">自定义 cron（UTC）</option>
              <option value="once">指定时刻（一次性）</option>
            </select>
          </label>
          <label class="batch-field" id="sched-field-interval">间隔（分钟）<input type="number" id="sched-interval" min="1" max="10080" step="1" value="15"></label>
          <label class="batch-field" id="sched-field-daily" hidden>时间（UTC）<input type="time" id="sched-daily-time" value="09:00"></label>
          <label class="batch-field" id="sched-field-weekly" hidden>星期
            <select id="sched-weekly-day">
              <option value="1" selected>周一</option><option value="2">周二</option><option value="3">周三</option>
              <option value="4">周四</option><option value="5">周五</option><option value="6">周六</option><option value="0">周日</option>
            </select>
          </label>
          <label class="batch-field" id="sched-field-weekly-time" hidden>时间（UTC）<input type="time" id="sched-weekly-time" value="09:00"></label>
          <label class="batch-field" id="sched-field-custom" hidden>cron 表达式<input type="text" id="sched-custom-cron" placeholder="*/15 * * * *" maxlength="64"></label>
          <label class="batch-field" id="sched-field-once" hidden>执行时刻（本地时间）<input type="datetime-local" id="sched-run-at">
            <small class="sched-field-hint">到点只执行一次，失败重试耗尽或成功后自动停用（最多提前 366 天）</small></label>
        </div>
        <div class="batch-options">
          <label>并发数<input type="number" id="sched-concurrency" min="1" max="5" step="1" value="4"></label>
          <label>总超时（秒）<input type="number" id="sched-timeout" min="1" max="600" step="1" value="120"></label>
          <label>单命令超时（秒）<input type="number" id="sched-task-timeout" min="1" max="300" step="1" value="30"></label>
          <label>输出上限（KiB）<input type="number" id="sched-max-output" min="1" max="256" step="1" value="64"></label>
          <label class="sched-enabled-label"><input type="checkbox" id="sched-enabled" checked> 创建后立即启用</label>
        </div>
        <div class="batch-form-actions">
          <button type="submit" class="home-button primary" id="sched-submit">创建定时任务</button>
          <button type="button" class="home-button" id="sched-cancel-edit" hidden>取消编辑</button>
        </div>
      </fieldset>
    </form>
    <section class="sched-jobs" aria-label="定时任务列表">
      <div class="batch-history-toolbar">
        <p class="batch-summary" id="sched-jobs-summary" role="status">尚未创建定时任务。</p>
        <div class="batch-results-actions">
          <button type="button" class="home-button" id="sched-refresh">刷新</button>
        </div>
      </div>
      <div class="sched-job-list" id="sched-job-list"></div>
      <div class="batch-history-more">
        <button type="button" class="home-button" id="sched-more" hidden>加载更多</button>
      </div>
    </section>
  `;
}

function statusBadge(job: ScheduledJobView): string {
  if (!job.lastRunAt) return '<span class="sched-badge" data-kind="pending">未运行</span>';
  if (job.lastStatus === 'ok') return '<span class="sched-badge" data-kind="ok">上次成功</span>';
  if (job.lastStatus === 'refused') return '<span class="sched-badge" data-kind="refused">已拒绝</span>';
  return '<span class="sched-badge" data-kind="failed">上次失败</span>';
}

function jobStatusLabelText(job: ScheduledJobView): string {
  if (!job.lastRunAt) return '未运行';
  if (job.lastStatus === 'ok') return '上次成功';
  if (job.lastStatus === 'refused') return '已拒绝（危险命令未确认）';
  return '上次失败';
}

function enabledBadge(job: ScheduledJobView): string {
  return job.enabled
    ? '<span class="sched-badge" data-kind="enabled">已启用</span>'
    : '<span class="sched-badge" data-kind="disabled">已停用</span>';
}

function actionButton(id: string, action: string, label: string, extraClass = ''): string {
  return `<button type="button" class="home-button ${extraClass}" data-sched-action="${action}" data-sched-id="${id}">${label}</button>`;
}

export function renderScheduledJob(job: ScheduledJobView): HTMLElement {
  const item = document.createElement('article');
  item.className = 'sched-job-item';
  item.dataset.jobId = job.id;
  const meta = [job.scheduleLabel, `${job.hostCount} 台主机`, job.commandName].filter(Boolean).join(' · ');
  const nextRun = job.enabled && job.nextRunAt ? ` · 下次 ${new Date(job.nextRunAt).toLocaleString()}` : '';
  const lastRun = job.lastRunAt ? ` · ${new Date(job.lastRunAt).toLocaleString()}` : '';
  item.innerHTML = `
    <div class="sched-job-head">
      <h3>${escapeHtml(job.name)}</h3>
      <div class="sched-badges">${enabledBadge(job)}${statusBadge(job)}${job.dangerousConfirmed ? '<span class="sched-badge" data-kind="danger">危险已确认</span>' : ''}</div>
    </div>
    <p class="sched-job-meta">${escapeHtml(meta)}${escapeHtml(nextRun)}</p>
    <p class="sched-job-meta">${jobStatusLabelText(job)}${escapeHtml(lastRun)}</p>
    ${job.lastError ? `<p class="sched-job-error">${escapeHtml(job.lastError)}</p>` : ''}
    <div class="sched-job-actions">
      ${job.lastJobId ? actionButton(job.id, 'result', '查看最近结果') : ''}
      ${actionButton(job.id, 'history', '运行记录')}
      ${actionButton(job.id, 'run', '立即执行')}
      ${actionButton(job.id, 'toggle', job.enabled ? '停用' : '启用')}
      ${actionButton(job.id, 'edit', '编辑')}
      ${actionButton(job.id, 'delete', '删除', 'sched-danger-button')}
    </div>
    <div class="sched-job-runs" hidden></div>
  `;
  return item;
}

/** 任务详情运行记录：7 天成功率 + 近 10 次运行（ok/failed/refused）。 */
export function renderScheduledRuns(
  runs: readonly ScheduledRunRecord[] | undefined,
  stats: ScheduledJobStats7d | undefined,
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const summary = document.createElement('p');
  summary.className = 'sched-runs-summary';
  summary.textContent = formatSuccessRate(stats);
  fragment.append(summary);
  const list = document.createElement('ul');
  list.className = 'sched-run-list';
  if (!runs || runs.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'sched-run-empty';
    empty.textContent = '暂无运行记录（仅统计保留期内的任务运行）。';
    list.append(empty);
    fragment.append(list);
    return fragment;
  }
  for (const run of runs) {
    const item = document.createElement('li');
    item.className = 'sched-run-item';
    item.dataset.status = run.status;
    const badge = document.createElement('span');
    badge.className = 'sched-badge';
    badge.dataset.kind = run.status;
    badge.textContent = scheduledRunStatusLabel(run.status);
    const detail = document.createElement('span');
    detail.className = 'sched-run-detail';
    if (run.status === 'refused') {
      detail.textContent = `${formatTime(run.at)}${run.error ? ` · ${run.error}` : ''}`;
    } else {
      detail.textContent = `${formatTime(run.at)} · 共 ${run.total} 台 · 成功 ${run.ok} · 失败 ${run.failed}`
        + `${run.skipped ? ` · 跳过 ${run.skipped}` : ''}${formatRunDuration(run.durationMs)}`;
    }
    item.append(badge, detail);
    list.append(item);
  }
  fragment.append(list);
  return fragment;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
