import { bilingual } from '../../shared/i18n.ts';
import {
  saveHost, hostCredentials, type HostInput,
} from '../../shared/cloud-api';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { Keychain } from '../keychain/page';
import { fillKeychainSelect } from '../keychain/select';
import { testConnection } from './connection-test';
import { HostEditorDom } from './editor-dom';
import { HostJumpEditor } from './editor-jump';
import { HostMeshOnboarding } from './editor-mesh';
import { HostSshImport } from './editor-ssh-import';
import { HostHealthPanel } from './health-panel';
import { inspectCertificate } from './certificate-expiry';
import { certificateHint } from './certificate-expiry-labels';
import { formatHostTags, parseHostTagsInput } from './tags';

export interface HostEditorDependencies {
  root: HTMLElement;
  keychain: Keychain;
  hosts(): CloudHost[];
  refresh(): Promise<void>;
}

/** 主机编辑对话框：协调基础凭据表单、SSH 配置导入、Mesh 入网、跳板机链与连接测试。 */
export class HostEditor {
  readonly dialog: HTMLDialogElement;
  private readonly dom: HostEditorDom;
  private readonly jump: HostJumpEditor;
  private readonly mesh: HostMeshOnboarding;
  private readonly sshImport: HostSshImport;
  private readonly health: HostHealthPanel;
  private editing?: CloudHost;
  private busy = false;
  private returnFocus?: HTMLElement;

  constructor(private readonly deps: HostEditorDependencies) {
    const dialog = deps.root.querySelector<HTMLDialogElement>('#host-editor-dialog')!;
    const form = deps.root.querySelector<HTMLFormElement>('#cloud-host-form')!;
    this.dom = new HostEditorDom(deps.root, form, dialog);
    this.dialog = dialog;
    this.jump = new HostJumpEditor({ dom: this.dom, editing: () => this.editing, keychain: deps.keychain, refreshCertificateHints: () => this.updateCertificateHints() });
    this.mesh = new HostMeshOnboarding({
      dom: this.dom,
      editing: () => this.editing,
      isBusy: () => this.busy,
      setBusy: (busy) => { this.busy = busy; },
    });
    this.sshImport = new HostSshImport({
      dom: this.dom,
      editing: () => this.editing,
      resetMeshOnboarding: () => this.mesh.reset(),
      resetJumpForImport: () => this.jump.reset(),
      appendJumpHop: () => this.jump.appendHop(),
      setHopField: (row, name, value) => this.jump.setHopField(row, name, value),
      updateCredentialFields: () => this.updateCredentialFields(),
      updateMeshFields: () => this.mesh.updateFields(),
      updateJumpFields: () => this.jump.updateFields(),
      showFormResult: (message, ok) => this.dom.showResult(message, ok),
    });
    this.health = new HostHealthPanel(deps.root);

    this.deps.keychain.addEventListener('change', () => {
      fillKeychainSelect(this.dom.field('keychainId') as HTMLSelectElement, this.deps.keychain.keys);
      this.jump.refreshKeychainSelects();
    });
    this.dom.get('#add-jump-hop').addEventListener('click', () => {
      const row = this.jump.appendHop();
      this.jump.updateVisibility();
      row?.querySelector<HTMLInputElement>('[data-hop-field="host"]')?.focus();
    });
    this.deps.root.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => this.close()));
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => {
      this.mesh.reset();
      this.health.reset();
      this.dom.form.reset();
      this.editing = undefined;
      this.returnFocus?.focus();
    });
    this.dom.field('authMethod').addEventListener('change', () => this.updateCredentialFields());
    this.dom.field('onboardingMode').addEventListener('change', () => { this.mesh.updateFields(); this.jump.updateFields(); });
    this.dom.field('jumpAuthMethod').addEventListener('change', () => this.jump.updateCredentialFields());
    this.dom.field('name').addEventListener('input', () => this.mesh.syncName());
    this.dom.get('#create-mesh-node').addEventListener('click', () => void this.mesh.create());
    this.dom.get('#copy-mesh-command').addEventListener('click', () => void this.mesh.copyCommand());
    this.dom.get('#cleanup-mesh-node').addEventListener('click', () => void this.mesh.cleanup(false));
    void this.mesh.loadAvailability();
    this.dom.field('privateKeyFile').addEventListener('change', async () => {
      const input = this.dom.field('privateKeyFile') as HTMLInputElement;
      const file = input.files?.[0];
      input.setCustomValidity('');
      if (!file) return;
      input.setCustomValidity(bilingual('正在读取私钥文件。', "Reading the private key file."));
      try {
        if (file.size > 65536) throw new Error(bilingual('私钥文件不能超过 64 KiB。', "The private key file cannot exceed 64 KiB."));
        const text = await file.text();
        if (this.dialog.open && input.files?.[0] === file) {
          this.dom.field('privateKey').value = text;
          input.setCustomValidity('');
        }
      } catch (error) {
        if (input.files?.[0] !== file) return;
        input.setCustomValidity(bilingual('私钥文件读取失败，请重新选择。', "Failed to read the private key file. Choose it again."));
        const node = this.dom.get('#host-form-error');
        node.textContent = error instanceof Error ? error.message : bilingual('私钥读取失败。', "Failed to read the private key.");
        node.hidden = false;
      }
    });
    this.dom.get('#test-cloud-host').addEventListener('click', () => void this.test());
    this.dom.get<HTMLInputElement>('#ssh-config-file').addEventListener('change', () => void this.sshImport.readFile());
    this.dom.get('#parse-ssh-config').addEventListener('click', () => this.sshImport.parse());
    this.dom.get<HTMLSelectElement>('#ssh-config-alias').addEventListener('change', () => this.sshImport.updatePreview());
    this.dom.get('#apply-ssh-config').addEventListener('click', () => { this.sshImport.apply(); this.updateCertificateHints(); });
    this.dom.form.addEventListener('input', (event) => {
      if (event.target instanceof HTMLTextAreaElement) this.updateCertificateHint(event.target);
    });
    this.dom.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
  }

  get isOpen(): boolean { return this.dialog.open; }
  get isBusy(): boolean { return this.busy; }

  open(host?: CloudHost): void {
    if (this.busy) return;
    this.mesh.reset();
    this.returnFocus = document.activeElement as HTMLElement;
    this.editing = host; this.dom.form.reset();
    this.sshImport.reset(!host);
    this.dom.field('onboardingMode').value = host?.jump ? 'jump' : 'direct';
    this.mesh.updateModeOptions();
    (this.dom.field('privateKeyFile') as HTMLInputElement).setCustomValidity('');
    this.dom.get('#host-dialog-title').textContent = host ? bilingual('编辑主机', "Edit host") : bilingual('添加主机', "Add host");
    for (const name of ['name', 'group', 'host', 'port', 'username', 'authMethod', 'fingerprint', 'hostCaKey', 'hostPublicKey', 'initialCommand', 'termType', 'encoding'] as const) {
      if (host) this.dom.field(name).value = String(host[name] ?? '');
    }
    this.dom.field('tags').value = formatHostTags(host?.tags);
    this.dom.field('sessionPlacement').value = host?.sessionPlacement ?? 'auto';
    const locationHostSelect = this.dom.field('locationHostId') as HTMLSelectElement;
    locationHostSelect.replaceChildren(new Option(bilingual('无（按目标、首跳与请求来源自动推导）', "None (derived automatically from the target, first hop and request origin)"), ''));
    for (const candidate of this.deps.hosts()) {
      if (host && candidate.id === host.id) continue;
      locationHostSelect.append(new Option(`${candidate.name}（${candidate.host}）`, candidate.id));
    }
    locationHostSelect.value = host?.locationHostId ?? '';
    if (host?.keychainId) this.dom.field('authMethod').value = 'keychain';
    fillKeychainSelect(this.dom.field('keychainId') as HTMLSelectElement, this.deps.keychain.keys, host?.keychainId ?? '');
    fillKeychainSelect(this.dom.field('jumpKeychainId') as HTMLSelectElement, this.deps.keychain.keys);
    this.jump.loadHost(host);
    this.dom.field('certificate').value = host?.certificate ?? '';
    this.updateCertificateHints();
    this.deps.root.querySelectorAll('[data-credential-hint]').forEach((node) => { node.textContent = host
      ? bilingual('留空保留已保存的凭据；切换认证方式时需填写新凭据。', "Leave blank to keep the saved credential; enter a new one when changing the authentication method.")
      : bilingual('凭据仅由 Worker 加密后存入 D1。', "Credentials are encrypted by the Worker before being stored in D1."); });
    const groups = this.dom.get('#host-groups'); groups.replaceChildren();
    for (const group of new Set(this.deps.hosts().map((item) => item.group))) {
      const option = document.createElement('option'); option.value = group; groups.append(option);
    }
    this.dom.get('#host-form-error').hidden = true;
    this.updateCredentialFields(); this.mesh.updateFields(); this.jump.updateFields();
    if (host) this.health.open(host.id);
    else this.health.reset();
    this.dialog.showModal(); this.dom.field('name').focus();
  }

  close(): void {
    if (this.busy) return;
    void this.mesh.cleanup(true);
    this.dialog.close();
  }

  private updateCredentialFields(): void {
    const method = this.dom.field('authMethod').value;
    this.dom.get('#cloud-password-field').hidden = method !== 'password';
    this.dom.get('#cloud-key-field').hidden = method !== 'publickey';
    this.dom.get('#cloud-key-file-field').hidden = method !== 'publickey';
    this.dom.field('privateKeyFile').disabled = method !== 'publickey';
    this.dom.get('#cloud-keychain-field').hidden = method !== 'keychain';
    // 「上传私钥」与「密钥链」两种公钥方式都要能填口令和可选证书
    this.dom.get('#cloud-key-passphrase-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.dom.get('#cloud-certificate-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.dom.field('keychainId').required = method === 'keychain';
    if (method === 'keychain') void this.deps.keychain.load();
  }

  private updateCertificateHints(): void {
    for (const textarea of this.dom.form.querySelectorAll<HTMLTextAreaElement>(
      'textarea[name="certificate"], textarea[name="jumpCertificate"], textarea[data-hop-field="certificate"]',
    )) {
      this.updateCertificateHint(textarea);
    }
  }

  private updateCertificateHint(textarea: HTMLTextAreaElement): void {
    const name = textarea.name || textarea.dataset.hopField;
    if (name !== 'certificate' && name !== 'jumpCertificate') return;
    const hint = textarea.closest('label')?.querySelector<HTMLElement>('[data-cert-expiry]');
    if (!hint) return;
    const info = certificateHint(inspectCertificate(textarea.value));
    hint.hidden = !info;
    hint.textContent = info?.text ?? '';
    hint.classList.remove('is-muted', 'is-warning', 'is-danger');
    if (info) hint.classList.add(`is-${info.tone}`);
  }

  private async test(): Promise<void> {
    const { dom } = this;
    if (this.busy || !dom.form.reportValidity()) return;
    if (dom.field('onboardingMode').value === 'mesh' && !this.mesh.ip) {
      this.mesh.showStatus(bilingual('请先创建 Mesh 节点并等待其上线。', "Create a Mesh node and wait for it to come online first.")); return;
    }
    const value = (name: string) => dom.field(name).value;
    const selection = value('authMethod');
    const method: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
    let password = method === 'password' ? value('password') : '';
    let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
    const keychainId = selection === 'keychain' ? value('keychainId') : '';
    let keyPassphrase = method === 'publickey' ? value('keyPassphrase') : '';
    const certificate = method === 'publickey' ? value('certificate').trim() : '';

    this.busy = true;
    const testButton = dom.get<HTMLButtonElement>('#test-cloud-host');
    const saveButton = dom.get<HTMLButtonElement>('#save-cloud-host');
    testButton.disabled = true; saveButton.disabled = true;
    testButton.textContent = bilingual('测试中…', "Testing…");
    dom.get('#host-form-error').hidden = true;
    try {
      // 编辑既有主机时凭据可以留空以沿用原凭据，这里取回已保存凭据做真实探测，
      // 保证测试与后续保存使用同一份凭据。
      const keepCredential = this.editing?.authMethod === method && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === this.editing.keychainId : !privateKey && !this.editing.keychainId);
      if (this.editing && keepCredential) {
        const saved = await hostCredentials(this.editing.id);
        if (selection === 'password') password = saved.password ?? '';
        else {
          if (selection === 'publickey') privateKey = saved.privateKey ?? '';
          keyPassphrase = keyPassphrase || saved.keyPassphrase || '';
        }
      }
      const jump = await this.jump.buildInput();
      const hostCaKey = value('hostCaKey').trim();
      const result = await testConnection({
        host: value('host').trim(), port: Number(value('port')), username: value('username').trim(),
        authMethod: method, fingerprint: value('fingerprint').trim(),
        ...(hostCaKey ? { hostCaKey } : {}),
        ...(method === 'password' ? { password } : keychainId ? { keychainId } : { privateKey }),
        ...(method === 'publickey' && certificate ? { certificate } : {}),
        ...(method === 'publickey' && keyPassphrase ? { keyPassphrase } : {}),
        ...(jump ? { jump } : {}),
      });
      const detail = result.ok && result.fingerprint
        ? bilingual(`（服务器指纹 ${result.fingerprint}）`, ` (server fingerprint ${result.fingerprint})`)
        : '';
      if (result.ok && result.publicKey) dom.field('hostPublicKey').value = result.publicKey;
      dom.showResult(`${result.message}${detail}`, result.ok, {
        stages: result.stages,
        ...(result.suggestion ? { suggestion: result.suggestion } : {}),
      });
    } catch (error) {
      dom.showResult(error instanceof Error ? error.message : bilingual('测试失败。', "Test failed."), false);
    } finally {
      this.busy = false;
      testButton.disabled = false; saveButton.disabled = false;
      testButton.textContent = bilingual('测试连接', "Test connection");
    }
  }

  private async save(): Promise<void> {
    const { dom } = this;
    if (this.busy || !dom.form.reportValidity()) return;
    if (dom.field('onboardingMode').value === 'mesh' && !this.mesh.ip) {
      this.mesh.showStatus(bilingual('请先创建 Mesh 节点并等待其上线。', "Create a Mesh node and wait for it to come online first.")); return;
    }
    const tags = parseHostTagsInput(dom.field('tags').value);
    if (tags.error) {
      dom.showResult(tags.error, false);
      return;
    }
    this.busy = true;
    const button = dom.get<HTMLButtonElement>('#save-cloud-host'); button.disabled = true; button.textContent = bilingual('加密保存中…', "Saving encrypted…");
    try {
      const value = (name: string) => dom.field(name).value;
      const jump = await this.jump.buildInput();
      const input: HostInput = {
        name: value('name'), group: value('group'), host: value('host').trim(), port: Number(value('port')),
        username: value('username').trim(), authMethod: value('authMethod') === 'password' ? 'password' : 'publickey',
        // 标签提交最终值（空数组表示清除），与批量 PATCH 的「并集」语义区分。
        tags: tags.tags,
        fingerprint: value('fingerprint').trim(), hostCaKey: value('hostCaKey').trim(),
        hostPublicKey: value('hostPublicKey').trim(),
        initialCommand: value('initialCommand'), termType: value('termType'), encoding: value('encoding'),
        sessionPlacement: value('sessionPlacement') as HostInput['sessionPlacement'],
        locationHostId: value('locationHostId'),
        ...(this.mesh.originIp ? { locationHost: this.mesh.originIp } : {}),
        ...(jump ? { jump } : {}),
      };
      if (value('authMethod') === 'keychain') input.keychainId = value('keychainId');
      else {
        const credential = input.authMethod === 'password' ? 'password' : 'privateKey';
        if (value(credential) || !this.editing || this.editing.authMethod !== input.authMethod || this.editing.keychainId) input[credential] = value(credential);
      }
      // 私钥口令留空表示沿用旧值；但若本次换了新私钥，留空就是「新私钥无口令」。
      if (input.authMethod === 'publickey') {
        const passphrase = value('keyPassphrase');
        if (passphrase || input.privateKey !== undefined) input.keyPassphrase = passphrase;
        // 证书字段在编辑时已回填，始终显式提交，空值表示清除。
        input.certificate = value('certificate').trim();
      }
      await saveHost(input, this.editing?.id);
      this.mesh.reset();
      this.dialog.close(); await this.deps.refresh();
    } catch (error) {
      dom.showResult(error instanceof Error ? error.message : bilingual('保存失败。', "Save failed."), false);
    } finally { this.busy = false; button.disabled = false; button.textContent = bilingual('加密保存', "Save encrypted"); }
  }
}
