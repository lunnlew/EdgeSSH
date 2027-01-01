import { api, hostCredentials, resolveJumpHostInput, jumpAtHop, jumpHopCount } from '../../shared/cloud-api';
import { applyLanguageAttributes } from '../../app/language';
import { bilingual } from '../../shared/i18n.ts';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import { cancelAuthPrompt } from '../../shared/auth-prompt';
import {
  forwardFrameKind, forwardSocketUrl, readServerFrame, respondToAuthPrompt, sendForwardConnect,
} from './handshake';
import './page.css';
import { forwardPageTemplate } from './view';
import { ForwardRuleController, type ForwardRule } from './rules-controller';

const FORWARD_SESSION_STORAGE_KEY = 'edgessh.forwarding-session';
const FORWARD_RETENTION_MS = 8 * 60 * 1000;

interface ForwardingStatus {
  active: boolean;
  port?: number;
  mode?: 'trusted' | 'isolated';
  expiresAt?: number;
}

/** 转发持有独立 SSH 连接；标准模式与主站同源，不能当作恶意脚本的安全边界。 */
export class ForwardPage {
  readonly root = document.createElement('main');
  private hosts: CloudHost[] = [];
  private socket?: WebSocket;
  private sessionId?: string;
  private generation = 0;
  private restoreGeneration = 0;
  private busy = false;
  private ready = false;
  private popup: Window | null = null;
  private deadline?: ReturnType<typeof setTimeout>;
  private retentionDeadline?: number;
  private retentionTimer?: ReturnType<typeof setTimeout>;
  private readonly select: HTMLSelectElement;
  private readonly port: HTMLInputElement;
  private readonly startButton: HTMLButtonElement;
  private readonly stopButton: HTMLButtonElement;
  private readonly openButton: HTMLButtonElement;
  private readonly keyDialog: HTMLDialogElement;
  private readonly ruleDialog: HTMLDialogElement;
  private readonly ruleForm: HTMLFormElement;
  private readonly trust: HTMLInputElement;
  private readonly rulesController: ForwardRuleController;
  private activeMode: 'trusted' | 'isolated' = 'trusted';
  private previewAvailable = false;
  private pendingKey?: { socket: WebSocket; fingerprint: string };

  constructor() {
    this.root.className = 'forward-page';
    this.root.hidden = true;
    this.root.innerHTML = forwardPageTemplate();
    applyLanguageAttributes();
    document.getElementById('language-toggle')?.addEventListener('click', () => {
      queueMicrotask(() => { applyLanguageAttributes(); if (!this.root.hidden) this.render(); });
    });
    this.select = this.get('[name="host"]');
    this.port = this.get('[name="port"]');
    this.trust = this.get('[name="trusted"]');
    this.ruleDialog = this.get('.forward-rule-dialog');
    this.ruleForm = this.ruleDialog.querySelector('form')!;
    this.rulesController = new ForwardRuleController({
      root: this.root,
      select: this.select,
      port: this.port,
      trust: this.trust,
      dialog: this.ruleDialog,
      form: this.ruleForm,
      hosts: () => this.hosts,
      activeMode: () => this.activeMode,
      activeTunnel: () => this.activeTunnel(),
      selfCheck: (rule) => void this.selfCheck(rule),
      isLocked: () => this.busy || this.ready,
      hasSession: () => Boolean(this.sessionId),
      message: (text) => this.message(text),
      render: () => this.render(),
      revealConnection: () => this.get('[data-connection]').scrollIntoView({ behavior: 'smooth', block: 'nearest' }),
    });
    this.startButton = this.get('[type="submit"]');
    this.stopButton = this.get('[data-stop]');
    this.openButton = this.get('[data-open]');
    this.keyDialog = this.get('[aria-labelledby="forward-key-heading"]');
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => button.addEventListener('click', () => {
      if (this.busy || this.ready) return;
      this.activeMode = button.dataset.mode as 'trusted' | 'isolated';
      this.rulesController.clearSelection(); this.trust.checked = false; this.render();
    }));
    this.rulesController.bind();
    this.trust.addEventListener('change', () => this.render());
    this.get('[data-key-accept]').addEventListener('click', () => {
      const pending = this.pendingKey;
      if (pending?.socket.readyState === WebSocket.OPEN) {
        pending.socket.send(JSON.stringify({ type: 'host_key_decision', fingerprint: pending.fingerprint, accept: true }));
      }
      this.pendingKey = undefined; this.keyDialog.close();
    });
    this.get('[data-key-reject]').addEventListener('click', () => this.stop(bilingual('已取消：未信任主机指纹。', "Cancelled: host fingerprint was not trusted.")));
    this.keyDialog.addEventListener('cancel', (event) => { event.preventDefault(); this.stop(bilingual('已取消：未信任主机指纹。', "Cancelled: host fingerprint was not trusted.")); });
    this.get('form').addEventListener('submit', (event) => { event.preventDefault(); void this.start(); });
    this.stopButton.addEventListener('click', () => this.stop());
    this.openButton.addEventListener('click', () => {
      this.reservePopup();
      void this.launch(this.generation);
    });
    window.addEventListener('pagehide', () => this.suspend());
    window.addEventListener('auth-required', () => {
      this.rulesController.reset(); this.stop();
    });
  }

  private get<T extends HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private message(text: string, retained = false): void {
    const status = this.get('[data-status]');
    status.textContent = text;
    status.classList.toggle('is-retained', retained);
  }

  setHosts(hosts: CloudHost[]): void {
    this.hosts = hosts;
    const selected = this.select.value;
    this.select.replaceChildren(new Option(hosts.length
      ? bilingual('请选择主机', "Select a host")
      : bilingual('暂无主机，请先在总览添加', "No hosts yet. Add one from the overview first"), ''));
    for (const host of hosts) {
      const hops = jumpHopCount(host.jump);
      this.select.add(new Option(hops
        ? bilingual(`${host.name}（经 ${hops} 跳） · ${host.username}@${host.host}`, `${host.name} (via ${hops} hop${hops === 1 ? '' : 's'}) · ${host.username}@${host.host}`)
        : `${host.name} · ${host.username}@${host.host}`, host.id));
    }
    this.select.value = hosts.some((host) => host.id === selected) ? selected : '';
    this.render();
  }

  /** 当前活跃转发隧道（若有），用于规则卡片徽标与列表状态行。 */
  private activeTunnel(): { port: number; mode: 'trusted' | 'isolated'; expiresAt?: number } | undefined {
    if (!this.ready || !this.sessionId || !this.port.value) return undefined;
    const port = Number(this.port.value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { port, mode: this.activeMode, ...(this.retentionDeadline ? { expiresAt: this.retentionDeadline } : {}) };
  }

  /**
   * 端口可达性自检：复用既有 forward 模式 SSH 会话边界，只探测所选主机回环上的
   * 127.0.0.1:端口（与真实预览走同一条 direct-tcpip 通道），不做任何内网扫描。
   */
  private async selfCheck(rule: ForwardRule): Promise<void> {
    if (this.busy || this.ready) return;
    const host = this.hosts.find((item) => item.id === rule.hostId);
    if (!host) { this.rulesController.finishCheck(rule.id, false, bilingual('主机已删除，无法自检。', "The host was deleted, so self-check is unavailable.")); return; }
    if (!host.fingerprint) {
      this.rulesController.finishCheck(rule.id, false, bilingual('首次连接需核对主机指纹，请先连接一次后再自检。', "Verify the host fingerprint on first connection; connect once before running a self-check."));
      return;
    }
    this.rulesController.beginCheck(rule.id);
    let socket: WebSocket | undefined;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean, message: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'forward_close', id: 1 })); } catch { /* already closed */ }
      socket?.close();
      this.rulesController.finishCheck(rule.id, ok, message);
    };
    try {
      const [credentials, jump] = await Promise.all([
        hostCredentials(host.id),
        host.jump ? resolveJumpHostInput(host.id, host.jump) : Promise.resolve(undefined),
      ]);
      if (done) return;
      const ticket = await api<{ ticket: string; sessionId: string }>('/api/session', 'POST', {});
      if (done) return;
      socket = new WebSocket(forwardSocketUrl(ticket));
      timer = setTimeout(() => finish(false, bilingual('自检超时，请检查主机与端口后重试。', "Self-check timed out. Check the host and port and try again.")), 30_000);
      socket.addEventListener('open', () => {
        if (done || socket?.readyState !== WebSocket.OPEN) return;
        sendForwardConnect(socket, { host, credentials, jump });
      });
      socket.addEventListener('message', (event) => {
        const active = socket;
        if (done || !active) return;
        const frame = readServerFrame(event.data);
        if (!frame) return;
        // 分支只看归一化后的固定种类，不直接判定报文里的用户可控 type。
        switch (forwardFrameKind(frame)) {
          case 'auth_prompt':
            respondToAuthPrompt(frame, {
              host, jump, socket: active,
              isActive: () => !done,
              onInvalid: () => finish(false, bilingual('收到无效的 SSH 验证请求，请重新自检。', "Received an invalid SSH verification request. Run the self-check again.")),
              onCancelled: () => finish(false, bilingual('已取消 SSH 交互验证。', "SSH interactive verification was cancelled.")),
              onFailed: () => finish(false, bilingual('SSH 交互验证失败，请重新自检。', "SSH interactive verification failed. Run the self-check again.")),
            });
            return;
          case 'host_key':
            if (frame.trusted !== true) finish(false, bilingual('主机指纹未受信任，请先连接一次核对指纹后再自检。', "The host fingerprint is not trusted. Connect once to verify it before running a self-check."));
            return;
          case 'ready':
            if (active.readyState !== WebSocket.OPEN) { finish(false, bilingual('SSH 连接已断开。', "The SSH connection was closed.")); return; }
            active.send(JSON.stringify({ type: 'forward_open', id: 1, host: '127.0.0.1', port: rule.port }));
            return;
          case 'forward_open_ok':
            finish(true, bilingual('端口可达', "Port reachable"));
            return;
          case 'forward_open_error':
          case 'forward_error':
            finish(false, typeof frame.message === 'string' && frame.message ? frame.message : bilingual('端口不可达', "Port unreachable"));
            return;
          case 'error':
            finish(false, typeof frame.message === 'string' && frame.message ? frame.message : bilingual('SSH 连接失败', "SSH connection failed"));
            return;
          default:
            return;
        }
      });
      socket.addEventListener('close', () => { if (!done) finish(false, bilingual('SSH 连接已断开，自检未完成。', "The SSH connection closed before the self-check finished.")); });
      socket.addEventListener('error', () => { if (!done) finish(false, bilingual('SSH 连接失败，请重新自检。', "SSH connection failed. Run the self-check again.")); });
    } catch (error) {
      finish(false, error instanceof Error ? error.message : bilingual('自检失败，请重试。', "Self-check failed. Please try again."));
    }
  }

  show(): void {
    this.root.hidden = false; applyLanguageAttributes(); this.get('h1').focus();
    void this.rulesController.load();
    void api<{ previewAvailable: boolean }>('/api/forwarding').then((config) => {
      this.previewAvailable = config.previewAvailable === true; this.render();
    }).catch(() => { this.previewAvailable = false; this.render(); });
    void this.restore(++this.restoreGeneration);
  }
  hide(): void {
    if (this.root.hidden) return;
    this.restoreGeneration++;
    this.suspend();
    this.root.hidden = true;
  }

  private render(): void {
    const isolated = this.activeMode === 'isolated';
    const selected = this.rulesController.selectedRule();
    const host = this.hosts.find((item) => item.id === selected?.hostId);
    const connection = this.get('[data-connection]');
    connection.hidden = !selected && !this.ready && !this.busy;
    this.get('[data-selected-name]').textContent = selected?.name ?? bilingual('当前转发', "Current forward");
    const selectedHops = jumpHopCount(host?.jump);
    this.get('[data-selected-target]').textContent = selected
      ? (selectedHops
        ? bilingual(`${host?.name ?? '主机已删除'}（经 ${selectedHops} 跳） · ${host?.host ?? '无法连接'} → 127.0.0.1:${selected.port}`, `${host?.name ?? 'Host deleted'} (via ${selectedHops} hop${selectedHops === 1 ? '' : 's'}) · ${host?.host ?? 'Unable to connect'} → 127.0.0.1:${selected.port}`)
        : `${host?.name ?? bilingual('主机已删除', "Host deleted")} · ${host?.host ?? bilingual('无法连接', "Unable to connect")} → 127.0.0.1:${selected.port}`)
      : `127.0.0.1:${this.port.value}`;
    this.get('[data-new-rule]').toggleAttribute('disabled', this.busy || this.ready || this.rulesController.loading);
    const switcher = this.get<HTMLElement>('.forward-switch');
    switcher.dataset.activeMode = this.activeMode;
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.mode === this.activeMode));
      button.disabled = this.busy || this.ready;
    });
    this.trust.disabled = this.busy || this.ready || isolated;
    this.trust.required = !isolated;
    this.get('.forward-trust').hidden = isolated;
    this.get('[data-trust-warning]').hidden = isolated;
    this.get('[data-preview-setup]').hidden = !isolated || this.previewAvailable;
    this.get('[data-mode-badge]').textContent = isolated ? bilingual('跨站隔离预览', "Cross-origin isolated preview") : bilingual('标准路径转发', "Standard path forwarding");
    this.get('#forward-mode-help').textContent = isolated
      ? (this.previewAvailable
        ? bilingual('独立 Worker 已启用，网站在另一个站点打开，支持 HTTP 与 WebSocket。', 'Isolated Worker enabled; the site opens on another origin with HTTP and WebSocket support.')
        : bilingual('需要先部署独立预览 Worker；未启用时无法连接。', 'Deploy the isolated preview Worker first; connections are disabled until it is enabled.'))
      : bilingual('通过当前 Worker 打开可信网站；与 EdgeSSH 主站同源，支持 HTTP 与 WebSocket。', 'Opens a trusted site through this Worker on the EdgeSSH origin, with HTTP and WebSocket support.');
    this.startButton.disabled = this.busy || this.ready || !host || (isolated ? !this.previewAvailable : !this.trust.checked);
    this.startButton.textContent = this.busy ? bilingual('正在连接…', "Connecting…") : bilingual('连接并打开网站 ↗', "Connect & open site ↗");
    this.stopButton.disabled = !this.busy && !this.ready;
    this.openButton.hidden = !this.ready;
    this.openButton.disabled = this.busy;
    this.rulesController.renderList();
  }

  private reservePopup(): void {
    // 同步占用用户手势；一开始就去掉 opener，不让远端页面访问主站窗口。
    this.popup = window.open('about:blank', '_blank');
    if (this.popup) {
      this.popup.opener = null;
      this.popup.document.title = bilingual('EdgeSSH · 正在连接', "EdgeSSH · Connecting");
      this.popup.document.body.textContent = bilingual('正在建立 SSH 转发。请回到 EdgeSSH 核对首次连接的主机指纹。', "Establishing the SSH forward. Return to EdgeSSH to verify the host fingerprint on first connection.");
    }
  }

  private async start(): Promise<void> {
    if (this.busy || this.ready) return;
    if (this.activeMode === 'trusted' ? !this.trust.checked : !this.previewAvailable) return;
    const rule = this.rulesController.selectedRuleForMode(this.activeMode);
    if (!rule) return;
    const host = this.hosts.find((item) => item.id === rule.hostId);
    if (!host) { this.message(bilingual('请先选择一台已保存的主机。', "Select a saved host first.")); return; }
    this.select.value = host.id; this.port.value = String(rule.port);
    const port = rule.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const generation = ++this.generation;
    this.reservePopup();
    this.busy = true; this.render(); this.message(bilingual('正在获取连接授权…', "Requesting connection authorization…"));
    this.deadline = setTimeout(() => this.stop(bilingual('连接超时，请检查主机后重试。', "Connection timed out. Check the host and try again.")), 60_000);
    try {
      const [credentials, jump] = await Promise.all([
        hostCredentials(host.id),
        host.jump ? resolveJumpHostInput(host.id, host.jump) : Promise.resolve(undefined),
      ]);
      if (generation !== this.generation) return;
      const ticket = await api<{ ticket: string; sessionId: string }>('/api/session', 'POST', {});
      if (generation !== this.generation) return;
      this.sessionId = ticket.sessionId;
      const socket = new WebSocket(forwardSocketUrl(ticket));
      this.socket = socket;
      socket.addEventListener('open', () => {
        if (generation !== this.generation) return;
        sendForwardConnect(socket, { host, credentials, jump });
        this.message(bilingual('正在连接 SSH，首次连接请核对主机指纹…', "Connecting via SSH; verify the host fingerprint on first connection…"));
      });
      socket.addEventListener('message', (event) => {
        if (generation !== this.generation) return;
        const frame = readServerFrame(event.data);
        if (!frame) return;
        // 分支只看归一化后的固定种类，不直接判定报文里的用户可控 type。
        switch (forwardFrameKind(frame)) {
          case 'auth_prompt':
            respondToAuthPrompt(frame, {
              host, jump, socket,
              isActive: () => generation === this.generation,
              onInvalid: () => this.stop(bilingual('收到无效的 SSH 验证请求，请重新连接。', "Received an invalid SSH verification request. Reconnect to continue.")),
              onPrompted: () => {
                clearTimeout(this.deadline);
                this.message(bilingual('等待完成 SSH 交互验证…', "Waiting for SSH interactive verification…"));
              },
              onCancelled: (challengeId) => {
                socket.send(JSON.stringify({ type: 'auth_response', id: challengeId, cancelled: true }));
                this.stop(bilingual('已取消 SSH 交互验证。', "SSH interactive verification was cancelled."));
              },
              onSubmitted: () => {
                this.message(bilingual('正在连接 SSH，首次连接请核对主机指纹…', "Connecting via SSH; verify the host fingerprint on first connection…"));
                this.deadline = setTimeout(() => this.stop(bilingual('连接超时，请检查主机后重试。', "Connection timed out. Check the host and try again.")), 60_000);
              },
              onFailed: () => { if (generation === this.generation) this.stop(bilingual('SSH 交互验证失败，请重新连接。', "SSH interactive verification failed. Reconnect to continue.")); },
            });
            return;
          case 'host_key': {
            const key = frame as {
              trusted?: boolean; fingerprint?: string; expectedFingerprint?: string;
              hop?: 'jump' | 'target'; hopIndex?: number;
            };
            if (!key.trusted) {
              if (!key.fingerprint || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(key.fingerprint)) {
                this.stop(bilingual('收到无效的主机指纹，请重新连接。', "Received an invalid host fingerprint. Reconnect to continue.")); return;
              }
              const isJump = key.hop === 'jump';
              const hopIndex = key.hopIndex ?? 1;
              const jumpHop = isJump ? jumpAtHop(jump, hopIndex) : undefined;
              // 新窗口可能已取得焦点，原生 confirm 会被浏览器抑制；站内对话框不会默默拒绝首次连接。
              this.pendingKey = { socket, fingerprint: key.fingerprint };
              this.get('[data-key-warning]').textContent = !isJump && key.expectedFingerprint
                ? bilingual(`警告：主机指纹已变化！原指纹：${key.expectedFingerprint}`, `Warning: the host key changed! Previous fingerprint: ${key.expectedFingerprint}`)
                : bilingual('首次连接，请通过可信渠道核对主机指纹。', "First connection; verify the host key fingerprint through a trusted channel.");
              this.get('[data-key-target]').textContent = isJump
                ? bilingual(`${jumpHop?.host ?? '跳板机'}:${jumpHop?.port ?? 22}（跳板机${hopIndex > 1 ? ` #${hopIndex}` : ''}）`, `${jumpHop?.host ?? 'jump host'}:${jumpHop?.port ?? 22} (jump host${hopIndex > 1 ? ` #${hopIndex}` : ''})`)
                : `${host.name} (${host.host})`;
              this.get('[data-key-fingerprint]').textContent = key.fingerprint;
              this.keyDialog.showModal();
            }
            return;
          }
          case 'ready':
            clearTimeout(this.deadline);
            void this.launch(generation);
            return;
          case 'error':
            this.stop(bilingual('SSH 连接失败，请检查凭据、指纹和服务器状态。', "SSH connection failed. Check the credentials, fingerprint and server status."));
            return;
          default:
            return;
        }
      });
      socket.addEventListener('close', () => { if (generation === this.generation) this.stop(bilingual('SSH 已断开，预览授权已失效。', "SSH disconnected; the preview authorization has expired.")); });
      socket.addEventListener('error', () => { if (generation === this.generation) this.stop(bilingual('SSH 连接失败，请重新连接。', "SSH connection failed. Reconnect to continue.")); });
    } catch (error) { if (generation === this.generation) this.stop(error instanceof Error ? error.message : bilingual('连接失败。', "Connection failed.")); }
  }

  private async launch(generation: number): Promise<void> {
    if (!this.sessionId) return;
    this.busy = true; this.render();
    this.get('[data-preview-link]').hidden = true;
    try {
      const { url, expiresAt } = await api<{ url: string; expiresAt: number }>(
        `/api/forwarding?session=${this.sessionId}`, 'POST', {
          port: Number(this.port.value), mode: this.activeMode,
          ...(this.activeMode === 'trusted' ? { trusted: this.trust.checked } : {}),
        });
      if (generation !== this.generation) return;
      this.ready = true;
      this.rememberSession();
      if (!this.socket) this.scheduleRetention(expiresAt);
      const link = this.get<HTMLAnchorElement>('[data-preview-link]');
      link.href = url;
      if (this.popup && !this.popup.closed) this.popup.location.replace(url);
      else link.hidden = false;
      this.popup = null;
      this.message(bilingual(`已转发 127.0.0.1:${this.port.value} · 授权至 ${new Date(expiresAt).toLocaleTimeString()} · 离开页面后保持 8 分钟`, `Forwarding 127.0.0.1:${this.port.value} · authorized until ${new Date(expiresAt).toLocaleTimeString()} · kept for 8 minutes after leaving the page`));
    } catch (error) {
      if (generation === this.generation) this.stop(error instanceof Error ? error.message : bilingual('创建转发失败。', "Failed to create the forward."));
    } finally { if (generation === this.generation) { this.busy = false; this.render(); } }
  }

  stop(message = bilingual('已停止转发，预览授权已失效。', "Forwarding stopped; the preview authorization has expired.")): void {
    const sessionId = this.sessionId;
    this.generation++;
    this.restoreGeneration++;
    clearTimeout(this.deadline);
    clearTimeout(this.retentionTimer);
    this.retentionTimer = undefined; this.retentionDeadline = undefined;
    this.pendingKey = undefined; this.keyDialog.close();
    cancelAuthPrompt();
    this.popup?.close(); this.popup = null;
    this.socket?.close(); this.socket = undefined;
    this.sessionId = undefined; this.busy = false; this.ready = false;
    localStorage.removeItem(FORWARD_SESSION_STORAGE_KEY);
    this.rulesController.forgetPersistedSelection();
    if (sessionId) void api(`/api/forwarding?session=${sessionId}`, 'DELETE').catch(() => undefined);
    this.trust.checked = false;
    this.get('[data-preview-link]').hidden = true;
    this.get<HTMLAnchorElement>('[data-preview-link]').removeAttribute('href');
    this.message(message); this.render();
  }

  private suspend(): void {
    if (!this.ready || !this.sessionId) {
      if (this.busy) this.stop();
      return;
    }
    this.generation++;
    clearTimeout(this.deadline);
    this.pendingKey = undefined; this.keyDialog.close();
    cancelAuthPrompt();
    this.popup?.close(); this.popup = null;
    this.socket?.close(); this.socket = undefined;
    this.busy = false;
    this.rememberSession();
    this.scheduleRetention(Date.now() + FORWARD_RETENTION_MS);
    this.message(bilingual(`后台保持 127.0.0.1:${this.port.value} 至 ${new Date(this.retentionDeadline!).toLocaleTimeString()}，重新进入可继续查看或停止。`, `Retaining 127.0.0.1:${this.port.value} in the background until ${new Date(this.retentionDeadline!).toLocaleTimeString()}; return to view or stop it.`), true);
    this.render();
  }

  private rememberSession(): void {
    // 这里只保存无权访问 SSH 的 DO 标识；账户校验和 8 分钟期限仍由 Worker 决定。
    if (this.sessionId) {
      localStorage.setItem(FORWARD_SESSION_STORAGE_KEY, this.sessionId);
      this.rulesController.rememberSelection();
    }
  }

  private scheduleRetention(expiresAt: number): void {
    clearTimeout(this.retentionTimer);
    this.retentionDeadline = expiresAt;
    this.retentionTimer = setTimeout(() => this.stop(bilingual('后台保持 8 分钟已结束，转发已自动停止。', "The 8-minute background retention ended and the forward stopped automatically.")),
      Math.max(0, expiresAt - Date.now()));
  }

  private async restore(generation: number): Promise<void> {
    const sessionId = this.sessionId ?? localStorage.getItem(FORWARD_SESSION_STORAGE_KEY) ?? undefined;
    if (!sessionId || this.socket) return;
    this.busy = true; this.render();
    try {
      const status = await api<ForwardingStatus>(`/api/forwarding?session=${sessionId}`);
      if (generation !== this.restoreGeneration) return;
      if (!status.active || !status.port || !status.mode || !status.expiresAt) {
        localStorage.removeItem(FORWARD_SESSION_STORAGE_KEY);
        if (this.sessionId === sessionId) this.stop(bilingual('之前保持的转发已结束。', "The previously retained forward has ended."));
        else this.message(bilingual('之前保持的转发已结束。', "The previously retained forward has ended."));
        return;
      }
      this.sessionId = sessionId;
      this.port.value = String(status.port);
      this.activeMode = status.mode;
      this.rulesController.restoreSelection();
      this.trust.checked = status.mode === 'trusted';
      this.ready = true;
      this.scheduleRetention(status.expiresAt);
      this.message(bilingual(`正在保持 127.0.0.1:${status.port} 至 ${new Date(status.expiresAt).toLocaleTimeString()}，可重新打开预览或立即停止。`, `Retaining 127.0.0.1:${status.port} until ${new Date(status.expiresAt).toLocaleTimeString()}; reopen the preview or stop it now.`), true);
    } catch {
      if (generation !== this.restoreGeneration) return;
      localStorage.removeItem(FORWARD_SESSION_STORAGE_KEY);
      this.sessionId = undefined; this.ready = false;
      this.message(bilingual('之前保持的转发已结束。', "The previously retained forward has ended."));
    } finally {
      if (generation === this.restoreGeneration) { this.busy = false; this.render(); }
    }
  }
}
