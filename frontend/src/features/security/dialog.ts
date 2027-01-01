import {
  AUDIT_ACTIONS, auditActionLabel, auditSourceLabel, auditTargetLabel,
} from './audit-format';
import { auditTimeRangeBounds, type AuditTimeRange } from '../../shared/audit-query';
import {
  AUDIT_PAGE_SIZE, createCliToken, disableSecurityOtp, enableSecurityOtp, fetchAuditExport,
  generateSecurityRecoveryCodes, listAudit, listCliTokens,
  registerSecurityPasskey, removeSecurityPasskey, revokeCliToken, revokeCurrentSession, securityOtpStatus,
  startSecurityOtpSetup, startSecurityPasskeyRegistration,
  type AuditEntry, type CliToken, type CliTokenAction,
  type SecurityOtpStatus, type SecurityPasskey, type SecurityRecoveryCodeStatus,
} from '../../shared/cloud-api';
import {
  fetchBackupSnapshot, listBackups, triggerBackup,
  type BackupJobSummary, type BackupListStatus,
} from './backup-api';
import {
  getPushStatus, registerPushSubscription, removePushSubscription,
  type PushStatus, type PushSubscriptionSummary,
} from './push-api';
import {
  currentPushSubscription, pushEndpointHash, pushSupported, subscribePush, unsubscribePush,
} from './push-browser';
import { bilingual } from '../../shared/i18n.ts';
import { clearStepUpToken } from '../../shared/step-up';
import { createPasskeyCredential, passkeyErrorMessage } from '../../shared/webauthn';
import '../../shared/security.css';
import { securityDialogTemplate } from './view';
import { formatTokenLastUsed, formatTokenTime } from './token-format';

type TargetResolver = (targetType: string, targetId: string | null) => string | null;
interface HostOption { id: string; name: string }
export interface SecurityDialogOptions {
  provider?: () => string;
  hosts?: () => HostOption[];
}

const CLI_ACTION_LABELS: Record<CliTokenAction, string> = {
  read: bilingual('读取主机', "Read hosts"),
  connect: bilingual('终端/转发', "Terminal / forwarding"),
  exec: bilingual('命令执行', "Command execution"),
  sftp: bilingual('文件传输', "File transfer"),
  credentials: bilingual('读取主机凭据', "Read host credentials"),
  manage: bilingual('全部管理', "Full management"),
};

function formatAuditTime(createdAt: number): string {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function describeOtpStatus(status: SecurityOtpStatus): string {
  if (!status.enabled) return bilingual('未启用 · 敏感操作仅要求管理员登录。启用后需输入身份验证器中的 6 位动态验证码。', "Disabled · sensitive actions only require an administrator sign-in. When enabled, a 6-digit code from your authenticator is required.");
  const enabledAt = status.enabledAt && Number.isFinite(status.enabledAt)
    ? bilingual(`（${formatAuditTime(status.enabledAt)} 启用）`, ` (enabled ${formatAuditTime(status.enabledAt)})`)
    : '';
  return bilingual(`已启用${enabledAt} · 敏感操作需要 6 位动态验证码，验证通过后 5 分钟内免重复输入。`, `Enabled${enabledAt} · sensitive actions require a 6-digit code; after verification, you are exempt for 5 minutes.`);
}

export class SecurityDialog {
  readonly root: HTMLDialogElement;
  private readonly resolveTarget: TargetResolver;
  private readonly provider: () => string;
  private readonly hosts: () => HostOption[];
  private generation = 0;
  private actionBusy = false;
  private otpEnabled = false;
  private setupSecret = '';
  private passkeys: SecurityPasskey[] = [];
  private recoveryCodes: string[] = [];
  private createdToken = '';
  private auditEntries: AuditEntry[] = [];
  private auditNextOffset: number | null = null;
  private auditRequestId = 0;
  private backupJobs: BackupJobSummary[] = [];
  private pushStatus: PushStatus | null = null;
  private browserPushHash: string | null = null;

  constructor(resolveTarget: TargetResolver, options: SecurityDialogOptions = {}) {
    this.resolveTarget = resolveTarget;
    this.provider = options.provider ?? (() => 'github');
    this.hosts = options.hosts ?? (() => []);
    const root = document.createElement('dialog');
    this.root = root;
    root.id = 'security-dialog';
    root.className = 'host-dialog security-dialog';
    root.setAttribute('aria-labelledby', 'security-dialog-title');
    root.innerHTML = securityDialogTemplate();
    this.populateAuditActions();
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
    this.resetCliTokenForm();
    this.resetTokenDisplay();
    this.resetPasskeyView();
    this.resetRecoveryView();
    this.resetPushView();
    const webLogin = this.provider() === 'github' || this.provider() === 'oidc';
    this.get('#session-revoke-github').hidden = !webLogin;
    this.get('#session-revoke-access').hidden = webLogin;
    this.resetAuditView();
    this.setStatus('#audit-status', bilingual('正在加载审计记录…', "Loading audit entries…"));
    this.get('#audit-list').replaceChildren();
    this.resetBackupView();
    this.root.showModal();
    const generation = this.generation;
    void this.loadOtpStatus(generation);
    void this.loadAudit(generation);
    void this.loadCliTokens(generation);
    void this.loadBackups(generation);
    void this.loadPush(generation);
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
      this.resetTokenDisplay();
      this.resetPasskeyView();
      this.resetRecoveryView();
      this.resetPushView();
      this.resetMessages();
      this.auditRequestId++;
      this.auditEntries = [];
      this.auditNextOffset = null;
    });
    root.querySelector('#security-otp-setup-button')!.addEventListener('click', () => void this.startSetup());
    root.querySelector('#security-otp-setup-cancel')!.addEventListener('click', () => this.cancelSetup());
    root.querySelector('#security-otp-enable-button')!.addEventListener('click', () => void this.enable());
    root.querySelector('#security-otp-disable-button')!.addEventListener('click', () => void this.disable());
    root.querySelector('#security-passkey-register-button')!.addEventListener('click', () => void this.registerPasskey());
    root.querySelector('#security-recovery-generate-button')!.addEventListener('click', () => void this.generateRecoveryCodes());
    root.querySelector('#security-recovery-copy')!.addEventListener('click', () => void this.copyRecoveryCodes());
    root.querySelector('#security-recovery-download')!.addEventListener('click', () => this.downloadRecoveryCodes());
    root.querySelector('#session-revoke-button')!.addEventListener('click', () => void this.revokeSession());
    root.querySelector('#push-refresh')!.addEventListener('click', () => { if (!this.actionBusy) void this.loadPush(this.generation); });
    root.querySelector('#push-subscribe-button')!.addEventListener('click', () => void this.subscribeBrowserPush());
    root.querySelector('#push-unsubscribe-button')!.addEventListener('click', () => void this.unsubscribeBrowserPush());
    root.querySelector('#push-list')!.addEventListener('click', (event) => {
      const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>('.push-remove') : null;
      if (target && !this.actionBusy) void this.removeServerPush(target.dataset.id ?? '');
    });
    root.querySelector('#audit-refresh')!.addEventListener('click', () => { if (!this.actionBusy) void this.loadAudit(this.generation); });
    root.querySelector('#audit-filter-action')!.addEventListener('change', () => this.onAuditFilterChange());
    root.querySelector('#audit-filter-range')!.addEventListener('change', () => this.onAuditFilterChange());
    root.querySelector('#audit-filter-from')!.addEventListener('change', () => this.onAuditFilterChange());
    root.querySelector('#audit-filter-to')!.addEventListener('change', () => this.onAuditFilterChange());
    root.querySelector('#audit-export-csv')!.addEventListener('click', () => void this.exportAudit('csv'));
    root.querySelector('#audit-export-json')!.addEventListener('click', () => void this.exportAudit('json'));
    root.querySelector('#audit-load-more')!.addEventListener('click', () => { if (!this.actionBusy) void this.loadAudit(this.generation, true); });
    root.querySelector('#cli-token-refresh')!.addEventListener('click', () => { if (!this.actionBusy) void this.refreshCliTokens(); });
    root.querySelector('#cli-token-form')!.addEventListener('submit', (event) => { event.preventDefault(); void this.createToken(); });
    root.querySelector('#cli-token-copy')!.addEventListener('click', () => void this.copyCreatedToken());
    root.querySelector('#backup-jobs-refresh')!.addEventListener('click', () => { if (!this.actionBusy) void this.loadBackups(this.generation); });
    root.querySelector('#backup-trigger-button')!.addEventListener('click', () => void this.triggerBackupNow());
    root.querySelector('#backup-jobs-list')!.addEventListener('click', (event) => {
      const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>('.backup-download') : null;
      if (target && !this.actionBusy) void this.downloadBackup(target.dataset.id ?? '');
    });
    root.querySelector('[data-cli-action="manage"]')!.addEventListener('change', () => this.applyManageConstraint());
    for (const radio of root.querySelectorAll<HTMLInputElement>('input[name="cli-token-host-scope"]')) {
      radio.addEventListener('change', () => this.updateHostScope());
    }
    for (const input of root.querySelectorAll<HTMLInputElement>('#security-otp-enable-code, #security-otp-disable-code')) {
      input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 6); });
    }
  }

  private setStatus(selector: string, message: string): void {
    const node = this.get(selector);
    node.textContent = message;
  }

  private setMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#security-otp-message', message, tone);
  }

  private setTokenMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#cli-token-message', message, tone);
  }

  private setSessionMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#session-revoke-message', message, tone);
  }

  private setPasskeyMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#security-passkey-message', message, tone);
  }

  private setRecoveryMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#security-recovery-message', message, tone);
  }

  private setBackupMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#backup-jobs-message', message, tone);
  }

  private setPushMessage(message: string, tone?: 'success' | 'error'): void {
    this.setMessageNode('#push-message', message, tone);
  }

  private setMessageNode(selector: string, message: string, tone?: 'success' | 'error'): void {
    const node = this.get(selector);
    node.textContent = message;
    node.classList.toggle('is-success', tone === 'success');
    node.classList.toggle('is-error', tone === 'error');
    node.hidden = !message;
  }

  private resetMessages(): void {
    this.setMessage('');
    this.setTokenMessage('');
    this.setSessionMessage('');
    this.setPasskeyMessage('');
    this.setRecoveryMessage('');
    this.setBackupMessage('');
    this.setPushMessage('');
    const status = this.get('#security-otp-status');
    status.classList.remove('is-enabled');
    this.get('#security-passkey-status').classList.remove('is-enabled');
    this.get('#security-recovery-status').classList.remove('is-enabled');
    this.setStatus('#audit-status', '');
    const auditStatus = this.get('#audit-status');
    auditStatus.hidden = false;
    this.setStatus('#cli-tokens-status', '');
  }

  private setActionBusy(disabled: boolean): void {
    this.actionBusy = disabled;
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      '#close-security-dialog, #security-otp-setup-button, #security-otp-setup-cancel, #security-otp-enable-button, #security-otp-disable-button, #security-passkey-register-button, #security-recovery-generate-button, #security-recovery-copy, #security-recovery-download, .security-passkey-remove, #session-revoke-button, #push-refresh, #push-subscribe-button, #push-unsubscribe-button, .push-remove, #audit-refresh, #audit-export-csv, #audit-export-json, #audit-load-more, #cli-token-refresh, #cli-token-create-button, #cli-token-copy, #backup-jobs-refresh, #backup-trigger-button, .backup-download, .cli-token-revoke',
    )) button.disabled = disabled;
    for (const input of this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      '#security-otp-enable-code, #security-otp-disable-code, #security-passkey-name, #audit-filter-action, #audit-filter-range, #audit-filter-from, #audit-filter-to, #cli-token-name, #cli-token-days, input[name="cli-token-host-scope"], #cli-token-hosts input, [data-cli-action]',
    )) input.disabled = disabled;
    if (!disabled) {
      this.actionCheckbox('read').disabled = true;
      this.applyManageConstraint();
      this.updateHostScope();
    }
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
    this.renderPasskeys(Array.isArray(status.passkeys) ? status.passkeys : []);
    this.renderRecoveryStatus(status.recoveryCodes ?? { enabled: false, total: 0, remaining: 0 });
  }

  private resetPasskeyView(): void {
    this.passkeys = [];
    this.input('#security-passkey-name').value = '';
    this.renderPasskeys([]);
    this.setStatus('#security-passkey-status', bilingual('正在读取 Passkey 状态…', "Loading passkey status…"));
    this.get('#security-passkey-status').classList.remove('is-enabled');
  }

  private resetRecoveryView(): void {
    this.recoveryCodes = [];
    this.renderRecoveryCodes();
    this.setStatus('#security-recovery-status', bilingual('正在读取恢复码状态…', "Loading recovery code status…"));
    this.get('#security-recovery-status').classList.remove('is-enabled');
  }

  private renderPasskeys(passkeys: SecurityPasskey[]): void {
    this.passkeys = passkeys;
    const status = this.get('#security-passkey-status');
    status.classList.toggle('is-enabled', passkeys.length > 0);
    status.textContent = passkeys.length
      ? bilingual(`已注册 ${passkeys.length} 个 Passkey · 登录与敏感操作可使用 Passkey 验证。`, `${passkeys.length} passkey${passkeys.length === 1 ? '' : 's'} registered · Passkeys can verify sign-in and sensitive actions.`)
      : bilingual('未注册 Passkey · 注册后登录将要求 Passkey、TOTP 或恢复码二次验证。', "No passkeys registered · after registering, sign-in requires a passkey, TOTP or recovery code as a second factor.");
    const list = this.get('#security-passkey-list');
    list.replaceChildren();
    if (!passkeys.length) {
      const empty = document.createElement('p');
      empty.className = 'audit-empty';
      empty.textContent = bilingual('尚未注册 Passkey。', "No passkeys registered yet.");
      list.append(empty);
      return;
    }
    for (const passkey of passkeys) {
      const row = document.createElement('div');
      row.className = 'cli-token-entry security-passkey-entry';
      row.setAttribute('role', 'listitem');
      row.dataset.id = passkey.id;
      const head = document.createElement('div');
      head.className = 'cli-token-entry-head';
      const name = document.createElement('strong');
      name.textContent = passkey.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'home-text-button security-passkey-remove';
      remove.textContent = bilingual('移除', "Remove");
      remove.title = bilingual(`移除 Passkey「${passkey.name}」`, `Remove passkey "${passkey.name}"`);
      remove.disabled = this.actionBusy;
      remove.addEventListener('click', () => void this.removePasskey(passkey));
      head.append(name, remove);
      const created = document.createElement('div');
      created.className = 'cli-token-entry-created';
      created.textContent = bilingual(`创建于 ${formatTokenTime(passkey.createdAt)}`, `Created ${formatTokenTime(passkey.createdAt)}`);
      const used = document.createElement('div');
      used.className = 'cli-token-entry-used';
      used.textContent = passkey.lastUsedAt
        ? bilingual(`上次使用：${formatTokenTime(passkey.lastUsedAt)}`, `Last used: ${formatTokenTime(passkey.lastUsedAt)}`)
        : bilingual('尚未使用', "Never used");
      row.append(head, created, used);
      list.append(row);
    }
  }

  private renderRecoveryStatus(status: SecurityRecoveryCodeStatus): void {
    const node = this.get('#security-recovery-status');
    const enabled = Boolean(status.enabled) && status.total > 0;
    node.classList.toggle('is-enabled', enabled && status.remaining > 0);
    node.textContent = enabled
      ? bilingual(`已生成 ${status.total} 个恢复码，剩余 ${status.remaining} 个可用。`, `${status.total} recovery codes generated, ${status.remaining} remaining.`)
      : bilingual('尚未生成恢复码。', "No recovery codes generated yet.");
  }

  private renderRecoveryCodes(): void {
    const wrap = this.get('#security-recovery-codes-wrap');
    const container = this.get('#security-recovery-codes');
    container.replaceChildren();
    wrap.hidden = this.recoveryCodes.length === 0;
    for (const code of this.recoveryCodes) {
      const item = document.createElement('code');
      item.className = 'security-recovery-code';
      item.setAttribute('role', 'listitem');
      item.textContent = code;
      container.append(item);
    }
  }

  private async registerPasskey(): Promise<void> {
    if (this.actionBusy) return;
    const nameInput = this.input('#security-passkey-name');
    const name = nameInput.value.trim() || 'Passkey';
    if (name.length > 80) {
      this.setPasskeyMessage(bilingual('Passkey 名称不能超过 80 个字符。', "Passkey name cannot exceed 80 characters."), 'error');
      nameInput.focus();
      return;
    }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setPasskeyMessage('');
    this.setStatus('#security-passkey-status', bilingual('正在创建 Passkey…', "Creating passkey…"));
    try {
      const options = await startSecurityPasskeyRegistration();
      const credential = await createPasskeyCredential(options.publicKey);
      await registerSecurityPasskey({ challengeId: options.challengeId, name, credential });
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      nameInput.value = '';
      this.setPasskeyMessage(bilingual('Passkey 已注册。下次登录需使用 Passkey、TOTP 或恢复码完成二次验证。', "Passkey registered. Next sign-in will require a passkey, TOTP code or recovery code."), 'success');
      await this.loadOtpStatus(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setPasskeyMessage(passkeyErrorMessage(error, bilingual('注册 Passkey 失败，请重试。', "Failed to register the passkey. Please try again.")), 'error');
      await this.loadOtpStatus(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async removePasskey(passkey: SecurityPasskey): Promise<void> {
    if (this.actionBusy) return;
    if (!window.confirm(bilingual(`移除 Passkey「${passkey.name}」？该设备将无法再用于登录或二次验证。`, `Remove passkey "${passkey.name}"? This device can no longer be used for sign-in or verification.`))) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setPasskeyMessage('');
    try {
      const result = await removeSecurityPasskey(passkey.id);
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.setPasskeyMessage(
        result.remaining > 0
          ? bilingual(`Passkey「${passkey.name}」已移除。`, `Passkey "${passkey.name}" removed.`)
          : bilingual(`Passkey「${passkey.name}」已移除，已无注册 Passkey，登录将回退为普通 GitHub 登录。`, `Passkey "${passkey.name}" removed. No passkeys remain, so sign-in falls back to regular GitHub sign-in.`),
        'success',
      );
      await this.loadOtpStatus(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setPasskeyMessage(error instanceof Error ? error.message : bilingual('移除 Passkey 失败，请重试。', "Failed to remove the passkey. Please try again."), 'error');
      await this.loadOtpStatus(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async generateRecoveryCodes(): Promise<void> {
    if (this.actionBusy) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setRecoveryMessage('');
    try {
      const result = await generateSecurityRecoveryCodes();
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.recoveryCodes = Array.isArray(result.codes) ? result.codes : [];
      this.renderRecoveryCodes();
      this.setRecoveryMessage(bilingual('恢复码已生成，仅显示一次，请立即复制或下载保存。旧恢复码已作废。', "Recovery codes generated. They are shown only once; copy or download them now. Previous codes are invalid."), 'success');
      await this.loadOtpStatus(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setRecoveryMessage(error instanceof Error ? error.message : bilingual('生成恢复码失败，请重试。', "Failed to generate recovery codes. Please try again."), 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async copyRecoveryCodes(): Promise<void> {
    if (!this.recoveryCodes.length) return;
    try {
      await navigator.clipboard.writeText(this.recoveryCodes.join('\n'));
      if (!this.root.open) return;
      this.setRecoveryMessage(bilingual('恢复码已复制到剪贴板。', "Recovery codes copied to the clipboard."), 'success');
    } catch {
      if (!this.root.open) return;
      this.setRecoveryMessage(bilingual('无法访问剪贴板，请手动选中并复制。', "Clipboard unavailable. Select the text and copy it manually."), 'error');
    }
  }

  private downloadRecoveryCodes(): void {
    if (!this.recoveryCodes.length) return;
    const content = bilingual(`EdgeSSH 一次性恢复码\n每个恢复码只能使用一次，请妥善保存。\n\n${this.recoveryCodes.join('\n')}\n`, `EdgeSSH one-time recovery codes\nEach code can be used once; keep them safe.\n\n${this.recoveryCodes.join('\n')}\n`);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'edgessh-recovery-codes.txt';
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.setRecoveryMessage(bilingual('恢复码文件已下载。', "Recovery codes file downloaded."), 'success');
  }

  private hideSetup(): void {
    this.setupSecret = '';
    this.get('#security-otp-setup').hidden = true;
    this.get('#security-otp-secret').textContent = '';
    this.get('#security-otp-uri').textContent = '';
    this.input('#security-otp-enable-code').value = '';
  }

  private resetPushView(): void {
    this.pushStatus = null;
    this.browserPushHash = null;
    this.setStatus('#push-status', bilingual('正在读取 Web Push 状态…', "Loading Web Push status…"));
    this.get('#push-status').classList.remove('is-enabled');
    this.get('#push-unsupported').hidden = true;
    this.get('#push-actions').hidden = true;
    this.get('#push-list').replaceChildren();
  }

  private async loadPush(generation: number): Promise<void> {
    try {
      const status = await getPushStatus();
      let hash: string | null = null;
      if (pushSupported()) {
        try {
          const subscription = await currentPushSubscription();
          if (subscription) hash = await pushEndpointHash(subscription.endpoint);
        } catch {
          hash = null;
        }
      }
      if (generation !== this.generation || !this.root.open) return;
      this.browserPushHash = hash;
      this.renderPush(status, pushSupported());
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.pushStatus = null;
      this.get('#push-actions').hidden = true;
      this.get('#push-unsupported').hidden = true;
      this.setStatus('#push-status', error instanceof Error ? error.message : bilingual('Web Push 状态读取失败。', "Failed to load Web Push status."));
    }
  }

  private renderPush(status: PushStatus, supported: boolean): void {
    this.pushStatus = status;
    const statusNode = this.get('#push-status');
    const actions = this.get('#push-actions');
    const unsupported = this.get('#push-unsupported');
    const subscribe = this.root.querySelector<HTMLButtonElement>('#push-subscribe-button')!;
    const unsubscribeButton = this.root.querySelector<HTMLButtonElement>('#push-unsubscribe-button')!;
    const rows = Array.isArray(status.subscriptions) ? status.subscriptions : [];
    if (!status.enabled) {
      statusNode.classList.remove('is-enabled');
      statusNode.textContent = bilingual('未启用 · 服务端未配置 VAPID 密钥，不会发送任何推送请求。', "Disabled · VAPID keys are not configured on the server, so no push requests are sent.");
      unsupported.hidden = true;
      actions.hidden = true;
      this.get('#push-list').replaceChildren();
      return;
    }
    unsupported.hidden = supported;
    if (!supported) {
      statusNode.classList.remove('is-enabled');
      statusNode.textContent = bilingual('当前浏览器不支持 Web Push 或未在 HTTPS 安全上下文打开。', "This browser does not support Web Push or the page is not in a secure HTTPS context.");
      actions.hidden = true;
      this.renderPushList(rows);
      return;
    }
    const browserSubscribed = Boolean(this.browserPushHash);
    const hasServerRow = Boolean(this.browserPushHash && rows.some((row) => row.endpointHash === this.browserPushHash));
    statusNode.classList.toggle('is-enabled', browserSubscribed && hasServerRow);
    if (browserSubscribed && hasServerRow) {
      statusNode.textContent = bilingual(`本机已订阅并登记 · 已登记 ${rows.length}/${status.maxSubscriptions} 个设备订阅。`, `Subscribed on this device and registered · ${rows.length}/${status.maxSubscriptions} device subscriptions registered.`);
    } else if (browserSubscribed) {
      statusNode.textContent = bilingual('本机已有浏览器订阅但尚未登记到服务端，请点击「订阅推送通知」重新登记。', "This device has a browser subscription that is not registered with the server. Click \"Subscribe to push notifications\" to register it.");
    } else {
      statusNode.textContent = bilingual(`未订阅 · 已登记 ${rows.length}/${status.maxSubscriptions} 个设备订阅。`, `Not subscribed · ${rows.length}/${status.maxSubscriptions} device subscriptions registered.`);
    }
    actions.hidden = false;
    subscribe.hidden = browserSubscribed && hasServerRow;
    unsubscribeButton.hidden = !browserSubscribed;
    this.renderPushList(rows);
  }

  private renderPushList(rows: PushSubscriptionSummary[]): void {
    const list = this.get('#push-list');
    list.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'audit-empty';
      empty.textContent = bilingual('还没有登记任何设备订阅。', "No device subscriptions registered yet.");
      list.append(empty);
      return;
    }
    for (const row of rows) {
      const item = document.createElement('div');
      item.className = 'cli-token-entry';
      item.setAttribute('role', 'listitem');
      item.dataset.id = row.id;
      const head = document.createElement('div');
      head.className = 'cli-token-entry-head';
      const name = document.createElement('strong');
      name.textContent = `${row.endpointHost}${this.browserPushHash && row.endpointHash === this.browserPushHash ? bilingual('（本机）', ' (this device)') : ''}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'home-text-button push-remove';
      remove.textContent = bilingual('移除', "Remove");
      remove.dataset.id = row.id;
      remove.disabled = this.actionBusy;
      remove.title = bilingual('移除该设备的 Web Push 订阅', "Remove this device's Web Push subscription");
      head.append(name, remove);
      const meta = document.createElement('div');
      meta.className = 'cli-token-entry-created';
      meta.textContent = bilingual(`登记于 ${formatAuditTime(row.createdAt)} · 最近上报 ${formatAuditTime(row.lastSeenAt)}`, `Registered ${formatAuditTime(row.createdAt)} · last seen ${formatAuditTime(row.lastSeenAt)}`);
      item.append(head, meta);
      list.append(item);
    }
  }

  private async subscribeBrowserPush(): Promise<void> {
    if (this.actionBusy) return;
    const status = this.pushStatus;
    if (!status?.enabled || !status.publicKey) {
      this.setPushMessage(bilingual('服务端未启用 Web Push，请先配置 VAPID 密钥。', "Web Push is not enabled on the server. Configure VAPID keys first."), 'error');
      return;
    }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setPushMessage('');
    try {
      const payload = await subscribePush(status.publicKey);
      const result = await registerPushSubscription(payload);
      if (generation !== this.generation || !this.root.open) return;
      this.setPushMessage(
        result.created
          ? bilingual('已订阅，关站后也会通过系统通知接收告警。', "Subscribed; alerts arrive through system notifications even after the site is closed.")
          : bilingual('已刷新当前设备的推送订阅。', "Push subscription refreshed for this device."),
        'success',
      );
      await this.loadPush(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setPushMessage(error instanceof Error ? error.message : bilingual('订阅失败，请检查通知权限后重试。', "Subscription failed. Check notification permission and try again."), 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async unsubscribeBrowserPush(): Promise<void> {
    if (this.actionBusy) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setPushMessage('');
    try {
      const removedBrowser = await unsubscribePush();
      let removedServer = false;
      if (this.browserPushHash && this.pushStatus?.subscriptions) {
        const row = this.pushStatus.subscriptions.find((item) => item.endpointHash === this.browserPushHash);
        if (row) {
          await removePushSubscription(row.id);
          removedServer = true;
        }
      }
      if (generation !== this.generation || !this.root.open) return;
      this.setPushMessage(
        removedBrowser || removedServer
          ? bilingual('已取消本机推送订阅，服务端登记已移除。', "This device's push subscription was cancelled and removed from the server.")
          : bilingual('本机没有活动的推送订阅。', "This device has no active push subscription."),
        'success',
      );
      await this.loadPush(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setPushMessage(error instanceof Error ? error.message : bilingual('取消订阅失败，请重试。', "Failed to unsubscribe. Please try again."), 'error');
      await this.loadPush(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async removeServerPush(id: string): Promise<void> {
    if (!id || this.actionBusy) return;
    if (!window.confirm(bilingual('移除该设备的 Web Push 订阅？移除后该设备不再接收推送告警。', "Remove this device's Web Push subscription? This device will stop receiving push alerts."))) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setPushMessage('');
    try {
      const row = this.pushStatus?.subscriptions.find((item) => item.id === id);
      if (row && this.browserPushHash && row.endpointHash === this.browserPushHash) {
        await unsubscribePush().catch(() => false);
      }
      await removePushSubscription(id);
      if (generation !== this.generation || !this.root.open) return;
      this.setPushMessage(bilingual('推送订阅已移除。', "Push subscription removed."), 'success');
      await this.loadPush(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setPushMessage(error instanceof Error ? error.message : bilingual('移除推送订阅失败，请重试。', "Failed to remove the push subscription. Please try again."), 'error');
      await this.loadPush(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private resetBackupView(): void {
    this.backupJobs = [];
    this.setStatus('#backup-jobs-status', bilingual('正在读取备份配置…', "Loading backup configuration…"));
    this.get('#backup-jobs-status').classList.remove('is-enabled');
    this.renderBackupJobs();
  }

  private async loadBackups(generation: number): Promise<void> {
    try {
      const status = await listBackups();
      if (generation !== this.generation || !this.root.open) return;
      this.applyBackups(status);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.get('#backup-jobs-active').hidden = true;
      this.get('#backup-jobs-disabled').hidden = true;
      this.setStatus('#backup-jobs-status', error instanceof Error ? error.message : bilingual('备份配置读取失败。', "Failed to load backup configuration."));
    }
  }

  private applyBackups(status: BackupListStatus): void {
    const statusNode = this.get('#backup-jobs-status');
    const active = status.enabled;
    this.get('#backup-jobs-active').hidden = !active;
    this.get('#backup-jobs-disabled').hidden = active;
    statusNode.classList.toggle('is-enabled', active);
    const interval = status.intervalMinutes % 60 === 0
      ? bilingual(`${status.intervalMinutes / 60} 小时`, `${status.intervalMinutes / 60} hour${status.intervalMinutes === 60 ? '' : 's'}`)
      : bilingual(`${status.intervalMinutes} 分钟`, `${status.intervalMinutes} minute${status.intervalMinutes === 1 ? '' : 's'}`);
    statusNode.textContent = active
      ? bilingual(`已启用 · 每 ${interval} 快照一次，保留最近 ${status.retention} 份成功快照。`, `Enabled · snapshot every ${interval}, keeping the latest ${status.retention} successful snapshots.`)
      : bilingual('未启用 · 服务端不会创建快照，也不会写入任何备份数据。', "Disabled · the server will not create snapshots or write any backup data.");
    this.backupJobs = Array.isArray(status.backups) ? status.backups : [];
    this.renderBackupJobs();
  }

  private static formatBackupSize(sizeBytes: number): string {
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '0 B';
    if (sizeBytes < 1024) return `${sizeBytes} B`;
    if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KiB`;
    return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MiB`;
  }

  private renderBackupJobs(): void {
    const list = this.get('#backup-jobs-list');
    list.replaceChildren();
    if (!this.backupJobs.length) {
      const empty = document.createElement('p');
      empty.className = 'audit-empty';
      empty.textContent = bilingual('还没有备份记录。点击「立即备份」创建第一份快照，或等待定时任务执行。', "No backups yet. Click \"Back up now\" to create the first snapshot or wait for the scheduled task.");
      list.append(empty);
      return;
    }
    for (const job of this.backupJobs) {
      const row = document.createElement('div');
      row.className = 'cli-token-entry';
      row.setAttribute('role', 'listitem');
      row.dataset.id = job.id;
      const head = document.createElement('div');
      head.className = 'cli-token-entry-head';
      const title = document.createElement('strong');
      title.textContent = formatTokenTime(job.createdAt);
      const badge = document.createElement('span');
      badge.className = `backup-job-badge ${job.status === 'ok' ? 'is-ok' : 'is-failed'}`;
      badge.textContent = job.status === 'ok'
        ? (job.trigger === 'manual' ? bilingual('手动成功', "Manual OK") : bilingual('定时成功', "Scheduled OK"))
        : bilingual('失败', "Failed");
      head.append(title, badge);
      const meta = document.createElement('div');
      meta.className = 'cli-token-entry-created';
      const parts = [bilingual(`${job.hostCount} 台主机`, `${job.hostCount} host(s)`), bilingual(`${job.keychainCount} 个密钥`, `${job.keychainCount} keys`), SecurityDialog.formatBackupSize(job.sizeBytes)];
      if (job.error) parts.push(bilingual(`失败原因：${job.error}`, `Failure reason: ${job.error}`));
      meta.textContent = parts.join(' · ');
      row.append(head, meta);
      if (job.status === 'ok') {
        const actions = document.createElement('div');
        actions.className = 'cli-token-entry-head backup-job-actions';
        const download = document.createElement('button');
        download.type = 'button';
        download.className = 'home-text-button backup-download';
        download.textContent = bilingual('下载', "Download");
        download.dataset.id = job.id;
        download.disabled = this.actionBusy;
        download.title = bilingual('下载解密后的快照数据文件（含全部凭据，可在「备份与恢复」中导入）', "Download the decrypted snapshot data file (includes all credentials; import it in Backup & restore)");
        actions.append(download);
        row.append(actions);
      }
      list.append(row);
    }
  }

  private async triggerBackupNow(): Promise<void> {
    if (this.actionBusy) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setBackupMessage('');
    try {
      const result = await triggerBackup();
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      const backup = result.backup;
      const automation = typeof backup.snippetCount === 'number' && typeof backup.forwardRuleCount === 'number'
        && typeof backup.scheduledJobCount === 'number'
        ? bilingual(`、${backup.snippetCount} 个片段/Runbook、${backup.forwardRuleCount} 条转发规则、${backup.scheduledJobCount} 个定时任务`, `, ${backup.snippetCount} snippet/Runbook, ${backup.forwardRuleCount} forwarding rule(s) and ${backup.scheduledJobCount} scheduled task(s)`)
        : '';
      this.setBackupMessage(
        bilingual(`快照已创建：${backup.hostCount} 台主机、${backup.keychainCount} 个密钥${automation}、${SecurityDialog.formatBackupSize(backup.sizeBytes)}。`, `Snapshot created: ${backup.hostCount} hosts, ${backup.keychainCount} keys${automation}, ${SecurityDialog.formatBackupSize(backup.sizeBytes)}.`),
        'success',
      );
      await this.loadBackups(generation);
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setBackupMessage(error instanceof Error ? error.message : bilingual('备份失败，请稍后重试。', "Backup failed. Please try again later."), 'error');
      await this.loadBackups(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async downloadBackup(id: string): Promise<void> {
    if (!id || this.actionBusy) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setBackupMessage('');
    try {
      const { filename, text } = await fetchBackupSnapshot(id);
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.setBackupMessage(bilingual('快照数据文件已下载（含明文凭据，请与口令分开妥善保管）。可在「备份与恢复」对话框导入校验或恢复。', "Snapshot data file downloaded (contains plaintext credentials; store it separately from the passphrase). Import it in the Backup & restore dialog to validate or restore."), 'success');
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setBackupMessage(error instanceof Error ? error.message : bilingual('下载备份快照失败，请重试。', "Failed to download the backup snapshot. Please try again."), 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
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
      this.setStatus('#security-otp-status', error instanceof Error ? error.message : bilingual('二次验证状态读取失败。', "Failed to load verification status."));
    }
  }

  private async startSetup(): Promise<void> {
    if (this.actionBusy) return;
    this.setActionBusy(true);
    this.setMessage('');
    this.get('#security-otp-status').textContent = bilingual('正在生成 TOTP 密钥…', "Generating TOTP secret…");
    try {
      const setup = await startSecurityOtpSetup();
      if (!this.root.open) return;
      this.setupSecret = setup.secret;
      this.get('#security-otp-secret').textContent = setup.secret;
      this.get('#security-otp-uri').textContent = setup.uri;
      const stepUpHint = this.passkeys.length > 0
        ? bilingual('已注册 Passkey：提交时会先要求完成二次验证（可使用 Passkey 或恢复码），通过后才会启用 TOTP。', "Passkeys are registered: submitting first requires second-factor verification (with a passkey or recovery code) before TOTP is enabled.")
        : '';
      this.setStatus('#security-otp-status', bilingual(`等待验证：请将密钥添加到身份验证器，并输入当前的 6 位验证码。${stepUpHint}`, `Waiting for verification: add the secret to your authenticator and enter the current 6-digit code.${stepUpHint}`));
      this.get('#security-otp-disabled').hidden = true;
      this.get('#security-otp-setup').hidden = false;
      this.setActionBusy(false);
      this.input('#security-otp-enable-code').focus();
    } catch (error) {
      this.setActionBusy(false);
      if (!this.root.open) return;
      this.setStatus('#security-otp-status', '');
      this.setMessage(error instanceof Error ? error.message : bilingual('无法生成 TOTP 密钥，请重试。', "Could not generate the TOTP secret. Please try again."), 'error');
    }
  }

  private async enable(): Promise<void> {
    if (this.actionBusy) return;
    const code = this.input('#security-otp-enable-code').value.trim();
    if (!this.setupSecret) { this.setMessage(bilingual('请先点击「设置二次验证」生成密钥。', "Click \"Set up verification\" to generate a secret first."), 'error'); return; }
    if (!/^\d{6}$/.test(code)) { this.setMessage(bilingual('请输入身份验证器中的 6 位数字验证码。', "Enter the 6-digit code from your authenticator."), 'error'); this.input('#security-otp-enable-code').focus(); return; }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setMessage('');
    try {
      const status = await enableSecurityOtp(this.setupSecret, code);
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.hideSetup();
      this.applyOtpStatus(status);
      this.setMessage(bilingual('二次验证已启用。后续敏感操作会要求输入动态验证码。', "Verification enabled. Sensitive actions will now require a one-time code."), 'success');
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      const message = error instanceof Error ? error.message : bilingual('启用二次验证失败，请重试。', "Failed to enable verification. Please try again.");
      // 已有 Passkey（或其它 MFA 因子）时，enableSecurityOtp 会先触发 step-up 对话框；
      // 用户取消或验证失败时明确提示 TOTP 尚未启用，并说明可用的验证方式。
      const stepUpHint = this.passkeys.length > 0 && /二次验证/.test(message)
        ? bilingual('TOTP 尚未启用：已注册 Passkey 的账号添加 TOTP 前需完成二次验证（Passkey 或恢复码）。', "TOTP is not enabled yet: accounts with a registered passkey must complete second-factor verification (passkey or recovery code) before adding TOTP.")
        : '';
      this.setMessage(stepUpHint ? `${message} ${stepUpHint}` : message, 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async disable(): Promise<void> {
    if (this.actionBusy) return;
    const code = this.input('#security-otp-disable-code').value.trim();
    if (!/^\d{6}$/.test(code)) { this.setMessage(bilingual('请输入当前 6 位验证码以关闭二次验证。', "Enter the current 6-digit code to disable verification."), 'error'); this.input('#security-otp-disable-code').focus(); return; }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setMessage('');
    try {
      const status = await disableSecurityOtp(code);
      clearStepUpToken();
      if (generation !== this.generation || !this.root.open) return;
      this.input('#security-otp-disable-code').value = '';
      this.applyOtpStatus(status);
      this.setMessage(bilingual('二次验证已关闭，敏感操作仅要求管理员登录。', "Verification disabled. Sensitive actions now only require an administrator sign-in."), 'success');
      void this.loadAudit(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setMessage(error instanceof Error ? error.message : bilingual('关闭二次验证失败，请重试。', "Failed to disable verification. Please try again."), 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async revokeSession(): Promise<void> {
    if (this.actionBusy) return;
    const confirmed = window.confirm(bilingual(
      '退出此设备将吊销当前浏览器的登录会话并清除本机 Cookie，其他设备与 CLI 令牌不受影响。继续？',
      'Sign out this device? This revokes the current browser session and clears its cookie; other devices and CLI tokens stay active.',
    ));
    if (!confirmed) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setSessionMessage('');
    try {
      await revokeCurrentSession();
      clearStepUpToken();
      this.actionBusy = false;
      if (generation !== this.generation || !this.root.open) return;
      this.root.close();
      window.dispatchEvent(new Event('auth-required'));
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setSessionMessage(error instanceof Error ? error.message : bilingual(
        '退出此设备失败，请重试。', 'Failed to sign out this device. Please try again.',
      ), 'error');
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private select(selector: string): HTMLSelectElement { return this.root.querySelector<HTMLSelectElement>(selector)!; }

  private populateAuditActions(): void {
    const select = this.select('#audit-filter-action');
    const all = document.createElement('option');
    all.value = '';
    all.textContent = bilingual('全部动作', "All actions");
    all.dataset.i18nZh = bilingual('全部动作', "All actions");
    all.dataset.i18nEn = 'All actions';
    select.replaceChildren(all);
    for (const action of AUDIT_ACTIONS) {
      const option = document.createElement('option');
      option.value = action;
      option.textContent = auditActionLabel(action);
      select.append(option);
    }
  }

  private resetAuditView(): void {
    this.auditRequestId++;
    this.auditEntries = [];
    this.auditNextOffset = null;
    this.select('#audit-filter-action').value = '';
    this.select('#audit-filter-range').value = 'all';
    this.input('#audit-filter-from').value = '';
    this.input('#audit-filter-to').value = '';
    this.syncAuditCustomRange();
    this.setAuditLoadMore(false);
  }

  private syncAuditCustomRange(): void {
    const custom = this.select('#audit-filter-range').value === 'custom';
    this.get('#audit-custom-from-wrap').hidden = !custom;
    this.get('#audit-custom-to-wrap').hidden = !custom;
  }

  private setAuditLoadMore(visible: boolean): void {
    const button = this.root.querySelector<HTMLButtonElement>('#audit-load-more')!;
    button.hidden = !visible;
    button.disabled = !visible || this.actionBusy;
  }

  private setAuditStatus(message: string): void {
    this.setStatus('#audit-status', message);
  }

  private readAuditFilters(): { actions?: string[]; from?: string; to?: string } | null {
    const action = this.select('#audit-filter-action').value;
    const range = this.select('#audit-filter-range').value as AuditTimeRange;
    const bounds = auditTimeRangeBounds(
      range, Date.now(), this.input('#audit-filter-from').value, this.input('#audit-filter-to').value,
    );
    if (bounds.error === 'invalid-date') {
      this.setAuditStatus(bilingual('请填写有效的开始/结束日期。', 'Enter valid start and end dates.'));
      return null;
    }
    if (bounds.error === 'invalid-range') {
      this.setAuditStatus(bilingual('开始日期不能晚于结束日期。', 'The start date cannot be after the end date.'));
      return null;
    }
    return {
      ...(action ? { actions: [action] } : {}),
      ...(bounds.from ? { from: bounds.from } : {}),
      ...(bounds.to ? { to: bounds.to } : {}),
    };
  }

  private onAuditFilterChange(): void {
    this.syncAuditCustomRange();
    if (!this.actionBusy) void this.loadAudit(this.generation);
  }

  private async loadAudit(generation: number, append = false): Promise<void> {
    const filters = this.readAuditFilters();
    if (!filters) return;
    const status = this.get('#audit-status');
    const requestId = ++this.auditRequestId;
    status.hidden = false;
    if (!append) {
      this.auditEntries = [];
      this.auditNextOffset = null;
      this.get('#audit-list').replaceChildren();
      this.setAuditLoadMore(false);
    }
    status.textContent = append
      ? bilingual('正在加载更多审计记录…', 'Loading more audit entries…')
      : bilingual('正在加载审计记录…', 'Loading audit entries…');
    try {
      const offset = append && this.auditNextOffset !== null ? this.auditNextOffset : 0;
      const data = await listAudit({ ...filters, limit: AUDIT_PAGE_SIZE, offset });
      if (generation !== this.generation || requestId !== this.auditRequestId || !this.root.open) return;
      const entries = Array.isArray(data.entries) ? data.entries : [];
      this.auditEntries = append ? [...this.auditEntries, ...entries] : entries;
      const nextOffset = typeof data.nextOffset === 'number'
        ? data.nextOffset
        : (data.hasMore && entries.length > 0 ? offset + entries.length : null);
      this.auditNextOffset = nextOffset;
      this.renderAudit(this.auditEntries);
      const total = typeof data.total === 'number' ? data.total : this.auditEntries.length;
      const windowLimit = typeof data.limit === 'number' ? data.limit : 200;
      const filtered = Boolean(filters.actions?.length || filters.from || filters.to);
      if (total === 0) {
        status.textContent = filtered
          ? bilingual('没有匹配的审计记录。', 'No matching audit entries.')
          : bilingual('暂无审计记录。', 'No audit entries yet.');
      } else {
        status.textContent = bilingual(
          `显示 ${this.auditEntries.length} / ${total} 条记录（窗口上限 ${windowLimit} 条）`,
          `Showing ${this.auditEntries.length} of ${total} entries (retention window ${windowLimit})`,
        );
      }
      this.setAuditLoadMore(nextOffset !== null);
    } catch (error) {
      if (generation !== this.generation || requestId !== this.auditRequestId || !this.root.open) return;
      status.textContent = error instanceof Error
        ? error.message
        : bilingual('审计记录加载失败，请重试。', 'Failed to load audit entries. Please try again.');
    }
  }

  private async exportAudit(format: 'json' | 'csv'): Promise<void> {
    if (this.actionBusy) return;
    const filters = this.readAuditFilters();
    if (!filters) return;
    const generation = this.generation;
    try {
      const { filename, blob } = await fetchAuditExport(format, filters);
      if (generation !== this.generation || !this.root.open) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.setAuditStatus(bilingual(`已导出审计记录（${format.toUpperCase()}）。`, `Audit entries exported (${format.toUpperCase()}).`));
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setAuditStatus(error instanceof Error
        ? error.message
        : bilingual('导出审计记录失败，请重试。', 'Failed to export audit entries. Please try again.'));
    }
  }

  private renderAudit(entries: AuditEntry[]): void {
    const list = this.get('#audit-list');
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('p');
      empty.className = 'audit-empty';
      empty.textContent = bilingual('暂无敏感操作记录。', 'No sensitive actions recorded yet.');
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
      const source = document.createElement('span');
      source.className = 'audit-entry-source';
      source.textContent = auditSourceLabel(entry.source);
      if (entry.source) source.title = entry.source;
      row.append(main, target, source);
      list.append(row);
    }
  }

  private actionCheckbox(action: CliTokenAction): HTMLInputElement {
    return this.root.querySelector<HTMLInputElement>(`[data-cli-action="${action}"]`)!;
  }

  private scopeRadio(value: 'all' | 'selected'): HTMLInputElement {
    return this.root.querySelector<HTMLInputElement>(`input[name="cli-token-host-scope"][value="${value}"]`)!;
  }

  private resetCliTokenForm(): void {
    this.input('#cli-token-name').value = '';
    this.input('#cli-token-days').value = '30';
    for (const checkbox of this.root.querySelectorAll<HTMLInputElement>('[data-cli-action]')) {
      checkbox.checked = checkbox.dataset.cliAction === 'read';
    }
    this.scopeRadio('all').checked = true;
    this.scopeRadio('selected').checked = false;
    this.populateHosts();
    this.applyManageConstraint();
  }

  private resetTokenDisplay(): void {
    this.createdToken = '';
    this.get('#cli-token-created-wrap').hidden = true;
    this.get('#cli-token-created').textContent = '';
  }

  private populateHosts(): void {
    const container = this.get('#cli-token-hosts');
    container.replaceChildren();
    const hosts = this.hosts();
    for (const host of hosts) {
      const label = document.createElement('label');
      label.className = 'cli-token-host';
      label.title = host.id;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = host.id;
      const name = document.createElement('span');
      name.textContent = host.name;
      label.append(input, name);
      container.append(label);
    }
    this.get('#cli-token-hosts-empty').hidden = hosts.length > 0;
  }

  private applyManageConstraint(): void {
    const manage = this.actionCheckbox('manage').checked;
    if (manage) {
      this.scopeRadio('all').checked = true;
      this.scopeRadio('selected').checked = false;
      for (const checkbox of this.root.querySelectorAll<HTMLInputElement>('#cli-token-hosts input')) checkbox.checked = false;
    }
    this.scopeRadio('selected').disabled = this.actionBusy || manage;
    this.updateHostScope();
  }

  private updateHostScope(): void {
    const selected = this.scopeRadio('selected').checked;
    this.get('#cli-token-host-picker').hidden = !selected;
    const manage = this.actionCheckbox('manage').checked;
    for (const checkbox of this.root.querySelectorAll<HTMLInputElement>('#cli-token-hosts input')) {
      checkbox.disabled = this.actionBusy || manage || !selected;
    }
  }

  private async refreshCliTokens(): Promise<void> {
    if (this.actionBusy) return;
    this.setTokenMessage('');
    this.populateHosts();
    this.applyManageConstraint();
    await this.loadCliTokens(this.generation);
  }

  private async loadCliTokens(generation: number): Promise<void> {
    const provider = this.provider();
    const access = this.get('#cli-token-access');
    const github = this.get('#cli-token-github');
    const refresh = this.root.querySelector<HTMLButtonElement>('#cli-token-refresh')!;
    const status = this.get('#cli-tokens-status');
    if (provider !== 'github' && provider !== 'oidc') {
      access.hidden = false;
      github.hidden = true;
      refresh.hidden = true;
      this.resetTokenDisplay();
      status.textContent = bilingual('当前站点使用 Cloudflare Access 登录，CLI 直接通过 Access 授权，不需要创建 CLI 令牌。', "This site uses Cloudflare Access sign-in; the CLI authorizes through Access directly, so no CLI token is needed.");
      return;
    }
    access.hidden = true;
    github.hidden = false;
    refresh.hidden = false;
    status.textContent = bilingual('正在加载 CLI 令牌…', "Loading CLI tokens…");
    try {
      const tokens = await listCliTokens();
      if (generation !== this.generation || !this.root.open) return;
      this.renderTokens(tokens);
      status.textContent = tokens.length
        ? bilingual(`已有 ${tokens.length} 个有效令牌（每个账号最多 50 个）`, `${tokens.length} active token${tokens.length === 1 ? '' : 's'} (up to 50 per account)`)
        : bilingual('暂无有效的 CLI 令牌。', "No valid CLI tokens yet.");
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      status.textContent = error instanceof Error ? error.message : bilingual('CLI 令牌加载失败，请重试。', "Failed to load CLI tokens. Please try again.");
    }
  }

  private renderTokens(tokens: CliToken[]): void {
    const list = this.get('#cli-token-list');
    list.replaceChildren();
    if (!tokens.length) {
      const empty = document.createElement('p');
      empty.className = 'audit-empty';
      empty.textContent = bilingual('暂无有效的 CLI 令牌。', "No valid CLI tokens yet.");
      list.append(empty);
      return;
    }
    const hosts = this.hosts();
    for (const token of tokens) {
      const row = document.createElement('div');
      row.className = 'cli-token-entry';
      row.setAttribute('role', 'listitem');
      row.dataset.id = token.id;
      const head = document.createElement('div');
      head.className = 'cli-token-entry-head';
      const name = document.createElement('strong');
      name.textContent = token.name;
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'home-text-button cli-token-revoke';
      revoke.textContent = bilingual('撤销', "Revoke");
      revoke.title = bilingual(`撤销 CLI 令牌「${token.name}」`, `Revoke CLI token "${token.name}"`);
      revoke.disabled = this.actionBusy;
      revoke.addEventListener('click', () => void this.revokeToken(token));
      head.append(name, revoke);
      const meta = document.createElement('div');
      meta.className = 'cli-token-entry-meta';
      const actions = token.actions.map((action) => CLI_ACTION_LABELS[action] ?? action).join(' / ');
      const scope = token.hostIds === null
        ? bilingual('全部主机', "All hosts")
        : bilingual(`指定 ${token.hostIds.length} 台主机`, `${token.hostIds.length} specified host${token.hostIds.length === 1 ? '' : 's'}`);
      meta.textContent = bilingual(`权限：${actions} · 主机：${scope} · 到期：${formatTokenTime(token.expiresAt)}`, `Permissions: ${actions} · Hosts: ${scope} · Expires: ${formatTokenTime(token.expiresAt)}`);
      if (token.hostIds !== null) {
        meta.title = token.hostIds.map((id) => hosts.find((host) => host.id === id)?.name ?? id).join(bilingual('、', ', '));
      }
      const created = document.createElement('div');
      created.className = 'cli-token-entry-created';
      created.textContent = bilingual(`创建于 ${formatTokenTime(token.createdAt)}`, `Created ${formatTokenTime(token.createdAt)}`);
      const used = document.createElement('div');
      used.className = 'cli-token-entry-used';
      used.textContent = formatTokenLastUsed(token.lastUsedAt);
      row.append(head, meta, created, used);
      list.append(row);
    }
  }

  private async createToken(): Promise<void> {
    if (this.actionBusy) return;
    const nameInput = this.input('#cli-token-name');
    const daysInput = this.input('#cli-token-days');
    const name = nameInput.value.trim();
    if (!name) {
      this.setTokenMessage(bilingual('请输入令牌名称，便于识别使用场景。', "Enter a token name so you can identify its use."), 'error');
      nameInput.focus();
      return;
    }
    if (name.length > 80) {
      this.setTokenMessage(bilingual('令牌名称不能超过 80 个字符。', "Token name cannot exceed 80 characters."), 'error');
      nameInput.focus();
      return;
    }
    const days = Number(daysInput.value.trim());
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      this.setTokenMessage(bilingual('有效期需为 1 到 365 天的整数。', "Expiry must be an integer between 1 and 365 days."), 'error');
      daysInput.focus();
      return;
    }
    const actions: CliTokenAction[] = [];
    for (const checkbox of this.root.querySelectorAll<HTMLInputElement>('[data-cli-action]')) {
      if (checkbox.checked) actions.push(checkbox.dataset.cliAction as CliTokenAction);
    }
    if (!actions.includes('read')) actions.unshift('read');
    const scopeSelected = this.scopeRadio('selected').checked;
    let hostIds: string[] | null = null;
    if (!actions.includes('manage') && scopeSelected) {
      hostIds = [...new Set(
        [...this.root.querySelectorAll<HTMLInputElement>('#cli-token-hosts input:checked')].map((input) => input.value),
      )];
      if (!hostIds.length) {
        this.setTokenMessage(bilingual('请至少选择一台可访问的主机。', "Select at least one accessible host."), 'error');
        return;
      }
    }
    const generation = this.generation;
    this.setActionBusy(true);
    this.setTokenMessage('');
    this.setStatus('#cli-tokens-status', bilingual('正在创建 CLI 令牌…', "Creating CLI token…"));
    try {
      const created = await createCliToken({ name, actions, hostIds, expiresInDays: days });
      if (generation !== this.generation || !this.root.open) return;
      this.createdToken = created.token;
      this.get('#cli-token-created').textContent = created.token;
      this.get('#cli-token-created-wrap').hidden = false;
      nameInput.value = '';
      this.setTokenMessage(bilingual(`CLI 令牌「${created.name}」已创建。请立即复制保存，关闭对话框后无法再次查看完整令牌。`, `CLI token "${created.name}" created. Copy and save it now; the full token cannot be viewed again after closing the dialog.`), 'success');
      await this.loadCliTokens(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setTokenMessage(error instanceof Error ? error.message : bilingual('创建 CLI 令牌失败，请重试。', "Failed to create the CLI token. Please try again."), 'error');
      await this.loadCliTokens(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async revokeToken(token: CliToken): Promise<void> {
    if (this.actionBusy) return;
    if (!window.confirm(bilingual(`撤销 CLI 令牌「${token.name}」？使用它的 CLI 请求会立即失效。`, `Revoke CLI token "${token.name}"? CLI requests using it will stop working immediately.`))) return;
    const generation = this.generation;
    this.setActionBusy(true);
    this.setTokenMessage('');
    this.setStatus('#cli-tokens-status', bilingual('正在撤销 CLI 令牌…', "Revoking CLI token…"));
    try {
      await revokeCliToken(token.id);
      if (generation !== this.generation || !this.root.open) return;
      this.setTokenMessage(bilingual(`CLI 令牌「${token.name}」已撤销。`, `CLI token "${token.name}" revoked.`), 'success');
      await this.loadCliTokens(generation);
    } catch (error) {
      if (generation !== this.generation || !this.root.open) return;
      this.setTokenMessage(error instanceof Error ? error.message : bilingual('撤销 CLI 令牌失败，请重试。', "Failed to revoke the CLI token. Please try again."), 'error');
      await this.loadCliTokens(generation);
    } finally {
      if (generation === this.generation && this.root.open) this.setActionBusy(false);
    }
  }

  private async copyCreatedToken(): Promise<void> {
    if (!this.createdToken) return;
    try {
      await navigator.clipboard.writeText(this.createdToken);
      if (!this.root.open) return;
      this.setTokenMessage(bilingual('完整令牌已复制到剪贴板。', "Full token copied to the clipboard."), 'success');
    } catch {
      if (!this.root.open) return;
      this.setTokenMessage(bilingual('无法访问剪贴板，请手动选中并复制。', "Clipboard unavailable. Select the text and copy it manually."), 'error');
    }
  }
}
