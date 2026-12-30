import { createElement, KeyRound, Plus, RefreshCw, Copy, Download, Pencil, Trash2, X, Terminal } from 'lucide';
import { listKeychain, saveKeychainKey, removeKeychainKey, exportKeychainKey, generateKeychainKey, diagnoseKeychain, type KeychainKey } from '../../shared/cloud-api';
import type { KeychainDiagnosticsResult } from '../../../../src/shared/keychain-diagnostics';
import './page.css';
import { keychainTemplate } from './view';
import { inspectCertificate } from '../hosts/certificate-expiry';
import { certificateExpiryBadge, certificateHint } from '../hosts/certificate-expiry-labels';

export class Keychain extends EventTarget {
  readonly root = document.createElement('section');
  keys: KeychainKey[] = [];
  private generation = 0;
  private editorGeneration = 0;
  private editing?: KeychainKey;
  private busy = false;
  private diagnosing = false;
  private diagnostics?: KeychainDiagnosticsResult;
  private returnFocus?: HTMLElement;
  private readonly dialog: HTMLDialogElement;
  private readonly form: HTMLFormElement;

  constructor(openTerminal: () => void) {
    super();
    this.root.className = 'keychain-page'; this.root.hidden = true;
    this.root.innerHTML = keychainTemplate();
    this.dialog = this.root.querySelector('dialog')!;
    this.form = this.dialog.querySelector('form')!;
    this.root.querySelector('[data-new]')!.prepend(createElement(Plus));
    this.root.querySelector('[data-terminal]')!.append(createElement(Terminal));
    this.root.querySelector('[data-terminal]')!.addEventListener('click', openTerminal);
    this.root.querySelector('[data-refresh]')!.append(createElement(RefreshCw));
    this.root.querySelector('[data-generate]')!.prepend(createElement(KeyRound));
    this.root.querySelector('[data-generate]')!.addEventListener('click', () => void this.generate());
    this.root.querySelector('[aria-label="关闭"]')!.append(createElement(X));
    this.root.querySelector('[data-new]')!.addEventListener('click', () => this.open());
    this.root.querySelector('[data-refresh]')!.addEventListener('click', () => void this.load());
    this.root.querySelector('[data-diagnose]')!.addEventListener('click', () => void this.diagnose());
    this.root.querySelector('input[type="search"]')!.addEventListener('input', () => this.render());
    this.root.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => { if (!this.busy) this.dialog.close(); }));
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => { this.form.reset(); this.editing = undefined; this.editorGeneration++; this.returnFocus?.focus(); });
    this.field('file').addEventListener('change', () => void this.readFile());
    this.field('certificate').addEventListener('input', () => this.updateCertificateHint());
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
    window.addEventListener('auth-required', () => this.clear());
  }

  private field(name: string): HTMLInputElement | HTMLTextAreaElement {
    return this.form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
  }

  async load(): Promise<void> {
    const generation = this.generation;
    const button = this.root.querySelector<HTMLButtonElement>('[data-refresh]')!;
    button.disabled = true; this.message('正在加载密钥…');
    this.diagnostics = undefined; this.renderDiagnostics();
    try {
      const keys = await listKeychain();
      if (generation !== this.generation) return;
      this.keys = keys; this.render(); this.message(''); this.dispatchEvent(new Event('change'));
    } catch (error) { if (generation === this.generation) this.message(error instanceof Error ? error.message : '密钥加载失败。'); }
    finally { button.disabled = false; }
  }

  show(): void { this.root.hidden = false; void this.load(); this.root.querySelector('h1')!.focus(); }
  hide(): void { this.root.hidden = true; }
  clear(): void {
    this.generation++; this.keys = []; this.diagnostics = undefined;
    this.dialog.close(); this.form.reset(); this.render(); this.renderDiagnostics();
    this.dispatchEvent(new Event('change'));
  }

  private async diagnose(): Promise<void> {
    if (this.diagnosing) return;
    const button = this.root.querySelector<HTMLButtonElement>('[data-diagnose]')!;
    const generation = this.generation;
    this.diagnosing = true; button.disabled = true; this.message('正在体检密钥链…');
    try {
      const result = await diagnoseKeychain();
      if (generation !== this.generation) return;
      this.diagnostics = result;
      this.renderDiagnostics();
      const { summary } = result;
      this.message(`体检完成：共 ${summary.total} 个密钥，${summary.ok} 个正常，${summary.warning} 个警告，${summary.error} 个异常。`);
    } catch (error) {
      if (generation === this.generation) this.message(error instanceof Error ? error.message : '密钥链体检失败。');
    } finally {
      this.diagnosing = false; button.disabled = false;
    }
  }

  private renderDiagnostics(): void {
    const container = this.root.querySelector<HTMLElement>('.keychain-diagnostics')!;
    container.replaceChildren();
    const result = this.diagnostics;
    if (!result) { container.hidden = true; return; }
    container.hidden = false;
    if (!result.keys.length) {
      const empty = document.createElement('p'); empty.className = 'home-empty'; empty.textContent = '暂无可体检的密钥';
      container.append(empty); return;
    }
    const certStates: Record<string, string> = {
      valid: '有效', expiring: '临期', expired: '已过期', 'not-yet-valid': '尚未生效', invalid: '无效',
    };
    for (const key of result.keys) {
      const card = document.createElement('article');
      card.className = `keychain-diagnostic keychain-diagnostic-${key.status}`;
      const head = document.createElement('div'); head.className = 'keychain-diagnostic-head';
      const name = document.createElement('strong'); name.textContent = key.name;
      const badge = document.createElement('span'); badge.className = `keychain-badge keychain-badge-${key.status}`;
      badge.textContent = key.status === 'ok' ? '正常' : key.status === 'warning' ? '警告' : '异常';
      head.append(name, badge);
      const meta = document.createElement('div'); meta.className = 'keychain-diagnostic-meta';
      const type = document.createElement('span');
      type.textContent = `类型：${key.bits !== undefined ? `${key.keyType} · ${key.bits} 位` : key.keyType}`;
      const fingerprint = document.createElement('code');
      fingerprint.textContent = `SHA256 指纹：${key.fingerprint || '不可用'}`;
      meta.append(type, fingerprint);
      card.append(head, meta);
      if (key.certificate) {
        const cert = document.createElement('div'); cert.className = 'keychain-diagnostic-cert';
        const parts = [`证书：${certStates[key.certificate.state] ?? key.certificate.state}`];
        if (key.certificate.validBeforeMs !== undefined) parts.push(`有效期至 ${new Date(key.certificate.validBeforeMs).toLocaleDateString()}`);
        if (key.certificate.daysRemaining !== undefined) parts.push(`剩余 ${key.certificate.daysRemaining} 天`);
        if (key.certificate.keyId) parts.push(`Key ID：${key.certificate.keyId}`);
        parts.push(`Principal：${key.certificate.principals.length ? key.certificate.principals.join(', ') : '无'}`);
        cert.textContent = parts.join(' · ');
        card.append(cert);
      }
      const hosts = document.createElement('div'); hosts.className = 'keychain-diagnostic-hosts';
      hosts.textContent = key.hosts.length
        ? `引用主机：${key.hosts.map((host) => `${host.name}（${host.host}:${host.port}）`).join('、')}`
        : '引用主机：未被任何主机引用';
      card.append(hosts);
      if (key.issues.length) {
        const issues = document.createElement('ul'); issues.className = 'keychain-diagnostic-issues';
        for (const issue of key.issues) {
          const item = document.createElement('li'); item.className = `is-${issue.severity}`; item.textContent = issue.message;
          issues.append(item);
        }
        card.append(issues);
      }
      container.append(card);
    }
  }

  private message(text: string, nodes: Node[] = []): void {
    const status = this.root.querySelector<HTMLElement>('.keychain-status')!;
    status.replaceChildren(text, ...nodes); status.hidden = !text;
  }

  /** 导出加密私钥时把口令显示出来：缺了口令，下载的文件等同报废。 */
  private revealPassphrase(passphrase: string): void {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'home-button';
    button.textContent = '复制口令';
    button.addEventListener('click', () => {
      void navigator.clipboard.writeText(passphrase);
      button.textContent = '已复制';
    });
    this.message('私钥已下载。该私钥带有口令，口令为：', [document.createTextNode(passphrase), button]);
  }

  private render(): void {
    const list = this.root.querySelector<HTMLElement>('.keychain-list')!; list.replaceChildren();
    const query = this.root.querySelector<HTMLInputElement>('input[type="search"]')!.value.trim().toLowerCase();
    const keys = this.keys.filter((key) => `${key.name} ${key.fingerprint}`.toLowerCase().includes(query));
    if (!keys.length) { const empty = document.createElement('p'); empty.className = 'home-empty'; empty.textContent = query ? '没有匹配的密钥' : '暂无密钥'; list.append(empty); }
    for (const key of keys) {
      const row = document.createElement('article'); row.className = 'keychain-row';
      const details = document.createElement('div'); details.className = 'keychain-copy';
      const name = document.createElement('strong'); name.textContent = key.name;
      const fingerprint = document.createElement('code'); fingerprint.textContent = key.fingerprint;
      const publicKey = document.createElement('textarea'); publicKey.readOnly = true; publicKey.rows = 2; publicKey.value = key.publicKey; publicKey.setAttribute('aria-label', `${key.name} 公钥`);
      const meta = document.createElement('small'); meta.textContent = `${key.publicKey.split(' ')[0]}${key.certificate ? ' · 含证书' : ''} · ${new Date(key.updatedAt).toLocaleDateString()}`;
      const certBadge = key.certificate ? certificateExpiryBadge(inspectCertificate(key.certificate)) : undefined;
      if (certBadge) {
        const badge = document.createElement('span');
        badge.className = `host-cert-badge ${certBadge.tone}`;
        badge.textContent = certBadge.label;
        badge.title = certBadge.title;
        badge.setAttribute('aria-label', certBadge.title);
        meta.append(' ', badge);
      }
      details.append(name, meta, fingerprint, publicKey);
      const actions = document.createElement('div'); actions.className = 'keychain-actions';
      const commands = [
        ['复制公钥', Copy, async () => { await navigator.clipboard.writeText(key.publicKey); this.message('公钥已复制。'); }],
        ...(key.certificate ? [['复制证书', Copy, async () => { await navigator.clipboard.writeText(key.certificate!); this.message('SSH 证书已复制。'); }] as const] : []),
        ['下载私钥', Download, async () => {
          if (!confirm(`下载「${key.name}」的私钥？若该私钥带口令，下载后会一并显示口令，请妥善保管。`)) return;
          const generation = this.generation;
          const { privateKey, passphrase } = await exportKeychainKey(key.id);
          if (generation !== this.generation) return;
          const url = URL.createObjectURL(new Blob([privateKey + '\n'], { type: 'application/octet-stream' }));
          const link = document.createElement('a'); link.href = url; link.download = `${key.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'edgessh'}.key`; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          // 不给口令的话，导出的加密私钥用户根本用不了。
          if (passphrase) this.revealPassphrase(passphrase);
          else this.message('私钥已下载，请妥善保管下载的文件。');
        }],
        ['编辑密钥', Pencil, async () => this.open(key)],
        ['删除密钥', Trash2, async () => {
          if (!confirm(`删除密钥「${key.name}」？此操作无法撤销。`)) return;
          await removeKeychainKey(key.id); await this.load();
        }],
      ] as const;
      for (const [label, icon, command] of commands) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'home-button';
        button.title = label; button.setAttribute('aria-label', `${label} ${key.name}`); button.append(createElement(icon));
        button.addEventListener('click', async () => {
          button.disabled = true;
          try { await command(); } catch (error) { this.message(error instanceof Error ? error.message : '操作失败，请重试。'); }
          finally { button.disabled = false; }
        });
        actions.append(button);
      }
      row.append(createElement(KeyRound), details, actions); list.append(row);
    }
  }

  private open(key?: KeychainKey): void {
    this.returnFocus = document.activeElement as HTMLElement;
    this.form.reset(); this.editing = key; this.editorGeneration++;
    (this.field('file') as HTMLInputElement).setCustomValidity('');
    this.field('name').value = key?.name ?? '';
    this.field('privateKey').required = !key;
    this.field('certificate').value = key?.certificate ?? '';
    this.updateCertificateHint();
    this.field('publicKey').value = key?.publicKey ?? '';
    this.dialog.querySelector('h2')!.textContent = key ? '编辑密钥' : '新建密钥';
    this.dialog.querySelector<HTMLElement>('[role="alert"]')!.hidden = true;
    this.dialog.querySelector('[data-key-help]')!.textContent = this.editing
      ? '私钥留空保留原值；更换私钥时请更新公钥或将公钥留空；证书留空表示不使用证书。'
      : '支持未加密与带口令的 OpenSSH、PEM、PKCS#8 私钥 · 公钥留空时自动提取 · 可附加 OpenSSH 用户证书 · 私钥加密保存。';
    this.dialog.showModal(); this.field('name').focus();
  }

  private async generate(): Promise<void> {
    if (this.busy) return;
    if ((this.field('privateKey').value.trim() || this.field('publicKey').value.trim()) && !confirm('生成新密钥并替换当前输入的公钥和私钥？')) return;
    const button = this.form.querySelector<HTMLButtonElement>('[data-generate]')!;
    const submit = this.form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    const generation = this.generation, editorGeneration = this.editorGeneration;
    this.busy = true; button.disabled = true; submit.disabled = true;
    button.lastChild!.textContent = '生成中…';
    for (const name of ['privateKey', 'publicKey', 'file', 'passphrase', 'certificate']) this.field(name).disabled = true;
    this.dialog.querySelector<HTMLElement>('[role="alert"]')!.hidden = true;
    try {
      const pair = await generateKeychainKey();
      if (generation !== this.generation || editorGeneration !== this.editorGeneration) return;
      this.field('privateKey').value = pair.privateKey; this.field('publicKey').value = pair.publicKey;
      this.field('file').value = ''; this.field('file').setCustomValidity('');
      // 生成的密钥没有口令，清掉可能残留的旧口令输入；旧证书也不再匹配。
      this.field('passphrase').value = '';
      this.field('certificate').value = '';
      this.updateCertificateHint();
    } catch (error) { if (generation === this.generation && editorGeneration === this.editorGeneration) this.formError(error); }
    finally {
      this.busy = false; button.disabled = false; submit.disabled = false; button.lastChild!.textContent = '生成';
      for (const name of ['privateKey', 'publicKey', 'file', 'passphrase', 'certificate']) this.field(name).disabled = false;
    }
  }

  private async readFile(): Promise<void> {
    const input = this.field('file') as HTMLInputElement;
    const file = input.files?.[0]; input.setCustomValidity(''); if (!file) return;
    const generation = this.editorGeneration;
    input.setCustomValidity('正在读取私钥文件。');
    try {
      if (file.size > 65536) throw new Error('私钥文件不能超过 64 KiB。');
      const text = await file.text();
      if (generation === this.editorGeneration && input.files?.[0] === file) { this.field('privateKey').value = text; input.setCustomValidity(''); }
    } catch (error) {
      if (generation === this.editorGeneration) { input.setCustomValidity('私钥文件读取失败，请重新选择。'); this.formError(error); }
    }
  }

  private updateCertificateHint(): void {
    const hint = this.form.querySelector<HTMLElement>('[data-cert-expiry]');
    if (!hint) return;
    const info = certificateHint(inspectCertificate(this.field('certificate').value));
    hint.hidden = !info;
    hint.textContent = info?.text ?? '';
    hint.classList.remove('is-muted', 'is-warning', 'is-danger');
    if (info) hint.classList.add(`is-${info.tone}`);
  }

  private formError(error: unknown): void {
    const message = this.dialog.querySelector<HTMLElement>('[role="alert"]')!;
    message.textContent = error instanceof Error ? error.message : '保存失败，请重试。'; message.hidden = false;
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    const button = this.form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    const generation = this.generation;
    this.busy = true; button.disabled = true; button.textContent = '保存中…';
    try {
      const privateKey = this.field('privateKey').value;
      const passphrase = this.field('passphrase').value;
      const certificate = this.field('certificate').value.trim();
      await saveKeychainKey({ name: this.field('name').value,
        privateKey: privateKey || undefined, publicKey: this.field('publicKey').value,
        // 新建时没有证书不发字段；编辑时始终发送，空值表示清除旧证书。
        ...(certificate || this.editing ? { certificate } : {}),
        // 口令留空的语义取决于有没有旧值可沿用：更换私钥时留空表示「新私钥未加密」，必须显式发出
        // 空口令去清掉旧口令；不换私钥时留空表示沿用原口令，干脆不带这个字段。新建本就没有旧
        // 口令，发出空字段只是噪声。
        ...(passphrase || (privateKey && this.editing) ? { passphrase } : {}),
      }, this.editing?.id);
      if (generation !== this.generation) return;
      this.dialog.close(); await this.load();
    } catch (error) { if (generation === this.generation) this.formError(error); }
    finally { this.busy = false; button.disabled = false; button.textContent = '保存'; }
  }
}
