  import { hostCredentials, resolveJumpHostInput, jumpHopCount, type Credentials, type JumpHostInput, type KeychainKey } from '../../shared/cloud-api';
  import { hostIdentityKey, hostIdentityLabel } from '../../shared/host-identity';
  import { HostStore, type SavedProfile } from '../hosts/store';
  import { fillKeychainSelect } from '../keychain/select';
  import { countryFlag } from '../../shared/country-flag';
  import { SSH_FINGERPRINT_RE } from '../../shared/host-key';
  import { bilingual, getLanguage, localize, messageTranslation, type LocalizedMessage } from '../../shared/i18n';
  import type { AuthMethod } from './connection-types';
  import type { HostSystemInfo } from '../../../../src/shared/host-contracts';
  import { buildConnectionLink, type ConnectionLinkPrefill } from './connection-link';

  const MAX_KEY_BYTES = 65_536;
  const SUPPORTED_PRIVATE_KEY_PATTERN = /-----BEGIN (?:OPENSSH PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY|ENCRYPTED PRIVATE KEY|PRIVATE KEY)-----/;
  const SSH_CERTIFICATE_PATTERN = /^(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521))-cert-v01@openssh\.com[ \t]+\S+(?:[ \t]+[^\r\n]*)?$/;
  const HOST_CA_KEY_PATTERN = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)[ \t]+[A-Za-z0-9+/]+={0,2}(?:[ \t]+[^\r\n]*)?$/;

  export const KEY_FILE_MAX_BYTES = MAX_KEY_BYTES;

  interface PendingHistory {
    generation: number;
    target: string;
    profile: Promise<SavedProfile>;
  }

  type HistoryMutation =
    | { kind: 'upsert'; profile: SavedProfile }
    | { kind: 'delete'; target: string };

  interface HistoryMutationResult {
    persisted: boolean;
    applied: boolean;
  }

  export interface ConnectionFormElements {
    form: HTMLFormElement;
    profileId: HTMLInputElement;
    host: HTMLInputElement;
    port: HTMLInputElement;
    username: HTMLInputElement;
    password: HTMLInputElement;
    passwordField: HTMLElement;
    revealPassword: HTMLButtonElement;
    keyField: HTMLElement;
    keychainField: HTMLElement;
    keychainId: HTMLSelectElement;
    privateKey: HTMLTextAreaElement;
    keyFile: HTMLInputElement;
    certificateField: HTMLElement;
    certificate: HTMLTextAreaElement;
    keyPassphraseField: HTMLElement;
    keyPassphrase: HTMLInputElement;
    keyFileName: HTMLElement;
    initialCommand: HTMLInputElement;
    termType: HTMLSelectElement;
    encoding: HTMLSelectElement;
    fingerprint: HTMLInputElement;
    hostCaKey: HTMLTextAreaElement;
    formError: HTMLElement;
    profileList: HTMLElement;
    profileCount: HTMLElement;
  }

  export interface ConnectionFormDeps {
    hostStore: HostStore;
    keychainKeys(): KeychainKey[];
    loadKeychain(): void;
    connectGeneration(): number;
    currentTargetKey(): string;
    currentRememberedFingerprint(): string;
    setActiveJump(jump: JumpHostInput | undefined): void;
    refreshState(): void;
    setHosts(profiles: SavedProfile[]): void;
    filePage(): { setMessage(message: string, error?: boolean): void } | undefined;
    toast(message: string, kind?: 'info' | 'error'): void;
    handleSubmit(): void;
    renderConnectionControl(): void;
  }

  /** 连接表单、凭据输入、会话历史与应用历史回填。 */
  export class ConnectionForm {
    pendingHistory: PendingHistory | null = null;
    historyPasswordLoading = false;
    historyPasswordLoadGeneration = 0;
    historyMutationSequence = 0;
    profileSaveTask: Promise<void> = Promise.resolve();
    currentFormError: LocalizedMessage | null = null;
    passwordDirty = false;
    private keyFileReadGeneration = 0;
    private readonly latestHistoryMutation = new Map<string, number>();

    constructor(private readonly ui: ConnectionFormElements, private readonly deps: ConnectionFormDeps) {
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
        if (file.size > MAX_KEY_BYTES) {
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
        if (profile) void this.applyProfile(profile).catch((error) => this.deps.toast(error instanceof Error ? error.message : '读取凭据失败。', 'error'));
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


  private async persistHistoryMutation(mutation: HistoryMutation): Promise<HistoryMutationResult> {
    try {
      if (mutation.kind === 'upsert') {
        const profile = mutation.profile;
        const existing = this.deps.hostStore.find((host) => host.id === profile.id);
        await this.deps.hostStore.save(profile, existing?.id);
      } else {
        const profile = this.deps.hostStore.find((host) => this.passwordContext(host) === mutation.target);
        if (profile) await this.deps.hostStore.remove(profile.id);
      }
      return { persisted: true, applied: true };
    } catch {
      return { persisted: false, applied: false };
    }
  }

  async replaceRememberedHostKey(target: string, fingerprint: string): Promise<void> {
    this.deps.hostStore.rememberFingerprint(target, fingerprint);
    const profile = this.deps.hostStore.find((host) => this.passwordContext(host) === target);
    if (!profile) return;
    try {
      await this.deps.hostStore.save({ ...profile, fingerprint }, profile.id);
    } catch {
      this.deps.toast(bilingual('当前连接已接受指纹，但云端保存失败。', 'Fingerprint accepted for this session, but cloud saving failed.'), 'error');
    }
    this.renderProfiles();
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
    const trimmed = host.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed.slice(1, -1);
    return trimmed;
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
      group: existing?.group ?? '个人',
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
    const host = this.normalizeHost(this.ui.host.value);
    const port = Number(this.ui.port.value);
    const username = this.ui.username.value.trim();
    if (!host || host.length > 253 || /[\s/?#]/.test(host)) return bilingual('请输入有效的主机名或 IP 地址。', 'Enter a valid hostname or IP address.');
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return bilingual('端口必须介于 1 和 65535 之间。', 'Port must be between 1 and 65535.');
    if (!username || username.length > 128 || /[\r\n\0]/.test(username)) return bilingual('请输入有效的 SSH 用户名。', 'Enter a valid SSH username.');
    const fingerprint = this.ui.fingerprint.value.trim();
    if (fingerprint && !SSH_FINGERPRINT_RE.test(fingerprint)) return bilingual('主机指纹必须使用 SHA256:base64 格式。', 'Host fingerprint must use the SHA256:base64 format.');
    const hostCaKey = this.ui.hostCaKey.value.trim();
    if (hostCaKey && (new TextEncoder().encode(hostCaKey).length > 8192 || !HOST_CA_KEY_PATTERN.test(hostCaKey))) {
      return bilingual('主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。', 'Invalid host CA key; enter a single OpenSSH public key line.');
    }
    return null;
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
    const profileError = this.validateProfileFields();
    if (profileError) return profileError;
    if (this.usesKeychain()) {
      if (!this.ui.keychainId.value) return bilingual('请选择密钥链中的密钥。', 'Select a saved key.');
    } else if (this.authMethod() === 'publickey') {
      const key = this.ui.privateKey.value.trim();
      if (!key) return bilingual('请粘贴或选择私钥。', 'Paste or choose a private key.');
      if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) return bilingual('私钥大于 64 KiB。', 'The private key is larger than 64 KiB.');
      if (!SUPPORTED_PRIVATE_KEY_PATTERN.test(key)) return bilingual('仅支持 OpenSSH、PEM 或 PKCS#8 私钥。', 'Only OpenSSH, PEM, or PKCS#8 private keys are supported.');
    }
    if (this.usesKeychain() || this.authMethod() === 'publickey') {
      const certificate = this.ui.certificate.value.trim();
      if (certificate && new TextEncoder().encode(certificate).length > MAX_KEY_BYTES) {
        return bilingual('SSH 证书大于 64 KiB。', 'The SSH certificate is larger than 64 KiB.');
      }
      if (certificate && !SSH_CERTIFICATE_PATTERN.test(certificate)) {
        return bilingual('SSH 证书格式无效，请填写用户证书公钥行。', 'Invalid SSH certificate; provide a user certificate public key line.');
      }
    }
    return null;
  }

  validateConnectForm(): string | null {
    this.applyFormDefaults();
    const browserInvalid = [...this.ui.form.elements].find((control): control is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
      control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement
        ? !control.validity.valid
        : false);
    if (browserInvalid) return bilingual('请检查必填项和字段格式。', 'Check the required fields and their formats.');
    return this.validateConnection();
  }

  async applyProfile(profile: SavedProfile): Promise<void> {
    const loadGeneration = ++this.historyPasswordLoadGeneration;
    const context = this.passwordContext(profile);
    this.deps.setActiveJump(undefined);
    this.clearCredentials();
    this.ui.profileId.value = profile.id;
    this.ui.host.value = profile.host;
    this.ui.port.value = String(profile.port);
    this.ui.username.value = profile.username;
    this.ui.initialCommand.value = profile.initialCommand;
    this.ui.termType.value = profile.termType;
    this.ui.encoding.value = profile.encoding;
    this.ui.fingerprint.value = profile.fingerprint || this.deps.hostStore.fingerprintFor(profile) || '';
    this.ui.hostCaKey.value = profile.hostCaKey ?? '';
    this.setAuthMethod(profile.keychainId ? 'keychain' : profile.authMethod);
    if (profile.keychainId) {
      fillKeychainSelect(this.ui.keychainId, this.deps.keychainKeys(), profile.keychainId);
      this.deps.loadKeychain();
    }
    this.passwordDirty = false;
    this.historyPasswordLoading = true;
    this.deps.refreshState();
    this.renderProfiles();
    let credentials: Credentials;
    let loadedJump: JumpHostInput | undefined;
    try {
      [credentials, loadedJump] = await Promise.all([
        hostCredentials(profile.id),
        profile.jump ? resolveJumpHostInput(profile.id, profile.jump) : Promise.resolve(undefined),
      ]);
    } catch (error) {
      if (loadGeneration === this.historyPasswordLoadGeneration) {
        this.historyPasswordLoading = false;
        this.deps.refreshState();
      }
      throw error;
    }
    if (loadGeneration !== this.historyPasswordLoadGeneration) return;
    this.deps.setActiveJump(loadedJump);
    this.historyPasswordLoading = false;
    const selectionUnchanged = this.ui.profileId.value === profile.id
      && this.targetKey() === context
      && this.authMethod() === profile.authMethod
      && !this.passwordDirty;
    if (selectionUnchanged) {
      this.ui.password.value = credentials.password ?? '';
      this.ui.privateKey.value = credentials.privateKey ?? '';
      // 口令必须一并回填：终端页只对服务端发送私钥/密钥链引用，口令单独走 keyPassphrase 字段。
      // 漏掉这一项时加密私钥能保存也能「连接测试」通过，正式进终端却报「私钥已加密，请提供口令」。
      this.ui.keyPassphrase.value = credentials.keyPassphrase ?? '';
      this.ui.certificate.value = credentials.certificate ?? '';
    }
    this.deps.refreshState();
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
    if (!this.pendingHistory || this.pendingHistory.generation !== this.deps.connectGeneration()) return;
    const operation = this.pendingHistory;
    this.pendingHistory = null;
    const connectedAt = Date.now();
    const mutation = ++this.historyMutationSequence;
    this.latestHistoryMutation.set(operation.target, mutation);
    let profile: SavedProfile;
    try {
      profile = await operation.profile;
    } catch {
      return;
    }
    if (this.passwordContext(profile) !== operation.target || this.latestHistoryMutation.get(operation.target) !== mutation) return;
    const key = this.targetKey(profile.host, profile.port, profile.username);
    const rememberedFingerprint = key === this.deps.currentTargetKey() && this.deps.currentRememberedFingerprint()
      ? this.deps.currentRememberedFingerprint()
      : this.deps.hostStore.fingerprintForTarget(key) || profile.fingerprint || '';
    const saved: SavedProfile = {
      ...profile,
      fingerprint: rememberedFingerprint,
      updatedAt: connectedAt,
    };
    if (this.historyPasswordLoading && this.targetKey() === operation.target) {
      this.historyPasswordLoadGeneration++;
      this.historyPasswordLoading = false;
      this.deps.refreshState();
    }
    const result = await this.persistHistoryMutation({ kind: 'upsert', profile: saved });
    if (!result.persisted) {
      this.renderProfiles();
      throw new Error('History persistence failed');
    }
    const retained = this.deps.hostStore.find((item) => this.passwordContext(item) === operation.target);
    if (this.targetKey() === operation.target && retained) this.ui.profileId.value = retained.id;
    this.renderProfiles();
    if (!result.applied) return;
    this.deps.toast(bilingual('主机已加密保存至云端。', 'Host encrypted and saved to the cloud.'));
  }

  async deleteProfile(id: string): Promise<void> {
    const removed = this.deps.hostStore.find((profile) => profile.id === id);
    if (!removed) return;
    const target = this.passwordContext(removed);
    this.latestHistoryMutation.set(target, ++this.historyMutationSequence);
    const result = await this.persistHistoryMutation({ kind: 'delete', target });
    if (!result.persisted) {
      this.renderProfiles();
      this.deps.toast(bilingual('无法删除此历史记录。', 'This history entry could not be deleted.'), 'error');
      return;
    }
    if (this.targetKey() === target) this.clearForm();
    else this.renderProfiles();
  }

  renderProfiles(): void {
    const profiles = this.deps.hostStore.profiles;
    this.deps.setHosts(profiles);
    this.ui.profileList.replaceChildren();
    this.ui.profileCount.textContent = String(profiles.length);
    if (profiles.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-list';
      empty.textContent = bilingual('暂无历史记录', 'No connection history yet.');
      this.ui.profileList.append(empty);
      return;
    }

    for (const profile of profiles) {
      const card = document.createElement('div');
      card.className = `profile-card${profile.id === this.ui.profileId.value ? ' active' : ''}`;

      const main = document.createElement('button');
      main.className = 'profile-main';
      main.type = 'button';
      main.dataset.profileId = profile.id;
      // 与首页主机列表保持一致：图标用地区（国旗），并在 user@host:port 上方显示主机名称。
      const region = document.createElement('span');
      region.className = 'profile-avatar region';
      if (profile.location?.countryCode) {
        region.append(countryFlag(profile.location.countryCode));
        const place = profile.location.city || profile.location.region || profile.location.country;
        region.setAttribute('role', 'img');
        region.setAttribute('aria-label', [place, profile.location.country].filter(Boolean).join(' · '));
        region.title = [place, profile.location.region, profile.location.ip].filter(Boolean).join(' · ');
      } else {
        region.classList.add('unknown');
        region.textContent = '🌐';
        region.setAttribute('role', 'img');
        region.setAttribute('aria-label', bilingual('位置未知', 'Location unknown'));
        region.title = bilingual('位置未知', 'Location unknown');
      }
      const copy = document.createElement('span');
      copy.className = 'profile-copy';
      const label = this.targetLabel(profile.host, profile.port, profile.username);
      const displayName = profile.name?.trim() || label;
      const name = document.createElement('strong');
      name.className = 'profile-name';
      name.textContent = displayName;
      name.title = displayName;
      const address = document.createElement('span');
      address.className = 'profile-address';
      const jumpCount = jumpHopCount(profile.jump);
      address.textContent = jumpCount ? `${label} · 经 ${jumpCount} 跳` : label;
      address.title = jumpCount ? `经 ${jumpCount} 跳 · ${label}` : label;
      const lastConnected = document.createElement('time');
      const connectedAt = new Date(Math.min(profile.updatedAt, Date.now()));
      lastConnected.dateTime = connectedAt.toISOString();
      const formattedTime = new Intl.DateTimeFormat(getLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(connectedAt);
      lastConnected.textContent = bilingual(`最后连接：${formattedTime}`, `Last connected: ${formattedTime}`);
      copy.append(name, address, lastConnected);
      main.append(region, copy);

      const remove = document.createElement('button');
      remove.className = 'profile-delete';
      remove.type = 'button';
      remove.dataset.deleteProfile = profile.id;
      remove.setAttribute('aria-label', bilingual(`删除 ${displayName}`, `Delete ${displayName}`));
      remove.textContent = '\u00d7';
      card.append(main, remove);
      this.ui.profileList.append(card);
    }
  }

  readServerSystemInfo(value: unknown): HostSystemInfo | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const family = record.family;
    if (!['linux', 'darwin', 'freebsd', 'windows', 'unknown'].includes(String(family))) return null;
    const { distribution, name, version, architecture } = record;
    if (typeof distribution !== 'string' || typeof name !== 'string' || typeof version !== 'string' || typeof architecture !== 'string') return null;
    if (distribution.length > 40 || name.length > 120 || version.length > 80 || architecture.length > 32) return null;
    return {
      family: family as HostSystemInfo['family'],
      distribution,
      name,
      version,
      architecture,
    };
  }

  async persistDetectedSystem(target: string, system: HostSystemInfo): Promise<void> {
    await this.profileSaveTask;
    const profile = this.deps.hostStore.find((item) => this.passwordContext(item) === target);
    if (!profile || JSON.stringify(profile.system) === JSON.stringify(system)) return;
    try {
      await this.deps.hostStore.updateSystem(profile.id, system);
      this.renderProfiles();
    } catch {
      this.deps.toast(bilingual('系统信息已探测，但无法保存到主机记录。', 'System information was detected but could not be saved.'), 'error');
    }
  }

  showFormError(message: string, alternate?: string): void {
    this.currentFormError = messageTranslation(message, alternate);
    this.ui.formError.textContent = localize(this.currentFormError);
    this.ui.formError.hidden = false;
    if (document.body.dataset.route === 'files') this.deps.filePage()?.setMessage(localize(this.currentFormError), true);
  }


}
