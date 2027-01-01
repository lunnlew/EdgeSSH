import { hostIdentityKey, hostIdentityLabel } from '../../shared/host-identity';
import { bilingual, localize, messageTranslation, type LocalizedMessage } from '../../shared/i18n.ts';
import type { SavedProfile } from '../hosts/store';
import type { HostSystemInfo } from '../../../../src/shared/host-contracts';
import type { AuthMethod } from './connection-types';
import { buildConnectionLink, type ConnectionLinkPrefill } from './connection-link';
import type { ConnectionFormDeps, ConnectionFormElements, PendingHistory } from './connection-form-types';
import {
  KEY_FILE_MAX_BYTES,
  hasInvalidFormControl,
  normalizeHost as normalizeHostValue,
  validateConnectionValues,
  validateProfileValues,
} from './connection-validation';
import { ConnectionHistory, readServerSystemInfo, type ConnectionHistoryHost } from './connection-history';
import { renderProfileList } from './connection-history-view';

/** 连接表单、凭据输入、会话历史与应用历史回填。 */
export class ConnectionForm implements ConnectionHistoryHost {
  pendingHistory: PendingHistory | null = null;
  historyPasswordLoading = false;
  historyPasswordLoadGeneration = 0;
  historyMutationSequence = 0;
  profileSaveTask: Promise<void> = Promise.resolve();
  currentFormError: LocalizedMessage | null = null;
  passwordDirty = false;
  private keyFileReadGeneration = 0;
  readonly latestHistoryMutation = new Map<string, number>();
  private readonly history: ConnectionHistory;

  constructor(readonly ui: ConnectionFormElements, readonly deps: ConnectionFormDeps) {
    this.history = new ConnectionHistory(this);
    this.bindEvents();
  }

    private bindEvents(): void {
      for (const radio of this.ui.form.querySelectorAll<HTMLInputElement>('input[name="authMethod"]')) {
        radio.addEventListener('change', () => {
          this.cancelHistoryPasswordLoad();
          this.setAuthMethod(radio.value as AuthMethod | 'keychain');
        });
      }
      this.ui.form.addEventListener('submit', (event) => {
        event.preventDefault();
        this.deps.handleSubmit();
      });
      this.ui.password.addEventListener('input', () => {
        this.cancelHistoryPasswordLoad();
        this.passwordDirty = true;
      });
      for (const field of [this.ui.host, this.ui.port, this.ui.username]) {
        field.addEventListener('input', () => {
          this.cancelHistoryPasswordLoad();
          this.deps.renderConnectionControl();
        });
      }
      this.ui.revealPassword.addEventListener('click', () => {
        this.ui.password.type = this.ui.password.type === 'password' ? 'text' : 'password';
        this.updateRevealPasswordButton();
      });
      this.ui.keyFile.addEventListener('change', async () => {
        const readGeneration = ++this.keyFileReadGeneration;
        const file = this.ui.keyFile.files?.[0];
        if (!file) {
          this.clearPrivateKeyFields();
          return;
        }
        this.ui.keyFileName.textContent = file.name;
        if (file.size > KEY_FILE_MAX_BYTES) {
          this.showFormError(bilingual('所选私钥大于 64 KiB。', 'The selected private key is larger than 64 KiB.'));
          this.clearPrivateKeyFields();
          return;
        }
        try {
          const privateKey = await file.text();
          if (readGeneration !== this.keyFileReadGeneration || this.ui.keyFile.files?.[0] !== file) return;
          this.ui.privateKey.value = privateKey;
        } catch {
          if (readGeneration !== this.keyFileReadGeneration) return;
          this.clearPrivateKeyFields();
          this.showFormError(bilingual('无法读取所选私钥。', 'The selected private key could not be read.'));
        }
      });
      this.ui.profileList.addEventListener('click', (event) => {
        const target = event.target as HTMLElement;
        const deleteButton = target.closest<HTMLElement>('[data-delete-profile]');
        if (deleteButton?.dataset.deleteProfile) {
          event.preventDefault();
          event.stopPropagation();
          const id = deleteButton.dataset.deleteProfile;
          const profile = this.deps.hostStore.find((item) => item.id === id);
          if (profile && this.pendingHistory?.target === this.passwordContext(profile)) this.pendingHistory = null;
          void this.deleteProfile(id);
          return;
        }
        const card = target.closest<HTMLElement>('[data-profile-id]');
        const profile = this.deps.hostStore.find((item) => item.id === card?.dataset.profileId);
        if (profile) void this.applyProfile(profile).catch((error) => this.deps.toast(error instanceof Error ? error.message : bilingual('读取凭据失败。', "Failed to load credentials."), 'error'));
      });
    }

  passwordContext(profile: Pick<SavedProfile, 'host' | 'port' | 'username'>): string {
    return hostIdentityKey(profile.host, profile.port, profile.username);
  }


  updateRevealPasswordButton(): void {
    const revealed = this.ui.password.type === 'text';
    this.ui.revealPassword.setAttribute('aria-pressed', revealed ? 'true' : 'false');
    this.ui.revealPassword.setAttribute('aria-label', revealed
      ? bilingual('隐藏密码', 'Hide password')
      : bilingual('显示密码', 'Show password'));
  }


  async replaceRememberedHostKey(target: string, fingerprint: string): Promise<void> {
    await this.history.replaceRememberedHostKey(target, fingerprint);
  }

  authMethod(): AuthMethod {
    const checked = this.ui.form.querySelector<HTMLInputElement>('input[name="authMethod"]:checked');
    return checked?.value === 'password' ? 'password' : 'publickey';
  }

  usesKeychain(): boolean { return this.ui.form.querySelector<HTMLInputElement>('input[name="authMethod"]:checked')?.value === 'keychain'; }

  setAuthMethod(method: AuthMethod | 'keychain'): void {
    const radio = this.ui.form.querySelector<HTMLInputElement>(`input[name="authMethod"][value="${method}"]`);
    if (radio) radio.checked = true;
    this.ui.passwordField.hidden = method !== 'password';
    this.ui.keyField.hidden = method !== 'publickey';
    this.ui.keychainField.hidden = method !== 'keychain';
    // 「上传私钥」与「密钥链」两种公钥方式都要能填口令和可选证书
    this.ui.keyPassphraseField.hidden = method !== 'publickey' && method !== 'keychain';
    this.ui.certificateField.hidden = method !== 'publickey' && method !== 'keychain';
    this.ui.keychainId.required = method === 'keychain';
  }

  cancelHistoryPasswordLoad(): void {
    if (!this.historyPasswordLoading) return;
    this.historyPasswordLoadGeneration++;
    this.historyPasswordLoading = false;
    this.deps.refreshState();
  }

  resetPasswordField(): void {
    this.ui.password.value = '';
    this.ui.password.type = 'password';
    this.passwordDirty = false;
    this.updateRevealPasswordButton();
  }

  clearPrivateKeyFields(): void {
    this.keyFileReadGeneration++;
    this.ui.privateKey.value = '';
    this.ui.keyFile.value = '';
    this.ui.keyFileName.textContent = bilingual('未选择文件', 'No file selected');
  }

  clearCredentials(): void {
    this.resetPasswordField();
    this.clearPrivateKeyFields();
    this.ui.keychainId.value = '';
    // 不同主机的口令必须隔离，否则切到未加密/其他口令的主机会带着上一个主机的口令发出去。
    this.ui.keyPassphrase.value = '';
    this.ui.certificate.value = '';
  }

  // A stale async history-password decrypt must never overwrite the form. The
  // connection lifecycle keeps the entered credentials in place (history can
  // restore them anyway), so only the in-flight load is invalidated here.
  invalidateHistoryPasswordLoad(): void {
    this.historyPasswordLoadGeneration++;
    this.historyPasswordLoading = false;
  }

  normalizeHost(host: string): string {
    return normalizeHostValue(host);
  }

  targetKey(host = this.normalizeHost(this.ui.host.value), port = Number(this.ui.port.value), username = this.ui.username.value.trim()): string {
    return hostIdentityKey(host, port, username);
  }

  targetLabel(host: string, port: number, username: string): string {
    return hostIdentityLabel(host, port, username);
  }

  applyFormDefaults(): void {
    if (!this.ui.username.value.trim()) this.ui.username.value = 'root';
    if (!this.ui.port.value.trim() && !this.ui.port.validity.badInput) this.ui.port.value = '22';
  }

  readProfileFromForm(password: string): Promise<SavedProfile> {
    this.applyFormDefaults();
    if (password.length > 4096) throw new Error(bilingual('密码不能超过 4096 个字符。', 'Password cannot exceed 4096 characters.'));
    const host = this.normalizeHost(this.ui.host.value);
    const port = Number(this.ui.port.value);
    const username = this.ui.username.value.trim();
    const existing = this.deps.hostStore.find((item) => this.targetKey(item.host, item.port, item.username) === this.targetKey(host, port, username));
    const profile: SavedProfile = {
      id: existing?.id ?? crypto.randomUUID(),
      name: existing?.name ?? host,
      group: existing?.group ?? bilingual('个人', "Personal"),
      location: existing?.location ?? null,
      sessionPlacement: existing?.sessionPlacement ?? 'auto',
      system: existing?.system ?? null,
      hasCredential: true,
      host,
      port,
      username,
      authMethod: this.authMethod(),
      initialCommand: this.ui.initialCommand.value,
      termType: this.ui.termType.value,
      encoding: this.ui.encoding.value,
      fingerprint: this.ui.fingerprint.value.trim(),
      hostCaKey: this.ui.hostCaKey.value.trim(),
      updatedAt: Date.now(),
    };
    if (profile.authMethod === 'password') profile.password = password;
    else if (this.usesKeychain()) profile.keychainId = this.ui.keychainId.value;
    else profile.privateKey = this.ui.privateKey.value;
    if (profile.authMethod === 'publickey') {
      profile.keyPassphrase = this.ui.keyPassphrase.value;
      profile.certificate = this.ui.certificate.value.trim();
    }
    return Promise.resolve(profile);
  }

  validateProfileFields(): string | null {
    this.applyFormDefaults();
    return validateProfileValues({
      host: this.ui.host.value,
      port: this.ui.port.value,
      username: this.ui.username.value,
      fingerprint: this.ui.fingerprint.value,
      hostCaKey: this.ui.hostCaKey.value,
    });
  }

  applyConnectionLink(prefill: ConnectionLinkPrefill): void {
    if (prefill.host) this.ui.host.value = prefill.host;
    if (prefill.port !== undefined) {
      const raw = prefill.port.trim();
      const port = raw === '' ? 22 : Number(raw);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        this.showFormError(bilingual('连接链接中的端口无效。', 'Invalid port in the connection link.'));
        return;
      }
      this.ui.port.value = String(port);
    }
    if (prefill.username) this.ui.username.value = prefill.username;
    if (prefill.term) this.ui.termType.value = prefill.term;
    if (prefill.encoding) this.ui.encoding.value = prefill.encoding;
  }

  copyConnectionLink(): void {
    this.applyFormDefaults();
    const error = this.validateProfileFields();
    if (error) {
      this.showFormError(error);
      return;
    }
    const link = buildConnectionLink({
      host: this.normalizeHost(this.ui.host.value),
      port: this.ui.port.value || '22',
      username: this.ui.username.value.trim(),
      term: this.ui.termType.value,
      ...(this.ui.encoding.value !== 'utf-8' ? { encoding: this.ui.encoding.value } : {}),
    }, location.origin);
    void navigator.clipboard.writeText(link).then(
      () => this.deps.toast(bilingual('连接链接已复制（不含凭据）。', 'Connection link copied (credentials excluded).')),
      () => this.deps.toast(bilingual('无法访问剪贴板。', 'Could not access the clipboard.'), 'error'),
    );
  }

  private validateConnection(): string | null {
    return validateConnectionValues({
      host: this.ui.host.value,
      port: this.ui.port.value,
      username: this.ui.username.value,
      fingerprint: this.ui.fingerprint.value,
      hostCaKey: this.ui.hostCaKey.value,
      authMethod: this.authMethod(),
      usesKeychain: this.usesKeychain(),
      keychainId: this.ui.keychainId.value,
      privateKey: this.ui.privateKey.value,
      certificate: this.ui.certificate.value,
    });
  }

  validateConnectForm(): string | null {
    this.applyFormDefaults();
    if (hasInvalidFormControl(this.ui.form)) return bilingual('请检查必填项和字段格式。', 'Check the required fields and their formats.');
    return this.validateConnection();
  }

  async applyProfile(profile: SavedProfile): Promise<void> {
    await this.history.applyProfile(profile);
  }

  clearForm(): void {
    this.deps.setActiveJump(undefined);
    this.historyPasswordLoadGeneration++;
    this.historyPasswordLoading = false;
    this.ui.form.reset();
    this.clearCredentials();
    this.ui.profileId.value = '';
    this.ui.port.value = '22';
    this.ui.username.value = 'root';
    this.ui.termType.value = 'xterm-256color';
    this.ui.encoding.value = 'utf-8';
    this.ui.fingerprint.value = '';
    this.ui.hostCaKey.value = '';
    this.ui.formError.hidden = true;
    this.currentFormError = null;
    this.setAuthMethod('password');
    this.deps.refreshState();
    this.renderProfiles();
    this.ui.host.focus();
  }

  async saveConnectedProfile(): Promise<void> {
    await this.history.saveConnectedProfile();
  }

  async deleteProfile(id: string): Promise<void> {
    await this.history.deleteProfile(id);
  }

  renderProfiles(): void {
    const profiles = this.deps.hostStore.profiles;
    this.deps.setHosts(profiles);
    renderProfileList(this.ui, profiles);
  }

  readServerSystemInfo(value: unknown): HostSystemInfo | null {
    return readServerSystemInfo(value);
  }

  async persistDetectedSystem(target: string, system: HostSystemInfo): Promise<void> {
    await this.history.persistDetectedSystem(target, system);
  }

  showFormError(message: string, alternate?: string): void {
    this.currentFormError = messageTranslation(message, alternate);
    this.ui.formError.textContent = localize(this.currentFormError);
    this.ui.formError.hidden = false;
    if (document.body.dataset.route === 'files') this.deps.filePage()?.setMessage(localize(this.currentFormError), true);
  }


}
