import type { CloudHost, HostStatusScope } from '../../../../src/shared/host-contracts';
import { bilingual } from '../../shared/i18n.ts';
import {
  HostStatusAlertTracker, loadStatusAlertsEnabled, saveStatusAlertsEnabled, statusAlertNotification,
} from './status-alerts';

export interface HostAlertsDependencies {
  root: HTMLElement;
  authenticated(): boolean;
  notice(message: string): void;
}

/** 首页离线提醒：保存浏览器偏好，并把连续离线事件转成系统通知。 */
export class HostAlertsController {
  private readonly tracker = new HostStatusAlertTracker();
  private readonly button: HTMLButtonElement;
  private enabled = false;

  constructor(private readonly deps: HostAlertsDependencies) {
    this.button = deps.root.querySelector<HTMLButtonElement>('#status-alerts-toggle')!;
    this.button.addEventListener('click', () => void this.toggle());
    const stored = loadStatusAlertsEnabled();
    this.enabled = stored && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    if (stored && !this.enabled) saveStatusAlertsEnabled(false);
    this.updateButton();
  }

  prune(hostIds: Set<string>): void {
    this.tracker.prune(hostIds);
  }

  reset(): void {
    this.tracker.reset();
  }

  observe(
    host: CloudHost,
    signature: string,
    state: 'online' | 'offline' | 'unknown',
    scope?: HostStatusScope,
    detail?: string,
  ): void {
    if (!this.enabled) return;
    const event = this.tracker.observe({
      hostId: host.id, hostName: host.name, state, signature,
      ...(scope ? { scope } : {}), ...(detail ? { detail } : {}),
    });
    if (!event) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const payload = statusAlertNotification(event);
      const notification = new Notification(payload.title, { body: payload.body, tag: payload.tag });
      notification.onclick = () => { window.focus(); notification.close(); };
    } catch { /* 浏览器限制通知时忽略，不影响状态显示。 */ }
  }

  async toggle(): Promise<void> {
    if (!this.deps.authenticated()) return;
    if (this.enabled) {
      this.enabled = false;
      this.tracker.reset();
      saveStatusAlertsEnabled(false);
      this.updateButton();
      this.deps.notice(bilingual('已关闭离线提醒。', "Offline alerts turned off."));
      return;
    }
    if (typeof Notification === 'undefined') {
      this.deps.notice(bilingual('当前浏览器不支持系统通知，无法启用离线提醒。', "This browser does not support system notifications, so offline alerts cannot be enabled."));
      return;
    }
    let permission: NotificationPermission = Notification.permission;
    if (permission === 'default') {
      try { permission = await Notification.requestPermission(); }
      catch { permission = 'denied'; }
    }
    if (!this.deps.authenticated()) return;
    if (permission !== 'granted') {
      this.deps.notice(permission === 'denied'
        ? bilingual('浏览器已拒绝通知权限，请在站点设置中允许通知后重试。', "Browser notifications are blocked. Allow notifications in site settings and try again.")
        : bilingual('未授予通知权限，离线提醒未启用。', "Notification permission was not granted; offline alerts are disabled."));
      this.updateButton();
      return;
    }
    this.tracker.reset();
    this.enabled = true;
    saveStatusAlertsEnabled(true);
    this.updateButton();
    this.deps.notice(bilingual('已开启离线提醒：连续两次探测离线后通过浏览器通知提示，恢复时也会提示。', "Offline alerts enabled: you will be notified after two consecutive failed probes and again when the host recovers."));
  }

  private updateButton(): void {
    this.button.setAttribute('aria-pressed', String(this.enabled));
    this.button.textContent = this.enabled ? bilingual('离线提醒：开', "Offline alerts: on") : bilingual('离线提醒：关', "Offline alerts: off");
    this.button.title = bilingual('浏览器本地通知：连续两次探测离线才提醒，复用首页现有按需检测，不增加后台任务', "Browser notifications only: alerts fire after two consecutive offline probes, reusing existing on-demand checks without background tasks");
  }
}
