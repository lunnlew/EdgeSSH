import {
  auditActionLabel, auditTargetLabel,
} from './audit-format';
import {
  disableSecurityOtp, enableSecurityOtp, listAudit, securityOtpStatus, startSecurityOtpSetup,
  type AuditEntry, type SecurityOtpStatus,
} from '../../shared/cloud-api';
import { clearStepUpToken } from '../../shared/step-up';
import '../../shared/security.css';

type TargetResolver = (targetType: string, targetId: string | null) => string | null;

function formatAuditTime(createdAt: number): string {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function describeOtpStatus(status: SecurityOtpStatus): string {
  if (!status.enabled) return '未启用 · 敏感操作仅要求管理员登录。启用后需输入身份验证器中的 6 位动态验证码。';
  const enabledAt = status.enabledAt && Number.isFinite(status.enabledAt) ? `（${formatAuditTime(status.enabledAt)} 启用）` : '';
  return `已启用${enabledAt} · 敏感操作需要 6 位动态验证码，验证通过后 5 分钟内免重复输入。`;
}

export class SecurityDialog {
  readonly root: HTMLDialogElement;
  private readonly resolveTarget: TargetResolver;
  private generation = 0;
  private actionBusy = false;
  private otpEnabled = false;
  private setupSecret = '';

  constructor(resolveTarget: TargetResolver) {
    this.resolveTarget = resolveTarget;
    const root = document.createElement('dialog');
    this.root = root;
    root.id = 'security-dialog';
    root.className = 'host-dialog security-dialog';
    root.setAttribute('aria-labelledby', 'security-dialog-title');
    root.innerHTML = `
      <div class="dialog-heading"><div><p class="home-eyebrow">SECURITY &amp; AUDIT</p><h2 id="security-dialog-title">安全与审计</h2></div><button type="button" class="home-button" id="close-security-dialog" aria-label="关闭">×</button></div>
      <p class="dialog-intro">可选启用 TOTP 二次验证，保护查看凭据、导出私钥、删除主机或密钥等敏感操作；下方同时展示账号最近的敏感操作记录。</p>
      <section class="security-section" aria-labelledby="security-otp-title">
        <div class="security-section-head"><h3 id="security-otp-title">TOTP 二次验证</h3></div>
        <p id="security-otp-status" class="security-status" role="status">正在读取二次验证状态…</p>
        <p id="security-otp-message" class="backup-status" role="status" hidden></p>
        <div id="security-otp-disabled" class="security-actions" hidden>
          <button type="button" class="home-button primary" id="security-otp-setup-button">设置二次验证</button>
        </div>
        <div id="security-otp-setup" hidden>
          <p class="credential-help">在身份验证器（Google Authenticator、1Password、Microsoft Authenticator 等）中添加以下 Base32 密钥，或复制 otpauth 链接。密钥只显示一次，请立即保存。</p>
          <span class="security-secret" id="security-otp-secret" aria-label="TOTP 密钥"></span>
          <span class="security-secret" id="security-otp-uri" aria-label="otpauth 链接"></span>
          <div class="host-form-grid">
            <label class="wide">身份验证器中的 6 位验证码<input id="security-otp-enable-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字"></label>
          </div>
          <div class="dialog-actions"><button type="button" class="home-button" id="security-otp-setup-cancel">取消</button><button type="button" class="home-button primary" id="security-otp-enable-button">启用二次验证</button></div>
        </div>
        <div id="security-otp-enabled" hidden>
          <div class="host-form-grid">
            <label class="wide">当前 6 位验证码（用于关闭二次验证）<input id="security-otp-disable-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字"></label>
          </div>
          <div class="security-actions"><button type="button" class="home-button" id="security-otp-disable-button">关闭二次验证</button></div>
        </div>
        <p class="credential-help">验证码连续错误 5 次将锁定 5 分钟。TOTP 密钥由 Worker 加密后保存在 D1；验证状态仅缓存在当前页面内存中，不会增加定时任务或日志写入。</p>
      </section>
      <section class="security-section" aria-labelledby="audit-log-title">
        <div class="security-section-head"><h3 id="audit-log-title">敏感操作审计</h3><button type="button" class="home-text-button" id="audit-refresh">刷新 ↻</button></div>
        <p id="audit-status" class="security-status" role="status">正在加载审计记录…</p>
        <div id="audit-list" class="audit-list" role="list"></div>
        <p class="credential-help">仅记录操作类型、目标类型/ID 与时间，不保存密码、私钥、命令或 IP；每个管理员账号最多保留最近 200 条。打开本面板或刷新时才读取。</p>
      </section>`;
    this.bind();
  }

  get open(): boolean { return this.root.open; }

  openDialog(): void {
    if (this.root.open) return;
    this.generation++;
    this.actionBusy = false;
    this.setupSecret = '';
    this.resetMessages();
    this.get('#security-otp-setup').hidden = true;
    this.get('#security-otp-disabled').hidden = true;
    this.get('#security-otp-enabled').hidden = true;
    this.get('#security-otp-secret').textContent = '';
    this.get('#security-otp-uri').textContent = '';
    this.input('#security-otp-enable-code').value = '';
    this.input('#security-otp-disable-code').value = '';
    this.setStatus('#security-otp-status', '正在读取二次验证状态…');
    this.setStatus('#audit-status', '正在加载审计记录…');
    this.get('#audit-list').replaceChildren();
    this.root.showModal();
    const generation = this.generation;
    void this.loadOtpStatus(generation);
    void this.loadAudit(generation);
  }

  close(): void {
    if (!this.root.open || this.actionBusy) return;
    this.root.close();
  }

  private input(selector: string): HTMLInputElement { return this.root.querySelector<HTMLInputElement>(selector)!; }
  private get(selector: string): HTMLElement { return this.root.querySelector<HTMLElement>(selector)!; }

  private bind(): void {
    const root = this.root;
    root.querySelector('#close-security-dialog')!.addEventListener('click', () => this.close());
    root.addEventListener('cancel', (event) => { if (this.actionBusy) event.preventDefault(); });
    root.addEventListener('click', (event) => { if (event.target === root && !this.actionBusy) this.close(); });
    root.addEventListener('close', () => {
      this.generation++;
      this.actionBusy = false;
      this.setupSecret = '';
      this.get('#security-otp-setup').hidden = true;
      this.get('#security-otp-secret').textContent = '';
      this.get('#security-otp-uri').textContent = '';
      this.input('#security-otp-enable-code').value = '';
      this.input('#security-otp-disable-code').value = '';
      this.resetMessages();
    });
    root.querySelector('#security-otp-setup-button')!.addEventListener('click', () => void this.startSetup());
    root.querySelector('#security-otp-setup-cancel')!.addEventListener('click', () => this.cancelSetup());
    root.querySelector('#security-otp-enable-button')!.addEventListener('click', () => void this.enable());
    root.querySelector('#security-otp-disable-button')!.addEventListener('click', () => void this.disable());
    root.querySelector('#audit-refresh')!.addEventListener('click', () => { if (!this.actionBusy) void this.loadAudit(this.generation); });
    for (const input of root.querySelectorAll<HTMLInputElement>('#security-otp-enable-code, #security-otp-disable-code')) {
      input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 6); });
    }
  }

  private setStatus(selector: string, message: string): void {
    const node = this.get(selector);
    node.textContent = message;
  }

  private setMessage(message: string, tone?: 'success' | 'error'): void {
    const node = this.get('#security-otp-message');
    node.textContent = message;
    node.classList.toggle('is-success', tone === 'success');
    node.classList.toggle('is-error', tone === 'error');
    node.hidden = !message;
  }

  private resetMessages(): void {
    this.setMessage('');
    const status = this.get('#security-otp-status');
    status.classList.remove('is-enabled');
    this.setStatus('#audit-status', '');
    const auditStatus = this.get('#audit-status');
    auditStatus.hidden = false;
  }

  private setActionBusy(disabled: boolean): void {
    this.actionBusy = disabled;
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      '#close-security-dialog, #security-otp-setup-button, #security-otp-setup-cancel, #security-otp-enable-button, #security-otp-disable-button, #audit-refresh',
    )) button.disabled = disabled;
    for (const input of this.root.querySelectorAll<HTMLInputElement>('#security-otp-enable-code, #security-otp-disable-code')) input.disabled = disabled;
  }

  private applyOtpStatus(status: SecurityOtpStatus): void {
    this.otpEnabled = status.enabled;
    const node = this.get('#security-otp-status');
    node.textContent = describeOtpStatus(status);
    node.classList.toggle('is-enabled', status.enabled);
    this.get('#security-otp-disabled').hidden = status.enabled;
    this.get('#security-otp-enabled').hidden = !status.enabled;
    if (status.enabled) {
      this.hideSetup();
    }
  }

  private hideSetup(): void {
    this.setupSecret = '';
    this.get('#security-otp-setup').hidden = true;
    this.get('#security-otp-secret').textContent = '';
    this.get('#security-otp-uri').textContent = '';
    this.input('#security-otp-enable-code').value = '';
  }

  private cancelSetup(): void {
    if (this.actionBusy) return;
    this.hideSetup();
    this.get('#security-otp-disabled').hidden = this.otpEnabled;
    this.setMessage('');
    this.get('#security-otp-setup-button').focus();
  }

  private async loadOtpStatus(generation: number): Promise<void> {
    try {
      const status = await securityOtpStatus();
      if (generation !== this.generation || !this.root.open) return;
      this.applyOtpStatus(status);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setStatus('#security-otp-status', error instanceof Error ? error.message : '二次验证状态读取失败。');
    }
  }

  private async startSetup(): Promise<void> {
    if (this.actionBusy) return;
    this.setActionBusy(true);
    this.setMessage('');
    this.get('#security-otp-status').textContent = '正在生成 TOTP 密钥…';
    try {
      const setup = await startSecurityOtpSetup();
      if (!this.root.open) return;
      this.setupSecret = setup.secret;
      this.get('#security-otp-secret').textContent = setup.secret;
      this.get('#security-otp-uri').textContent = setup.uri;
      this.setStatus('#security-otp-status', '等待验证：请将密钥添加到身份验证器，并输入当前的 6 位验证码。');
      this.get('#security-otp-disabled').hidden = true;
      this.get('#security-otp-setup').hidden = false;
      this.setActionBusy(false);
      this.input('#security-otp-enable-code').focus();
    } catch (error) {
      this.setActionBusy(false);
      if (!this.root.open) return;
      this.setStatus('#security-otp-status', '');
      this.setMessage(error instanceof Error ? error.message : '无法生成 TOTP 密钥，请重试。', 'error');
    }
  }

  private async enable(): Promise<void> {
    if (this.actionBusy) return;
    const code = this.input('#security-otp-enable-code').value.trim();
    if (!this.setupSecret) { this.setMessage('请先点击「设置二次验证」生成密钥。', 'error'); return; }
    if (!/^\d{6}$/.test(code)) { this.setMessage('请输入身份验证器中的 6 位数字验证码。', 'error'); this.input('#security-otp-enable-code').focus(); return; }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setMessage('');
    try {
      const status = await enableSecurityOtp(this.setupSecret, code);
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.hideSetup();
      this.applyOtpStatus(status);
      this.setMessage('二次验证已启用。后续敏感操作会要求输入动态验证码。', 'success');
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setMessage(error instanceof Error ? error.message : '启用二次验证失败，请重试。', 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async disable(): Promise<void> {
    if (this.actionBusy) return;
    const code = this.input('#security-otp-disable-code').value.trim();
    if (!/^\d{6}$/.test(code)) { this.setMessage('请输入当前 6 位验证码以关闭二次验证。', 'error'); this.input('#security-otp-disable-code').focus(); return; }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setMessage('');
    try {
      const status = await disableSecurityOtp(code);
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.input('#security-otp-disable-code').value = '';
      this.applyOtpStatus(status);
      this.setMessage('二次验证已关闭，敏感操作仅要求管理员登录。', 'success');
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setMessage(error instanceof Error ? error.message : '关闭二次验证失败，请重试。', 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async loadAudit(generation: number): Promise<void> {
    const status = this.get('#audit-status');
    status.hidden = false;
    status.textContent = '正在加载审计记录…';
    try {
      const data = await listAudit();
      if (generation !== this.generation || !this.root.open) return;
      this.renderAudit(data.entries);
      status.textContent = data.entries.length ? `最近 ${data.entries.length} 条记录（最多保留 ${data.limit} 条）` : '暂无审计记录。';
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      status.textContent = error instanceof Error ? error.message : '审计记录加载失败，请重试。';
    }
  }

  private renderAudit(entries: AuditEntry[]): void {
    const list = this.get('#audit-list');
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('p');
      empty.className = 'audit-empty';
      empty.textContent = '暂无敏感操作记录。';
      list.append(empty);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'audit-entry';
      row.setAttribute('role', 'listitem');
      row.dataset.action = entry.action;
      const main = document.createElement('div');
      main.className = 'audit-entry-main';
      const action = document.createElement('strong');
      action.textContent = auditActionLabel(entry.action);
      const time = document.createElement('time');
      time.dateTime = Number.isFinite(entry.createdAt) ? new Date(entry.createdAt).toISOString() : '';
      time.textContent = formatAuditTime(entry.createdAt);
      main.append(action, time);
      const target = document.createElement('span');
      target.className = 'audit-entry-target';
      const resolved = entry.targetId ? this.resolveTarget(entry.targetType, entry.targetId) : null;
      target.textContent = auditTargetLabel(entry.targetType, entry.targetId, resolved);
      if (entry.targetId) target.title = `${entry.targetType}:${entry.targetId}`;
      row.append(main, target);
      list.append(row);
    }
  }
}
