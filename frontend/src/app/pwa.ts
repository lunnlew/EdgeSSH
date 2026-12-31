// PWA 安装提示、网络状态横幅与 Service Worker 更新提示。
// Service Worker 只在生产构建注册；安装提示与离线横幅在开发/测试环境也保留同样的 DOM 行为。

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export interface PwaSetupOptions {
  updateButtons: HTMLButtonElement[];
  offlineBanner: HTMLElement | null;
  production: boolean;
  serviceWorker?: ServiceWorkerContainer | null;
  toast: (message: string, kind?: 'info' | 'error') => void;
  translate: (zh: string, en: string) => string;
}

function isStandaloneDisplay(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

export function setupInstallPrompt(
  toast: PwaSetupOptions['toast'],
  translate: PwaSetupOptions['translate'],
  root: Document = document,
): void {
  let deferred: InstallPromptEvent | null = null;
  const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>('[data-pwa-install]'));
  const syncVisible = () => {
    const visible = Boolean(deferred) && !isStandaloneDisplay();
    for (const button of buttons()) button.hidden = !visible;
  };
  const installed = () => toast(translate('EdgeSSH 已安装到桌面。', 'EdgeSSH was installed.'), 'info');

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferred = event as InstallPromptEvent;
    // 已在独立窗口运行（已安装）时不再提示安装。
    syncVisible();
  });
  // 首页按路由懒加载，安装按钮可能在提示事件之后才进入 DOM。
  root.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('[data-pwa-install]');
    if (!button || !root.contains(button)) return;
    const prompt = deferred;
    deferred = null;
    syncVisible();
    if (!prompt) return;
    void prompt.prompt().then(async () => {
      const choice = await prompt.userChoice;
      if (choice?.outcome === 'accepted') installed();
    }).catch(() => { /* 浏览器拒绝安装提示时不影响页面操作。 */ });
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    syncVisible();
    installed();
  });
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(syncVisible).observe(root, { childList: true, subtree: true });
  }
  syncVisible();
}

export function setupNetworkStatus(
  banner: HTMLElement | null,
  toast: PwaSetupOptions['toast'],
  translate: PwaSetupOptions['translate'],
): void {
  if (!banner) return;
  const render = (online: boolean) => { banner.hidden = online; };
  render(navigator.onLine !== false);
  window.addEventListener('offline', () => render(false));
  window.addEventListener('online', () => {
    render(true);
    toast(translate('网络已恢复。', 'Back online.'), 'info');
  });
}

export function setupServiceWorker(
  container: ServiceWorkerContainer | null | undefined,
  updateButtons: HTMLButtonElement[],
  reload: () => void = () => window.location.reload(),
): void {
  if (!container || !updateButtons.length) return;
  let registration: ServiceWorkerRegistration | null = null;
  const setVisible = (visible: boolean) => {
    for (const button of updateButtons) {
      button.hidden = !visible;
      if (!visible) button.disabled = false;
    }
  };
  const revealWaiting = (reg: ServiceWorkerRegistration) => {
    // 只有已受旧 SW 控制的页面才需要提示切换；首次安装由浏览器直接激活，不打断当前页面。
    if (reg.waiting && container.controller) setVisible(true);
  };

  container.register('/sw.js', { scope: '/', type: 'module' })
    .then((reg) => {
      registration = reg;
      revealWaiting(reg);
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed') revealWaiting(reg);
        });
      });
    })
    .catch(() => { /* 浏览器不支持或禁用 Service Worker 时仍按普通网页运行。 */ });

  for (const button of updateButtons) {
    button.addEventListener('click', () => {
      const waiting = registration?.waiting;
      if (!waiting) {
        setVisible(false);
        return;
      }
      for (const candidate of updateButtons) candidate.disabled = true;
      let reloaded = false;
      container.addEventListener('controllerchange', () => {
        if (reloaded) return;
        reloaded = true;
        reload();
      }, { once: true });
      waiting.postMessage({ type: 'SKIP_WAITING' });
    });
  }
}

export function initPwa(options: PwaSetupOptions): void {
  setupInstallPrompt(options.toast, options.translate);
  setupNetworkStatus(options.offlineBanner, options.toast, options.translate);
  if (!options.production) return;
  const container = options.serviceWorker === undefined
    ? ('serviceWorker' in navigator ? navigator.serviceWorker : null)
    : options.serviceWorker;
  setupServiceWorker(container, options.updateButtons);
}

// Web Push（Q6）浏览器辅助已移入按需加载的安全面板模块，入口只保留兼容 re-export。
export type {
  BrowserPushSubscriptionPayload,
} from '../features/security/push-browser.ts';
export {
  bytesToBase64Url, currentPushSubscription, pushEndpointHash, pushSupported,
  subscribePush, unsubscribePush, urlBase64ToUint8Array,
} from '../features/security/push-browser.ts';
