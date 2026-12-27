import type { JumpHostInput } from '../../shared/cloud-api';
import { bilingual, bilingualServerMessage, localize, localized, messageTranslation, type LocalizedMessage } from '../../shared/i18n';
import { WebSocketReconnectManager, type ReconnectLogEntry } from './ws-reconnect';
import { resolveConnectionControl } from './ui-state';
import type { ConnectionState } from './connection-types';
import { buildConnectionConfig, createSshReconnectFactory as createReconnectFactory, createSshSocketUrl } from './session-connection';
import { handleSessionMessage, type SessionMessageHost } from './session-messages';
import { SessionPromptController } from './session-prompts';
import type { ReconnectParams, SessionDeps, SessionElements, SessionMessage } from './session-types';

const PING_INTERVAL_MS = 25_000;
const CLIENT_CLOSE_SESSION_ERROR = 4000;
const SERVER_CLOSE_AUTH_DEFECT = 4001;
const CLIENT_CLOSE_PROTOCOL_ERROR = 4002;

export class SshSession {
  socket: WebSocket | null = null;
  connectionState: ConnectionState = 'idle';
  sessionStartedAt = 0;
  uptimeTimer: number | null = null;
  pingTimer: number | null = null;
  activeJump: JumpHostInput | undefined;
  currentTargetKey = '';
  currentTargetLabel = '';
  currentInitialCommand = '';
  initialCommandSent = false;
  decoder = new TextDecoder('utf-8');
  connectGeneration = 0;
  authorizationAbort: AbortController | null = null;
  currentExpectedFingerprint = '';
  currentRememberedFingerprint = '';
  currentSessionSubtitle: LocalizedMessage = { zh: '选择目标并连接', en: 'Choose a target and connect' };
  currentSessionId = '';
  private sshReconnectManager: WebSocketReconnectManager | null = null;
  private reconnectParams: ReconnectParams | null = null;
  private linkLoading = false;
  private readonly prompts: SessionPromptController;
  private readonly messageHost: SessionMessageHost;

  constructor(private readonly ui: SessionElements, private readonly deps: SessionDeps) {
    this.prompts = new SessionPromptController({
      ui: this.ui,
      form: this.deps.form,
      chrome: this.deps.chrome,
      socket: () => this.socket,
      activeJump: () => this.activeJump,
      generation: () => this.connectGeneration,
      targetKey: () => this.currentTargetKey,
      targetLabel: () => this.currentTargetLabel,
      expectedFingerprint: () => this.currentExpectedFingerprint,
      sessionTitle: () => this.ui.sessionTitle.textContent ?? '',
      updateConnectionStatus: (message) => this.updateConnectionStatus(message),
      closeProtocolError: (reason) => this.socket?.close(CLIENT_CLOSE_PROTOCOL_ERROR, reason),
      rememberHostKey: (fingerprint) => {
        this.currentRememberedFingerprint = fingerprint;
        void this.deps.form.replaceRememberedHostKey(this.currentTargetKey, fingerprint);
        if (this.deps.form.targetKey() === this.currentTargetKey) this.ui.fingerprint.value = fingerprint;
      },
    });
    this.messageHost = {
      prompts: this.prompts,
      form: this.deps.form,
      chrome: this.deps.chrome,
      fileManager: this.deps.fileManager,
      fileTree: this.deps.fileTree,
      processManager: this.deps.processManager,
      socket: () => this.socket,
      targetKey: () => this.currentTargetKey,
      updateConnectionStatus: (message) => this.updateConnectionStatus(message),
      markReady: (message) => this.markReady(message),
      failActiveConnection: (socket, closeReason, displayReason) => this.failActiveConnection(socket, closeReason, displayReason),
      resetReconnect: () => this.resetReconnect(),
    };
  }

  isActive(): boolean {
    return this.connectionState === 'connecting' || this.connectionState === 'connected' || this.connectionState === 'disconnecting';
  }

  isConnected(): boolean {
    return this.connectionState === 'connected';
  }

  setActiveJump(jump: JumpHostInput | undefined): void {
    this.activeJump = jump;
  }

  sendResize(cols: number, rows: number, send: boolean): void {
    if (send && this.connectionState === 'connected' && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'resize', cols, rows }));
    }
  }

  closePage(): void {
    this.socket?.close(1000, 'Page closed');
  }

  refreshLanguage(): void {
    this.ui.sessionSubtitle.textContent = localize(this.currentSessionSubtitle);
  }

  beginLinkLoading(): void {
    this.linkLoading = true;
    this.ui.sessionTitle.textContent = bilingual('正在打开主机链接…', 'Opening host link…');
    this.ui.sessionSubtitle.textContent = bilingual('正在读取主机配置…', 'Loading host configuration…');
    this.ui.liveOrb.className = 'live-orb connecting';
    this.ui.liveOrbLabel.textContent = bilingual('连接中', 'Connecting');
    this.ui.liveOrb.title = bilingual('连接中', 'Connecting');
    this.ui.terminalEmpty.hidden = true;
    this.ui.formError.hidden = true;
  }

  endLinkLoading(): void {
    if (!this.linkLoading) return;
    this.linkLoading = false;
    if (this.connectionState === 'idle' && !this.currentTargetLabel) {
      this.ui.sessionTitle.textContent = bilingual('无活动会话', 'No active session');
      this.ui.sessionSubtitle.textContent = bilingual('选择目标并连接', 'Choose a target and connect');
      this.ui.terminalEmpty.hidden = false;
      this.setState('idle');
    }
  }

  /**
   * Whether the live session belongs to the target currently shown in the form.
   *
   * Selecting another entry from the cloud host list only refills the form — the
   * previous session stays online. Anything keyed off the global link state alone
   * (notably the connect button) would then offer "disconnect" for the *other*
   * host's session, so link state and form target must be checked together.
   */
  sessionOwnsFormTarget(): boolean {
    if (this.connectionState !== 'connecting' && this.connectionState !== 'connected' && this.connectionState !== 'disconnecting') return false;
    return this.currentTargetKey !== '' && this.currentTargetKey === this.deps.form.targetKey();
  }

  /** Wait until a requested disconnect has settled back to idle. */
  waitForIdle(timeoutMs = 2_000): Promise<void> {
    return new Promise((resolve) => {
      if (this.connectionState === 'idle' || this.connectionState === 'error') {
        resolve();
        return;
      }
      const startedAt = Date.now();
      const timer = window.setInterval(() => {
        if (this.connectionState === 'idle' || this.connectionState === 'error' || Date.now() - startedAt >= timeoutMs) {
          window.clearInterval(timer);
          resolve();
        }
      }, 40);
    });
  }

  /** Paint the connect button for the host currently held by the form. */
  renderConnectControl(): void {
    const state: ConnectionState = this.sessionOwnsFormTarget() ? this.connectionState : 'idle';
    const control = resolveConnectionControl(state, this.deps.form.historyPasswordLoading);
    const controlLabel = control.action === 'cancel'
      ? bilingual('取消连接', 'Cancel connection')
      : control.action === 'disconnect'
        ? bilingual('断开', 'Disconnect')
        : control.action === 'disconnecting'
          ? bilingual('断开中...', 'Disconnecting...')
          : bilingual('连接', 'Connect');
    this.ui.connect.disabled = control.disabled;
    this.ui.connect.classList.toggle('is-danger', control.danger);
    this.ui.connect.dataset.action = control.action;
    this.ui.connect.querySelector<HTMLElement>('.button-icon')!.textContent = control.danger ? 'x' : '>_';
    this.ui.connect.querySelector<HTMLElement>('span:last-child')!.textContent = controlLabel;
    this.ui.connect.setAttribute('aria-label', controlLabel);
    this.ui.connect.title = this.currentSessionId || controlLabel;
  }

  updateConnectionStatus(message: LocalizedMessage): void {
    this.currentSessionSubtitle = message;
    const text = localize(message);
    this.ui.sessionSubtitle.textContent = text;
    this.deps.filePage()?.setMessage(text);
    if (this.connectionState === 'connecting' && this.sessionOwnsFormTarget()) {
      const btnSpan = this.ui.connect.querySelector<HTMLElement>('span:last-child');
      if (btnSpan) btnSpan.textContent = text;
    }
  }

  setState(state: ConnectionState, label?: string): void {
    this.connectionState = state;
    this.ui.fullscreenFiles.disabled = state !== 'connected';
    const hostId = this.deps.hostStore.find((profile) => this.deps.form.passwordContext(profile) === this.currentTargetKey)?.id ?? null;
    this.deps.filePage()?.setConnection(state, hostId ?? undefined, this.currentTargetLabel);
    // 文件管理按主机 id 记住最后访问的目录；临时连接（无 id）不记录。
    this.deps.fileManager.setHostId(hostId);
    const stateLabel = label ?? ({
      idle: bilingual('离线', 'Offline'),
      connecting: bilingual('连接中', 'Connecting'),
      connected: bilingual('在线', 'Online'),
      disconnecting: bilingual('正在断开', 'Disconnecting'),
      error: bilingual('错误', 'Error'),
    } satisfies Record<ConnectionState, string>)[state];
    this.ui.liveOrb.className = `live-orb ${state}`;
    this.ui.liveOrbLabel.textContent = stateLabel;
    this.ui.liveOrb.title = stateLabel;
    this.renderConnectControl();
    this.deps.terminal.setConnected(state === 'connected');
  }

  /** 文件页按需加载后，把当前会话状态与进度补写到迟到创建的文件页。 */
  syncFilePage(): void {
    if (this.connectionState === 'idle' && !this.currentTargetLabel) return;
    const hostId = this.deps.hostStore.find((profile) => this.deps.form.passwordContext(profile) === this.currentTargetKey)?.id;
    const page = this.deps.filePage();
    page?.setConnection(this.connectionState, hostId, this.currentTargetLabel);
    page?.setMessage(localize(this.currentSessionSubtitle));
  }

  fitTerminal(send = true): void {
    this.deps.terminal.fit(send);
  }

  updateUptime(): void {
    if (!this.sessionStartedAt) {
      this.ui.metricUptime.textContent = '00:00';
      return;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - this.sessionStartedAt) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainder = seconds % 60;
    this.ui.metricUptime.textContent = hours > 0
      ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  }

  startTimers(): void {
    this.stopTimers();
    this.sessionStartedAt = Date.now();
    this.updateUptime();
    this.uptimeTimer = window.setInterval(() => this.updateUptime(), 1_000);
    this.pingTimer = window.setInterval(() => {
      if (this.socket?.readyState !== WebSocket.OPEN) return;
      this.socket.send(JSON.stringify({ type: 'ping' }));
    }, PING_INTERVAL_MS);
  }

  stopTimers(): void {
    if (this.uptimeTimer !== null) window.clearInterval(this.uptimeTimer);
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.uptimeTimer = null;
    this.pingTimer = null;
    this.sessionStartedAt = 0;
  }

  markReady(message = bilingual('交互式 Shell 已就绪', 'Interactive shell ready')): void {
    if (this.connectionState === 'connected') return;
    this.deps.form.invalidateHistoryPasswordLoad();
    this.setState('connected');
    this.deps.chrome.setPanelOpen(false);
    this.deps.form.profileSaveTask = this.deps.form.saveConnectedProfile().catch(() => {
      this.deps.chrome.toast(bilingual('连接成功，但无法更新历史记录。', 'Connected, but the history could not be updated.'), 'error');
    });
    this.startTimers();
    this.updateConnectionStatus(messageTranslation(message));
    this.deps.filePage()?.setMessage('');
    this.deps.chrome.event(message, 'ready');
    if (this.currentInitialCommand && !this.initialCommandSent) {
      this.initialCommandSent = true;
      const command = this.currentInitialCommand;
      const activeSocket = this.socket;
      const generation = this.connectGeneration;
      window.setTimeout(() => {
        if (this.socket !== activeSocket || generation !== this.connectGeneration) return;
        this.sendTerminalData(`${command}\r`);
      }, 120);
    }
    if (document.body.dataset.route === 'workspace') this.deps.terminal.focus();
    // 补发真实尺寸：握手期间因为布局变化产生的 resize 都被抑制了，这里对齐一次。
    requestAnimationFrame(() => this.fitTerminal(true));
  }

  sendHostKeyDecision(accept: boolean): void {
    this.prompts.sendHostKeyDecision(accept);
  }

  async handleSocketData(data: string | ArrayBuffer | Blob, activeSocket: WebSocket, generation: number): Promise<void> {
    if (this.socket !== activeSocket || generation !== this.connectGeneration) return;
    if (typeof data === 'string') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        this.deps.chrome.event(bilingual('已忽略无效的控制帧。', 'Ignored an invalid control frame.'), 'protocol', true);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.deps.chrome.event(bilingual('已忽略无效的控制帧。', 'Ignored an invalid control frame.'), 'protocol', true);
        return;
      }
      try {
        handleSessionMessage(parsed as SessionMessage, this.messageHost);
      } catch {
        this.deps.chrome.event(bilingual('处理服务器控制消息时发生错误。', 'Failed to process the server control message.'), 'protocol', true);
        if (activeSocket.readyState < WebSocket.CLOSING) {
          activeSocket.close(CLIENT_CLOSE_PROTOCOL_ERROR, 'Control message handling failed');
        }
      }
      return;
    }
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
    if (this.socket !== activeSocket || generation !== this.connectGeneration) return;
    if (this.decoder.encoding === 'utf-8') this.deps.terminal.term.write(bytes);
    else this.deps.terminal.term.write(this.decoder.decode(bytes, { stream: true }));
  }

  sendTerminalData(data: string): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN || this.connectionState !== 'connected' || !data) return false;
    this.socket.send(JSON.stringify({ type: 'input', data }));
    return true;
  }

  failActiveConnection(activeSocket: WebSocket | null, closeReason: string, displayReason: LocalizedMessage): void {
    if (activeSocket && this.socket === activeSocket) this.socket = null;
    this.connectGeneration++;
    this.currentSessionId = '';
    this.deps.form.pendingHistory = null;
    this.authorizationAbort?.abort();
    this.authorizationAbort = null;
    this.currentExpectedFingerprint = '';
    this.currentRememberedFingerprint = '';
    this.stopTimers();
    this.deps.fileManager.reset();
    this.deps.fileTree.setReady(false);
    this.deps.processManager.reset();
    this.deps.networkMetrics.reset();
    this.prompts.clearHostKeyPrompt();
    this.deps.form.invalidateHistoryPasswordLoad();
    this.updateConnectionStatus(displayReason);
    this.setState('error');
    if (activeSocket && activeSocket.readyState < WebSocket.CLOSING) activeSocket.close(CLIENT_CLOSE_SESSION_ERROR, closeReason);
  }

  async issueTicket(signal: AbortSignal, hostId?: string): Promise<{ ticket: string; sessionId: string }> {
    const response = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(hostId ? { hostId } : {}),
      signal,
    });
    let payload: { ticket?: string; sessionId?: string; error?: string } = {};
    try {
      payload = await response.json() as { ticket?: string; sessionId?: string; error?: string };
    } catch {
      // The HTTP status still gives a useful error message below.
    }
    if (!response.ok || !payload.ticket || !payload.sessionId) {
      throw new Error(payload.error
        ? bilingualServerMessage(payload.error, undefined, undefined, '请求失败')
        : bilingual(`会话授权失败（HTTP ${response.status}）。`, `Session authorization failed (HTTP ${response.status}).`));
    }
    return { ticket: payload.ticket, sessionId: payload.sessionId };
  }

  createSshReconnectFactory(): () => Promise<WebSocket> {
    return createReconnectFactory({
      params: () => this.reconnectParams,
      issueTicket: (signal, hostId) => this.issueTicket(signal, hostId),
      setCurrentSessionId: (sessionId) => { this.currentSessionId = sessionId; },
      nextGeneration: () => ++this.connectGeneration,
      prepareSocket: (ws, params) => {
        this.socket = ws;
        this.currentExpectedFingerprint = params.expectedFingerprint ?? '';
        this.decoder = this.createDecoder(params.encoding);
      },
      onOpen: (ws, params, generation) => {
        if (generation !== this.connectGeneration) {
          ws.close(1000, 'Connection superseded');
          return;
        }
        // Reset terminal for the new session.
        this.deps.terminal.closeSearch();
        this.deps.terminal.resetForConnection();
        this.fitTerminal(true);
        const config = buildConnectionConfig(params, this.deps.terminal.term.cols, this.deps.terminal.term.rows);
        ws.send(JSON.stringify(config));
        this.updateConnectionStatus(localized('正在打开 TCP 连接...', 'Opening TCP connection...'));
        this.deps.chrome.event(bilingual('WebSocket 已建立，正在打开 SSH 传输（自动重连）。', 'WebSocket established; opening SSH transport (auto-reconnect).'), 'transport');
      },
      handleSocketData: (data, ws, generation) => this.handleSocketData(data, ws, generation),
      onSocketError: (ws) => {
        if (this.socket !== ws) return;
        const message = localized('WebSocket 传输错误。', 'WebSocket transport error.');
        this.deps.chrome.event(localize(message), 'transport', true);
      },
    });
  }

  /** Handles reconnect lifecycle events and updates the SSH UI accordingly. */
  handleSshReconnectLog(entry: ReconnectLogEntry): void {
    if (entry.event === 'disconnect' && entry.code === SERVER_CLOSE_AUTH_DEFECT) {
      // 控制帧丢失时以关闭码兜底；统一覆盖首次连接和重连工厂创建的 this.socket。
      this.resetReconnect();
      const reason = bilingual('SSH 认证或主机密钥确认失败，请检查后重试。', 'SSH authentication or host key approval failed; check the settings and try again.');
      this.deps.form.showFormError(reason);
      this.deps.chrome.event(reason, 'disconnect', true);
      this.deps.chrome.toast(reason, 'error');
      this.failActiveConnection(this.socket, 'SSH authentication failed', messageTranslation(reason));
    } else if (entry.event === 'give_up') {
      // Reconnect exhausted — perform full cleanup that was deferred.
      const reason = bilingual('SSH 重连失败，已达最大重试次数。', 'SSH reconnect failed; maximum retries reached.');
      this.deps.chrome.event(reason, 'disconnect', true);
      this.updateConnectionStatus(messageTranslation(reason));
      this.setState('error');
      this.deps.chrome.toast(reason, 'error');
      this.deps.fileManager.reset();
      this.deps.fileTree.setReady(false);
      this.deps.processManager.reset();
    } else if (entry.event === 'reconnect_attempt') {
      this.updateConnectionStatus(localized(
        `正在重连 SSH（${entry.attempt}/${entry.maxAttempts}）…`,
        `Reconnecting SSH (${entry.attempt}/${entry.maxAttempts})…`,
      ));
    } else if (entry.event === 'reconnect_success') {
      this.deps.chrome.event(bilingual('SSH 重连成功。', 'SSH reconnected successfully.'), 'connect');
    }
  }

  async connect(): Promise<void> {
    if (this.deps.form.historyPasswordLoading) return;
    this.deps.form.applyFormDefaults();
    if (this.connectionState === 'connecting' || this.connectionState === 'connected' || this.connectionState === 'disconnecting') {
      // Repeat clicks for the host already online stay a no-op (this also keeps
      // the reconnect manager from dialling twice).
      if (this.deps.form.targetKey() === this.currentTargetKey) return;
      // A different target means "switch session": this page carries one session
      // at a time. Validate before tearing down, so a typo never drops the live
      // session, then retire it instead of silently doing nothing.
      if (this.deps.form.validateConnectForm()) return;
      if (!(await this.disconnect(bilingual('已切换到新的主机目标', 'Switched to a new host target')))) return;
      await this.waitForIdle();
      if (this.connectionState === 'connecting' || this.connectionState === 'connected' || this.connectionState === 'disconnecting') return;
    }
    if (this.socket || this.authorizationAbort) return;
    this.deps.form.historyPasswordLoadGeneration++;
    this.deps.form.historyPasswordLoading = false;
    // Fresh baseline for a new session: the previous run may have left network
    // state (interface list, baselines) if the user navigated away uncleanly.
    this.deps.networkMetrics.reset();
    const validationError = this.deps.form.validateConnectForm();
    if (validationError) {
      this.deps.form.showFormError(validationError);
      return;
    }
    this.deps.ensureWorkspaceRoute();
    if (location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      this.deps.form.showFormError(bilingual('发送 SSH 凭据前必须使用 HTTPS。', 'HTTPS is required before SSH credentials can be sent.'));
      return;
    }

    this.ui.formError.hidden = true;
    this.deps.form.currentFormError = null;
    const generation = ++this.connectGeneration;
    const abortController = new AbortController();
    this.authorizationAbort = abortController;
    this.ui.terminalEmpty.hidden = true;
    this.deps.terminal.closeSearch();
    this.deps.terminal.resetForConnection();
    this.fitTerminal(false);

    const host = this.deps.form.normalizeHost(this.ui.host.value);
    const port = Number(this.ui.port.value);
    const username = this.ui.username.value.trim();
    this.currentTargetKey = this.deps.form.targetKey(host, port, username);
    this.currentTargetLabel = this.deps.form.targetLabel(host, port, username);
    this.setState('connecting');
    const pinnedKey = this.ui.fingerprint.value.trim() || this.deps.hostStore.fingerprintForTarget(this.currentTargetKey) || '';
    this.currentExpectedFingerprint = pinnedKey;
    this.currentRememberedFingerprint = '';
    if (pinnedKey) this.ui.fingerprint.value = pinnedKey;
    // 文件管理不应在隐藏终端里执行用户的初始命令；保存的主机配置仍保持原样。
    this.currentInitialCommand = document.body.dataset.route === 'files' ? '' : this.ui.initialCommand.value;
    this.initialCommandSent = false;
    this.prompts.resetForConnect();
    this.decoder = this.createDecoder(this.ui.encoding.value);
    this.ui.sessionTitle.textContent = this.currentTargetLabel;
    this.updateConnectionStatus(localized('正在授权 Worker 会话...', 'Authorizing Worker session...'));
    this.ui.metricHostKey.textContent = '--';
    this.deps.chrome.event(bilingual(`正在连接 ${this.currentTargetLabel}`, `Starting ${this.currentTargetLabel}`), 'connect');

    try {
      const password = this.ui.password.value;
      const privateKey = this.ui.privateKey.value.trim();
      const keychainId = this.deps.form.usesKeychain() ? this.ui.keychainId.value : undefined;
      const method = this.deps.form.authMethod();
      const keyPassphrase = method === 'password' ? '' : this.ui.keyPassphrase.value;
      const certificate = method === 'password' ? '' : this.ui.certificate.value.trim();
      const hostCaKey = this.ui.hostCaKey.value.trim();
      const term = this.ui.termType.value;
      const historyProfile = this.deps.form.readProfileFromForm(password);
      // Resolve encryption during the SSH handshake so ready can usually save synchronously.
      void historyProfile.catch(() => undefined);
      this.deps.form.pendingHistory = { generation, target: this.currentTargetKey, profile: historyProfile };
      const savedHostId = this.deps.hostStore.find((item) => this.deps.form.targetKey(item.host, item.port, item.username) === this.currentTargetKey)?.id;
      const ticketRequest = this.issueTicket(abortController.signal, savedHostId);
      const { ticket, sessionId } = await ticketRequest;
      this.currentSessionId = sessionId;
      if (this.authorizationAbort === abortController) this.authorizationAbort = null;
      if (generation !== this.connectGeneration) return;

      const activeSocket = new WebSocket(createSshSocketUrl(ticket, sessionId));
      this.socket = activeSocket;
      activeSocket.binaryType = 'arraybuffer';

      // Persist connection parameters so the reconnect factory can reuse them.
      const connectionParams: ReconnectParams = { host, port, username, authMethod: method, term, encoding: this.ui.encoding.value, hostId: savedHostId };
      if (method === 'password') connectionParams.password = password;
      else if (keychainId) connectionParams.keychainId = keychainId;
      else connectionParams.privateKey = privateKey;
      if (method === 'publickey' && certificate) connectionParams.certificate = certificate;
      if (keychainId || privateKey) connectionParams.keyPassphrase = keyPassphrase;
      if (pinnedKey) connectionParams.expectedFingerprint = pinnedKey;
      if (hostCaKey) connectionParams.hostCaKey = hostCaKey;
      if (this.activeJump) connectionParams.jump = this.activeJump;
      this.reconnectParams = connectionParams;

      // Set up (or replace) the SSH reconnect manager.
      this.sshReconnectManager?.reset();
      this.sshReconnectManager = new WebSocketReconnectManager({
        id: 'SSH',
        onConnect: this.createSshReconnectFactory(),
        onLog: (entry) => this.handleSshReconnectLog(entry),
        nonRetryableCloseCodes: [SERVER_CLOSE_AUTH_DEFECT],
      });
      this.sshReconnectManager.attach(activeSocket);

      activeSocket.addEventListener('open', () => {
        if (this.socket !== activeSocket || generation !== this.connectGeneration) {
          activeSocket.close(1000, 'Connection attempt superseded');
          return;
        }
        this.fitTerminal(false);
        const config = buildConnectionConfig(connectionParams, this.deps.terminal.term.cols, this.deps.terminal.term.rows);
        activeSocket.send(JSON.stringify(config));
        this.updateConnectionStatus(localized('正在打开 TCP 连接...', 'Opening TCP connection...'));
        this.deps.chrome.event(bilingual('WebSocket 已建立，正在打开 SSH 传输。', 'WebSocket established; opening SSH transport.'), 'transport');
      }, { once: true });
      activeSocket.addEventListener('message', (socketEvent) => {
        void this.handleSocketData(socketEvent.data as string | ArrayBuffer | Blob, activeSocket, generation);
      });
      activeSocket.addEventListener('error', () => {
        if (this.socket !== activeSocket) return;
        const message = localized('WebSocket 传输错误。', 'WebSocket transport error.');
        this.deps.chrome.event(localize(message), 'transport', true);
        this.deps.form.showFormError(localize(message));
        this.deps.chrome.toast(localize(message), 'error');
        this.failActiveConnection(activeSocket, 'WebSocket transport error', message);
      });
      activeSocket.addEventListener('close', (closeEvent) => {
        if (this.socket !== activeSocket) return;
        this.socket = null;
        this.currentSessionId = '';
        this.deps.form.pendingHistory = null;
        this.currentExpectedFingerprint = '';
        this.currentRememberedFingerprint = '';
        const wasActive = this.connectionState === 'connected';
        const isUnexpected = closeEvent.code !== 1000 && closeEvent.code !== 1005;

        if (isUnexpected && this.sshReconnectManager) {
          // The reconnect manager will attempt reconnection autonomously.
          // Skip tearing down child connections — they each have their own
          // reconnect logic that fires independently.
          this.stopTimers();
          this.deps.networkMetrics.reset();
          this.prompts.clearHostKeyPrompt();
          this.deps.form.invalidateHistoryPasswordLoad();
          const reason = bilingual('SSH 连接断开，正在重连…', 'SSH connection lost; reconnecting…');
          this.deps.chrome.event(reason, 'disconnect', true);
          this.updateConnectionStatus(messageTranslation(reason));
          this.setState('connecting');
          if (wasActive) this.deps.chrome.toast(reason, 'error');
          return;
        }

        // Normal close or reconnect not available — full cleanup.
        this.stopTimers();
        this.deps.fileManager.reset();
        this.deps.fileTree.setReady(false);
        this.deps.processManager.reset();
        this.deps.networkMetrics.reset();
        this.prompts.clearHostKeyPrompt();
        this.deps.form.invalidateHistoryPasswordLoad();
        const reason = closeEvent.reason
          ? bilingualServerMessage(closeEvent.reason)
          : closeEvent.code === 1000
            ? bilingual('会话已关闭。', 'Session closed.')
            : bilingual(`会话已关闭（${closeEvent.code}）。`, `Session closed (${closeEvent.code}).`);
        this.deps.chrome.event(reason, 'disconnect', isUnexpected);
        this.updateConnectionStatus(messageTranslation(reason));
        this.setState(isUnexpected ? 'error' : 'idle');
        if (wasActive) this.deps.chrome.toast(reason, isUnexpected ? 'error' : 'info');
      });
    } catch (error) {
      if (this.authorizationAbort === abortController) this.authorizationAbort = null;
      if (generation !== this.connectGeneration) return;
      this.deps.form.pendingHistory = null;
      this.deps.form.invalidateHistoryPasswordLoad();
      this.prompts.clearHostKeyPrompt();
      const message = error instanceof DOMException && error.name === 'AbortError'
        ? bilingual('连接授权已取消。', 'Connection authorization was cancelled.')
        : error instanceof Error
          ? bilingualServerMessage(error.message, undefined, undefined, '连接失败')
          : bilingualServerMessage(String(error), undefined, undefined, '连接失败');
      this.deps.form.showFormError(message);
      this.deps.chrome.event(message, 'authorization', true);
      this.deps.chrome.toast(message, 'error');
      this.setState('error');
    }
  }

  async disconnect(reason = bilingual('已由用户断开连接', 'Disconnected by user'), force = false): Promise<boolean> {
    if (this.connectionState === 'disconnecting') return false;
    // 编辑器里的未保存改动先自动保存；保存失败则阻止断开，避免静默丢字。
    const requestedGeneration = this.connectGeneration;
    if (!force && !(await this.deps.fileManager.prepareDisconnect())) return false;
    if (requestedGeneration !== this.connectGeneration) return false;
    // prepareDisconnect 期间连接状态可能已经变化，再确认一次。
    if ((this.connectionState as ConnectionState) === 'disconnecting') return false;
    const generation = ++this.connectGeneration;
    this.setState('disconnecting');
    this.deps.terminal.closeSearch();
    this.currentSessionId = '';
    this.deps.form.pendingHistory = null;
    this.authorizationAbort?.abort();
    this.authorizationAbort = null;
    const activeSocket = this.socket;
    this.socket = null;
    this.resetReconnect();
    this.stopTimers();
    this.deps.fileManager.reset();
    this.deps.fileTree.setReady(false);
    this.deps.processManager.reset();
    this.deps.networkMetrics.reset();
    this.prompts.clearHostKeyPrompt();
    this.deps.form.invalidateHistoryPasswordLoad();
    this.currentExpectedFingerprint = '';
    this.currentRememberedFingerprint = '';
    this.updateConnectionStatus(messageTranslation(reason));
    this.deps.chrome.event(reason, 'disconnect');
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (generation === this.connectGeneration && this.connectionState === 'disconnecting') this.setState('idle');
    };
    if (activeSocket && activeSocket.readyState < WebSocket.CLOSED) {
      activeSocket.addEventListener('close', finish, { once: true });
      if (activeSocket.readyState < WebSocket.CLOSING) activeSocket.close(1000, 'Disconnected by user');
      window.setTimeout(finish, 1_000);
    } else {
      window.setTimeout(finish, 180);
    }
    return true;
  }

  createDecoder(encoding: string): TextDecoder {
    try {
      return new TextDecoder(encoding, { fatal: false });
    } catch {
      this.ui.encoding.value = 'utf-8';
      this.deps.chrome.toast(bilingual(`此浏览器不支持 ${encoding} 编码，将使用 UTF-8。`, `Encoding ${encoding} is not supported by this browser; using UTF-8.`), 'error');
      return new TextDecoder('utf-8');
    }
  }

  private resetReconnect(): void {
    this.sshReconnectManager?.reset();
    this.sshReconnectManager = null;
    this.reconnectParams = null;
  }
}
