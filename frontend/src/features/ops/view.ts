/** 运维状态中心页模板；只含静态结构与固定文案，所有数据由 page.ts 以 DOM API 渲染。 */
export function opsStatusPageTemplate(): string {
  return `
    <header class="ops-heading">
      <div>
        <p class="home-eyebrow">OPERATIONS CENTER</p>
        <h1 id="ops-heading" tabindex="-1" data-i18n-zh="运维状态中心" data-i18n-en="Operations center">运维状态中心</h1>
        <p data-i18n-zh="只读汇总主机在线率、离线事件、证书临期与定时巡检任务状态。" data-i18n-en="Read-only summary of host uptime, offline events, certificate expiry and scheduled check status.">只读汇总主机在线率、离线事件、证书临期与定时巡检任务状态。</p>
      </div>
      <button type="button" class="home-button" id="ops-refresh" data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</button>
    </header>
    <p class="ops-status" id="ops-status" role="status" data-i18n-zh="正在加载运维状态…" data-i18n-en="Loading operations status…">正在加载运维状态…</p>
    <div class="ops-banner" id="ops-disabled-banner" hidden></div>
    <section class="ops-section" aria-labelledby="ops-health-heading">
      <div class="ops-section-heading">
        <h2 id="ops-health-heading" data-i18n-zh="健康总览" data-i18n-en="Health overview">健康总览</h2>
        <span class="ops-count" id="ops-health-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-health-stats"></div>
      <div class="ops-host-grid" id="ops-host-list"></div>
    </section>
    <section class="ops-section" aria-labelledby="ops-events-heading">
      <div class="ops-section-heading">
        <h2 id="ops-events-heading" data-i18n-zh="离线事件" data-i18n-en="Offline events">离线事件</h2>
        <span class="ops-count" id="ops-events-count"></span>
      </div>
      <ul class="ops-event-list" id="ops-event-list"></ul>
    </section>
    <section class="ops-section" aria-labelledby="ops-cert-heading">
      <div class="ops-section-heading">
        <h2 id="ops-cert-heading" data-i18n-zh="证书临期" data-i18n-en="Certificate expiry">证书临期</h2>
        <span class="ops-count" id="ops-cert-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-cert-stats"></div>
      <p class="ops-flagged" id="ops-cert-flagged"></p>
      <div class="ops-subheading">
        <h3 data-i18n-zh="主机证书到期" data-i18n-en="Host certificate expiry">主机证书到期</h3>
        <span class="ops-count" id="ops-host-cert-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-host-cert-stats"></div>
      <ul class="ops-event-list ops-host-cert-list" id="ops-host-cert-list" aria-label="主机证书到期信息" data-i18n-aria-label-zh="主机证书到期信息" data-i18n-aria-label-en="Host certificate expiry"></ul>
    </section>
    <section class="ops-section" aria-labelledby="ops-cron-heading">
      <div class="ops-section-heading">
        <h2 id="ops-cron-heading" data-i18n-zh="巡检任务" data-i18n-en="Scheduled checks">巡检任务</h2>
        <span class="ops-count" id="ops-cron-count"></span>
      </div>
      <div class="ops-cron-grid" id="ops-cron-tasks"></div>
    </section>
    <section class="ops-section" aria-labelledby="ops-storage-heading">
      <div class="ops-section-heading">
        <h2 id="ops-storage-heading" data-i18n-zh="存储水位" data-i18n-en="Storage usage">存储水位</h2>
        <span class="ops-count" id="ops-storage-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-storage-stats"></div>
      <div class="ops-cron-grid ops-storage-grid" id="ops-storage-buckets"></div>
      <p class="ops-flagged" id="ops-storage-note"></p>
    </section>
    <section class="ops-section" aria-labelledby="ops-scheduled-heading">
      <div class="ops-section-heading">
        <h2 id="ops-scheduled-heading" data-i18n-zh="定时任务" data-i18n-en="Scheduled tasks">定时任务</h2>
        <span class="ops-count" id="ops-scheduled-count"></span>
      </div>
      <div class="ops-cron-grid" id="ops-scheduled-tasks"></div>
    </section>
    <section class="ops-section alert-channels" id="ops-alert-channels" aria-labelledby="alert-channels-heading"></section>`;
}
