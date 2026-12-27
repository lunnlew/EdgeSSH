import { api, jumpHopCount } from '../../shared/cloud-api';
import type { CloudHost } from '../../../../src/shared/host-contracts';

const FORWARD_RULE_SESSION_KEY = 'edgessh.forwarding-rule';

export interface ForwardRule {
  id: string;
  name: string;
  hostId: string;
  port: number;
  mode: 'trusted' | 'isolated';
  updatedAt: number;
}

export interface ForwardRulesHost {
  readonly root: HTMLElement;
  readonly select: HTMLSelectElement;
  readonly port: HTMLInputElement;
  readonly trust: HTMLInputElement;
  readonly dialog: HTMLDialogElement;
  readonly form: HTMLFormElement;
  hosts(): CloudHost[];
  activeMode(): 'trusted' | 'isolated';
  isLocked(): boolean;
  hasSession(): boolean;
  message(text: string): void;
  render(): void;
  revealConnection(): void;
}

/** 转发规则面板：云端规则加载、卡片渲染、新建/编辑对话框与选择状态。 */
export class ForwardRuleController {
  private rules: ForwardRule[] = [];
  private loadingValue = false;
  private errorValue = '';
  private generation = 0;
  private selectedId?: string;
  private editingId?: string;
  private saving = false;

  constructor(private readonly host: ForwardRulesHost) {}

  get loading(): boolean {
    return this.loadingValue;
  }

  bind(): void {
    const root = this.host.root;
    root.querySelector<HTMLElement>('[data-new-rule]')?.addEventListener('click', () => this.openEditor());
    root.querySelector<HTMLElement>('[data-cancel-rule]')?.addEventListener('click', () => this.host.dialog.close());
    this.host.dialog.addEventListener('cancel', (event) => { if (this.saving) event.preventDefault(); });
    this.host.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
  }

  selectedRule(): ForwardRule | undefined {
    return this.rules.find((rule) => rule.id === this.selectedId);
  }

  selectedRuleForMode(mode: ForwardRule['mode']): ForwardRule | undefined {
    return this.rules.find((item) => item.id === this.selectedId && item.mode === mode);
  }

  clearSelection(): void {
    this.selectedId = undefined;
  }

  restoreSelection(): void {
    this.selectedId = localStorage.getItem(FORWARD_RULE_SESSION_KEY) ?? undefined;
  }

  rememberSelection(): void {
    if (this.selectedId) localStorage.setItem(FORWARD_RULE_SESSION_KEY, this.selectedId);
  }

  forgetPersistedSelection(): void {
    localStorage.removeItem(FORWARD_RULE_SESSION_KEY);
  }

  reset(): void {
    this.generation++;
    this.rules = [];
    this.errorValue = '';
    this.selectedId = undefined;
    this.host.dialog.close();
  }

  async load(): Promise<void> {
    const generation = ++this.generation;
    this.loadingValue = true; this.errorValue = ''; this.host.render();
    try {
      const { rules } = await api<{ rules: ForwardRule[] }>('/api/forward-rules');
      if (generation !== this.generation) return;
      this.rules = rules;
      if (!this.selectedId && this.host.hasSession()) this.restoreSelection();
    } catch (error) {
      if (generation === this.generation) this.errorValue = error instanceof Error ? error.message : '规则加载失败，请重试。';
    } finally {
      if (generation === this.generation) { this.loadingValue = false; this.host.render(); }
    }
  }

  renderList(): void {
    const root = this.host.root;
    const list = root.querySelector<HTMLElement>('[data-rules]');
    if (!list) return;
    list.replaceChildren();
    const mode = this.host.activeMode();
    const hosts = this.host.hosts();
    const locked = this.host.isLocked();
    const rules = this.rules.filter((rule) => rule.mode === mode);
    const count = root.querySelector<HTMLElement>('[data-rule-count]');
    if (count) count.textContent = `${rules.length} 条规则 · 云端加密保存`;
    const status = root.querySelector<HTMLElement>('[data-rule-message]');
    if (status) status.textContent = this.loadingValue ? '正在加载规则…' : this.errorValue;
    if (this.loadingValue || this.errorValue) return;
    if (!rules.length) {
      const empty = document.createElement('div'); empty.className = 'forward-empty';
      empty.innerHTML = '<strong>这里还没有转发规则</strong><p>点击右上角新建，选择主机并保存网站端口。</p>';
      list.append(empty); return;
    }
    for (const rule of rules) {
      const host = hosts.find((item) => item.id === rule.hostId);
      const card = document.createElement('article');
      card.className = `forward-rule${this.selectedId === rule.id ? ' selected' : ''}`;
      const choose = document.createElement('button'); choose.type = 'button'; choose.className = 'forward-rule-select';
      choose.setAttribute('aria-label', `选择规则 ${rule.name}`);
      choose.setAttribute('aria-pressed', String(this.selectedId === rule.id));
      choose.disabled = locked || !host;
      const symbol = document.createElement('span'); symbol.className = 'forward-rule-symbol'; symbol.textContent = rule.name.slice(0, 1).toUpperCase();
      const copy = document.createElement('span'); copy.className = 'forward-rule-copy';
      const name = document.createElement('strong'); name.textContent = rule.name;
      const ruleHops = jumpHopCount(host?.jump);
      const target = document.createElement('small'); target.textContent = host
        ? `${host.name}${ruleHops ? `（经 ${ruleHops} 跳）` : ''} · ${host.host} → 127.0.0.1:${rule.port}` : '主机已删除 · 编辑规则以重新选择主机';
      copy.append(name, target); choose.append(symbol, copy);
      choose.addEventListener('click', () => {
        this.selectedId = rule.id; this.host.select.value = rule.hostId; this.host.port.value = String(rule.port);
        this.host.trust.checked = false; this.host.message('未连接 · 核对规则后点击连接'); this.host.render();
        this.host.revealConnection();
      });
      const actions = document.createElement('div'); actions.className = 'forward-rule-actions';
      const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = '编辑'; edit.setAttribute('aria-label', `编辑规则 ${rule.name}`);
      edit.disabled = locked; edit.addEventListener('click', () => this.openEditor(rule));
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '删除'; remove.setAttribute('aria-label', `删除规则 ${rule.name}`);
      remove.disabled = locked; remove.addEventListener('click', () => void this.remove(rule));
      actions.append(edit, remove); card.append(choose, actions); list.append(card);
    }
  }

  openEditor(rule?: ForwardRule): void {
    if (this.host.isLocked() || this.loadingValue) return;
    this.editingId = rule?.id;
    const form = this.host.form;
    form.reset();
    form.querySelector<HTMLInputElement>('[name="name"]')!.value = rule?.name ?? '';
    this.host.select.value = rule?.hostId ?? '';
    this.host.port.value = String(rule?.port ?? 8080);
    const dialog = this.host.dialog;
    const title = dialog.querySelector<HTMLElement>('#forward-rule-title');
    if (title) title.textContent = rule ? '编辑转发规则' : '新建转发规则';
    const error = dialog.querySelector<HTMLElement>('[data-rule-error]');
    if (error) error.hidden = true;
    dialog.showModal();
    form.querySelector<HTMLInputElement>('[name="name"]')!.focus();
  }

  private async save(): Promise<void> {
    if (this.saving || !this.host.form.reportValidity()) return;
    this.saving = true;
    const save = this.host.form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    save.disabled = true;
    const error = this.host.dialog.querySelector<HTMLElement>('[data-rule-error]');
    if (error) error.hidden = true;
    try {
      const { rule } = await api<{ rule: ForwardRule }>(this.editingId ? `/api/forward-rules/${this.editingId}` : '/api/forward-rules',
        this.editingId ? 'PUT' : 'POST', {
          name: this.host.form.querySelector<HTMLInputElement>('[name="name"]')!.value.trim(),
          hostId: this.host.select.value, port: Number(this.host.port.value), mode: this.host.activeMode(),
        });
      this.rules = [rule, ...this.rules.filter((item) => item.id !== rule.id)];
      this.selectedId = rule.id;
      this.host.message('规则已保存 · 核对后点击连接');
      this.host.dialog.close(); this.host.render();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '规则保存失败，请重试。';
      if (error) error.textContent = message;
      if (error) error.hidden = false;
    } finally { this.saving = false; save.disabled = false; }
  }

  private async remove(rule: ForwardRule): Promise<void> {
    if (!confirm(`删除转发规则「${rule.name}」？`)) return;
    try {
      await api(`/api/forward-rules/${rule.id}`, 'DELETE');
      this.rules = this.rules.filter((item) => item.id !== rule.id);
      if (this.selectedId === rule.id) this.selectedId = undefined;
      this.host.render();
    } catch (cause) {
      this.errorValue = cause instanceof Error ? cause.message : '删除失败，请重试。'; this.host.render();
    }
  }
}
