import { api } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { jumpHopCount } from '../../shared/jump';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import { FORWARD_RULE_SESSION_KEY, ForwardRulesState, type ForwardRule } from './rules-state';

export type { ForwardRule } from './rules-state';

export interface ActiveForwardTunnel {
  port: number;
  mode: 'trusted' | 'isolated';
  expiresAt?: number;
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
  activeTunnel(): ActiveForwardTunnel | undefined;
  selfCheck(rule: ForwardRule): void;
  isLocked(): boolean;
  hasSession(): boolean;
  message(text: string): void;
  render(): void;
  revealConnection(): void;
}

/** 转发规则面板：云端规则加载、卡片渲染、新建/编辑对话框与选择状态。 */
export class ForwardRuleController {
  private readonly state = new ForwardRulesState();

  constructor(private readonly host: ForwardRulesHost) {}

  get loading(): boolean {
    return this.state.loading;
  }

  bind(): void {
    const root = this.host.root;
    root.querySelector<HTMLElement>('[data-new-rule]')?.addEventListener('click', () => this.openEditor());
    root.querySelector<HTMLElement>('[data-cancel-rule]')?.addEventListener('click', () => this.host.dialog.close());
    this.host.dialog.addEventListener('cancel', (event) => { if (this.state.saving) event.preventDefault(); });
    this.host.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
  }

  selectedRule(): ForwardRule | undefined {
    return this.state.selectedRule();
  }

  selectedRuleForMode(mode: ForwardRule['mode']): ForwardRule | undefined {
    return this.state.selectedRuleForMode(mode);
  }

  clearSelection(): void {
    this.state.clearSelection();
  }

  restoreSelection(): void {
    this.state.select(localStorage.getItem(FORWARD_RULE_SESSION_KEY) ?? undefined);
  }

  rememberSelection(): void {
    if (this.state.selectedId) localStorage.setItem(FORWARD_RULE_SESSION_KEY, this.state.selectedId);
  }

  forgetPersistedSelection(): void {
    localStorage.removeItem(FORWARD_RULE_SESSION_KEY);
  }

  reset(): void {
    this.state.reset();
    this.host.dialog.close();
  }

  beginCheck(id: string): void {
    this.state.beginCheck(id);
    this.host.render();
  }

  finishCheck(id: string, ok: boolean, message: string): void {
    this.state.finishCheck(id, ok, message);
    this.host.render();
  }

  async load(): Promise<void> {
    const generation = this.state.beginLoad();
    this.host.render();
    try {
      const { rules } = await api<{ rules: ForwardRule[] }>('/api/forward-rules');
      if (!this.state.resolveLoad(generation, rules)) return;
      if (!this.state.selectedId && this.host.hasSession()) this.restoreSelection();
    } catch (error) {
      this.state.rejectLoad(generation, error instanceof Error ? error.message : bilingual('规则加载失败，请重试。', "Failed to load rules. Please try again."));
    } finally {
      if (this.state.finishLoad(generation)) this.host.render();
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
    const rules = this.state.rules.filter((rule) => rule.mode === mode);
    const count = root.querySelector<HTMLElement>('[data-rule-count]');
    if (count) count.textContent = bilingual(`${rules.length} 条规则 · 云端加密保存`, `${rules.length} rule${rules.length === 1 ? '' : 's'} · encrypted in the cloud`);
    const status = root.querySelector<HTMLElement>('[data-rule-message]');
    if (status) status.textContent = this.state.loading ? bilingual('正在加载规则…', "Loading rules…") : this.state.error;
    const tunnel = this.host.activeTunnel();
    const tunnelStatus = root.querySelector<HTMLElement>('[data-active-tunnel]');
    if (tunnelStatus) {
      if (tunnel) {
        const modeLabel = tunnel.mode === 'isolated' ? bilingual('隔离预览', "Isolated preview") : bilingual('标准转发', "Standard forwarding");
        const time = tunnel.expiresAt ? new Date(tunnel.expiresAt).toLocaleTimeString() : '';
        const until = tunnel.expiresAt
          ? bilingual(`至 ${time}`, `until ${time}`)
          : bilingual('进行中', "In progress");
        tunnelStatus.textContent = bilingual(`活跃隧道：127.0.0.1:${tunnel.port} · ${modeLabel} · ${until}`, `Active tunnel: 127.0.0.1:${tunnel.port} · ${modeLabel} · ${until}`);
        tunnelStatus.hidden = false;
      } else {
        tunnelStatus.hidden = true;
        tunnelStatus.textContent = '';
      }
    }
    if (this.state.loading || this.state.error) return;
    if (!rules.length) {
      const empty = document.createElement('div'); empty.className = 'forward-empty';
      empty.innerHTML = bilingual('<strong>这里还没有转发规则</strong><p>点击右上角新建，选择主机并保存网站端口。</p>', "<strong>No forwarding rules yet</strong><p>Click New in the top right, select a host and save the website port.</p>");
      list.append(empty); return;
    }
    for (const rule of rules) {
      const host = hosts.find((item) => item.id === rule.hostId);
      const card = document.createElement('article');
      const active = Boolean(tunnel && tunnel.port === rule.port && tunnel.mode === rule.mode);
      card.className = `forward-rule${this.state.selectedId === rule.id ? ' selected' : ''}${active ? ' active' : ''}`;
      const choose = document.createElement('button'); choose.type = 'button'; choose.className = 'forward-rule-select';
      choose.setAttribute('aria-label', bilingual(`选择规则 ${rule.name}`, `Select rule ${rule.name}`));
      choose.setAttribute('aria-pressed', String(this.state.selectedId === rule.id));
      choose.disabled = locked || !host;
      const symbol = document.createElement('span'); symbol.className = 'forward-rule-symbol'; symbol.textContent = rule.name.slice(0, 1).toUpperCase();
      const copy = document.createElement('span'); copy.className = 'forward-rule-copy';
      const name = document.createElement('strong'); name.textContent = rule.name;
      const ruleHops = jumpHopCount(host?.jump);
      const target = document.createElement('small'); target.textContent = host
        ? (ruleHops
          ? bilingual(`${host.name}（经 ${ruleHops} 跳） · ${host.host} → 127.0.0.1:${rule.port}`, `${host.name} (via ${ruleHops} hop${ruleHops === 1 ? '' : 's'}) · ${host.host} → 127.0.0.1:${rule.port}`)
          : `${host.name} · ${host.host} → 127.0.0.1:${rule.port}`)
        : bilingual('主机已删除 · 编辑规则以重新选择主机', "Host deleted · edit the rule to choose another host");
      copy.append(name, target); choose.append(symbol, copy);
      choose.addEventListener('click', () => {
        this.state.select(rule.id); this.host.select.value = rule.hostId; this.host.port.value = String(rule.port);
        this.host.trust.checked = false; this.host.message(bilingual('未连接 · 核对规则后点击连接', "Not connected · check the rule and click Connect")); this.host.render();
        this.host.revealConnection();
      });
      const actions = document.createElement('div'); actions.className = 'forward-rule-actions';
      const check = this.state.checkFor(rule.id);
      const checkButton = document.createElement('button'); checkButton.type = 'button'; checkButton.textContent = bilingual('自检', "Self-check");
      checkButton.setAttribute('aria-label', bilingual(`自检规则 ${rule.name}`, `Self-check rule ${rule.name}`));
      checkButton.disabled = locked || !host || check?.status === 'checking';
      checkButton.addEventListener('click', () => this.host.selfCheck(rule));
      const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = bilingual('编辑', "Edit"); edit.setAttribute('aria-label', bilingual(`编辑规则 ${rule.name}`, `Edit rule ${rule.name}`));
      edit.disabled = locked; edit.addEventListener('click', () => this.openEditor(rule));
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = bilingual('删除', "Delete"); remove.setAttribute('aria-label', bilingual(`删除规则 ${rule.name}`, `Delete rule ${rule.name}`));
      remove.disabled = locked; remove.addEventListener('click', () => void this.remove(rule));
      actions.append(checkButton, edit, remove); card.append(choose, actions);
      if (active) {
        const badge = document.createElement('span'); badge.className = 'forward-badge forward-rule-badge'; badge.textContent = bilingual('活跃隧道', "Active tunnel");
        card.append(badge);
      }
      if (check) {
        const line = document.createElement('p');
        line.className = `forward-rule-check ${check.status}`;
        line.textContent = check.status === 'checking'
          ? bilingual('正在自检端口…', "Checking the port…")
          : check.status === 'ok'
            ? bilingual(`自检通过：127.0.0.1:${rule.port} 可达`, `Self-check passed: 127.0.0.1:${rule.port} is reachable`)
            : bilingual(`自检失败：${check.message}`, `Self-check failed: ${check.message}`);
        card.append(line);
      }
      list.append(card);
    }
  }

  openEditor(rule?: ForwardRule): void {
    if (this.host.isLocked() || this.state.loading) return;
    this.state.setEditingId(rule?.id);
    const form = this.host.form;
    form.reset();
    form.querySelector<HTMLInputElement>('[name="name"]')!.value = rule?.name ?? '';
    this.host.select.value = rule?.hostId ?? '';
    this.host.port.value = String(rule?.port ?? 8080);
    const dialog = this.host.dialog;
    const title = dialog.querySelector<HTMLElement>('#forward-rule-title');
    if (title) title.textContent = rule ? bilingual('编辑转发规则', "Edit forwarding rule") : bilingual('新建转发规则', "New forwarding rule");
    const error = dialog.querySelector<HTMLElement>('[data-rule-error]');
    if (error) error.hidden = true;
    dialog.showModal();
    form.querySelector<HTMLInputElement>('[name="name"]')!.focus();
  }

  private async save(): Promise<void> {
    if (this.state.saving || !this.host.form.reportValidity()) return;
    this.state.beginSaving();
    const save = this.host.form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    save.disabled = true;
    const error = this.host.dialog.querySelector<HTMLElement>('[data-rule-error]');
    if (error) error.hidden = true;
    try {
      const editingId = this.state.editingId;
      const { rule } = await api<{ rule: ForwardRule }>(editingId ? `/api/forward-rules/${editingId}` : '/api/forward-rules',
        editingId ? 'PUT' : 'POST', {
          name: this.host.form.querySelector<HTMLInputElement>('[name="name"]')!.value.trim(),
          hostId: this.host.select.value, port: Number(this.host.port.value), mode: this.host.activeMode(),
        });
      this.state.applySavedRule(rule);
      this.host.message(bilingual('规则已保存 · 核对后点击连接', "Rule saved · review and click Connect"));
      this.host.dialog.close(); this.host.render();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : bilingual('规则保存失败，请重试。', "Failed to save the rule. Please try again.");
      if (error) error.textContent = message;
      if (error) error.hidden = false;
    } finally { this.state.endSaving(); save.disabled = false; }
  }

  private async remove(rule: ForwardRule): Promise<void> {
    if (!confirm(bilingual(`删除转发规则「${rule.name}」？`, `Delete forwarding rule "${rule.name}"?`))) return;
    try {
      await api(`/api/forward-rules/${rule.id}`, 'DELETE');
      this.state.removeRule(rule.id);
      this.host.render();
    } catch (cause) {
      this.state.setError(cause instanceof Error ? cause.message : bilingual('删除失败，请重试。', "Delete failed. Please try again.")); this.host.render();
    }
  }
}
