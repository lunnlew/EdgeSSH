const PING_INTERVAL_MS = 25_000;

/** 会话在线时长计时与周期性 ping；不含连接状态或 socket 所有权。 */
export class SessionTimers {
  private startedAt = 0;
  private uptimeTimer: number | null = null;
  private pingTimer: number | null = null;
  private readonly uptimeElement: HTMLElement;
  private readonly sendPing: () => void;

  constructor(uptimeElement: HTMLElement, sendPing: () => void) {
    this.uptimeElement = uptimeElement;
    this.sendPing = sendPing;
  }

  update(): void {
    if (!this.startedAt) {
      this.uptimeElement.textContent = '00:00';
      return;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainder = seconds % 60;
    this.uptimeElement.textContent = hours > 0
      ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  }

  start(): void {
    this.stop();
    this.startedAt = Date.now();
    this.update();
    this.uptimeTimer = window.setInterval(() => this.update(), 1_000);
    this.pingTimer = window.setInterval(() => this.sendPing(), PING_INTERVAL_MS);
  }

  stop(): void {
    if (this.uptimeTimer !== null) window.clearInterval(this.uptimeTimer);
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.uptimeTimer = null;
    this.pingTimer = null;
    this.startedAt = 0;
  }
}
