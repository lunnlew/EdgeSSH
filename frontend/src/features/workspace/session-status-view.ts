import { bilingual, localize, type LocalizedMessage } from '../../shared/i18n';
import { resolveConnectionControl } from './ui-state';
import type { ConnectionState } from './connection-types';
import type { SessionDeps, SessionElements } from './session-types';

export interface SessionStatusHost {
  connectionState(): ConnectionState;
  setConnectionState(state: ConnectionState): void;
  currentTargetKey(): string;
  currentTargetLabel(): string;
  currentSessionId(): string;
}

type SessionStatusDeps = Pick<SessionDeps, 'form' | 'hostStore' | 'filePage' | 'fileManager' | 'terminal'>;

/** SSH 会话状态、连接按钮、子标题与文件页同步的 UI 呈现层。 */
export class SessionStatusView {
  private readonly ui: SessionElements;
  private readonly deps: SessionStatusDeps;
  private readonly host: SessionStatusHost;
  private linkLoading = false;
  private sessionSubtitle: LocalizedMessage = { zh: '选择目标并连接', en: 'Choose a target and connect' };

  constructor(ui: SessionElements, deps: SessionStatusDeps, host: SessionStatusHost) {
    this.ui = ui;
    this.deps = deps;
    this.host = host;
  }

  refreshLanguage(): void {
    this.ui.sessionSubtitle.textContent = localize(this.sessionSubtitle);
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
    if (this.host.connectionState() === 'idle' && !this.host.currentTargetLabel()) {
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
    const state = this.host.connectionState();
    if (state !== 'connecting' && state !== 'connected' && state !== 'disconnecting') return false;
    return this.host.currentTargetKey() !== '' && this.host.currentTargetKey() === this.deps.form.targetKey();
  }

  /** Wait until a requested disconnect has settled back to idle. */
  waitForIdle(timeoutMs = 2_000): Promise<void> {
    return new Promise((resolve) => {
      if (this.host.connectionState() === 'idle' || this.host.connectionState() === 'error') {
        resolve();
        return;
      }
      const startedAt = Date.now();
      const timer = window.setInterval(() => {
        if (this.host.connectionState() === 'idle' || this.host.connectionState() === 'error' || Date.now() - startedAt >= timeoutMs) {
          window.clearInterval(timer);
          resolve();
        }
      }, 40);
    });
  }

  /** Paint the connect button for the host currently held by the form. */
  renderConnectControl(): void {
    const state: ConnectionState = this.sessionOwnsFormTarget() ? this.host.connectionState() : 'idle';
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
    this.ui.connect.title = this.host.currentSessionId() || controlLabel;
  }

  updateConnectionStatus(message: LocalizedMessage): void {
    this.sessionSubtitle = message;
    const text = localize(message);
    this.ui.sessionSubtitle.textContent = text;
    this.deps.filePage()?.setMessage(text);
    if (this.host.connectionState() === 'connecting' && this.sessionOwnsFormTarget()) {
      const btnSpan = this.ui.connect.querySelector<HTMLElement>('span:last-child');
      if (btnSpan) btnSpan.textContent = text;
    }
  }

  setState(state: ConnectionState, label?: string): void {
    this.host.setConnectionState(state);
    this.ui.fullscreenFiles.disabled = state !== 'connected';
    const hostId = this.deps.hostStore.find((profile) => this.deps.form.passwordContext(profile) === this.host.currentTargetKey())?.id ?? null;
    this.deps.filePage()?.setConnection(state, hostId ?? undefined, this.host.currentTargetLabel());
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
    if (this.host.connectionState() === 'idle' && !this.host.currentTargetLabel()) return;
    const hostId = this.deps.hostStore.find((profile) => this.deps.form.passwordContext(profile) === this.host.currentTargetKey())?.id;
    const page = this.deps.filePage();
    page?.setConnection(this.host.connectionState(), hostId, this.host.currentTargetLabel());
    page?.setMessage(localize(this.sessionSubtitle));
  }
}
