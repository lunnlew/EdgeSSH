import { AppNavigator } from './app/navigation';
import { AppShell } from './app/shell';
import { applyLanguageAttributes } from './app/language';
import { showToast } from './app/toast';
import { AuthPromptDialog, initAuthPromptDialog } from './shared/auth-prompt';
import type { RouteName, RouteParams } from './app/routes';
import type { FilePage } from './features/files/page';
import type { WorkspaceRuntime } from './features/workspace/runtime';
import type { Keychain } from './features/keychain/page';
import { HostStore } from './features/hosts/store';
import { fillKeychainSelect } from './features/keychain/select';
import { initPwa } from './app/pwa';
import './styles/dashboard.css';
import './styles/style.css';
import {
  bilingual, getLanguage, setLanguage, type Language,
} from './shared/i18n.ts';

const THEME_STORAGE_KEY = 'workers-webssh.theme';

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
initAuthPromptDialog(new AuthPromptDialog(
  byId('auth-prompt-dialog'),
  byId('auth-prompt-form'),
  byId('auth-prompt-title'),
  byId('auth-prompt-target'),
  byId('auth-prompt-description'),
  byId('auth-prompt-fields'),
));

const hostStore = new HostStore();
let shell: AppShell | undefined;
let navigation: AppNavigator | undefined;
let runtime: WorkspaceRuntime | undefined;
let runtimeLoading: Promise<WorkspaceRuntime> | undefined;
let keychain: Keychain | undefined;
let keychainLoading: Promise<Keychain> | undefined;
let filePage: FilePage | undefined;

const languageObserver = new MutationObserver((mutations) => {
  const language = getLanguage();
  for (const mutation of mutations) {
    for (const added of mutation.addedNodes) {
      if (added.nodeType !== 1) continue;
      const element = added as Element;
      if (element.matches('[data-i18n-en],[data-i18n-placeholder-en],[data-i18n-aria-label-en],[data-i18n-title-en],[data-i18n-content-en]')
        || element.querySelector('[data-i18n-en],[data-i18n-placeholder-en],[data-i18n-aria-label-en],[data-i18n-title-en],[data-i18n-content-en]')) {
        applyLanguageAttributes(language, element);
      }
    }
  }
});
languageObserver.observe(document.body, { childList: true, subtree: true });

function notify(message: string): void {
  if (runtime) runtime.toast(message, 'error');
  else showToast(message, 'error');
}

function ensureRuntime(): Promise<WorkspaceRuntime> {
  if (runtime) return Promise.resolve(runtime);
  runtimeLoading ??= import('./features/workspace/runtime').then(({ createWorkspaceRuntime }) => {
    runtime = createWorkspaceRuntime({
      hostStore,
      keychainKeys: () => keychain?.keys ?? [],
      loadKeychain,
      setHosts: (profiles) => shell?.setHosts(profiles),
      filePage: () => filePage,
      ensureWorkspaceRoute: () => {
        if (document.body.dataset.route !== 'files' && document.body.dataset.route !== 'workspace') {
          void navigation?.navigate('workspace');
        }
      },
      navigateToKeychain: () => { void navigation?.navigate('keychain'); },
    });
    return runtime;
  }, (error: unknown) => {
    runtimeLoading = undefined;
    throw error;
  });
  return runtimeLoading;
}

function ensureKeychain(): Promise<Keychain> {
  keychainLoading ??= import('./features/keychain/page').then(({ Keychain: KeychainPage }) => {
    const instance = new KeychainPage(() => { void navigation?.navigate('workspace'); });
    instance.addEventListener('change', () => {
      if (runtime) fillKeychainSelect(runtime.ui.keychainId, instance.keys);
    });
    keychain = instance;
    return instance;
  }, (error: unknown) => {
    keychainLoading = undefined;
    throw error;
  });
  return keychainLoading;
}

function loadKeychain(): void {
  void ensureKeychain().then((instance) => instance.load());
}

function applyLanguage(language: Language, persist = false): void {
  setLanguage(language, persist);
  applyLanguageAttributes(language);
  window.dispatchEvent(new Event('edgessh:language-change'));
  runtime?.onLanguageChange();
}

function applyThemeColor(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = document.documentElement.dataset.theme === 'light' ? '#edf2f3' : '#080b10';
}

let storedTheme: string | null = null;
try { storedTheme = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* Storage can be disabled. */ }
if (storedTheme === 'light' || storedTheme === 'dark') document.documentElement.dataset.theme = storedTheme;
applyThemeColor();

document.getElementById('language-toggle')?.addEventListener('click', () => {
  applyLanguage(getLanguage() === 'zh-CN' ? 'en' : 'zh-CN', true);
});
document.getElementById('theme-toggle')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch { /* Theme still applies for this page. */ }
  runtime?.applyTheme();
  applyThemeColor();
});

async function initialize(): Promise<void> {
  applyLanguage(getLanguage());
  const leaveWorkspace = async (force = false): Promise<boolean> =>
    runtime ? runtime.leaveWorkspace(force) : true;
  const loadFiles = async (): Promise<FilePage> => {
    const [workspace, { FilePage }] = await Promise.all([
      ensureRuntime(),
      import('./features/files/page'),
    ]);
    await workspace.files.load();
    const page = new FilePage(workspace.ui.fileManagerPanel, {
      connect: async (host) => {
        const loading = workspace.connectionForm.applyProfile(host);
        const selectionGeneration = workspace.connectionForm.historyPasswordLoadGeneration;
        await loading;
        // 返回总览会作废凭据读取；即使用户立刻回到文件页，也不能启动已经取消的连接。
        if (selectionGeneration === workspace.connectionForm.historyPasswordLoadGeneration && document.body.dataset.route === 'files') await workspace.session.connect();
      },
      disconnect: async () => { await workspace.session.disconnect(); },
      openTerminal: () => {
        void navigation?.navigate('workspace');
        if (workspace.session.connectionState === 'idle' || workspace.session.connectionState === 'error') workspace.workspaceChrome.setPanelOpen(true);
      },
    }, workspace.files);
    filePage = page;
    page.preload();
    workspace.session.status.syncFilePage();
    return page;
  };
  const loadSnippets = async () => {
    const [workspace, { Snippets }] = await Promise.all([
      ensureRuntime(),
      import('./features/snippets/page'),
    ]);
    return new Snippets(workspace.ui.terminalCard, (snippet) => {
      // 片段只进入草稿，尤其多行命令不能通过粘贴意外立即执行。
      const input = document.getElementById('command-editor-input') as HTMLTextAreaElement;
      if (input.value.trim() && input.value !== snippet.command
        && !confirm(bilingual('替换命令编辑器中的现有内容？', 'Replace the current command draft?'))) return;
      input.value = snippet.command;
      input.dispatchEvent(new Event('input'));
      if (document.getElementById('command-editor')!.hidden) document.getElementById('command-editor-toggle')!.click();
      input.focus();
      workspace.toast(bilingual('已填入命令编辑器，确认后再发送。', 'Added to the command editor. Review before sending.'), 'info');
    }, () => { void navigation?.navigate('workspace'); }, () => { void navigation?.navigate('snippets'); });
  };
  const loadForward = async () => {
    const { ForwardPage } = await import('./features/forward/page');
    return new ForwardPage();
  };
  const loadAgentCli = async () => {
    const { AgentCliPage } = await import('./features/agent-cli/page');
    return new AgentCliPage();
  };
  const loadRecordings = async () => {
    const { RecordingsPage } = await import('./features/recordings/page');
    return new RecordingsPage();
  };
  const loadBatch = async () => {
    const { BatchConsolePage } = await import('./features/batch/page');
    return new BatchConsolePage();
  };
  const loadScheduled = async () => {
    const { ScheduledJobsPage } = await import('./features/scheduled/page');
    return new ScheduledJobsPage({ navigate });
  };
  const loadOps = async () => {
    const { OpsStatusPage } = await import('./features/ops/page');
    return new OpsStatusPage();
  };
  const navigate = (name: RouteName, params?: RouteParams): Promise<boolean> =>
    navigation ? navigation.navigate(name, params) : Promise.resolve(false);
  const loadHome = async () => {
    const { HomePage } = await import('./features/home/home-page');
    return new HomePage({
      loadKeychain: ensureKeychain,
      navigate,
      refresh: async () => {
        const hosts = await hostStore.load();
        if (runtime) runtime.renderProfiles();
        else shell?.setHosts(hosts);
        return hosts;
      },
      quickConnect: () => {
        void ensureRuntime().then((workspace) => workspace.quickConnect()).catch((error: unknown) => {
          notify(error instanceof Error ? error.message : bilingual('工作台加载失败，请刷新页面重试。', 'Failed to load the workspace. Refresh the page and try again.'));
        });
      },
      confirmLeaveFiles: () => runtime?.confirmLeave() ?? true,
      leaveWorkspace,
    });
  };
  const appShell = new AppShell({
    home: loadHome,
    files: loadFiles,
    snippets: loadSnippets,
    forwarding: loadForward,
    keychain: ensureKeychain,
    recordings: loadRecordings,
    agentCli: loadAgentCli,
    batch: loadBatch,
    scheduled: loadScheduled,
    ops: loadOps,
  }, {
    navigate,
    leaveWorkspace,
    ensureWorkspace: async () => {
      const workspace = await ensureRuntime();
      if (document.body.dataset.route === 'workspace') void workspace.workspaceTerminal.ensureLoaded();
    },
    notify,
  });
  shell = appShell;
  initPwa({
    updateButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pwa-update]')),
    offlineBanner: document.getElementById('network-banner'),
    production: import.meta.env.PROD,
    toast: (message, kind) => showToast(message, kind),
    translate: (zh, en) => bilingual(zh, en),
  });
  navigation = new AppNavigator({
    shell: appShell,
    hostStore,
    connectHost: async (host, isActive) => {
      const workspace = await ensureRuntime();
      const loading = workspace.connectionForm.applyProfile(host);
      const selectionGeneration = workspace.connectionForm.historyPasswordLoadGeneration;
      await loading;
      if (!isActive() || selectionGeneration !== workspace.connectionForm.historyPasswordLoadGeneration) return;
      await workspace.session.connect();
    },
    beginLinkLoading: () => { runtime?.session.status.beginLinkLoading(); },
    endLinkLoading: () => { runtime?.session.status.endLinkLoading(); },
    confirmLeaveFiles: () => runtime?.confirmLeave() ?? true,
    leaveWorkspace,
  });
  const loginMfa = new URLSearchParams(location.search).get('login') === 'mfa';
  await navigation.boot();
  if (loginMfa) {
    const { showLoginMfa } = await import('./shared/login-mfa');
    await showLoginMfa();
  }
}

void initialize().catch((error) => {
  notify(error instanceof Error ? error.message : bilingual('初始化失败，请刷新页面重试。', 'Initialization failed. Refresh the page and try again.'));
});
