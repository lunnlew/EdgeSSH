import {
  saveHost, hostCredentials, hostJumpCredentials, meshConfig, createMeshNode,
  getMeshNodeStatus, deleteMeshNode, type Credentials, type HostInput, type JumpHostInput,
} from '../../cloud-api';
import type { CloudHost, CloudHostJump } from '../../../../src/shared/host-contracts';
import type { Keychain } from '../keychain/page';
import { fillKeychainSelect } from '../../keychain-select';
import { testConnection } from '../../connection-test';
import { MAX_SSH_CONFIG_BYTES, parseSshConfig, type SshConfigHost } from '../../ssh-config';
import { jumpChainHops } from './jump';

const MAX_JUMP_HOPS = 4;
const STATIC_JUMP_FIELDS: Record<string, string> = {
  host: 'jumpHost', port: 'jumpPort', username: 'jumpUsername', authMethod: 'jumpAuthMethod',
  password: 'jumpPassword', privateKey: 'jumpPrivateKey', keychainId: 'jumpKeychainId',
  keyPassphrase: 'jumpKeyPassphrase', certificate: 'jumpCertificate', fingerprint: 'jumpFingerprint',
  hostCaKey: 'jumpHostCaKey',
};

export interface HostEditorDependencies {
  root: HTMLElement;
  keychain: Keychain;
  hosts(): CloudHost[];
  refresh(): Promise<void>;
}

/** 主机编辑对话框：SSH 配置导入、Mesh 入网、跳板机链与连接测试都在此维护。 */
export class HostEditor {
  readonly dialog: HTMLDialogElement;
  private readonly form: HTMLFormElement;
  private editing?: CloudHost;
  private sshImportHosts: SshConfigHost[] = [];
  private sshImportWarnings: string[] = [];
  private busy = false;
  private returnFocus?: HTMLElement;
  private meshAvailable = false;
  private meshNodeId: string | null = null;
  private meshPoll: ReturnType<typeof setInterval> | null = null;
  private meshIp: string | null = null;
  private meshOriginIp: string | null = null;
  private firstJumpMeta?: CloudHostJump;
  private firstJumpCredentials?: Credentials;
  private readonly savedJumpCredentials = new Map<number, Credentials>();
  private readonly jumpHopMeta = new WeakMap<HTMLElement, CloudHostJump>();
  private readonly jumpHopCredentials = new WeakMap<HTMLElement, Credentials>();
  private readonly jumpHopIndex = new WeakMap<HTMLElement, number>();

  constructor(private readonly deps: HostEditorDependencies) {
    this.dialog = this.get<HTMLDialogElement>('#host-editor-dialog');
    this.form = this.get<HTMLFormElement>('#cloud-host-form');
    this.deps.keychain.addEventListener('change', () => {
      fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.deps.keychain.keys);
      fillKeychainSelect(this.field('jumpKeychainId') as HTMLSelectElement, this.deps.keychain.keys);
      for (const select of this.get('#jump-upstream-hops').querySelectorAll<HTMLSelectElement>('select[data-hop-field="keychainId"]')) {
        fillKeychainSelect(select, this.deps.keychain.keys, select.value);
      }
    });
    this.get('#add-jump-hop').addEventListener('click', () => {
      const row = this.appendJumpHop();
      this.updateJumpFieldVisibility();
      row?.querySelector<HTMLInputElement>('[data-hop-field="host"]')?.focus();
    });
    this.root.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => this.close()));
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => {
      this.stopMeshPoll();
      this.form.reset();
      this.editing = undefined;
      this.returnFocus?.focus();
    });
    this.field('authMethod').addEventListener('change', () => this.updateCredentialFields());
    this.field('onboardingMode').addEventListener('change', () => { this.updateMeshFields(); this.updateJumpFields(); });
    this.field('jumpAuthMethod').addEventListener('change', () => this.updateJumpCredentialFields());
    this.field('name').addEventListener('input', () => {
      if (this.field('onboardingMode').value === 'mesh' && !this.meshNodeId) {
        this.field('meshNodeName').value = this.field('name').value.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 60);
      }
    });
    this.get('#create-mesh-node').addEventListener('click', () => void this.createNode());
    this.get('#copy-mesh-command').addEventListener('click', () => void this.copyMeshCommand());
    this.get('#cleanup-mesh-node').addEventListener('click', () => void this.cleanupMeshNode(false));
    void meshConfig().then(({ enabled }) => {
      this.meshAvailable = enabled;
      this.updateModeOptions();
    }).catch(() => { this.meshAvailable = false; this.updateModeOptions(); });
    this.field('privateKeyFile').addEventListener('change', async () => {
      const input = this.field('privateKeyFile') as HTMLInputElement;
      const file = input.files?.[0];
      input.setCustomValidity('');
      if (!file) return;
      input.setCustomValidity('正在读取私钥文件。');
      try {
        if (file.size > 65536) throw new Error('私钥文件不能超过 64 KiB。');
        const text = await file.text();
        if (this.dialog.open && input.files?.[0] === file) {
          this.field('privateKey').value = text;
          input.setCustomValidity('');
        }
      } catch (error) {
        if (input.files?.[0] !== file) return;
        input.setCustomValidity('私钥文件读取失败，请重新选择。');
        const node = this.get('#host-form-error');
        node.textContent = error instanceof Error ? error.message : '私钥读取失败。';
        node.hidden = false;
      }
    });
    this.get('#test-cloud-host').addEventListener('click', () => void this.test());
    this.get<HTMLInputElement>('#ssh-config-file').addEventListener('change', () => void this.readSshConfigFile());
    this.get('#parse-ssh-config').addEventListener('click', () => this.parseSshImport());
    this.get<HTMLSelectElement>('#ssh-config-alias').addEventListener('change', () => this.updateSshImportPreview());
    this.get('#apply-ssh-config').addEventListener('click', () => this.applySshImport());
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
  }

  get isOpen(): boolean { return this.dialog.open; }
  get isBusy(): boolean { return this.busy; }

  private get root(): HTMLElement { return this.deps.root; }
  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private field(name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
    return this.form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  }

  open(host?: CloudHost): void {
    if (this.busy) return;
    this.resetMeshOnboarding();
    this.returnFocus = document.activeElement as HTMLElement;
    this.editing = host; this.form.reset();
    this.resetSshImport(!host);
    this.field('onboardingMode').value = host?.jump ? 'jump' : 'direct';
    this.updateModeOptions();
    (this.field('privateKeyFile') as HTMLInputElement).setCustomValidity('');
    this.get('#host-dialog-title').textContent = host ? '编辑主机' : '添加主机';
    for (const name of ['name', 'group', 'host', 'port', 'username', 'authMethod', 'fingerprint', 'hostCaKey', 'initialCommand', 'termType', 'encoding'] as const) {
      if (host) this.field(name).value = String(host[name] ?? '');
    }
    this.field('sessionPlacement').value = host?.sessionPlacement ?? 'auto';
    if (host?.keychainId) this.field('authMethod').value = 'keychain';
    fillKeychainSelect(this.field('keychainId') as HTMLSelectElement, this.deps.keychain.keys, host?.keychainId ?? '');
    fillKeychainSelect(this.field('jumpKeychainId') as HTMLSelectElement, this.deps.keychain.keys);
    this.resetJumpHops();
    this.firstJumpMeta = host?.jump;
    this.firstJumpCredentials = undefined;
    this.savedJumpCredentials.clear();
    if (host?.jump) {
      this.field('jumpHost').value = host.jump.host;
      this.field('jumpPort').value = String(host.jump.port);
      this.field('jumpUsername').value = host.jump.username;
      this.field('jumpAuthMethod').value = host.jump.keychainId ? 'keychain' : host.jump.authMethod;
      this.field('jumpFingerprint').value = host.jump.fingerprint ?? '';
      this.field('jumpHostCaKey').value = host.jump.hostCaKey ?? '';
      this.field('jumpCertificate').value = host.jump.certificate ?? '';
      fillKeychainSelect(this.field('jumpKeychainId') as HTMLSelectElement, this.deps.keychain.keys, host.jump.keychainId ?? '');
      let upstreamIndex = 1;
      for (let upstream = host.jump.jump; upstream; upstream = upstream.jump) {
        this.appendJumpHop(upstream, upstreamIndex++);
      }
      void this.loadJumpCredentials(host);
    }
    this.field('certificate').value = host?.certificate ?? '';
    this.root.querySelectorAll('[data-credential-hint]').forEach((node) => { node.textContent = host ? '留空保留已保存的凭据；切换认证方式时需填写新凭据。' : '凭据仅由 Worker 加密后存入 D1。'; });
    const groups = this.get('#host-groups'); groups.replaceChildren();
    for (const group of new Set(this.deps.hosts().map((item) => item.group))) {
      const option = document.createElement('option'); option.value = group; groups.append(option);
    }
    this.get('#host-form-error').hidden = true;
    this.updateCredentialFields(); this.updateMeshFields(); this.updateJumpFields();
    this.dialog.showModal(); this.field('name').focus();
  }

  private resetSshImport(visible: boolean): void {
    const details = this.get<HTMLDetailsElement>('#ssh-config-import');
    details.hidden = !visible;
    details.open = false;
    this.get<HTMLInputElement>('#ssh-config-file').value = '';
    this.get<HTMLTextAreaElement>('#ssh-config-text').value = '';
    this.sshImportHosts = [];
    this.sshImportWarnings = [];
    this.get<HTMLSelectElement>('#ssh-config-alias').replaceChildren();
    this.get('#ssh-config-alias-field').hidden = true;
    this.get('#ssh-config-summary').hidden = true;
    this.get('#ssh-config-summary').textContent = '';
    this.get('#ssh-config-apply-row').hidden = true;
    this.showSshImportStatus('');
  }

  private showSshImportStatus(message: string, ok = false): void {
    const node = this.get('#ssh-config-status');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = !message;
  }

  private async readSshConfigFile(): Promise<void> {
    const input = this.get<HTMLInputElement>('#ssh-config-file');
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > MAX_SSH_CONFIG_BYTES) {
      input.value = '';
      this.showSshImportStatus(`配置文件超过 ${MAX_SSH_CONFIG_BYTES / 1024} KiB，未读取。`);
      return;
    }
    try {
      const text = await file.text();
      if (!this.dialog.open || input.files?.[0] !== file) return;
      this.get<HTMLTextAreaElement>('#ssh-config-text').value = text;
      this.parseSshImport();
    } catch {
      if (input.files?.[0] !== file) return;
      input.value = '';
      this.showSshImportStatus('读取配置文件失败，请改为粘贴配置文本。');
    }
  }

  private parseSshImport(): void {
    const parsed = parseSshConfig(this.get<HTMLTextAreaElement>('#ssh-config-text').value);
    this.sshImportHosts = parsed.hosts;
    this.sshImportWarnings = parsed.warnings;
    const select = this.get<HTMLSelectElement>('#ssh-config-alias');
    select.replaceChildren();
    for (const [index, entry] of parsed.hosts.entries()) {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${entry.alias} · ${entry.username ? `${entry.username}@` : ''}${entry.host}:${entry.port}`;
      select.append(option);
    }
    if (!parsed.hosts.length) {
      this.get('#ssh-config-alias-field').hidden = true;
      this.get('#ssh-config-summary').hidden = true;
      this.get('#ssh-config-apply-row').hidden = true;
      this.showSshImportStatus(parsed.warnings.length ? parsed.warnings.join(' ') : '未找到可导入的 Host 条目。');
      return;
    }
    this.updateSshImportPreview();
    this.showSshImportStatus(`已解析 ${parsed.hosts.length} 个主机（仅本地预览，尚未保存）。`, true);
  }

  private updateSshImportPreview(): void {
    const select = this.get<HTMLSelectElement>('#ssh-config-alias');
    const entry = this.sshImportHosts[Number(select.value)];
    const summary = this.get('#ssh-config-summary');
    if (!entry) {
      this.get('#ssh-config-alias-field').hidden = true;
      summary.hidden = true;
      this.get('#ssh-config-apply-row').hidden = true;
      return;
    }
    const lines = [`目标：${entry.username ? `${entry.username}@` : ''}${entry.host}:${entry.port}${entry.username ? '' : '（未指定用户）'}`];
    if (entry.jumps.length) {
      lines.push(`跳板机链：${entry.jumps.map((hop) => `${hop.username ? `${hop.username}@` : ''}${hop.host}:${hop.port}`).join(' → ')}`);
    }
    if (entry.identityFile) lines.push(`IdentityFile：${entry.identityFile}（仅提示，需手动上传或填写私钥）`);
    for (const note of [...this.sshImportWarnings, ...entry.warnings]) lines.push(`提示：${note}`);
    summary.textContent = lines.join('\n');
    summary.hidden = false;
    this.get('#ssh-config-alias-field').hidden = false;
    this.get('#ssh-config-apply-row').hidden = false;
  }

  private applySshImport(): void {
    if (this.editing) return;
    const select = this.get<HTMLSelectElement>('#ssh-config-alias');
    const entry = this.sshImportHosts[Number(select.value)];
    if (!entry) return;
    this.resetMeshOnboarding();
    this.resetJumpHops();
    this.firstJumpMeta = undefined;
    this.firstJumpCredentials = undefined;
    this.savedJumpCredentials.clear();
    this.field('name').value = entry.alias.slice(0, 80);
    this.field('host').value = entry.host;
    this.field('port').value = String(entry.port);
    if (entry.username) this.field('username').value = entry.username.slice(0, 128);
    this.field('authMethod').value = entry.identityFile ? 'publickey' : 'password';
    for (const name of ['password', 'privateKey', 'keyPassphrase', 'certificate'] as const) this.field(name).value = '';
    (this.get('#ssh-config-file').closest('details') as HTMLDetailsElement).open = false;
    if (entry.jumps.length) {
      this.field('onboardingMode').value = 'jump';
      const first = entry.jumps[0];
      this.field('jumpHost').value = first.host;
      this.field('jumpPort').value = String(first.port);
      if (first.username) this.field('jumpUsername').value = first.username.slice(0, 128);
      this.field('jumpAuthMethod').value = 'publickey';
      for (const name of ['jumpPassword', 'jumpPrivateKey', 'jumpKeyPassphrase', 'jumpCertificate'] as const) this.field(name).value = '';
      for (const hop of entry.jumps.slice(1)) {
        const row = this.appendJumpHop();
        if (!row) break;
        this.setHopField(row, 'host', hop.host);
        this.setHopField(row, 'port', String(hop.port));
        if (hop.username) this.setHopField(row, 'username', hop.username.slice(0, 128));
      }
    } else {
      this.field('onboardingMode').value = 'direct';
    }
    this.updateCredentialFields();
    this.updateMeshFields();
    this.updateJumpFields();
    this.showFormResult(`已填入 ${entry.alias} 的连接元数据；请补充认证凭据后测试或保存。`, true);
    (this.field(entry.identityFile ? 'privateKey' : 'password') as HTMLElement).focus();
  }

  private resetJumpHops(): void {
    this.get('#jump-upstream-hops').replaceChildren();
  }

  private hopField(row: HTMLElement, name: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
    return row.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[data-hop-field="${name}"]`)!;
  }

  private setHopField(row: HTMLElement, name: string, value: string): void {
    this.hopField(row, name).value = value;
  }

  private updateJumpHopFields(row: HTMLElement): void {
    const method = this.hopField(row, 'authMethod').value;
    for (const wrap of row.querySelectorAll<HTMLElement>('[data-hop-field-wrap]')) {
      const name = wrap.dataset.hopFieldWrap;
      wrap.hidden = name === 'password' ? method !== 'password'
        : name === 'privateKey' ? method !== 'publickey'
          : name === 'keychainId' ? method !== 'keychain'
            : method === 'password';
    }
    const meta = this.jumpHopMeta.get(row);
    const selected = method === 'keychain' ? 'publickey' : method;
    const reuse = Boolean(this.editing && meta && meta.authMethod === selected);
    (this.hopField(row, 'password') as HTMLInputElement).required = method === 'password' && !reuse;
    (this.hopField(row, 'privateKey') as HTMLTextAreaElement).required = method === 'publickey' && !(reuse && !meta?.keychainId);
    (this.hopField(row, 'keychainId') as HTMLSelectElement).required = method === 'keychain';
  }

  private appendJumpHop(meta?: CloudHostJump, originalIndex?: number): HTMLElement | undefined {
    const list = this.get('#jump-upstream-hops');
    if (list.querySelectorAll('[data-jump-hop]').length >= MAX_JUMP_HOPS - 1) return undefined;
    const template = this.get<HTMLTemplateElement>('#jump-hop-template');
    const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    list.append(row);
    if (meta) {
      this.jumpHopMeta.set(row, meta);
      if (originalIndex !== undefined) this.jumpHopIndex.set(row, originalIndex);
      this.setHopField(row, 'host', meta.host);
      this.setHopField(row, 'port', String(meta.port));
      this.setHopField(row, 'username', meta.username);
      this.setHopField(row, 'authMethod', meta.keychainId ? 'keychain' : meta.authMethod);
      this.setHopField(row, 'fingerprint', meta.fingerprint ?? '');
      this.setHopField(row, 'hostCaKey', meta.hostCaKey ?? '');
      this.setHopField(row, 'certificate', meta.certificate ?? '');
      fillKeychainSelect(this.hopField(row, 'keychainId') as HTMLSelectElement, this.deps.keychain.keys, meta.keychainId ?? '');
    } else {
      fillKeychainSelect(this.hopField(row, 'keychainId') as HTMLSelectElement, this.deps.keychain.keys);
    }
    const method = this.hopField(row, 'authMethod') as HTMLSelectElement;
    method.addEventListener('change', () => {
      this.updateJumpHopFields(row);
      if (method.value === 'keychain') void this.deps.keychain.load();
    });
    row.querySelector('[data-remove-jump-hop]')?.addEventListener('click', () => {
      row.remove();
      this.updateJumpFieldVisibility();
    });
    this.updateJumpHopFields(row);
    return row;
  }

  private renderJumpRoute(hopCount: number): void {
    const route = this.get('#jump-chain-route');
    const labels = ['Worker', ...Array.from({ length: hopCount }, (_, index) => index === 0 ? '#1 公网' : `#${index + 1} 内网`), '内网目标'];
    route.replaceChildren();
    labels.forEach((label, index) => {
      const step = document.createElement('li');
      step.className = 'jump-route-step';
      const item = document.createElement('span');
      item.className = 'jump-route-node';
      if (index === 0) item.classList.add('is-worker');
      else if (index === labels.length - 1) item.classList.add('is-target');
      else if (index === 1) item.classList.add('is-public');
      item.textContent = label;
      step.append(item);
      if (index < labels.length - 1) {
        const arrow = document.createElement('span');
        arrow.className = 'jump-route-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';
        step.append(arrow);
      }
      route.append(step);
    });
  }

  private updateJumpFieldVisibility(): void {
    const jump = this.field('onboardingMode').value === 'jump';
    const rows = [...this.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
    rows.forEach((row, index) => {
      const label = row.querySelector('[data-hop-label]');
      if (label) label.textContent = `#${index + 2}`;
      for (const control of row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
        control.disabled = !jump;
      }
    });
    this.renderJumpRoute(rows.length + 1);
    const addButton = this.get<HTMLButtonElement>('#add-jump-hop');
    addButton.hidden = !jump || rows.length >= MAX_JUMP_HOPS - 1;
    addButton.disabled = rows.length >= MAX_JUMP_HOPS - 1;
    this.get('#jump-upstream-hops').hidden = !jump || rows.length === 0;
  }

  private async loadJumpCredentials(host: CloudHost): Promise<void> {
    if (this.editing?.id !== host.id) return;
    const hops = jumpChainHops(host.jump);
    try {
      const loaded = await Promise.all(hops.map((_, index) => hostJumpCredentials(host.id, index)));
      if (this.editing?.id !== host.id) return;
      loaded.forEach((saved, index) => this.savedJumpCredentials.set(index, saved));
      const first = loaded[0];
      if (first) {
        this.firstJumpCredentials = first;
        this.field('jumpPassword').value = first.password ?? '';
        this.field('jumpPrivateKey').value = first.privateKey ?? '';
        this.field('jumpKeyPassphrase').value = first.keyPassphrase ?? '';
        this.field('jumpCertificate').value = first.certificate ?? '';
        if (first.keychainId) this.field('jumpKeychainId').value = first.keychainId;
      }
      const rows = [...this.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
      rows.forEach((row, rowIndex) => {
        const originalIndex = this.jumpHopIndex.get(row) ?? rowIndex + 1;
        const saved = loaded[originalIndex];
        if (!saved) return;
        this.jumpHopCredentials.set(row, saved);
        this.setHopField(row, 'password', saved.password ?? '');
        this.setHopField(row, 'privateKey', saved.privateKey ?? '');
        this.setHopField(row, 'keyPassphrase', saved.keyPassphrase ?? '');
        this.setHopField(row, 'certificate', saved.certificate ?? '');
        if (saved.keychainId) this.setHopField(row, 'keychainId', saved.keychainId);
      });
    } catch { /* 凭据取回失败时保持表单为空，由用户重新填写 */ }
  }

  close(): void {
    if (this.busy) return;
    void this.cleanupMeshNode(true);
    this.dialog.close();
  }
  private stopMeshPoll(): void {
    if (this.meshPoll) { clearInterval(this.meshPoll); this.meshPoll = null; }
  }
  private resetMeshOnboarding(): void {
    this.stopMeshPoll();
    this.meshNodeId = null;
    this.meshIp = null;
    this.meshOriginIp = null;
    this.get<HTMLTextAreaElement>('#mesh-command').value = '';
    this.get('#mesh-command-field').hidden = true;
    this.get('#copy-mesh-command').hidden = true;
    this.get('#cleanup-mesh-node').hidden = true;
    this.get('#create-mesh-node').hidden = false;
    const status = this.get('#mesh-status');
    status.hidden = true;
    status.textContent = '';
    status.classList.remove('is-success');
  }
  private showMeshStatus(message: string, ok = false): void {
    const node = this.get('#mesh-status');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }
  private updateModeOptions(): void {
    const select = this.field('onboardingMode') as HTMLSelectElement;
    const meshOption = select.querySelector<HTMLOptionElement>('option[value="mesh"]');
    const meshAllowed = this.meshAvailable && !this.editing;
    if (meshOption) {
      meshOption.hidden = !meshAllowed;
      meshOption.disabled = !meshAllowed;
    }
    if (!meshAllowed && select.value === 'mesh') select.value = 'direct';
    this.get('#cloud-mode-field').hidden = false;
  }

  private updateMeshFields(): void {
    const mesh = this.meshAvailable && this.field('onboardingMode').value === 'mesh' && !this.editing;
    this.get('#mesh-onboarding').hidden = !mesh;
    this.field('meshNodeName').required = mesh;
    const hostField = this.field('host').closest('label');
    if (hostField) hostField.hidden = mesh;
    this.field('host').required = !mesh;
    if (mesh && !this.meshNodeId) this.field('meshNodeName').value = this.field('name').value.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 60);
    if (!mesh) this.stopMeshPoll();
  }
  private async copyMeshCommand(): Promise<void> {
    const text = this.get<HTMLTextAreaElement>('#mesh-command').value;
    try { await navigator.clipboard.writeText(text); this.showMeshStatus('命令已复制，请在目标服务器执行。'); }
    catch { this.showMeshStatus('复制失败，请手动选中命令复制。'); }
  }
  private async createNode(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    const name = this.field('meshNodeName').value.trim();
    if (!name) { this.showMeshStatus('请先填写 Mesh 节点标识。'); return; }
    this.busy = true;
    const button = this.get<HTMLButtonElement>('#create-mesh-node');
    button.disabled = true; button.textContent = '创建中…';
    try {
      const { id, command } = await createMeshNode(name);
      this.meshNodeId = id; this.meshIp = null;
      this.stopMeshPoll();
      this.get<HTMLTextAreaElement>('#mesh-command').value = command;
      this.get('#mesh-command-field').hidden = false;
      this.get('#copy-mesh-command').hidden = false;
      this.get('#cleanup-mesh-node').hidden = false;
      button.hidden = true;
      this.showMeshStatus('节点已创建，等待在目标服务器执行安装命令…');
      this.meshPoll = setInterval(() => void this.pollMeshNode(), 4000);
      void this.pollMeshNode();
    } catch (error) {
      this.showMeshStatus(error instanceof Error ? error.message : '创建 Mesh 节点失败。');
    } finally {
      this.busy = false; button.disabled = false; button.textContent = '创建 Mesh 节点并生成命令';
    }
  }
  private async pollMeshNode(): Promise<void> {
    const id = this.meshNodeId;
    if (!id) return;
    try {
      const { status, meshIp, originIp } = await getMeshNodeStatus(id);
      if (status === 'down' || status === 'inactive') {
        this.get('#mesh-status').hidden = false;
        this.get('#mesh-status').textContent = '节点尚未连接，等待执行安装命令…';
        return;
      }
      if (meshIp) {
        this.meshIp = meshIp;
        this.meshOriginIp = originIp;
        this.stopMeshPoll();
        this.field('host').value = meshIp;
        this.showMeshStatus(`节点已上线，Mesh IP：${meshIp}${originIp ? `，出口 IP：${originIp}（用于位置解析）` : ''}。请填写 SSH 凭据并测试连接后保存。`, true);
      } else {
        this.showMeshStatus(`节点状态：${status}，正在获取 Mesh IP…`);
      }
    } catch (error) {
      this.showMeshStatus(error instanceof Error ? error.message : '查询节点状态失败。');
    }
  }
  private async cleanupMeshNode(silent = false): Promise<void> {
    this.stopMeshPoll();
    const id = this.meshNodeId;
    this.meshNodeId = null; this.meshIp = null;
    if (!id) return;
    const button = this.get<HTMLButtonElement>('#cleanup-mesh-node');
    if (!silent) { button.disabled = true; button.textContent = '清理中…'; }
    try {
      await deleteMeshNode(id);
      this.resetMeshOnboarding();
      if (!silent) this.showMeshStatus('Mesh 节点已清理。');
    } catch (error) {
      if (!silent) this.showMeshStatus(error instanceof Error ? error.message : '清理 Mesh 节点失败，请到 Cloudflare 面板手动删除。');
    } finally {
      if (!silent) { button.disabled = false; button.textContent = '清理节点'; }
    }
  }
  private updateCredentialFields(): void {
    const method = this.field('authMethod').value;
    this.get('#cloud-password-field').hidden = method !== 'password';
    this.get('#cloud-key-field').hidden = method !== 'publickey';
    this.get('#cloud-key-file-field').hidden = method !== 'publickey';
    this.field('privateKeyFile').disabled = method !== 'publickey';
    this.get('#cloud-keychain-field').hidden = method !== 'keychain';
    // 「上传私钥」与「密钥链」两种公钥方式都要能填口令和可选证书
    this.get('#cloud-key-passphrase-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.get('#cloud-certificate-field').hidden = method !== 'publickey' && method !== 'keychain';
    this.field('keychainId').required = method === 'keychain';
    if (method === 'keychain') void this.deps.keychain.load();
  }

  private updateJumpFields(): void {
    const jump = this.field('onboardingMode').value === 'jump';
    this.dialog.classList.toggle('is-jump-mode', jump);
    this.get('#jump-onboarding').hidden = !jump;
    for (const name of ['jumpHost', 'jumpPort', 'jumpUsername'] as const) this.field(name).required = jump;
    this.updateJumpCredentialFields();
    this.updateJumpFieldVisibility();
    if (jump) void this.deps.keychain.load();
  }

  private updateJumpCredentialFields(): void {
    const jump = this.field('onboardingMode').value === 'jump';
    const method = this.field('jumpAuthMethod').value;
    this.get('#jump-password-field').hidden = method !== 'password';
    this.get('#jump-key-field').hidden = method !== 'publickey';
    this.get('#jump-keychain-field').hidden = method !== 'keychain';
    this.get('#jump-key-passphrase-field').hidden = method === 'password';
    this.get('#jump-certificate-field').hidden = method === 'password';
    const selected = method === 'keychain' ? 'publickey' : method;
    const reuse = Boolean(this.editing && this.firstJumpMeta && this.firstJumpMeta.authMethod === selected);
    this.field('jumpPassword').required = jump && method === 'password' && !reuse;
    this.field('jumpPrivateKey').required = jump && method === 'publickey' && !(reuse && !this.firstJumpMeta?.keychainId);
    this.field('jumpKeychainId').required = jump && method === 'keychain';
    if (jump && method === 'keychain') void this.deps.keychain.load();
  }

  private async buildJumpInput(): Promise<JumpHostInput | undefined> {
    if (this.field('onboardingMode').value !== 'jump') return undefined;
    const rows = [...this.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
    const descriptors = [
      { row: null as HTMLElement | null, meta: this.firstJumpMeta, saved: this.firstJumpCredentials, originalIndex: 0 },
      ...rows.map((row) => ({
        row, meta: this.jumpHopMeta.get(row), saved: this.jumpHopCredentials.get(row), originalIndex: this.jumpHopIndex.get(row),
      })),
    ];
    let built: JumpHostInput | undefined;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      const { row, meta, originalIndex } = descriptors[index];
      let saved = descriptors[index].saved;
      const value = (name: string) => row ? this.hopField(row, name).value : this.field(STATIC_JUMP_FIELDS[name]).value;
      const selection = value('authMethod');
      const authMethod: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
      let password = selection === 'password' ? value('password') : '';
      let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
      const keychainId = selection === 'keychain' ? value('keychainId') : '';
      let keyPassphrase = selection === 'publickey' || selection === 'keychain' ? value('keyPassphrase') : '';
      const keepCredential = Boolean(this.editing && meta && meta.authMethod === authMethod && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === meta.keychainId : !privateKey && !meta.keychainId));
      if (this.editing && keepCredential) {
        const hopIndex = originalIndex ?? index;
        if (!saved) {
          saved = await hostJumpCredentials(this.editing.id, hopIndex);
          this.savedJumpCredentials.set(hopIndex, saved);
          if (row) this.jumpHopCredentials.set(row, saved);
          else this.firstJumpCredentials = saved;
        }
        if (selection === 'password') password = saved.password ?? '';
        else {
          if (selection === 'publickey') privateKey = saved.privateKey ?? '';
          keyPassphrase = keyPassphrase || saved.keyPassphrase || '';
        }
      }
      built = {
        host: value('host').trim(), port: Number(value('port')), username: value('username').trim(),
        authMethod,
        ...(authMethod === 'password' ? { password } : keychainId ? { keychainId } : { privateKey }),
        ...(authMethod !== 'password' ? { certificate: value('certificate').trim() } : {}),
        ...(authMethod === 'publickey' && keyPassphrase ? { keyPassphrase } : {}),
        fingerprint: value('fingerprint').trim(),
        hostCaKey: value('hostCaKey').trim() || undefined,
        ...(built ? { jump: built } : {}),
      };
    }
    return built;
  }

  private showFormResult(message: string, ok: boolean): void {
    const node = this.get('#host-form-error');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }

  private async test(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    if (this.field('onboardingMode').value === 'mesh' && !this.meshIp) {
      this.showMeshStatus('请先创建 Mesh 节点并等待其上线。'); return;
    }
    const value = (name: string) => this.field(name).value;
    const selection = value('authMethod');
    const method: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
    let password = method === 'password' ? value('password') : '';
    let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
    const keychainId = selection === 'keychain' ? value('keychainId') : '';
    let keyPassphrase = method === 'publickey' ? value('keyPassphrase') : '';
    const certificate = method === 'publickey' ? value('certificate').trim() : '';

    this.busy = true;
    const testButton = this.get<HTMLButtonElement>('#test-cloud-host');
    const saveButton = this.get<HTMLButtonElement>('#save-cloud-host');
    testButton.disabled = true; saveButton.disabled = true;
    testButton.textContent = '测试中…';
    this.get('#host-form-error').hidden = true;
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
      const jump = await this.buildJumpInput();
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
      const detail = result.ok && result.fingerprint ? `（服务器指纹 ${result.fingerprint}）` : '';
      this.showFormResult(`${result.message}${detail}`, result.ok);
    } catch (error) {
      this.showFormResult(error instanceof Error ? error.message : '测试失败。', false);
    } finally {
      this.busy = false;
      testButton.disabled = false; saveButton.disabled = false;
      testButton.textContent = '测试连接';
    }
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    if (this.field('onboardingMode').value === 'mesh' && !this.meshIp) {
      this.showMeshStatus('请先创建 Mesh 节点并等待其上线。'); return;
    }
    this.busy = true;
    const button = this.get<HTMLButtonElement>('#save-cloud-host'); button.disabled = true; button.textContent = '加密保存中…';
    const value = (name: string) => this.field(name).value;
    const jump = await this.buildJumpInput();
    const input: HostInput = {
      name: value('name'), group: value('group'), host: value('host').trim(), port: Number(value('port')),
      username: value('username').trim(), authMethod: value('authMethod') === 'password' ? 'password' : 'publickey',
      fingerprint: value('fingerprint').trim(), hostCaKey: value('hostCaKey').trim(),
      initialCommand: value('initialCommand'), termType: value('termType'), encoding: value('encoding'),
      sessionPlacement: value('sessionPlacement') as HostInput['sessionPlacement'],
      ...(this.meshOriginIp ? { locationHost: this.meshOriginIp } : {}),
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
    try {
      await saveHost(input, this.editing?.id);
      this.resetMeshOnboarding();
      this.dialog.close(); await this.deps.refresh();
    } catch (error) {
      this.get('#host-form-error').textContent = error instanceof Error ? error.message : '保存失败。';
      this.get('#host-form-error').hidden = false;
    } finally { this.busy = false; button.disabled = false; button.textContent = '加密保存'; }
  }
}
