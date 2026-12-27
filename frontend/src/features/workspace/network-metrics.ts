import type { NetworkSample } from '../../../../src/shared/protocol';

export interface NetworkMetricElements {
  root: HTMLElement;
  iface: HTMLElement;
  select: HTMLSelectElement;
  rateUp: HTMLElement;
  rateDown: HTMLElement;
  sparkline: HTMLCanvasElement;
}

const NET_SPARK_POINTS = 60;
const NET_RATE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

/** 终端工作台顶部网络速率：将后端累计计数器差分、按网卡维护基线并绘制迷你柱图。 */
export class NetworkMetricsController {
  private readonly netSpark = new Float32Array(NET_SPARK_POINTS);
  private netSparkIdx = 0;
  private netSparkFilled = 0;
  private readonly netBaselines = new Map<string, { rx: number; tx: number; ts: number }>();
  private netIfaceList: string[] = [];
  private netSelectedIface: string | null = null;

  constructor(
    private readonly elements: NetworkMetricElements,
    private readonly scheme: () => 'light' | 'dark',
  ) {
    elements.select.addEventListener('change', () => {
      const next = elements.select.value;
      if (!next || next === this.netSelectedIface) return;
      this.netSelectedIface = next;
    this.resetNetworkBaseline();
    this.updateNetworkIfaceLabel();
    });
  }

  formatNetworkRate(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return '0 B/s';
    let v = value;
    let unitIndex = 0;
    while (v >= 1024 && unitIndex < NET_RATE_UNITS.length - 1) {
      v /= 1024;
      unitIndex += 1;
    }
    const text = v < 10 ? v.toFixed(1) : v.toFixed(0);
    return `${text}${NET_RATE_UNITS[unitIndex]}/s`;
  }

  drawNetworkSparkline(): void {
    const canvas = this.elements.sparkline;
    const dpr = window.devicePixelRatio && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    // Use clientWidth (CSS px) scaled by DPR for the backing store, so the
    // bitmap stays crisp on Hi-DPI displays without forcing the parent layout.
    const cssWidth = canvas.clientWidth || 184;
    const cssHeight = canvas.clientHeight || 22;
    const width = Math.max(1, Math.round(cssWidth * dpr));
    const height = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    if (this.netSparkFilled === 0) return;
    // Build a chronological copy so the rest of the math is index-stable.
    const data = new Array<number>(NET_SPARK_POINTS).fill(0);
    const start = this.netSparkFilled < NET_SPARK_POINTS ? 0 : this.netSparkIdx;
    for (let i = 0; i < NET_SPARK_POINTS; i += 1) {
      data[i] = this.netSpark[(start + i) % NET_SPARK_POINTS];
    }
    let minimum = data[0];
    let maximum = data[0];
    for (const v of data) {
      if (v < minimum) minimum = v;
      if (v > maximum) maximum = v;
    }
    // `span = max(mx - mn, 1)` keeps the bar heights defined even when every
    // sample is identical (all bars collapse to the zero-line without div-by-zero).
    const span = Math.max(maximum - minimum, 1);
    const slot = width / NET_SPARK_POINTS;
    // Leave a small gap between bars; floor so a 1px slot still draws a visible bar.
    const barWidth = Math.max(1, Math.floor(slot * 0.7));
    ctx.fillStyle = this.scheme() === 'light' ? '#0f7a58' : '#69e6b4';
    for (let i = 0; i < NET_SPARK_POINTS; i += 1) {
      const value = data[i];
      const normalized = (value - minimum) / span;
      const barHeight = Math.max(1, Math.round(normalized * (height - 1)));
      const x = Math.round(i * slot + ((slot - barWidth) / 2));
      const y = height - barHeight;
      ctx.fillRect(x, y, barWidth, barHeight);
    }
  }

  // Rebuilds the `<select>` options only when the interface list changed, so a
  // rapid tick cannot recreate the element under an open dropdown (which would
  // drop focus). The iface label always follows the currently selected interface.
  syncNetworkSelectOptions(): void {
    const select = this.elements.select;
    const existing = Array.from(select.options).map((option) => option.value);
    const unchanged = existing.length === this.netIfaceList.length
      && existing.every((value, index) => value === this.netIfaceList[index]);
    if (unchanged) return;
    select.replaceChildren();
    for (const iface of this.netIfaceList) {
      const option = document.createElement('option');
      option.value = iface;
      option.textContent = iface;
      select.append(option);
    }
  }

  // Reflects the current interface list / selection in the toolbar: a single
  // interface keeps the plain-text label, two or more reveal the native select
  // (which itself displays the chosen interface name, so the redundant
  // plain-text label is hidden while the select is shown).
  updateNetworkIfaceLabel(): void {
    const select = this.elements.select;
    const multi = this.netIfaceList.length > 1;
    this.elements.iface.textContent = this.netSelectedIface ?? '-';
    this.elements.iface.hidden = multi;
    select.hidden = !multi;
    if (multi) {
    this.syncNetworkSelectOptions();
      select.value = this.netSelectedIface ?? '';
    }
  }

  // Sole entry point for resetting the rate baseline. Called on interface
  // switch (manual or automatic fallback) and on full teardown; do NOT clear
  // baseline state by hand anywhere else.
  resetNetworkBaseline(): void {
    this.netBaselines.clear();
    this.netSpark.fill(0);
    this.netSparkIdx = 0;
    this.netSparkFilled = 0;
  this.drawNetworkSparkline();
    this.elements.rateUp.textContent = `↑ ${this.formatNetworkRate(0)}`;
    this.elements.rateDown.textContent = `↓ ${this.formatNetworkRate(0)}`;
  }

    update(samples: NetworkSample[] | null, timestamp: number): void {
    if (!samples || samples.length === 0) {
      // The server may briefly stop sending a network section (e.g. busybox
      // sh without /sys/class/net). Don't tear down the toolbar block on a
      // single missing tick — only reset on a full teardown. The next valid
      // sample will overwrite the UI state.
      return;
    }
    if (this.elements.root.hidden) this.elements.root.hidden = false;

    // Deduplicated, order-preserving interface list for this tick. A tick may
    // carry the same interface twice (server fallback); only the first
    // occurrence is kept so the selector stays stable.
    const list: string[] = [];
    const seen = new Set<string>();
    for (const sample of samples) {
      if (seen.has(sample.iface)) continue;
      seen.add(sample.iface);
      list.push(sample.iface);
    }
    this.netIfaceList = list;

    // Resolve the selected interface: keep the user's choice while it is still
    // present, otherwise fall back to eth0 (or the first interface in order).
    const previousSelection = this.netSelectedIface;
    if (this.netSelectedIface === null || !this.netIfaceList.includes(this.netSelectedIface)) {
      this.netSelectedIface = this.netIfaceList.includes('eth0') ? 'eth0' : this.netIfaceList[0];
    }
    if (this.netSelectedIface !== previousSelection) {
      // Interface changed (user switch or automatic fallback): a fresh baseline
      // prevents a bogus one-shot rate spike across different counters.
    this.resetNetworkBaseline();
    }

    // Prune baselines for interfaces that disappeared (e.g. cable unplugged).
    for (const iface of this.netBaselines.keys()) {
      if (!this.netIfaceList.includes(iface)) this.netBaselines.delete(iface);
    }

    const selected = this.netSelectedIface;
    const sample = samples.find((entry) => entry.iface === selected);
    if (!sample) {
      // The selected interface is absent from this tick (mid-switch); keep the
      // current UI until the next tick provides it again.
      return;
    }

    const baseline = this.netBaselines.get(selected);
    if (!baseline) {
      // First sample for the selected interface: stash the counters and
      // timestamp; rate and sparkline both show zero until we have a second
      // sample to diff against.
      this.netBaselines.set(selected, { rx: sample.rxBytes, tx: sample.txBytes, ts: timestamp });
    this.drawNetworkSparkline();
      this.elements.rateUp.textContent = `↑ ${this.formatNetworkRate(0)}`;
      this.elements.rateDown.textContent = `↓ ${this.formatNetworkRate(0)}`;
    this.updateNetworkIfaceLabel();
      return;
    }

    // `timestamp` is in milliseconds; clamp to a tiny positive value so a
    // pathological zero/negative delta (rare clock skew) cannot divide-by-zero
    // or produce an infinite rate.
    const deltaSeconds = Math.max(0.001, (timestamp - baseline.ts) / 1000);
    const deltaRx = Math.max(0, sample.rxBytes - baseline.rx);
    const deltaTx = Math.max(0, sample.txBytes - baseline.tx);
    const rxRate = deltaRx / deltaSeconds;
    const txRate = deltaTx / deltaSeconds;
    this.netBaselines.set(selected, { rx: sample.rxBytes, tx: sample.txBytes, ts: timestamp });
    // Use the larger of the two rates as the sparkline magnitude so a
    // quiescent direction doesn't make the chart look half-dead.
    const magnitude = Math.max(rxRate, txRate);
    this.netSpark[this.netSparkIdx] = magnitude;
    this.netSparkIdx = (this.netSparkIdx + 1) % NET_SPARK_POINTS;
    if (this.netSparkFilled < NET_SPARK_POINTS) this.netSparkFilled += 1;
  this.drawNetworkSparkline();
    // `↑` = upload (tx), `↓` = download (rx) — match the toolbar arrow convention.
    this.elements.rateUp.textContent = `↑ ${this.formatNetworkRate(txRate)}`;
    this.elements.rateDown.textContent = `↓ ${this.formatNetworkRate(rxRate)}`;
  this.updateNetworkIfaceLabel();
  }

    redraw(): void {
    this.drawNetworkSparkline();
  }

  reset(): void {
    // Idempotent: only touch the DOM / state if the block is currently visible
    // or still carries live state, so repeated resets (one per
    // processManager.reset() call site) are cheap.
    if (this.elements.root.hidden && this.netSelectedIface === null && this.netBaselines.size === 0) return;
    this.elements.root.hidden = true;
    this.netIfaceList = [];
    this.netSelectedIface = null;
    const select = this.elements.select;
    select.replaceChildren();
    select.hidden = true;
    // Restore the default single-card presentation: the plain-text label is
    // visible again and the select is hidden, so a fresh session starts from a
    // clean state regardless of the previous multi-card visibility toggle.
    this.elements.iface.hidden = false;
    this.elements.iface.textContent = '-';
  this.resetNetworkBaseline();
  }
}
