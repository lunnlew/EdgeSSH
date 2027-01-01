import { hostJumpCredentials, type Credentials, type JumpHostInput } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import type { CloudHost, CloudHostJump } from '../../../../src/shared/host-contracts';
import type { Keychain } from '../keychain/page';
import { fillKeychainSelect } from '../keychain/select';
import type { HostEditorDom, HostFormControl } from './editor-dom';
import { jumpChainHops } from './jump';

const MAX_JUMP_HOPS = 4;
const STATIC_JUMP_FIELDS: Record<string, string> = {
  host: 'jumpHost', port: 'jumpPort', username: 'jumpUsername', authMethod: 'jumpAuthMethod',
  password: 'jumpPassword', privateKey: 'jumpPrivateKey', keychainId: 'jumpKeychainId',
  keyPassphrase: 'jumpKeyPassphrase', certificate: 'jumpCertificate', fingerprint: 'jumpFingerprint',
  hostCaKey: 'jumpHostCaKey',
};

export interface HostJumpHost {
  dom: HostEditorDom;
  editing(): CloudHost | undefined;
  keychain: Keychain;
  refreshCertificateHints?(): void;
}

/** 跳板机链表单：静态首跳、上游跳列表、凭据回填与嵌套 JumpHostInput 构建。 */
export class HostJumpEditor {
  private firstJumpMeta?: CloudHostJump;
  private firstJumpCredentials?: Credentials;
  private readonly savedJumpCredentials = new Map<number, Credentials>();
  private readonly jumpHopMeta = new WeakMap<HTMLElement, CloudHostJump>();
  private readonly jumpHopCredentials = new WeakMap<HTMLElement, Credentials>();
  private readonly jumpHopIndex = new WeakMap<HTMLElement, number>();

  constructor(private readonly host: HostJumpHost) {}

  loadHost(host?: CloudHost): void {
    this.reset();
    this.firstJumpMeta = host?.jump;
    if (!host?.jump) return;
    const { dom } = this.host;
    dom.field('jumpHost').value = host.jump.host;
    dom.field('jumpPort').value = String(host.jump.port);
    dom.field('jumpUsername').value = host.jump.username;
    dom.field('jumpAuthMethod').value = host.jump.keychainId ? 'keychain' : host.jump.authMethod;
    dom.field('jumpFingerprint').value = host.jump.fingerprint ?? '';
    dom.field('jumpHostCaKey').value = host.jump.hostCaKey ?? '';
    dom.field('jumpCertificate').value = host.jump.certificate ?? '';
    fillKeychainSelect(dom.field('jumpKeychainId') as HTMLSelectElement, this.host.keychain.keys, host.jump.keychainId ?? '');
    let upstreamIndex = 1;
    for (let upstream = host.jump.jump; upstream; upstream = upstream.jump) {
      this.appendHop(upstream, upstreamIndex++);
    }
    void this.loadCredentials(host);
  }

  reset(): void {
    this.host.dom.get('#jump-upstream-hops').replaceChildren();
    this.firstJumpMeta = undefined;
    this.firstJumpCredentials = undefined;
    this.savedJumpCredentials.clear();
  }

  refreshKeychainSelects(): void {
    const { dom } = this.host;
    fillKeychainSelect(dom.field('jumpKeychainId') as HTMLSelectElement, this.host.keychain.keys);
    for (const select of dom.get('#jump-upstream-hops').querySelectorAll<HTMLSelectElement>('select[data-hop-field="keychainId"]')) {
      fillKeychainSelect(select, this.host.keychain.keys, select.value);
    }
  }

  appendHop(meta?: CloudHostJump, originalIndex?: number): HTMLElement | undefined {
    const { dom } = this.host;
    const list = dom.get('#jump-upstream-hops');
    if (list.querySelectorAll('[data-jump-hop]').length >= MAX_JUMP_HOPS - 1) return undefined;
    const template = dom.get<HTMLTemplateElement>('#jump-hop-template');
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
      fillKeychainSelect(this.hopField(row, 'keychainId') as HTMLSelectElement, this.host.keychain.keys, meta.keychainId ?? '');
    } else {
      fillKeychainSelect(this.hopField(row, 'keychainId') as HTMLSelectElement, this.host.keychain.keys);
    }
    const method = this.hopField(row, 'authMethod') as HTMLSelectElement;
    method.addEventListener('change', () => {
      this.updateHopFields(row);
      if (method.value === 'keychain') void this.host.keychain.load();
    });
    row.querySelector('[data-remove-jump-hop]')?.addEventListener('click', () => {
      row.remove();
      this.updateVisibility();
    });
    this.updateHopFields(row);
    return row;
  }

  setHopField(row: HTMLElement, name: string, value: string): void {
    this.hopField(row, name).value = value;
  }

  updateFields(): void {
    const { dom } = this.host;
    const jump = dom.field('onboardingMode').value === 'jump';
    dom.dialog.classList.toggle('is-jump-mode', jump);
    dom.get('#jump-onboarding').hidden = !jump;
    for (const name of ['jumpHost', 'jumpPort', 'jumpUsername'] as const) dom.field(name).required = jump;
    this.updateCredentialFields();
    this.updateVisibility();
    if (jump) void this.host.keychain.load();
  }

  updateCredentialFields(): void {
    const { dom } = this.host;
    const jump = dom.field('onboardingMode').value === 'jump';
    const method = dom.field('jumpAuthMethod').value;
    dom.get('#jump-password-field').hidden = method !== 'password';
    dom.get('#jump-key-field').hidden = method !== 'publickey';
    dom.get('#jump-keychain-field').hidden = method !== 'keychain';
    dom.get('#jump-key-passphrase-field').hidden = method === 'password';
    dom.get('#jump-certificate-field').hidden = method === 'password';
    const selected = method === 'keychain' ? 'publickey' : method;
    const reuse = Boolean(this.host.editing() && this.firstJumpMeta && this.firstJumpMeta.authMethod === selected);
    dom.field('jumpPassword').required = jump && method === 'password' && !reuse;
    dom.field('jumpPrivateKey').required = jump && method === 'publickey' && !(reuse && !this.firstJumpMeta?.keychainId);
    dom.field('jumpKeychainId').required = jump && method === 'keychain';
    if (jump && method === 'keychain') void this.host.keychain.load();
  }

  updateVisibility(): void {
    const { dom } = this.host;
    const jump = dom.field('onboardingMode').value === 'jump';
    const rows = [...dom.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
    rows.forEach((row, index) => {
      const label = row.querySelector('[data-hop-label]');
      if (label) label.textContent = `#${index + 2}`;
      for (const control of row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
        control.disabled = !jump;
      }
    });
    this.renderRoute(rows.length + 1);
    const addButton = dom.get<HTMLButtonElement>('#add-jump-hop');
    addButton.hidden = !jump || rows.length >= MAX_JUMP_HOPS - 1;
    addButton.disabled = rows.length >= MAX_JUMP_HOPS - 1;
    dom.get('#jump-upstream-hops').hidden = !jump || rows.length === 0;
  }

  async buildInput(): Promise<JumpHostInput | undefined> {
    const { dom } = this.host;
    if (dom.field('onboardingMode').value !== 'jump') return undefined;
    const rows = [...dom.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
    const descriptors = [
      { row: null as HTMLElement | null, meta: this.firstJumpMeta, saved: this.firstJumpCredentials, originalIndex: 0 },
      ...rows.map((row) => ({
        row, meta: this.jumpHopMeta.get(row), saved: this.jumpHopCredentials.get(row), originalIndex: this.jumpHopIndex.get(row),
      })),
    ];
    const editing = this.host.editing();
    let built: JumpHostInput | undefined;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      const { row, meta, originalIndex } = descriptors[index];
      let saved = descriptors[index].saved;
      const value = (name: string) => row ? this.hopField(row, name).value : dom.field(STATIC_JUMP_FIELDS[name]).value;
      const selection = value('authMethod');
      const authMethod: 'password' | 'publickey' = selection === 'password' ? 'password' : 'publickey';
      let password = selection === 'password' ? value('password') : '';
      let privateKey = selection === 'publickey' ? value('privateKey').trim() : '';
      const keychainId = selection === 'keychain' ? value('keychainId') : '';
      let keyPassphrase = selection === 'publickey' || selection === 'keychain' ? value('keyPassphrase') : '';
      const keepCredential = Boolean(editing && meta && meta.authMethod === authMethod && (selection === 'password'
        ? !password
        : selection === 'keychain' ? keychainId === meta.keychainId : !privateKey && !meta.keychainId));
      if (editing && keepCredential) {
        const hopIndex = originalIndex ?? index;
        if (!saved) {
          saved = await hostJumpCredentials(editing.id, hopIndex);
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

  private hopField(row: HTMLElement, name: string): HostFormControl {
    return row.querySelector<HostFormControl>(`[data-hop-field="${name}"]`)!;
  }

  private updateHopFields(row: HTMLElement): void {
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
    const reuse = Boolean(this.host.editing() && meta && meta.authMethod === selected);
    (this.hopField(row, 'password') as HTMLInputElement).required = method === 'password' && !reuse;
    (this.hopField(row, 'privateKey') as HTMLTextAreaElement).required = method === 'publickey' && !(reuse && !meta?.keychainId);
    (this.hopField(row, 'keychainId') as HTMLSelectElement).required = method === 'keychain';
  }

  private renderRoute(hopCount: number): void {
    const { dom } = this.host;
    const route = dom.get('#jump-chain-route');
    const labels = ['Worker', ...Array.from({ length: hopCount }, (_, index) => index === 0
      ? bilingual('#1 公网', "#1 public")
      : bilingual(`#${index + 1} 内网`, `#${index + 1} internal`)), bilingual('内网目标', "Internal target")];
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

  private async loadCredentials(host: CloudHost): Promise<void> {
    if (this.host.editing()?.id !== host.id) return;
    const hops = jumpChainHops(host.jump);
    try {
      const loaded = await Promise.all(hops.map((_, index) => hostJumpCredentials(host.id, index)));
      if (this.host.editing()?.id !== host.id) return;
      loaded.forEach((saved, index) => this.savedJumpCredentials.set(index, saved));
      const first = loaded[0];
      if (first) {
        this.firstJumpCredentials = first;
        const { dom } = this.host;
        dom.field('jumpPassword').value = first.password ?? '';
        dom.field('jumpPrivateKey').value = first.privateKey ?? '';
        dom.field('jumpKeyPassphrase').value = first.keyPassphrase ?? '';
        dom.field('jumpCertificate').value = first.certificate ?? '';
        if (first.keychainId) dom.field('jumpKeychainId').value = first.keychainId;
      }
      const rows = [...this.host.dom.get('#jump-upstream-hops').querySelectorAll<HTMLElement>('[data-jump-hop]')];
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
      this.host.refreshCertificateHints?.();
    } catch { /* 凭据取回失败时保持表单为空，由用户重新填写 */ }
  }
}
