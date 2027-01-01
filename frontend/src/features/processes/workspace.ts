import type { NetworkSample } from '../../../../src/shared/protocol';
import { bilingual } from '../../shared/i18n.ts';
import type { ProcessManager } from './manager';

export interface ProcessWorkspaceOptions {
  getLanguage: () => 'zh-CN' | 'en';
  onError: (message: string) => void;
  onReconnect: (zh: string, en: string) => void;
  onToast: (zh: string, en: string, kind: 'info' | 'error') => void;
  onNetworkSample: (sample: NetworkSample[] | null, timestamp: number) => void;
}

/** 工作台进程监控接口：进程管理器在进程通道附着时才装配。 */
export interface ProcessWorkspace {
  attach(url: string): void;
  reset(): void;
  setLanguage(): void;
}

/** 进程管理器按需加载；模块就绪前缓存早到的附着地址，连接或断开状态都不会丢失。 */
export class LazyProcessManager implements ProcessWorkspace {
  private instance: ProcessManager | null = null;
  private loading: Promise<ProcessManager> | null = null;
  private pendingAttachUrl: string | null = null;
  private languageDirty = false;

  constructor(private readonly options: ProcessWorkspaceOptions) {}

  attach(url: string): void {
    if (this.instance) {
      this.instance.attach(url);
      return;
    }
    this.pendingAttachUrl = url;
    void this.ensureInstance().catch(() => {});
  }

  reset(): void {
    this.pendingAttachUrl = null;
    this.instance?.reset();
  }

  setLanguage(): void {
    if (!this.instance) {
      this.languageDirty = true;
      return;
    }
    this.instance.setLanguage();
  }

  private ensureInstance(): Promise<ProcessManager> {
    if (this.instance) return Promise.resolve(this.instance);
    if (this.loading) return this.loading;
    this.loading = import('./manager').then(({ ProcessManager, collectProcessManagerElements }) => {
      const manager = new ProcessManager({
        elements: collectProcessManagerElements(),
        getLanguage: this.options.getLanguage,
        onError: this.options.onError,
        onReconnect: this.options.onReconnect,
        onToast: this.options.onToast,
        onNetworkSample: this.options.onNetworkSample,
      });
      if (this.languageDirty) {
        manager.setLanguage();
        this.languageDirty = false;
      }
      this.instance = manager;
      if (this.pendingAttachUrl) {
        const url = this.pendingAttachUrl;
        this.pendingAttachUrl = null;
        manager.attach(url);
      }
      return manager;
    }).catch((error: unknown) => {
      this.loading = null;
      this.options.onError(bilingual('进程监控组件加载失败，请刷新页面重试。', "Failed to load the process monitor. Refresh the page and try again."));
      throw error;
    });
    return this.loading;
  }
}
