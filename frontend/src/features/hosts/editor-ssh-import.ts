import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { HostEditorDom } from './editor-dom';
import { MAX_SSH_CONFIG_BYTES, parseSshConfig, type SshConfigHost } from './ssh-config';

export interface HostSshImportHost {
  dom: HostEditorDom;
  editing(): CloudHost | undefined;
  resetMeshOnboarding(): void;
  resetJumpForImport(): void;
  appendJumpHop(): HTMLElement | undefined;
  setHopField(row: HTMLElement, name: string, value: string): void;
  updateCredentialFields(): void;
  updateMeshFields(): void;
  updateJumpFields(): void;
  showFormResult(message: string, ok: boolean): void;
}

/** SSH 配置本地解析、预览与表单回填；不读取或发送私钥文件内容。 */
export class HostSshImport {
  private hosts: SshConfigHost[] = [];
  private warnings: string[] = [];

  constructor(private readonly host: HostSshImportHost) {}

  reset(visible: boolean): void {
    const { dom } = this.host;
    const details = dom.get<HTMLDetailsElement>('#ssh-config-import');
    details.hidden = !visible;
    details.open = false;
    dom.get<HTMLInputElement>('#ssh-config-file').value = '';
    dom.get<HTMLTextAreaElement>('#ssh-config-text').value = '';
    this.hosts = [];
    this.warnings = [];
    dom.get<HTMLSelectElement>('#ssh-config-alias').replaceChildren();
    dom.get('#ssh-config-alias-field').hidden = true;
    dom.get('#ssh-config-summary').hidden = true;
    dom.get('#ssh-config-summary').textContent = '';
    dom.get('#ssh-config-apply-row').hidden = true;
    this.showStatus('');
  }

  async readFile(): Promise<void> {
    const input = this.host.dom.get<HTMLInputElement>('#ssh-config-file');
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > MAX_SSH_CONFIG_BYTES) {
      input.value = '';
      this.showStatus(`配置文件超过 ${MAX_SSH_CONFIG_BYTES / 1024} KiB，未读取。`);
      return;
    }
    try {
      const text = await file.text();
      if (!this.host.dom.dialog.open || input.files?.[0] !== file) return;
      this.host.dom.get<HTMLTextAreaElement>('#ssh-config-text').value = text;
      this.parse();
    } catch {
      if (input.files?.[0] !== file) return;
      input.value = '';
      this.showStatus('读取配置文件失败，请改为粘贴配置文本。');
    }
  }

  parse(): void {
    const { dom } = this.host;
    const parsed = parseSshConfig(dom.get<HTMLTextAreaElement>('#ssh-config-text').value);
    this.hosts = parsed.hosts;
    this.warnings = parsed.warnings;
    const select = dom.get<HTMLSelectElement>('#ssh-config-alias');
    select.replaceChildren();
    for (const [index, entry] of parsed.hosts.entries()) {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${entry.alias} · ${entry.username ? `${entry.username}@` : ''}${entry.host}:${entry.port}`;
      select.append(option);
    }
    if (!parsed.hosts.length) {
      dom.get('#ssh-config-alias-field').hidden = true;
      dom.get('#ssh-config-summary').hidden = true;
      dom.get('#ssh-config-apply-row').hidden = true;
      this.showStatus(parsed.warnings.length ? parsed.warnings.join(' ') : '未找到可导入的 Host 条目。');
      return;
    }
    this.updatePreview();
    this.showStatus(`已解析 ${parsed.hosts.length} 个主机（仅本地预览，尚未保存）。`, true);
  }

  updatePreview(): void {
    const { dom } = this.host;
    const select = dom.get<HTMLSelectElement>('#ssh-config-alias');
    const entry = this.hosts[Number(select.value)];
    const summary = dom.get('#ssh-config-summary');
    if (!entry) {
      dom.get('#ssh-config-alias-field').hidden = true;
      summary.hidden = true;
      dom.get('#ssh-config-apply-row').hidden = true;
      return;
    }
    const lines = [`目标：${entry.username ? `${entry.username}@` : ''}${entry.host}:${entry.port}${entry.username ? '' : '（未指定用户）'}`];
    if (entry.jumps.length) {
      lines.push(`跳板机链：${entry.jumps.map((hop) => `${hop.username ? `${hop.username}@` : ''}${hop.host}:${hop.port}`).join(' → ')}`);
    }
    if (entry.identityFile) lines.push(`IdentityFile：${entry.identityFile}（仅提示，需手动上传或填写私钥）`);
    for (const note of [...this.warnings, ...entry.warnings]) lines.push(`提示：${note}`);
    summary.textContent = lines.join('\n');
    summary.hidden = false;
    dom.get('#ssh-config-alias-field').hidden = false;
    dom.get('#ssh-config-apply-row').hidden = false;
  }

  apply(): void {
    if (this.host.editing()) return;
    const { dom } = this.host;
    const select = dom.get<HTMLSelectElement>('#ssh-config-alias');
    const entry = this.hosts[Number(select.value)];
    if (!entry) return;
    this.host.resetMeshOnboarding();
    this.host.resetJumpForImport();
    dom.field('name').value = entry.alias.slice(0, 80);
    dom.field('host').value = entry.host;
    dom.field('port').value = String(entry.port);
    if (entry.username) dom.field('username').value = entry.username.slice(0, 128);
    dom.field('authMethod').value = entry.identityFile ? 'publickey' : 'password';
    for (const name of ['password', 'privateKey', 'keyPassphrase', 'certificate'] as const) dom.field(name).value = '';
    (dom.get('#ssh-config-file').closest('details') as HTMLDetailsElement).open = false;
    if (entry.jumps.length) {
      dom.field('onboardingMode').value = 'jump';
      const first = entry.jumps[0];
      dom.field('jumpHost').value = first.host;
      dom.field('jumpPort').value = String(first.port);
      if (first.username) dom.field('jumpUsername').value = first.username.slice(0, 128);
      dom.field('jumpAuthMethod').value = 'publickey';
      for (const name of ['jumpPassword', 'jumpPrivateKey', 'jumpKeyPassphrase', 'jumpCertificate'] as const) dom.field(name).value = '';
      for (const hop of entry.jumps.slice(1)) {
        const row = this.host.appendJumpHop();
        if (!row) break;
        this.host.setHopField(row, 'host', hop.host);
        this.host.setHopField(row, 'port', String(hop.port));
        if (hop.username) this.host.setHopField(row, 'username', hop.username.slice(0, 128));
      }
    } else {
      dom.field('onboardingMode').value = 'direct';
    }
    this.host.updateCredentialFields();
    this.host.updateMeshFields();
    this.host.updateJumpFields();
    this.host.showFormResult(`已填入 ${entry.alias} 的连接元数据；请补充认证凭据后测试或保存。`, true);
    (dom.field(entry.identityFile ? 'privateKey' : 'password') as HTMLElement).focus();
  }

  private showStatus(message: string, ok = false): void {
    const node = this.host.dom.get('#ssh-config-status');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = !message;
  }
}
