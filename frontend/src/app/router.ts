import { matchRoute, routePath, sameRoute, type RouteLocation, type RouteName, type RouteParams } from './routes';

export type NavigationSource = 'start' | 'push' | 'replace' | 'pop';

export interface NavigationContext {
  source: NavigationSource;
}

export interface RouterOptions {
  home: RouteName;
  guard?: (to: RouteLocation, from: RouteLocation | null, context: NavigationContext) => boolean | Promise<boolean>;
  onChange?: (to: RouteLocation, from: RouteLocation | null, context: NavigationContext) => void | Promise<void>;
}

export interface NavigateOptions {
  replace?: boolean;
  force?: boolean;
  notify?: boolean;
}

/** 基于 History API 的轻量路由：负责匹配、守卫、地址栏同步与前进/后退。 */
export class Router {
  private readonly options: RouterOptions;
  private current: RouteLocation | null = null;
  private currentUrl = '';
  private started = false;
  private token = 0;

  constructor(options: RouterOptions) {
    this.options = options;
  }

  get location(): RouteLocation | null {
    return this.current;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    window.addEventListener('popstate', this.onPopState);
    document.addEventListener('click', this.onDocumentClick);
    const matched = matchRoute(location.pathname);
    const to: RouteLocation = matched ?? { name: this.options.home, params: {} };
    if (!matched) history.replaceState(null, '', routePath(to.name, to.params));
    this.current = to;
    this.currentUrl = location.pathname + location.search + location.hash;
    await this.emit(to, null, { source: 'start' });
  }

  async navigate(name: RouteName, params: RouteParams = {}, options: NavigateOptions = {}): Promise<boolean> {
    const to: RouteLocation = { name, params };
    const from = this.current;
    if (from && sameRoute(from, to) && !options.force) return true;
    const path = routePath(to.name, to.params);
    const token = ++this.token;
    const notify = options.notify !== false;
    const source: NavigationSource = options.replace ? 'replace' : 'push';
    if (!options.force && notify) {
      const allowed = await this.runGuard(to, from, { source });
      if (token !== this.token || !allowed) return false;
    }
    if (token !== this.token) return false;
    if (options.replace) history.replaceState(null, '', path);
    else history.pushState(null, '', path);
    this.current = to;
    this.currentUrl = path;
    if (notify) await this.emit(to, from, { source });
    return true;
  }

  private async runGuard(to: RouteLocation, from: RouteLocation | null, context: NavigationContext): Promise<boolean> {
    if (!this.options.guard) return true;
    try {
      return await this.options.guard(to, from, context);
    } catch {
      return false;
    }
  }

  private async emit(to: RouteLocation, from: RouteLocation | null, context: NavigationContext): Promise<void> {
    if (!this.options.onChange) return;
    try {
      await this.options.onChange(to, from, context);
    } catch (error) {
      console.error('Route activation failed', error);
    }
  }

  private readonly onPopState = (): void => {
    void this.handlePopState();
  };

  private async handlePopState(): Promise<void> {
    const matched = matchRoute(location.pathname);
    const from = this.current;
    if (!matched) {
      const to: RouteLocation = { name: this.options.home, params: {} };
      history.replaceState(null, '', routePath(to.name, to.params));
      await this.commitPop(to, from);
      return;
    }
    const token = ++this.token;
    const allowed = await this.runGuard(matched, from, { source: 'pop' });
    if (token !== this.token) return;
    if (!allowed) {
      if (from) history.replaceState(null, '', this.currentUrl || routePath(from.name, from.params));
      return;
    }
    await this.commitPop(matched, from);
  }

  private async commitPop(to: RouteLocation, from: RouteLocation | null): Promise<void> {
    this.current = to;
    this.currentUrl = location.pathname + location.search + location.hash;
    await this.emit(to, from, { source: 'pop' });
  }

  private readonly onDocumentClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0
      || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>('a[href]');
    if (!anchor || anchor.hasAttribute('download')) return;
    const anchorTarget = anchor.getAttribute('target');
    if (anchorTarget && anchorTarget !== '_self') return;
    let url: URL;
    try {
      url = new URL(anchor.href, location.href);
    } catch {
      return;
    }
    if (url.origin !== location.origin) return;
    const matched = matchRoute(url.pathname);
    if (!matched) return;
    event.preventDefault();
    void this.navigate(matched.name, matched.params);
  };
}
