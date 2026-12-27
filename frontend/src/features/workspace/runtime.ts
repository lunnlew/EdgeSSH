import '../../styles/workspace.css';
import { createElement, Maximize, Minimize } from 'lucide';
import type { KeychainKey } from '../../shared/cloud-api';
import { bilingual, getLanguage } from '../../shared/i18n';
import { fillKeychainSelect } from '../keychain/select';
import { applyLanguageAttributes } from '../../app/language';
import { FileManager } from '../files/manager';
import { collectFileManagerElements } from '../files/elements';
import { confirmFileTransferLeave } from '../files/leave-confirmation';
import { FileTree } from '../files/tree';
import type { FilePage } from '../files/page';
import type { HostStore } from '../hosts/store';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import { ProcessManager, collectProcessManagerElements } from '../processes/manager';
import { NetworkMetricsController } from './network-metrics';
import { WorkspaceTerminal } from './terminal-ui';
import { WorkspaceChrome } from './chrome';
import { ConnectionForm } from './connection-form';
import { currentColorScheme } from './theme';
import { collectWorkspaceElements, element } from './elements';
import { workspaceTemplate } from './view';
import { readConnectionLink } from './connection-link';
import { SshSession } from './session';

export interface WorkspaceRuntimeDeps {
  hostStore: HostStore;
  keychainKeys(): KeychainKey[];
  loadKeychain(): void;
  setHosts(hosts: CloudHost[]): void;
  filePage(): FilePage | undefined;
  ensureWorkspaceRoute(): void;
  navigateToKeychain(): void;
}

/** 工作台核心控制器集合：只在工作台、文件页或代码片段路由需要时动态装配。 */
export interface WorkspaceRuntime {
  readonly ui: ReturnType<typeof collectWorkspaceElements>;
  readonly connectionForm: ConnectionForm;
  readonly session: SshSession;
  readonly fileManager: FileManager;
  readonly fileTree: FileTree;
  readonly processManager: ProcessManager;
  readonly workspaceChrome: WorkspaceChrome;
  readonly workspaceTerminal: WorkspaceTerminal;
  applyLanguage(): void;
  onLanguageChange(): void;
  applyTheme(): void;
  renderProfiles(): void;
  quickConnect(): void;
  confirmLeave(): boolean;
  leaveWorkspace(force?: boolean): Promise<boolean>;
  toast(message: string, kind?: 'info' | 'error'): void;
}

export function createWorkspaceRuntime(deps: WorkspaceRuntimeDeps): WorkspaceRuntime {
  element('app').insertAdjacentHTML('beforeend', workspaceTemplate());
  const ui = collectWorkspaceElements();
  applyLanguageAttributes();

  let session: SshSession;

  const connectionForm = new ConnectionForm({
    form: ui.form,
    profileId: ui.profileId,
    host: ui.host,
    port: ui.port,
    username: ui.username,
    password: ui.password,
    passwordField: ui.passwordField,
    revealPassword: ui.revealPassword,
    keyField: ui.keyField,
    keychainField: ui.keychainField,
    keychainId: ui.keychainId,
    privateKey: ui.privateKey,
    keyFile: ui.keyFile,
    certificateField: ui.certificateField,
    certificate: ui.certificate,
    keyPassphraseField: ui.keyPassphraseField,
    keyPassphrase: ui.keyPassphrase,
    keyFileName: ui.keyFileName,
    initialCommand: ui.initialCommand,
    termType: ui.termType,
    encoding: ui.encoding,
    fingerprint: ui.fingerprint,
    hostCaKey: ui.hostCaKey,
    formError: ui.formError,
    profileList: ui.profileList,
    profileCount: ui.profileCount,
  }, {
    hostStore: deps.hostStore,
    keychainKeys: deps.keychainKeys,
    loadKeychain: deps.loadKeychain,
    connectGeneration: () => session.connectGeneration,
    currentTargetKey: () => session.currentTargetKey,
    currentRememberedFingerprint: () => session.currentRememberedFingerprint,
    setActiveJump: (jump) => { session.setActiveJump(jump); },
    refreshState: () => session.status.setState(session.connectionState),
    setHosts: (profiles) => deps.setHosts(profiles),
    filePage: deps.filePage,
    toast: (message, kind) => workspaceChrome.toast(message, kind),
    handleSubmit: () => {
      if (session.status.sessionOwnsFormTarget()) {
        void session.disconnect(session.connectionState === 'connecting'
          ? bilingual('连接已取消', 'Connection cancelled')
          : bilingual('已由用户断开连接', 'Disconnected by user'));
      } else if (session.connectionState !== 'disconnecting') {
        void session.connect();
      }
    },
    renderConnectionControl: () => session.status.renderConnectControl(),
  });

  fillKeychainSelect(ui.keychainId, deps.keychainKeys());

  const networkMetrics = new NetworkMetricsController({
    root: ui.resourceNetwork,
    iface: ui.resourceNetworkIface,
    select: ui.resourceNetworkSelect,
    rateUp: ui.resourceNetworkRateUp,
    rateDown: ui.resourceNetworkRateDown,
    sparkline: ui.resourceNetworkSparkline,
  }, currentColorScheme);

  const workspaceTerminal = new WorkspaceTerminal({
    elements: {
      terminal: ui.terminalElement,
      highlight: ui.terminalHighlight,
      clear: ui.clearTerminal,
      fontDecrease: ui.terminalFontDecrease,
      fontIncrease: ui.terminalFontIncrease,
      fontReset: ui.terminalFontReset,
      search: ui.terminalSearch,
      searchToggle: ui.terminalSearchToggle,
    },
    localize: bilingual,
    notify: (message, error) => workspaceChrome.toast(message, error ? 'error' : 'info'),
    canPaste: () => session.isConnected() && session.socket?.readyState === WebSocket.OPEN,
    send: (data) => session.sendTerminalData(data),
    onResize: (cols, rows, send) => session.sendResize(cols, rows, send),
  });

  if (document.body.dataset.route === 'workspace') void workspaceTerminal.ensureLoaded();

  const workspaceChrome = new WorkspaceChrome({
    panel: ui.panel,
    panelToggle: ui.panelToggle,
    panelScrim: ui.panelScrim,
    eventMessage: ui.eventMessage,
    eventLog: ui.eventLog,
    toastRegion: ui.toastRegion,
    terminalCard: ui.terminalCard,
    fileManagerPanel: ui.fileManagerPanel,
    fileManagerTab: ui.fileManagerTab,
    processManagerPanel: ui.processManagerPanel,
    processManagerTab: ui.processManagerTab,
    eventToggle: ui.eventToggle,
  }, {
    isSessionActive: () => session.isActive(),
    invalidateHistoryPasswordLoad: () => connectionForm.invalidateHistoryPasswordLoad(),
    fit: (send = true) => session.fitTerminal(send),
  });

  const fileManager = new FileManager({
    elements: collectFileManagerElements(),
    getLanguage,
    onError: (message) => workspaceChrome.event(message, 'sftp', true),
    onStatus: (message) => workspaceChrome.event(message, 'sftp'),
  });
  const fileTree = new FileTree({
    container: ui.fileTree,
    fetchEntries: (path) => fileManager.fetchDirectoryEntries(path),
    getLanguage,
    onNavigate: (path) => fileManager.navigate(path),
    onError: (message) => workspaceChrome.event(message, 'sftp', true),
    initialRoot: '/',
  });
  fileManager.onCwdChange((cwd) => fileTree.setCwd(cwd));
  const processManager = new ProcessManager({
    elements: collectProcessManagerElements(),
    getLanguage,
    onError: (message) => workspaceChrome.event(message, 'process', true),
    onReconnect: (zh, en) => workspaceChrome.event(bilingual(zh, en), 'process'),
    onToast: (zh, en, kind) => workspaceChrome.toast(bilingual(zh, en), kind),
    onNetworkSample: (sample, timestamp) => networkMetrics.update(sample, timestamp),
  });

  session = new SshSession({
    sessionTitle: ui.sessionTitle,
    sessionSubtitle: ui.sessionSubtitle,
    liveOrb: ui.liveOrb,
    liveOrbLabel: ui.liveOrbLabel,
    metricUptime: ui.metricUptime,
    metricHostKey: ui.metricHostKey,
    terminalEmpty: ui.terminalEmpty,
    formError: ui.formError,
    connect: ui.connect,
    fingerprint: ui.fingerprint,
    rememberHostKey: ui.rememberHostKey,
    hostKeyDialog: ui.hostKeyDialog,
    hostKeyIcon: ui.hostKeyIcon,
    hostKeyEyebrow: ui.hostKeyEyebrow,
    hostKeyTitle: ui.hostKeyTitle,
    hostKeyDescription: ui.hostKeyDescription,
    hostKeyTarget: ui.hostKeyTarget,
    hostKeyType: ui.hostKeyType,
    hostKeyExpectedRow: ui.hostKeyExpectedRow,
    hostKeyExpectedFingerprint: ui.hostKeyExpectedFingerprint,
    hostKeyFingerprint: ui.hostKeyFingerprint,
    rememberHostKeyLabel: ui.rememberHostKeyLabel,
    acceptHostKey: ui.acceptHostKey,
    fullscreenFiles: ui.fullscreenFiles,
    host: ui.host,
    port: ui.port,
    username: ui.username,
    password: ui.password,
    privateKey: ui.privateKey,
    certificate: ui.certificate,
    hostCaKey: ui.hostCaKey,
    keychainId: ui.keychainId,
    keyPassphrase: ui.keyPassphrase,
    initialCommand: ui.initialCommand,
    termType: ui.termType,
    encoding: ui.encoding,
  }, {
    form: connectionForm,
    hostStore: deps.hostStore,
    networkMetrics,
    terminal: workspaceTerminal,
    chrome: workspaceChrome,
    fileManager,
    fileTree,
    processManager,
    filePage: deps.filePage,
    ensureWorkspaceRoute: deps.ensureWorkspaceRoute,
  });

  ui.shareLink.addEventListener('click', () => connectionForm.copyConnectionLink());
  ui.panelToggle.addEventListener('click', () => {
    const opening = !workspaceChrome.panelOpen;
    workspaceChrome.setPanelOpen(opening);
    if (opening) requestAnimationFrame(() => {
      if (session.connectionState === 'connecting' || session.connectionState === 'connected' || session.connectionState === 'disconnecting') ui.connect.focus();
      else ui.host.focus();
    });
  });
  ui.panelScrim.addEventListener('click', () => {
    workspaceChrome.setPanelOpen(false);
    ui.panelToggle.focus();
  });
  ui.emptyConnect.addEventListener('click', () => {
    workspaceChrome.setPanelOpen(true);
    requestAnimationFrame(() => ui.host.focus());
  });
  ui.clearTerminal.addEventListener('click', () => workspaceTerminal.clear());
  ui.fullscreenTerminal.addEventListener('click', async () => {
    if (document.fullscreenElement === ui.terminalCard) await document.exitFullscreen();
    else await ui.terminalCard.requestFullscreen();
  });
  document.addEventListener('fullscreenchange', () => session.fitTerminal(true));
  ui.fullscreenFiles.append(createElement(Maximize, { 'aria-hidden': 'true' }));
  ui.exitFullscreenFiles.append(createElement(Minimize, { 'aria-hidden': 'true' }));
  ui.fullscreenFiles.addEventListener('click', () => {
    // 全屏共享面板而非整个页面，保留目录及传输状态，同时移除周围的连接与导航区域。
    void ui.fileManagerPanel.requestFullscreen().catch(() => {
      workspaceChrome.toast(bilingual('无法进入全屏，请检查浏览器的全屏权限。', 'Unable to enter fullscreen. Check your browser fullscreen permissions.'), 'error');
    });
  });
  ui.exitFullscreenFiles.addEventListener('click', () => void document.exitFullscreen());
  let filesFullscreen = false;
  document.addEventListener('fullscreenchange', () => {
    const active = document.fullscreenElement === ui.fileManagerPanel;
    if (active) ui.exitFullscreenFiles.focus();
    else if (filesFullscreen) ui.fullscreenFiles.focus();
    filesFullscreen = active;
  });
  ui.fileManagerTab.addEventListener('click', () => workspaceChrome.toggleWorkspaceTab('files'));
  ui.processManagerTab.addEventListener('click', () => workspaceChrome.toggleWorkspaceTab('processes'));
  ui.eventToggle.addEventListener('click', () => workspaceChrome.toggleWorkspaceTab('log'));
  ui.fileManagerTab.addEventListener('keydown', workspaceChrome.handleWorkspaceTabKey);
  ui.processManagerTab.addEventListener('keydown', workspaceChrome.handleWorkspaceTabKey);
  ui.eventToggle.addEventListener('keydown', workspaceChrome.handleWorkspaceTabKey);
  ui.hostKeyDialog.addEventListener('cancel', (cancelEvent) => {
    cancelEvent.preventDefault();
    ui.hostKeyDialog.close('reject');
  });
  ui.hostKeyDialog.addEventListener('close', () => {
    session.sendHostKeyDecision(ui.hostKeyDialog.returnValue === 'accept');
  });
  ui.form.querySelector('input[name="authMethod"][value="keychain"]')!.addEventListener('change', deps.loadKeychain);
  element('manage-keychain').addEventListener('click', () => deps.navigateToKeychain());
  new ResizeObserver(() => session.fitTerminal(true)).observe(ui.terminalStage);
  window.addEventListener('beforeunload', (event) => {
    // 3 秒防抖窗口里的输入还在编辑器内存中，卸载时同步保存不可行：交给浏览器原生提示。
    if (fileManager.hasUnsavedEditorChanges()) {
      event.preventDefault();
      event.returnValue = '';
      // 用户可能选择留在本页；此时不能 reset，否则编辑器被销毁、改动照样丢。
      return;
    }
    fileManager.reset();
    fileTree.setReady(false);
    fileTree.destroy();
    processManager.reset();
    networkMetrics.reset();
    session.closePage();
  });
  document.addEventListener('keydown', (keyEvent) => {
    if (keyEvent.key === 'Escape' && workspaceChrome.panelOpen && !ui.hostKeyDialog.open) {
      workspaceChrome.setPanelOpen(false);
      ui.panelToggle.focus();
    }
  });

  function applyLanguage(): void {
    connectionForm.updateRevealPasswordButton();
    if (!ui.keyFile.files?.length) ui.keyFileName.textContent = bilingual('未选择文件', 'No file selected');
    session.status.refreshLanguage();
    workspaceChrome.refreshLanguage();
    fileManager.setLanguage();
    fileTree.setLanguage();
    processManager.setLanguage();
    workspaceTerminal.refreshLanguage();
  }

  connectionForm.renderProfiles();
  workspaceChrome.setPanelOpen(workspaceChrome.panelOpen);
  connectionForm.setAuthMethod('password');
  session.status.setState('idle');
  workspaceChrome.setWorkspaceTab(null);
  ui.sessionTitle.textContent = bilingual('无活动会话', 'No active session');
  ui.sessionSubtitle.textContent = bilingual('选择目标并连接', 'Choose a target and connect');
  ui.eventMessage.textContent = bilingual('Worker 运行时待命', 'Worker runtime standing by');
  if (document.body.dataset.route === 'workspace') {
    const linkPrefill = readConnectionLink(location.search);
    if (linkPrefill) connectionForm.applyConnectionLink(linkPrefill);
  }
  applyLanguage();
  workspaceTerminal.applyTheme();
  networkMetrics.redraw();

  return {
    ui,
    connectionForm,
    session,
    fileManager,
    fileTree,
    processManager,
    workspaceChrome,
    workspaceTerminal,
    applyLanguage,
    onLanguageChange(): void {
      applyLanguage();
      connectionForm.renderProfiles();
      session.status.setState(session.connectionState);
      workspaceChrome.setPanelOpen(workspaceChrome.panelOpen);
      if (session.connectionState === 'idle' && !session.currentTargetLabel) ui.sessionTitle.textContent = bilingual('无活动会话', 'No active session');
    },
    applyTheme(): void {
      workspaceTerminal.applyTheme();
      networkMetrics.redraw();
    },
    renderProfiles(): void {
      connectionForm.renderProfiles();
    },
    quickConnect(): void {
      connectionForm.clearForm();
      workspaceChrome.setPanelOpen(true);
      requestAnimationFrame(() => { session.fitTerminal(false); ui.host.focus(); });
    },
    confirmLeave(): boolean {
      return confirmFileTransferLeave(ui.fileManagerPanel);
    },
    async leaveWorkspace(force = false): Promise<boolean> {
      // 断开动画期间再次离页不应被当成失败拦下，避免快速前进/后退时路由回退。
      if (session.connectionState === 'disconnecting') return true;
      if (!(await session.disconnect(bilingual('已返回主机总览', 'Returned to host dashboard'), force))) return false;
      connectionForm.clearCredentials();
      return true;
    },
    toast(message: string, kind: 'info' | 'error' = 'info'): void {
      workspaceChrome.toast(message, kind);
    },
  };
}
