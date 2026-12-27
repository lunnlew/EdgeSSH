import { createElement, Maximize, Minimize } from 'lucide';
import { Dashboard } from './dashboard';
import { AppNavigator } from './app/navigation';
import { HostStore } from './features/hosts/store';
import { FilePage } from './file-page';
import { Snippets } from './snippets';
import { Keychain, fillKeychainSelect } from './keychain';
import { FileManager, collectFileManagerElements } from './file-manager';
import { FileTree } from './file-tree';
import { ProcessManager, collectProcessManagerElements } from './process-manager';
import { NetworkMetricsController } from './features/workspace/network-metrics';
import { WorkspaceTerminal } from './features/workspace/terminal-ui';
import { WorkspaceChrome } from './features/workspace/chrome';
import { ConnectionForm } from './features/workspace/connection-form';
import { currentColorScheme } from './features/workspace/theme';
import { AuthPromptDialog, initAuthPromptDialog } from './auth-prompt';
import { initPwa } from './pwa';
import './style.css';

import { CompatibilityBridge } from './features/workspace/compatibility';
import { SshSession } from './features/workspace/session';
import {
  bilingual, getLanguage, setLanguage, type Language,
} from './i18n';
const THEME_STORAGE_KEY = 'workers-webssh.theme';

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing UI element #${id}`);
  return node as T;
}

const ui = {
  panel: element<HTMLElement>('connection-panel'),
  panelToggle: element<HTMLButtonElement>('panel-toggle'),
  panelScrim: element<HTMLButtonElement>('panel-scrim'),
  profileList: element<HTMLElement>('profile-list'),
  profileCount: element<HTMLElement>('profile-count'),
  form: element<HTMLFormElement>('connection-form'),
  profileId: element<HTMLInputElement>('profile-id'),
  host: element<HTMLInputElement>('host'),
  port: element<HTMLInputElement>('port'),
  username: element<HTMLInputElement>('username'),
  password: element<HTMLInputElement>('password'),
  passwordField: element<HTMLElement>('password-field'),
  revealPassword: element<HTMLButtonElement>('reveal-password'),
  keyField: element<HTMLElement>('key-field'),
  keychainField: element<HTMLElement>('keychain-field'),
  keychainId: element<HTMLSelectElement>('keychain-id'),
  privateKey: element<HTMLTextAreaElement>('private-key'),
  keyFile: element<HTMLInputElement>('key-file'),
  certificateField: element<HTMLElement>('certificate-field'),
  certificate: element<HTMLTextAreaElement>('certificate'),
  keyPassphraseField: element<HTMLElement>('key-passphrase-field'),
  keyPassphrase: element<HTMLInputElement>('key-passphrase'),
  keyFileName: element<HTMLElement>('key-file-name'),
  initialCommand: element<HTMLInputElement>('initial-command'),
  termType: element<HTMLSelectElement>('term-type'),
  encoding: element<HTMLSelectElement>('encoding'),
  fingerprint: element<HTMLInputElement>('fingerprint'),
  hostCaKey: element<HTMLTextAreaElement>('host-ca-key'),
  formError: element<HTMLElement>('form-error'),
  connect: element<HTMLButtonElement>('connect-button'),
  shareLink: element<HTMLButtonElement>('share-link'),
  languageToggle: element<HTMLButtonElement>('language-toggle'),
  themeToggle: element<HTMLButtonElement>('theme-toggle'),
  sessionTitle: element<HTMLElement>('session-title'),
  sessionSubtitle: element<HTMLElement>('session-subtitle'),
  liveOrb: element<HTMLElement>('live-orb'),
  liveOrbLabel: element<HTMLElement>('live-orb-label'),
  metricUptime: element<HTMLElement>('metric-uptime'),
  metricHostKey: element<HTMLElement>('metric-host-key'),
  resourceNetwork: element<HTMLElement>('resource-network'),
  resourceNetworkIface: element<HTMLElement>('resource-network-iface'),
  resourceNetworkSelect: element<HTMLSelectElement>('resource-network-select'),
  resourceNetworkRateUp: element<HTMLElement>('resource-network-rate-up'),
  resourceNetworkRateDown: element<HTMLElement>('resource-network-rate-down'),
  resourceNetworkSparkline: element<HTMLCanvasElement>('resource-network-sparkline'),
  terminalCard: element<HTMLElement>('terminal-card'),
  terminalStage: element<HTMLElement>('terminal-stage'),
  terminalElement: element<HTMLElement>('terminal'),
  terminalEmpty: element<HTMLElement>('terminal-empty'),
  emptyConnect: element<HTMLButtonElement>('empty-connect'),
  clearTerminal: element<HTMLButtonElement>('clear-terminal'),
  terminalHighlight: element<HTMLButtonElement>('terminal-highlight'),
  terminalSearch: element<HTMLElement>('terminal-search'),
  terminalSearchToggle: element<HTMLButtonElement>('terminal-search-toggle'),
  terminalFontDecrease: element<HTMLButtonElement>('terminal-font-decrease'),
  terminalFontIncrease: element<HTMLButtonElement>('terminal-font-increase'),
  terminalFontReset: element<HTMLButtonElement>('terminal-font-reset'),
  fullscreenTerminal: element<HTMLButtonElement>('fullscreen-terminal'),
  eventMessage: element<HTMLElement>('event-message'),
  fileManagerTab: element<HTMLButtonElement>('file-manager-tab'),
  fileManagerPanel: element<HTMLElement>('file-manager-panel'),
  fullscreenFiles: element<HTMLButtonElement>('fullscreen-files'),
  exitFullscreenFiles: element<HTMLButtonElement>('exit-fullscreen-files'),
  fileTree: element<HTMLElement>('file-tree'),
  processManagerTab: element<HTMLButtonElement>('process-manager-tab'),
  processManagerPanel: element<HTMLElement>('process-manager-panel'),
  eventToggle: element<HTMLButtonElement>('event-toggle'),
  eventLog: element<HTMLElement>('event-log'),
  toastRegion: element<HTMLElement>('toast-region'),
  networkBanner: element<HTMLElement>('network-banner'),
  hostKeyDialog: element<HTMLDialogElement>('host-key-dialog'),
  hostKeyIcon: element<HTMLElement>('host-key-icon'),
  hostKeyEyebrow: element<HTMLElement>('host-key-eyebrow'),
  hostKeyTitle: element<HTMLElement>('host-key-title'),
  hostKeyDescription: element<HTMLElement>('host-key-description'),
  hostKeyTarget: element<HTMLElement>('host-key-target'),
  hostKeyType: element<HTMLElement>('host-key-type'),
  hostKeyExpectedRow: element<HTMLElement>('host-key-expected-row'),
  hostKeyExpectedFingerprint: element<HTMLElement>('host-key-expected-fingerprint'),
  hostKeyFingerprint: element<HTMLElement>('host-key-fingerprint'),
  rememberHostKey: element<HTMLInputElement>('remember-host-key'),
  rememberHostKeyLabel: element<HTMLElement>('remember-host-key-label'),
  rejectHostKey: element<HTMLButtonElement>('reject-host-key'),
  acceptHostKey: element<HTMLButtonElement>('accept-host-key'),
  authPromptDialog: element<HTMLDialogElement>('auth-prompt-dialog'),
  authPromptForm: element<HTMLFormElement>('auth-prompt-form'),
  authPromptTitle: element<HTMLElement>('auth-prompt-title'),
  authPromptTarget: element<HTMLElement>('auth-prompt-target'),
  authPromptDescription: element<HTMLElement>('auth-prompt-description'),
  authPromptFields: element<HTMLElement>('auth-prompt-fields'),
};

const hostStore = new HostStore();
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
  hostStore,
  keychain: () => keychain,
  connectGeneration: () => session.connectGeneration,
  currentTargetKey: () => session.currentTargetKey,
  currentRememberedFingerprint: () => session.currentRememberedFingerprint,
  setActiveJump: (jump) => { session.setActiveJump(jump); },
  refreshState: () => session.setState(session.connectionState),
  setDashboardHosts: (profiles) => dashboard?.setHosts(profiles),
  filePage: () => filePage,
  toast: (message, kind) => workspaceChrome.toast(message, kind),
  handleSubmit: () => {
    if (session.sessionOwnsFormTarget()) {
      void session.disconnect(session.connectionState === 'connecting'
        ? bilingual('连接已取消', 'Connection cancelled')
        : bilingual('已由用户断开连接', 'Disconnected by user'));
    } else if (session.connectionState !== 'disconnecting') {
      void session.connect();
    }
  },
  renderConnectionControl: () => session.renderConnectControl(),
});

initAuthPromptDialog(new AuthPromptDialog(
  ui.authPromptDialog, ui.authPromptForm, ui.authPromptTitle, ui.authPromptTarget, ui.authPromptDescription, ui.authPromptFields,
));

function applyLanguage(language: Language, persist = false): void {
  setLanguage(language, persist);
  document.documentElement.lang = language;
  document.documentElement.dataset.language = language;

  for (const node of document.querySelectorAll<HTMLElement>('[data-i18n-zh][data-i18n-en]')) {
    node.textContent = language === 'zh-CN' ? node.dataset.i18nZh! : node.dataset.i18nEn!;
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-i18n-placeholder-zh][data-i18n-placeholder-en]')) {
    node.setAttribute('placeholder', language === 'zh-CN' ? node.dataset.i18nPlaceholderZh! : node.dataset.i18nPlaceholderEn!);
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-i18n-aria-label-zh][data-i18n-aria-label-en]')) {
    node.setAttribute('aria-label', language === 'zh-CN' ? node.dataset.i18nAriaLabelZh! : node.dataset.i18nAriaLabelEn!);
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-i18n-title-zh][data-i18n-title-en]')) {
    node.setAttribute('title', language === 'zh-CN' ? node.dataset.i18nTitleZh! : node.dataset.i18nTitleEn!);
  }
  for (const node of document.querySelectorAll<HTMLElement>('[data-i18n-content-zh][data-i18n-content-en]')) {
    node.setAttribute('content', language === 'zh-CN' ? node.dataset.i18nContentZh! : node.dataset.i18nContentEn!);
  }

  const toggleLabel = language === 'zh-CN' ? '切换到英文' : 'Switch to Chinese';
  ui.languageToggle.dataset.language = language;
  ui.languageToggle.setAttribute('aria-label', toggleLabel);
  ui.languageToggle.title = toggleLabel;
  connectionForm.updateRevealPasswordButton();
  if (!ui.keyFile.files?.length) ui.keyFileName.textContent = bilingual('未选择文件', 'No file selected');
  session.refreshLanguage();
  workspaceChrome.refreshLanguage();
  if (fileManager) fileManager.setLanguage();
  if (fileTree) fileTree.setLanguage();
  if (processManager) processManager.setLanguage();
  workspaceTerminal.refreshLanguage();

}

let dashboard: Dashboard | undefined;
let navigation: AppNavigator | undefined;
let keychain: Keychain;
let filePage: FilePage | undefined;
const compatibility = new CompatibilityBridge({
  elements: {
    host: ui.host, port: ui.port, username: ui.username, password: ui.password,
    privateKey: ui.privateKey, certificate: ui.certificate, hostCaKey: ui.hostCaKey,
    initialCommand: ui.initialCommand, termType: ui.termType, encoding: ui.encoding,
    fingerprint: ui.fingerprint, keychainId: ui.keychainId,
  },
  isActive: () => session.isActive(),
  clearCredentials: () => connectionForm.clearCredentials(),
  setAuthMethod: (method) => connectionForm.setAuthMethod(method),
  resetHistoryForOptions: () => { connectionForm.historyPasswordLoadGeneration++; connectionForm.historyPasswordLoading = false; },
  markPasswordDirty: () => { connectionForm.passwordDirty = true; },
  applyFormDefaults: () => connectionForm.applyFormDefaults(),
  validateProfileFields: () => connectionForm.validateProfileFields(),
  showFormError: (message) => connectionForm.showFormError(message),
  normalizeHost: (host) => connectionForm.normalizeHost(host),
  toast: (message, kind) => workspaceChrome.toast(message, kind),
  connect: () => session.connect(),
  disconnect: () => session.disconnect(),
  send: (data) => session.sendTerminalData(data),
  fit: () => session.fitTerminal(true),
  setDecoder: (encoding) => session.setEncoding(encoding),
});

let fileManager: FileManager;
let fileTree: FileTree;
let processManager: ProcessManager;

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

fileManager = new FileManager({
  elements: collectFileManagerElements(),
  getLanguage: () => getLanguage(),
  onError: (message) => workspaceChrome.event(message, 'sftp', true),
  onStatus: (message) => workspaceChrome.event(message, 'sftp'),
});
fileTree = new FileTree({
  container: ui.fileTree,
  fetchEntries: (path) => fileManager.fetchDirectoryEntries(path),
  getLanguage: () => getLanguage(),
  onNavigate: (path) => fileManager.navigate(path),
  onError: (message) => workspaceChrome.event(message, 'sftp', true),
  initialRoot: '/',
});
fileManager.onCwdChange((cwd) => fileTree.setCwd(cwd));
processManager = new ProcessManager({
  elements: collectProcessManagerElements(),
  getLanguage: () => getLanguage(),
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
  hostStore,
  networkMetrics,
  terminal: workspaceTerminal,
  chrome: workspaceChrome,
  fileManager,
  fileTree,
  processManager,
  filePage: () => filePage,
  ensureWorkspaceRoute: () => {
    if (document.body.dataset.route !== 'files' && document.body.dataset.route !== 'workspace') {
      void navigation?.navigate('workspace');
    }
  },
});

function applyTerminalTheme(): void {
  workspaceTerminal.applyTheme();
  networkMetrics.redraw();
}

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
ui.languageToggle.addEventListener('click', () => {
  applyLanguage(getLanguage() === 'zh-CN' ? 'en' : 'zh-CN', true);
  connectionForm.renderProfiles();
  session.setState(session.connectionState);
  workspaceChrome.setPanelOpen(workspaceChrome.panelOpen);
  if (session.connectionState === 'idle' && !session.currentTargetLabel) ui.sessionTitle.textContent = bilingual('无活动会话', 'No active session');
});
ui.themeToggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch { /* Theme still applies for this page. */ }
  applyTerminalTheme();
  applyThemeColor();
});
ui.hostKeyDialog.addEventListener('cancel', (cancelEvent) => {
  cancelEvent.preventDefault();
  ui.hostKeyDialog.close('reject');
});
ui.hostKeyDialog.addEventListener('close', () => {
  session.sendHostKeyDecision(ui.hostKeyDialog.returnValue === 'accept');
});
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
  fileTree?.setReady(false);
  fileTree?.destroy();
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

let storedTheme: string | null = null;
try { storedTheme = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* Storage can be disabled. */ }
if (storedTheme === 'light' || storedTheme === 'dark') document.documentElement.dataset.theme = storedTheme;
function applyThemeColor(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = document.documentElement.dataset.theme === 'light' ? '#edf2f3' : '#080b10';
}
applyThemeColor();
applyTerminalTheme();
async function initialize(): Promise<void> {
  applyLanguage(getLanguage());
  connectionForm.renderProfiles();
  workspaceChrome.setPanelOpen(workspaceChrome.panelOpen);
  connectionForm.setAuthMethod('password');
  session.setState('idle');
  workspaceChrome.setWorkspaceTab(null);
  ui.sessionTitle.textContent = bilingual('无活动会话', 'No active session');
  ui.sessionSubtitle.textContent = bilingual('选择目标并连接', 'Choose a target and connect');
  ui.eventMessage.textContent = bilingual('Worker 运行时待命', 'Worker runtime standing by');
  compatibility.installCompatibilityApi();
  compatibility.applyURLParameters();
  // 两个视图共用指纹确认、交互验证与通知，不能随隐藏的终端容器一起消失。
  document.body.append(ui.hostKeyDialog, ui.authPromptDialog, ui.toastRegion);
  const leaveWorkspace = async (force = false): Promise<boolean> => {
    if (!(await session.disconnect(bilingual('已返回主机总览', 'Returned to host dashboard'), force))) return false;
    connectionForm.clearCredentials();
    return true;
  };
  filePage = new FilePage(ui.fileManagerPanel, {
    connect: async (host) => {
      const loading = connectionForm.applyProfile(host);
      const selectionGeneration = connectionForm.historyPasswordLoadGeneration;
      await loading;
      // 返回总览会作废凭据读取；即使用户立刻回到文件页，也不能启动已经取消的连接。
      if (selectionGeneration === connectionForm.historyPasswordLoadGeneration && document.body.dataset.route === 'files') await session.connect();
    },
    disconnect: async () => { await session.disconnect(); },
    openTerminal: () => {
      void navigation?.navigate('workspace');
      if (session.connectionState === 'idle' || session.connectionState === 'error') workspaceChrome.setPanelOpen(true);
    },
  }, fileManager);
  keychain = new Keychain(() => { void navigation?.navigate('workspace'); });
  keychain.addEventListener('change', () => fillKeychainSelect(ui.keychainId, keychain.keys));
  ui.form.querySelector('input[name="authMethod"][value="keychain"]')!.addEventListener('change', () => void keychain.load());
  element('manage-keychain').addEventListener('click', () => { void navigation?.navigate('keychain'); });
  dashboard = new Dashboard({
    keychain,
    files: filePage,
    snippets: new Snippets(ui.terminalCard, (snippet) => {
      // 片段只进入草稿，尤其多行命令不能通过粘贴意外立即执行。
      const input = document.getElementById('command-editor-input') as HTMLTextAreaElement;
      if (input.value.trim() && input.value !== snippet.command
        && !confirm(bilingual('替换命令编辑器中的现有内容？', 'Replace the current command draft?'))) return;
      input.value = snippet.command;
      input.dispatchEvent(new Event('input'));
      if (document.getElementById('command-editor')!.hidden) document.getElementById('command-editor-toggle')!.click();
      input.focus();
      workspaceChrome.toast(bilingual('已填入命令编辑器，确认后再发送。', 'Added to the command editor. Review before sending.'), 'info');
    }, () => { void navigation?.navigate('workspace'); }, () => { void navigation?.navigate('snippets'); }),
    navigate: (name, params) => navigation ? navigation.navigate(name, params) : Promise.resolve(false),
    refresh: async () => {
      const hosts = await hostStore.load();
      connectionForm.renderProfiles();
      return hosts;
    },
    quickConnect: () => {
      connectionForm.clearForm();
      workspaceChrome.setPanelOpen(true);
      requestAnimationFrame(() => { session.fitTerminal(false); ui.host.focus(); });
    },
    leaveWorkspace,
  });
  initPwa({
    installButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pwa-install]')),
    updateButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pwa-update]')),
    offlineBanner: ui.networkBanner,
    production: import.meta.env.PROD,
    toast: (message, kind) => workspaceChrome.toast(message, kind),
    translate: (zh, en) => bilingual(zh, en),
  });
  navigation = new AppNavigator({
    dashboard,
    hostStore,
    connectHost: async (host, isActive) => {
      const loading = connectionForm.applyProfile(host);
      const selectionGeneration = connectionForm.historyPasswordLoadGeneration;
      await loading;
      if (!isActive() || selectionGeneration !== connectionForm.historyPasswordLoadGeneration) return;
      await session.connect();
    },
    beginLinkLoading: () => session.beginLinkLoading(),
    endLinkLoading: () => session.endLinkLoading(),
    confirmLeaveFiles: () => filePage?.confirmLeave() ?? true,
    leaveWorkspace,
  });
  await navigation.boot();
}

void initialize().catch((error) => {
  workspaceChrome.toast(error instanceof Error ? error.message : '初始化失败，请刷新页面重试。', 'error');
});
