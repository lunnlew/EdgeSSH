// PWA 安装提示、网络状态横幅与 Service Worker 更新提示。
// Service Worker 只在生产构建注册；安装提示与离线横幅在开发/测试环境也保留同样的 DOM 行为。

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

export interface PwaSetupOptions {
  installButtons: HTMLButtonElement[];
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
  buttons: HTMLButtonElement[],
  toast: PwaSetupOptions['toast'],
  translate: PwaSetupOptions['translate'],
): void {
  if (!buttons.length) return;
  let deferred: InstallPromptEvent | null = null;
  const setVisible = (visible: boolean) => {
    for (const button of buttons) button.hidden = !visible;
  };
  const installed = () => toast(translate('EdgeSSH 已安装到桌面。', 'EdgeSSH was installed.'), 'info');

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferred = event as InstallPromptEvent;
    // 已在独立窗口运行（已安装）时不再提示安装。
    if (!isStandaloneDisplay()) setVisible(true);
  });
  for (const button of buttons) {
    button.addEventListener('click', () => {
      const prompt = deferred;
      deferred = null;
      setVisible(false);
      if (!prompt) return;
      void prompt.prompt().then(async () => {
        const choice = await prompt.userChoice;
        if (choice?.outcome === 'accepted') installed();
      }).catch(() => { /* 浏览器拒绝安装提示时不影响页面操作。 */ });
    });
  }
  window.addEventListener('appinstalled', () => {
    deferred = null;
    setVisible(false);
    installed();
  });
  if (isStandaloneDisplay()) setVisible(false);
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
  setupInstallPrompt(options.installButtons, options.toast, options.translate);
  setupNetworkStatus(options.offlineBanner, options.toast, options.translate);
  if (!options.production) return;
  const container = options.serviceWorker === undefined
    ? ('serviceWorker' in navigator ? navigator.serviceWorker : null)
    : options.serviceWorker;
  setupServiceWorker(container, options.updateButtons);
}
