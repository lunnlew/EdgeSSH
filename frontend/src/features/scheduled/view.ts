import { bilingual } from '../../shared/i18n.ts';
import {
  formatRunDuration, formatSuccessRate, formatTime, scheduledRunStatusLabel,
  type ScheduledJobStats7d, type ScheduledJobView, type ScheduledRunRecord,
} from './model';

export function scheduledPageTemplate(): string {
  return `
    <header class="batch-heading">
      <div><p class="home-eyebrow">SCHEDULED RUNBOOK · C3</p>
        <h1 id="scheduled-heading" tabindex="-1"><span data-i18n-zh="定时任务" data-i18n-en="Scheduled tasks">定时任务</span></h1>
        <p><span data-i18n-zh="把命令或已保存的 Runbook 与主机组绑定，按「每 N 分钟 / 每天 / 每周 / 指定时刻（一次性）」自动批量执行；结果写入批量执行历史，危险命令需在创建时显式确认。" data-i18n-en="Bind a command or saved Runbook to a host group and run it automatically every N minutes, daily, weekly, or at a specific time (once). Results go to batch history; dangerous commands must be explicitly confirmed when created.">把命令或已保存的 Runbook 与主机组绑定，按「每 N 分钟 / 每天 / 每周 / 指定时刻（一次性）」自动批量执行；结果写入批量执行历史，危险命令需在创建时显式确认。</span></p></div>
    </header>
    <p class="batch-status" id="sched-status" role="status" aria-live="polite"><span data-i18n-zh="准备就绪。" data-i18n-en="Ready.">准备就绪。</span></p>
    <form class="batch-form" id="sched-form" autocomplete="off" novalidate>
      <fieldset class="batch-section">
        <legend><span data-i18n-zh="1. 任务与执行来源" data-i18n-en="1. Task and source">1. 任务与执行来源</span></legend>
        <label class="batch-field"><span data-i18n-zh="任务名称" data-i18n-en="Task name">任务名称</span><input type="text" id="sched-name" maxlength="80" placeholder="例如：每日本地备份检查" data-i18n-placeholder-zh="例如：每日本地备份检查" data-i18n-placeholder-en="e.g. daily local backup check"></label>
        <div class="batch-source-options">
          <label><input type="radio" name="sched-source" value="command" checked> <span data-i18n-zh="内联命令" data-i18n-en="Inline command">内联命令</span></label>
          <label><input type="radio" name="sched-source" value="runbook"> <span data-i18n-zh="已保存 Runbook" data-i18n-en="Saved Runbook">已保存 Runbook</span></label>
        </div>
        <div id="sched-command-panel">
          <label class="batch-field"><span data-i18n-zh="命令" data-i18n-en="Command">命令</span><textarea id="sched-command" rows="3" maxlength="8192" spellcheck="false" placeholder="例如：df -h /data" data-i18n-placeholder-zh="例如：df -h /data" data-i18n-placeholder-en="e.g. df -h /data"></textarea></label>
        </div>
        <div id="sched-runbook-panel" hidden>
          <label class="batch-field">Runbook<select id="sched-runbook-select"></select></label>
        </div>
        <div class="batch-params" id="sched-params" hidden></div>
        <p class="batch-danger-warning" id="sched-danger-warning" role="alert" hidden></p>
        <label class="sched-ack" id="sched-danger-ack-row" hidden>
          <input type="checkbox" id="sched-danger-ack"> <span data-i18n-zh="我确认该命令将在无人值守的定时场景执行（创建后到点自动运行，不再二次确认）" data-i18n-en="I confirm this command will run unattended on a schedule (it runs automatically when due, without another confirmation)">我确认该命令将在无人值守的定时场景执行（创建后到点自动运行，不再二次确认）</span>
        </label>
      </fieldset>
      <fieldset class="batch-section">
        <legend><span data-i18n-zh="2. 目标主机" data-i18n-en="2. Target hosts">2. 目标主机</span> <span id="sched-host-count" class="batch-count">0 / 20</span></legend>
        <div class="batch-host-toolbar">
          <input type="search" id="sched-host-search" placeholder="搜索名称、地址或分组" data-i18n-placeholder-zh="搜索名称、地址或分组" data-i18n-placeholder-en="Search name, address or group" aria-label="搜索目标主机" data-i18n-aria-label-zh="搜索目标主机" data-i18n-aria-label-en="Search target hosts">
          <button type="button" class="home-button" id="sched-select-all"><span data-i18n-zh="全选" data-i18n-en="Select all">全选</span></button>
          <button type="button" class="home-button" id="sched-select-none"><span data-i18n-zh="清空" data-i18n-en="Clear">清空</span></button>
        </div>
        <div class="batch-host-list" id="sched-host-list" role="group" aria-label="目标主机列表" data-i18n-aria-label-zh="目标主机列表" data-i18n-aria-label-en="Target hosts"></div>
      </fieldset>
      <fieldset class="batch-section">
        <legend><span data-i18n-zh="3. 调度与执行选项" data-i18n-en="3. Schedule and execution options">3. 调度与执行选项</span></legend>
        <div class="sched-schedule-row">
          <label class="batch-field"><span data-i18n-zh="调度" data-i18n-en="Schedule">调度</span>
            <select id="sched-schedule-mode">
              <option value="interval" selected data-i18n-zh="每 N 分钟" data-i18n-en="Every N minutes">每 N 分钟</option>
              <option value="daily" data-i18n-zh="每天" data-i18n-en="Daily">每天</option>
              <option value="weekly" data-i18n-zh="每周" data-i18n-en="Weekly">每周</option>
              <option value="custom" data-i18n-zh="自定义 cron（UTC）" data-i18n-en="Custom cron (UTC)">自定义 cron（UTC）</option>
              <option value="once" data-i18n-zh="指定时刻（一次性）" data-i18n-en="Specific time (once)">指定时刻（一次性）</option>
            </select>
          </label>
          <label class="batch-field" id="sched-field-interval"><span data-i18n-zh="间隔（分钟）" data-i18n-en="Interval (minutes)">间隔（分钟）</span><input type="number" id="sched-interval" min="1" max="10080" step="1" value="15"></label>
          <label class="batch-field" id="sched-field-daily" hidden><span data-i18n-zh="时间（UTC）" data-i18n-en="Time (UTC)">时间（UTC）</span><input type="time" id="sched-daily-time" value="09:00"></label>
          <label class="batch-field" id="sched-field-weekly" hidden><span data-i18n-zh="星期" data-i18n-en="Weekday">星期</span>
            <select id="sched-weekly-day">
              <option value="1" selected data-i18n-zh="周一" data-i18n-en="Monday">周一</option><option value="2" data-i18n-zh="周二" data-i18n-en="Tuesday">周二</option><option value="3" data-i18n-zh="周三" data-i18n-en="Wednesday">周三</option>
              <option value="4" data-i18n-zh="周四" data-i18n-en="Thursday">周四</option><option value="5" data-i18n-zh="周五" data-i18n-en="Friday">周五</option><option value="6" data-i18n-zh="周六" data-i18n-en="Saturday">周六</option><option value="0" data-i18n-zh="周日" data-i18n-en="Sunday">周日</option>
            </select>
          </label>
          <label class="batch-field" id="sched-field-weekly-time" hidden><span data-i18n-zh="时间（UTC）" data-i18n-en="Time (UTC)">时间（UTC）</span><input type="time" id="sched-weekly-time" value="09:00"></label>
          <label class="batch-field" id="sched-field-custom" hidden><span data-i18n-zh="cron 表达式" data-i18n-en="cron expression">cron 表达式</span><input type="text" id="sched-custom-cron" placeholder="*/15 * * * *" maxlength="64"></label>
          <label class="batch-field" id="sched-field-once" hidden><span data-i18n-zh="执行时刻（本地时间）" data-i18n-en="Run time (local time)">执行时刻（本地时间）</span><input type="datetime-local" id="sched-run-at">
            <small class="sched-field-hint"><span data-i18n-zh="到点只执行一次，失败重试耗尽或成功后自动停用（最多提前 366 天）" data-i18n-en="Runs once when due, then disables itself after retries are exhausted or on success (up to 366 days ahead)">到点只执行一次，失败重试耗尽或成功后自动停用（最多提前 366 天）</span></small></label>
        </div>
        <div class="batch-options">
          <label><span data-i18n-zh="并发数" data-i18n-en="Concurrency">并发数</span><input type="number" id="sched-concurrency" min="1" max="5" step="1" value="4"></label>
          <label><span data-i18n-zh="总超时（秒）" data-i18n-en="Total timeout (s)">总超时（秒）</span><input type="number" id="sched-timeout" min="1" max="600" step="1" value="120"></label>
          <label><span data-i18n-zh="单命令超时（秒）" data-i18n-en="Per-command timeout (s)">单命令超时（秒）</span><input type="number" id="sched-task-timeout" min="1" max="300" step="1" value="30"></label>
          <label><span data-i18n-zh="输出上限（KiB）" data-i18n-en="Output limit (KiB)">输出上限（KiB）</span><input type="number" id="sched-max-output" min="1" max="256" step="1" value="64"></label>
          <label class="sched-enabled-label"><input type="checkbox" id="sched-enabled" checked> <span data-i18n-zh="创建后立即启用" data-i18n-en="Enable immediately after creation">创建后立即启用</span></label>
        </div>
        <div class="batch-form-actions">
          <button type="submit" class="home-button primary" id="sched-submit"><span data-i18n-zh="创建定时任务" data-i18n-en="Create scheduled task">创建定时任务</span></button>
          <button type="button" class="home-button" id="sched-cancel-edit" hidden><span data-i18n-zh="取消编辑" data-i18n-en="Cancel edit">取消编辑</span></button>
        </div>
      </fieldset>
    </form>
    <section class="sched-jobs" aria-label="定时任务列表" data-i18n-aria-label-zh="定时任务列表" data-i18n-aria-label-en="Scheduled task list">
      <div class="batch-history-toolbar">
        <p class="batch-summary" id="sched-jobs-summary" role="status"><span data-i18n-zh="尚未创建定时任务。" data-i18n-en="No scheduled tasks yet.">尚未创建定时任务。</span></p>
        <div class="batch-results-actions">
          <button type="button" class="home-button" id="sched-refresh"><span data-i18n-zh="刷新" data-i18n-en="Refresh">刷新</span></button>
        </div>
      </div>
      <div class="sched-job-list" id="sched-job-list"></div>
      <div class="batch-history-more">
        <button type="button" class="home-button" id="sched-more" hidden><span data-i18n-zh="加载更多" data-i18n-en="Load more">加载更多</span></button>
      </div>
    </section>
  `;
}

function statusBadge(job: ScheduledJobView): string {
  if (!job.lastRunAt) return bilingual('<span class="sched-badge" data-kind="pending">未运行</span>', "<span class=\"sched-badge\" data-kind=\"pending\">${bilingual('未运行', 'Not run')}</span>");
  if (job.lastStatus === 'ok') return bilingual('<span class="sched-badge" data-kind="ok">上次成功</span>', "<span class=\"sched-badge\" data-kind=\"ok\">${bilingual('上次成功', 'Last OK')}</span>");
  if (job.lastStatus === 'refused') return bilingual('<span class="sched-badge" data-kind="refused">已拒绝</span>', "<span class=\"sched-badge\" data-kind=\"refused\">${bilingual('已拒绝', 'Refused')}</span>");
  return bilingual('<span class="sched-badge" data-kind="failed">上次失败</span>', "<span class=\"sched-badge\" data-kind=\"failed\">${bilingual('上次失败', 'Last failed')}</span>");
}

function jobStatusLabelText(job: ScheduledJobView): string {
  if (!job.lastRunAt) return bilingual('未运行', "Not run");
  if (job.lastStatus === 'ok') return bilingual('上次成功', "Last OK");
  if (job.lastStatus === 'refused') return bilingual('已拒绝（危险命令未确认）', "Refused (dangerous command not confirmed)");
  return bilingual('上次失败', "Last failed");
}

function enabledBadge(job: ScheduledJobView): string {
  return job.enabled
    ? `<span class="sched-badge" data-kind="enabled">${bilingual('已启用', 'Enabled')}</span>`
    : `<span class="sched-badge" data-kind="disabled">${bilingual('已停用', 'Disabled')}</span>`;
}

function actionButton(id: string, action: string, label: string, extraClass = ''): string {
  return `<button type="button" class="home-button ${extraClass}" data-sched-action="${action}" data-sched-id="${id}">${label}</button>`;
}

export function renderScheduledJob(job: ScheduledJobView): HTMLElement {
  const item = document.createElement('article');
  item.className = 'sched-job-item';
  item.dataset.jobId = job.id;
  const meta = [job.scheduleLabel, bilingual(`${job.hostCount} 台主机`, `${job.hostCount} host(s)`), job.commandName].filter(Boolean).join(' · ');
  const nextRun = job.enabled && job.nextRunAt
    ? bilingual(` · 下次 ${new Date(job.nextRunAt).toLocaleString()}`, ` · next ${new Date(job.nextRunAt).toLocaleString()}`)
    : '';
  const lastRun = job.lastRunAt ? ` · ${new Date(job.lastRunAt).toLocaleString()}` : '';
  item.innerHTML = `
    <div class="sched-job-head">
      <h3>${escapeHtml(job.name)}</h3>
      <div class="sched-badges">${enabledBadge(job)}${statusBadge(job)}${job.dangerousConfirmed ? `<span class="sched-badge" data-kind="danger">${bilingual('危险已确认', 'Danger confirmed')}</span>` : ''}</div>
    </div>
    <p class="sched-job-meta">${escapeHtml(meta)}${escapeHtml(nextRun)}</p>
    <p class="sched-job-meta">${jobStatusLabelText(job)}${escapeHtml(lastRun)}</p>
    ${job.lastError ? `<p class="sched-job-error">${escapeHtml(job.lastError)}</p>` : ''}
    <div class="sched-job-actions">
      ${job.lastJobId ? actionButton(job.id, 'result', bilingual('查看最近结果', "View latest results")) : ''}
      ${actionButton(job.id, 'history', bilingual('运行记录', "Run history"))}
      ${actionButton(job.id, 'run', bilingual('立即执行', "Run now"))}
      ${actionButton(job.id, 'toggle', job.enabled ? bilingual('停用', "Disable") : bilingual('启用', "Enable"))}
      ${actionButton(job.id, 'edit', bilingual('编辑', "Edit"))}
      ${actionButton(job.id, 'delete', bilingual('删除', "Delete"), 'sched-danger-button')}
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
    empty.textContent = bilingual('暂无运行记录（仅统计保留期内的任务运行）。', "No run history yet (only runs within the retention window are counted).");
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
      detail.textContent = bilingual(`${formatTime(run.at)} · 共 ${run.total} 台 · 成功 ${run.ok} · 失败 ${run.failed}`, `${formatTime(run.at)} · ${run.total} hosts · ${run.ok} succeeded · ${run.failed} failed`)
        + (run.skipped ? bilingual(` · 跳过 ${run.skipped}`, ` · ${run.skipped} skipped`) : '') + formatRunDuration(run.durationMs);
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
