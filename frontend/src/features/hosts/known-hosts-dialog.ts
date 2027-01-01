import type { CloudHost } from '../../../../src/shared/host-contracts';
import { updateHostTrust, type HostTrustInput } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import {
  exportKnownHosts,
  formatKnownHostsTarget,
  MAX_KNOWN_HOSTS_BYTES,
  parseKnownHosts,
  planKnownHostsImport,
  type KnownHostsFieldStatus,
  type KnownHostsImportPlan,
  type KnownHostsWarning,
  type ParsedKnownHosts,
} from './known-hosts';

export function knownHostsDialogTemplate(): string {
  return `
<dialog id="known-hosts-dialog" class="host-dialog known-hosts-dialog" aria-labelledby="known-hosts-dialog-title">
        <div class="dialog-heading"><div><p class="home-eyebrow">KNOWN_HOSTS</p><h2 id="known-hosts-dialog-title">${bilingual('known_hosts 导入与导出', 'known_hosts import & export')}</h2></div><button type="button" class="home-button" id="close-known-hosts-dialog" aria-label="${bilingual('关闭', 'Close')}">×</button></div>
        <p class="dialog-intro">${bilingual('解析与生成均在浏览器本地完成，粘贴或选择的 known_hosts 内容不会上传；仅在你确认后把选中的指纹或主机公钥/CA 公钥保存到对应主机。', 'Parsing and generation run locally in your browser; pasted or selected known_hosts content is never uploaded. Only the selected fingerprints or host/CA public keys are saved to matching hosts after you confirm.')}</p>
        <section class="backup-section" aria-labelledby="known-hosts-import-title">
          <h3 id="known-hosts-import-title">${bilingual('导入 known_hosts', 'Import known_hosts')}</h3>
          <div class="host-form-grid">
            <label class="wide">${bilingual('known_hosts 文本', 'known_hosts text')}<textarea id="known-hosts-import-text" rows="5" spellcheck="false" placeholder="${bilingual('粘贴 ~/.ssh/known_hosts 内容，例如：example.com ssh-ed25519 AAAA...', 'Paste ~/.ssh/known_hosts content, e.g.: example.com ssh-ed25519 AAAA...')}"></textarea></label>
            <label class="wide">${bilingual('或选择文件', 'Or choose a file')}<input id="known-hosts-import-file" type="file" accept=".txt,.known_hosts,text/plain"></label>
          </div>
          <p class="credential-help">${bilingual('支持普通主机行、多主机别名、[host]:port、通配符与 ! 取反、|1| 哈希主机（仅按已保存主机名本地匹配）及 @cert-authority 行；@revoked 行与不支持的密钥类型会给出提示并跳过。', 'Supports plain host lines, multiple host aliases, [host]:port, wildcards and ! negation, |1| hashed hosts (matched locally against saved hostnames), and @cert-authority lines. @revoked lines and unsupported key types are reported and skipped.')}</p>
          <div class="dialog-actions"><button type="button" class="home-button" id="known-hosts-parse-button">${bilingual('解析并匹配', 'Parse & match')}</button></div>
          <p id="known-hosts-import-status" class="backup-status" role="status" hidden></p>
          <ul id="known-hosts-import-warnings" class="known-hosts-warnings" hidden></ul>
          <div id="known-hosts-import-plan" class="known-hosts-plan" hidden>
            <label class="backup-check known-hosts-confirm"><input id="known-hosts-conflict-confirm" type="checkbox"> ${bilingual('我确认覆盖与现有保存值不同的指纹或主机 CA 公钥', 'I confirm overwriting saved fingerprints or host CA keys that differ')}</label>
            <div id="known-hosts-import-options" class="known-hosts-options"></div>
            <div class="dialog-actions"><button type="button" class="home-button primary" id="known-hosts-apply-button">${bilingual('应用所选更新', 'Apply selected updates')}</button></div>
          </div>
        </section>
        <section class="backup-section" aria-labelledby="known-hosts-export-title">
          <h3 id="known-hosts-export-title">${bilingual('导出 known_hosts', 'Export known_hosts')}</h3>
          <div class="known-hosts-export-toolbar">
            <button type="button" class="home-button" id="known-hosts-export-select-all">${bilingual('全选', 'Select all')}</button>
            <button type="button" class="home-button" id="known-hosts-export-select-filtered">${bilingual('仅选当前筛选', 'Select filtered hosts')}</button>
          </div>
          <div id="known-hosts-export-list" class="known-hosts-export-list"></div>
          <p class="credential-help">${bilingual('导出需要已保存的完整主机公钥（可通过连接测试或本次导入补全）；仅有指纹、没有主机公钥的主机无法生成合法 known_hosts 行，会在结果中说明。', 'Export needs the full saved host public key (captured by connection test or this import). Hosts with only a fingerprint and no host public key cannot produce a valid known_hosts line and are reported in the result.')}</p>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="known-hosts-export-download">${bilingual('导出并下载', 'Export & download')}</button><button type="button" class="home-button" id="known-hosts-export-copy">${bilingual('复制文本', 'Copy text')}</button></div>
          <p id="known-hosts-export-status" class="backup-status" role="status" hidden></p>
        </section>
      </dialog>
      `;
}

export interface KnownHostsDialogDependencies {
  hosts(): CloudHost[];
  visibleHostIds(): string[];
  refresh(): Promise<void>;
}

interface PlanOption {
  key: string;
  hostId: string;
  hostName: string;
  target: string;
  label: string;
  detail: string;
  status: KnownHostsFieldStatus;
  conflict: boolean;
  payload: HostTrustInput | null;
}

function statusLabel(status: KnownHostsFieldStatus): string {
  switch (status) {
    case 'fill': return bilingual('将填充', 'Will fill');
    case 'match': return bilingual('匹配', 'Match');
    case 'conflict': return bilingual('冲突', 'Conflict');
    case 'ambiguous': return bilingual('多个值', 'Ambiguous');
    default: return bilingual('无', 'None');
  }
}

function describeWarning(warning: KnownHostsWarning): string {
  const at = warning.line ? bilingual(`第 ${warning.line} 行：`, `Line ${warning.line}: `) : '';
  switch (warning.code) {
    case 'too-large':
      return bilingual(`内容超过 ${Math.floor(MAX_KNOWN_HOSTS_BYTES / 1024)} KiB 上限，未解析。`, `Content exceeds the ${Math.floor(MAX_KNOWN_HOSTS_BYTES / 1024)} KiB limit and was not parsed.`);
    case 'too-many-entries':
      return at + bilingual('条目数达到上限，后续行已忽略。', 'Entry limit reached; remaining lines were ignored.');
    case 'warnings-truncated':
      return bilingual('警告过多，后续警告已省略。', 'Too many warnings; remaining warnings were omitted.');
    case 'malformed-line':
      return at + bilingual('格式无效，已跳过。', 'Malformed line, skipped.');
    case 'unsupported-marker':
      return at + bilingual(`不支持的标记 ${warning.detail ?? ''}，已跳过。`, `Unsupported marker ${warning.detail ?? ''}, skipped.`);
    case 'revoked-unsupported':
      return at + bilingual('@revoked 行暂不支持，已忽略。', '@revoked lines are not supported and were ignored.');
    case 'unsupported-key-type':
      return at + bilingual(`不支持的密钥类型 ${warning.detail ?? ''}，已跳过。`, `Unsupported key type ${warning.detail ?? ''}, skipped.`);
    case 'invalid-key-data':
      return at + bilingual('公钥数据无效，已跳过。', 'Invalid public key data, skipped.');
    case 'hashed-unresolved':
      return at + bilingual('哈希主机名未匹配到已保存主机，已跳过。', 'Hashed hostname did not match any saved host, skipped.');
    case 'invalid-host-pattern':
      return at + bilingual('主机模式无效，已跳过。', 'Invalid host pattern, skipped.');
  }
}

function buildOptions<T extends CloudHost>(plan: KnownHostsImportPlan<T & {
  fingerprint?: string; hostCaKey?: string; hostPublicKey?: string;
}>): PlanOption[] {
  const options: PlanOption[] = [];
  for (const suggestion of plan.suggestions) {
    const host = suggestion.host;
    const target = formatKnownHostsTarget(host.host, host.port);
    if (suggestion.fingerprintStatus === 'fill' && suggestion.importedFingerprint) {
      options.push({
        key: `${host.id}:fingerprint`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('填充主机指纹', 'Fill host fingerprint'),
        detail: `${suggestion.importedFingerprint}${suggestion.importedHostPublicKey ? bilingual('（同时保存主机公钥）', ' (also stores host public key)') : ''}`,
        status: 'fill',
        conflict: false,
        payload: {
          fingerprint: suggestion.importedFingerprint,
          ...(suggestion.importedHostPublicKey ? { hostPublicKey: suggestion.importedHostPublicKey } : {}),
        },
      });
    } else if (suggestion.fingerprintStatus === 'conflict' && suggestion.importedFingerprint) {
      options.push({
        key: `${host.id}:fingerprint`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('指纹冲突：覆盖现有指纹', 'Fingerprint conflict: overwrite saved fingerprint'),
        detail: `${bilingual('现有', 'Saved')} ${host.fingerprint ?? ''} → ${suggestion.importedFingerprint}`,
        status: 'conflict',
        conflict: true,
        payload: {
          fingerprint: suggestion.importedFingerprint,
          ...(suggestion.importedHostPublicKey ? { hostPublicKey: suggestion.importedHostPublicKey } : {}),
        },
      });
    } else if (suggestion.fingerprintStatus === 'match' && suggestion.importedHostPublicKey
      && host.hostPublicKey?.trim() !== suggestion.importedHostPublicKey) {
      options.push({
        key: `${host.id}:hostPublicKey`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('补充主机公钥以支持导出', 'Store host public key for export'),
        detail: suggestion.importedHostPublicKey,
        status: 'match',
        conflict: false,
        payload: { hostPublicKey: suggestion.importedHostPublicKey },
      });
    } else if (suggestion.fingerprintStatus === 'ambiguous') {
      options.push({
        key: `${host.id}:fingerprint`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('存在多个不同指纹，未自动选择', 'Multiple different fingerprints; no automatic choice'),
        detail: suggestion.importedFingerprints.join(' / '),
        status: 'ambiguous',
        conflict: false,
        payload: null,
      });
    }
    if (suggestion.caStatus === 'fill' && suggestion.importedHostCaKey) {
      options.push({
        key: `${host.id}:ca`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('填充主机 CA 公钥', 'Fill host CA key'),
        detail: suggestion.importedHostCaKey,
        status: 'fill',
        conflict: false,
        payload: { hostCaKey: suggestion.importedHostCaKey },
      });
    } else if (suggestion.caStatus === 'conflict' && suggestion.importedHostCaKey) {
      options.push({
        key: `${host.id}:ca`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('主机 CA 公钥冲突：覆盖现有值', 'Host CA key conflict: overwrite saved key'),
        detail: `${bilingual('现有', 'Saved')} ${host.hostCaKey ?? ''} → ${suggestion.importedHostCaKey}`,
        status: 'conflict',
        conflict: true,
        payload: { hostCaKey: suggestion.importedHostCaKey },
      });
    } else if (suggestion.caStatus === 'ambiguous') {
      options.push({
        key: `${host.id}:ca`,
        hostId: host.id,
        hostName: host.name,
        target,
        label: bilingual('存在多个不同主机 CA 公钥，未自动选择', 'Multiple different host CA keys; no automatic choice'),
        detail: suggestion.importedHostCaKeys.join(' / '),
        status: 'ambiguous',
        conflict: false,
        payload: null,
      });
    }
  }
  return options;
}

export class KnownHostsDialog {
  private readonly dialog: HTMLDialogElement;
  private busy = false;
  private options = new Map<string, PlanOption>();

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: KnownHostsDialogDependencies,
  ) {
    this.dialog = this.get<HTMLDialogElement>('#known-hosts-dialog');
    this.get('#close-known-hosts-dialog').addEventListener('click', () => this.close());
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => this.reset());
    this.get('#known-hosts-import-file').addEventListener('change', () => void this.readFile());
    this.get('#known-hosts-parse-button').addEventListener('click', () => void this.parse());
    this.get('#known-hosts-conflict-confirm').addEventListener('change', () => this.syncConflictOptions());
    this.get('#known-hosts-apply-button').addEventListener('click', () => void this.apply());
    this.get('#known-hosts-export-select-all').addEventListener('click', () => this.selectExportHosts(() => true));
    this.get('#known-hosts-export-select-filtered').addEventListener('click', () => {
      const visible = new Set(this.deps.visibleHostIds());
      this.selectExportHosts((hostId) => visible.has(hostId));
    });
    this.get('#known-hosts-export-download').addEventListener('click', () => void this.exportText(true));
    this.get('#known-hosts-export-copy').addEventListener('click', () => void this.exportText(false));
  }

  get isOpen(): boolean { return this.dialog.open; }
  get isBusy(): boolean { return this.busy; }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  open(): void {
    if (this.busy || this.dialog.open) return;
    this.reset();
    this.renderExportHosts();
    this.dialog.showModal();
    this.get('#known-hosts-import-text').focus();
  }

  close(): void {
    if (this.busy) return;
    this.dialog.close();
  }

  private reset(): void {
    this.options.clear();
    this.get<HTMLTextAreaElement>('#known-hosts-import-text').value = '';
    this.get<HTMLInputElement>('#known-hosts-import-file').value = '';
    this.get<HTMLInputElement>('#known-hosts-conflict-confirm').checked = false;
    this.setStatus('known-hosts-import-status', '');
    this.setStatus('known-hosts-export-status', '');
    this.get('#known-hosts-import-warnings').replaceChildren();
    this.get('#known-hosts-import-warnings').hidden = true;
    this.get('#known-hosts-import-plan').hidden = true;
    this.get('#known-hosts-import-options').replaceChildren();
  }

  private setStatus(id: 'known-hosts-import-status' | 'known-hosts-export-status', message: string, tone?: 'success' | 'error'): void {
    const node = this.get(`#${id}`);
    node.textContent = message;
    node.classList.toggle('is-success', tone === 'success');
    node.classList.toggle('is-error', tone === 'error');
    node.hidden = !message;
  }

  private setControlsDisabled(disabled: boolean): void {
    this.busy = disabled;
    for (const selector of [
      '#close-known-hosts-dialog', '#known-hosts-import-text', '#known-hosts-import-file',
      '#known-hosts-parse-button', '#known-hosts-conflict-confirm', '#known-hosts-apply-button',
      '#known-hosts-export-select-all', '#known-hosts-export-select-filtered',
      '#known-hosts-export-download', '#known-hosts-export-copy',
    ]) {
      const control = this.get<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>(selector);
      control.disabled = disabled;
    }
    for (const input of this.get('#known-hosts-export-list').querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      input.disabled = disabled;
    }
    if (!disabled) this.syncConflictOptions();
  }

  private async readFile(): Promise<void> {
    const input = this.get<HTMLInputElement>('#known-hosts-import-file');
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > MAX_KNOWN_HOSTS_BYTES) {
      this.setStatus('known-hosts-import-status',
        bilingual(`文件超过 ${Math.floor(MAX_KNOWN_HOSTS_BYTES / 1024)} KiB 上限。`, `File exceeds the ${Math.floor(MAX_KNOWN_HOSTS_BYTES / 1024)} KiB limit.`), 'error');
      input.value = '';
      return;
    }
    try {
      this.get<HTMLTextAreaElement>('#known-hosts-import-text').value = await file.text();
      this.setStatus('known-hosts-import-status', bilingual(`已读取 ${file.name}，点击「解析并匹配」。`, `Loaded ${file.name}. Click "Parse & match".`));
    } catch {
      input.value = '';
      this.setStatus('known-hosts-import-status', bilingual('读取文件失败。', 'Failed to read file.'), 'error');
    }
  }

  private async parse(): Promise<void> {
    if (this.busy) return;
    const source = this.get<HTMLTextAreaElement>('#known-hosts-import-text').value;
    if (!source.trim()) {
      this.setStatus('known-hosts-import-status', bilingual('请先粘贴 known_hosts 内容或选择文件。', 'Paste known_hosts content or choose a file first.'), 'error');
      return;
    }
    this.setControlsDisabled(true);
    this.setStatus('known-hosts-import-status', bilingual('正在本地解析…', 'Parsing locally…'));
    try {
      const hosts = this.deps.hosts();
      const parsed: ParsedKnownHosts = await parseKnownHosts(source, {
        knownHosts: hosts.map((host) => ({ host: host.host, port: host.port })),
      });
      const tooLarge = parsed.warnings.some((warning) => warning.code === 'too-large');
      this.renderWarnings(parsed.warnings);
      if (tooLarge) {
        this.get('#known-hosts-import-plan').hidden = true;
        this.setStatus('known-hosts-import-status',
          bilingual('内容超过大小上限，未解析。', 'Content exceeds the size limit and was not parsed.'), 'error');
        return;
      }
      const plan = planKnownHostsImport(parsed.entries, hosts);
      this.renderPlan(plan, parsed);
    } catch (error) {
      this.setStatus('known-hosts-import-status', error instanceof Error ? error.message : bilingual('解析失败。', 'Parsing failed.'), 'error');
    } finally {
      this.setControlsDisabled(false);
    }
  }

  private renderWarnings(warnings: KnownHostsWarning[]): void {
    const list = this.get('#known-hosts-import-warnings');
    list.replaceChildren();
    for (const warning of warnings) {
      const item = document.createElement('li');
      item.textContent = describeWarning(warning);
      list.append(item);
    }
    list.hidden = warnings.length === 0;
  }

  private renderPlan(plan: KnownHostsImportPlan<CloudHost>, parsed: ParsedKnownHosts): void {
    const options = buildOptions(plan);
    this.options = new Map(options.map((option) => [option.key, option]));
    const container = this.get('#known-hosts-import-options');
    container.replaceChildren();
    const planNode = this.get('#known-hosts-import-plan');
    const confirm = this.get<HTMLInputElement>('#known-hosts-conflict-confirm');
    confirm.checked = false;
    const conflictCount = options.filter((option) => option.conflict).length;
    const confirmLabel = confirm.closest('label');
    if (confirmLabel) confirmLabel.hidden = conflictCount === 0;
    if (!options.length) {
      const empty = document.createElement('p');
      empty.className = 'credential-help';
      empty.textContent = plan.matchedHosts
        ? bilingual('匹配到的主机均无需更新。', 'All matched hosts are already up to date.')
        : bilingual('没有匹配到已保存的主机。', 'No saved hosts matched.');
      container.append(empty);
    }
    for (const option of options) {
      const row = document.createElement('label');
      row.className = `known-hosts-option ${option.status}${option.conflict ? ' is-conflict' : ''}`;
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.optionKey = option.key;
      checkbox.disabled = option.conflict || option.payload === null;
      checkbox.checked = !option.conflict && option.payload !== null;
      const text = document.createElement('span');
      text.className = 'known-hosts-option-text';
      const title = document.createElement('strong');
      title.textContent = `${option.hostName} · ${option.target}`;
      const action = document.createElement('span');
      action.textContent = `${statusLabel(option.status)} · ${option.label}`;
      const detail = document.createElement('code');
      detail.textContent = option.detail;
      text.append(title, action, detail);
      row.append(checkbox, text);
      container.append(row);
    }
    planNode.hidden = false;
    this.get<HTMLButtonElement>('#known-hosts-apply-button').disabled = options.every((option) => option.payload === null);
    const summary = bilingual(
      `解析出 ${parsed.hostEntries} 条主机密钥行、${parsed.caEntries} 条 CA 行；匹配已保存主机 ${plan.matchedHosts} 台，冲突 ${plan.conflicts} 台，未匹配主机行 ${plan.unmatchedHostEntries} 条、CA 行 ${plan.unmatchedCaEntries} 条。`,
      `Parsed ${parsed.hostEntries} host key line(s) and ${parsed.caEntries} CA line(s); matched ${plan.matchedHosts} saved host(s), ${plan.conflicts} conflict(s), ${plan.unmatchedHostEntries} unmatched host line(s), ${plan.unmatchedCaEntries} unmatched CA line(s).`,
    );
    this.setStatus('known-hosts-import-status', summary, 'success');
  }

  private syncConflictOptions(): void {
    const confirmed = this.get<HTMLInputElement>('#known-hosts-conflict-confirm').checked;
    for (const checkbox of this.get('#known-hosts-import-options').querySelectorAll<HTMLInputElement>('input[data-option-key]')) {
      const option = this.options.get(checkbox.dataset.optionKey ?? '');
      if (!option?.conflict) continue;
      checkbox.disabled = !confirmed;
      if (!confirmed) checkbox.checked = false;
    }
  }

  private async apply(): Promise<void> {
    if (this.busy) return;
    const updates = new Map<string, HostTrustInput>();
    for (const checkbox of this.get('#known-hosts-import-options').querySelectorAll<HTMLInputElement>('input[data-option-key]')) {
      if (!checkbox.checked) continue;
      const option = this.options.get(checkbox.dataset.optionKey ?? '');
      if (!option?.payload) continue;
      updates.set(option.hostId, { ...updates.get(option.hostId), ...option.payload });
    }
    if (!updates.size) {
      this.setStatus('known-hosts-import-status', bilingual('请先勾选要应用的更新。', 'Select at least one update to apply.'), 'error');
      return;
    }
    const names = new Map(this.deps.hosts().map((host) => [host.id, host.name]));
    this.setControlsDisabled(true);
    this.setStatus('known-hosts-import-status', bilingual('正在保存所选主机信任信息…', 'Saving selected host trust data…'));
    const failures: string[] = [];
    let updated = 0;
    for (const [hostId, payload] of updates) {
      try {
        await updateHostTrust(hostId, payload);
        updated++;
      } catch (error) {
        failures.push(`${names.get(hostId) ?? hostId}: ${error instanceof Error ? error.message : bilingual('保存失败', 'save failed')}`);
      }
    }
    try {
      await this.deps.refresh();
    } catch { /* 刷新失败时保留当前列表，下面的汇总仍会显示已保存数量 */ }
    this.options.clear();
    this.get('#known-hosts-import-options').replaceChildren();
    this.get('#known-hosts-import-plan').hidden = true;
    this.renderExportHosts();
    this.setControlsDisabled(false);
    if (failures.length) {
      this.setStatus('known-hosts-import-status',
        bilingual(`已更新 ${updated} 台主机，${failures.length} 台失败：${failures.join('；')}`, `Updated ${updated} host(s); ${failures.length} failed: ${failures.join('; ')}`),
        updated ? 'success' : 'error');
    } else {
      this.setStatus('known-hosts-import-status', bilingual(`已更新 ${updated} 台主机的信任信息。`, `Updated trust data for ${updated} host(s).`), 'success');
    }
  }

  private renderExportHosts(): void {
    const list = this.get('#known-hosts-export-list');
    list.replaceChildren();
    const hosts = this.deps.hosts();
    if (!hosts.length) {
      const empty = document.createElement('p');
      empty.className = 'credential-help';
      empty.textContent = bilingual('暂无已保存主机。', 'No saved hosts.');
      list.append(empty);
      return;
    }
    for (const host of hosts) {
      const row = document.createElement('label');
      row.className = 'known-hosts-export-row';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      checkbox.dataset.exportHost = host.id;
      const name = document.createElement('strong');
      name.textContent = host.name;
      const target = document.createElement('code');
      target.textContent = formatKnownHostsTarget(host.host, host.port);
      const note = document.createElement('small');
      const parts: string[] = [];
      if (host.hostPublicKey) parts.push(bilingual('主机公钥', 'host key'));
      else if (host.fingerprint) parts.push(bilingual('仅指纹，无法导出', 'fingerprint only, cannot export'));
      if (host.hostCaKey) parts.push(bilingual('CA 公钥', 'CA key'));
      if (!parts.length) parts.push(bilingual('无信任信息', 'no trust data'));
      note.textContent = parts.join(' · ');
      row.append(checkbox, name, target, note);
      list.append(row);
    }
  }

  private selectExportHosts(predicate: (hostId: string) => boolean): void {
    for (const checkbox of this.get('#known-hosts-export-list').querySelectorAll<HTMLInputElement>('input[data-export-host]')) {
      checkbox.checked = predicate(checkbox.dataset.exportHost ?? '');
    }
  }

  private selectedExportHosts(): CloudHost[] {
    const selected = new Set<string>();
    for (const checkbox of this.get('#known-hosts-export-list').querySelectorAll<HTMLInputElement>('input[data-export-host]')) {
      if (checkbox.checked) selected.add(checkbox.dataset.exportHost ?? '');
    }
    return this.deps.hosts().filter((host) => selected.has(host.id));
  }

  private async exportText(download: boolean): Promise<void> {
    if (this.busy) return;
    const statusId = 'known-hosts-export-status' as const;
    const hosts = this.selectedExportHosts();
    if (!hosts.length) {
      this.setStatus(statusId, bilingual('请先勾选要导出的主机。', 'Select at least one host to export.'), 'error');
      return;
    }
    this.setControlsDisabled(true);
    this.setStatus(statusId, bilingual('正在生成 known_hosts…', 'Generating known_hosts…'));
    try {
      const result = await exportKnownHosts(hosts.map((host) => ({
        host: host.host,
        port: host.port,
        hostPublicKey: host.hostPublicKey,
        hostCaKey: host.hostCaKey,
        fingerprint: host.fingerprint,
      })));
      if (!result.text) {
        this.setStatus(statusId,
          bilingual('所选主机没有可导出的完整主机公钥或 CA 公钥；请先通过连接测试或 known_hosts 导入保存主机公钥。',
            'Selected hosts have no exportable full host or CA public key; capture host public keys via connection test or known_hosts import first.'), 'error');
        return;
      }
      if (download) {
        const blob = new Blob([result.text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'known_hosts';
        anchor.rel = 'noopener';
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        await navigator.clipboard.writeText(result.text);
      }
      const skipped: string[] = [];
      if (result.skippedFingerprintOnly) skipped.push(bilingual(`${result.skippedFingerprintOnly} 台仅有指纹`, `${result.skippedFingerprintOnly} fingerprint-only`));
      if (result.skippedMismatchedKeys) skipped.push(bilingual(`${result.skippedMismatchedKeys} 台公钥与指纹不一致`, `${result.skippedMismatchedKeys} key/fingerprint mismatch`));
      if (result.skippedInvalidKeys) skipped.push(bilingual(`${result.skippedInvalidKeys} 个无效公钥`, `${result.skippedInvalidKeys} invalid key`));
      const summary = [
        download
          ? bilingual(`已导出并下载：${result.hostLines} 条主机行、${result.caLines} 条 CA 行。`, `Exported and downloaded ${result.hostLines} host line(s), ${result.caLines} CA line(s).`)
          : bilingual(`已复制：${result.hostLines} 条主机行、${result.caLines} 条 CA 行。`, `Copied ${result.hostLines} host line(s), ${result.caLines} CA line(s).`),
        skipped.length ? bilingual(`跳过 ${skipped.join('、')}。`, `Skipped: ${skipped.join(', ')}.`) : '',
      ].filter(Boolean).join(' ');
      this.setStatus(statusId, summary, 'success');
    } catch (error) {
      this.setStatus(statusId, error instanceof Error ? error.message : bilingual('导出失败。', 'Export failed.'), 'error');
    } finally {
      this.setControlsDisabled(false);
    }
  }
}
