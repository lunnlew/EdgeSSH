/** 运维状态中心页模板；只含静态结构与固定文案，所有数据由 page.ts 以 DOM API 渲染。 */
export function opsStatusPageTemplate(): string {
  return `
    <header class="ops-heading">
      <div>
        <p class="home-eyebrow">OPERATIONS CENTER</p>
        <h1 id="ops-heading" tabindex="-1">运维状态中心</h1>
        <p>只读汇总主机在线率、离线事件、证书临期与定时巡检任务状态。</p>
      </div>
      <button type="button" class="home-button" id="ops-refresh">刷新 ↻</button>
    </header>
    <p class="ops-status" id="ops-status" role="status">正在加载运维状态…</p>
    <div class="ops-banner" id="ops-disabled-banner" hidden></div>
    <section class="ops-section" aria-labelledby="ops-health-heading">
      <div class="ops-section-heading">
        <h2 id="ops-health-heading">健康总览</h2>
        <span class="ops-count" id="ops-health-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-health-stats"></div>
      <div class="ops-host-grid" id="ops-host-list"></div>
    </section>
    <section class="ops-section" aria-labelledby="ops-events-heading">
      <div class="ops-section-heading">
        <h2 id="ops-events-heading">离线事件</h2>
        <span class="ops-count" id="ops-events-count"></span>
      </div>
      <ul class="ops-event-list" id="ops-event-list"></ul>
    </section>
    <section class="ops-section" aria-labelledby="ops-cert-heading">
      <div class="ops-section-heading">
        <h2 id="ops-cert-heading">证书临期</h2>
        <span class="ops-count" id="ops-cert-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-cert-stats"></div>
      <p class="ops-flagged" id="ops-cert-flagged"></p>
      <div class="ops-subheading">
        <h3>主机证书到期</h3>
        <span class="ops-count" id="ops-host-cert-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-host-cert-stats"></div>
      <ul class="ops-event-list ops-host-cert-list" id="ops-host-cert-list" aria-label="主机证书到期信息"></ul>
    </section>
    <section class="ops-section" aria-labelledby="ops-cron-heading">
      <div class="ops-section-heading">
        <h2 id="ops-cron-heading">巡检任务</h2>
        <span class="ops-count" id="ops-cron-count"></span>
      </div>
      <div class="ops-cron-grid" id="ops-cron-tasks"></div>
    </section>
    <section class="ops-section" aria-labelledby="ops-storage-heading">
      <div class="ops-section-heading">
        <h2 id="ops-storage-heading">存储水位</h2>
        <span class="ops-count" id="ops-storage-count"></span>
      </div>
      <div class="ops-stat-grid" id="ops-storage-stats"></div>
      <div class="ops-cron-grid ops-storage-grid" id="ops-storage-buckets"></div>
      <p class="ops-flagged" id="ops-storage-note"></p>
    </section>
    <section class="ops-section" aria-labelledby="ops-scheduled-heading">
      <div class="ops-section-heading">
        <h2 id="ops-scheduled-heading">定时任务</h2>
        <span class="ops-count" id="ops-scheduled-count"></span>
      </div>
      <div class="ops-cron-grid" id="ops-scheduled-tasks"></div>
    </section>
    <section class="ops-section alert-channels" id="ops-alert-channels" aria-labelledby="alert-channels-heading"></section>`;
}
