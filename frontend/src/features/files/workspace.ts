import type { FileListView } from './list-view';
import { bilingual } from '../../shared/i18n.ts';
import type { FileManager } from './manager';
import type { FileSortKey } from './sort';
import type { FileTree } from './tree';

export interface FileWorkspaceOptions {
  treeContainer: HTMLElement;
  getLanguage: () => string;
  onError: (message: string) => void;
  onStatus: (message: string) => void;
}

/** 工作台/文件页共享的文件管理接口：控制器与目录树在首次需要 SFTP 通道时装配。 */
export interface FileWorkspace {
  load(): Promise<void>;
  attach(url: string): void;
  reset(): void;
  setTreeReady(ready: boolean): void;
  setHostId(hostId: string | null): void;
  setLanguage(): void;
  prepareDisconnect(): Promise<boolean>;
  hasUnsavedEditorChanges(): boolean;
  setListView(view: FileListView | null): void;
  sortBy(key: FileSortKey): void;
  selectEntry(index: number, modifiers?: { toggle?: boolean; range?: boolean }): void;
  activateIndex(index: number): void;
  destroy(): void;
}

interface FileWorkspaceInstance {
  manager: FileManager;
  tree: FileTree;
}

/** 文件管理器与目录树按需加载；模块尚未就绪时缓存连接与树状态，避免丢失早到事件。 */
export class LazyFileWorkspace implements FileWorkspace {
  private instance: FileWorkspaceInstance | null = null;
  private loading: Promise<FileWorkspaceInstance> | null = null;
  private disposed = false;
  private pendingAttachUrl: string | null = null;
  private treeReady = false;
  private hostId: string | null | undefined;
  private languageDirty = false;

  constructor(private readonly options: FileWorkspaceOptions) {}

  load(): Promise<void> {
    return this.ensureInstance().then(() => undefined);
  }

  attach(url: string): void {
    if (this.instance) {
      this.instance.manager.attach(url);
      return;
    }
    this.pendingAttachUrl = url;
    void this.ensureInstance().catch(() => {});
  }

  reset(): void {
    this.pendingAttachUrl = null;
    this.treeReady = false;
    if (!this.instance) return;
    this.instance.manager.reset();
    this.instance.tree.setReady(false);
  }

  setTreeReady(ready: boolean): void {
    this.treeReady = ready;
    this.instance?.tree.setReady(ready);
  }

  setHostId(hostId: string | null): void {
    this.hostId = hostId;
    this.instance?.manager.setHostId(hostId);
  }

  setLanguage(): void {
    if (!this.instance) {
      this.languageDirty = true;
      return;
    }
    this.instance.manager.setLanguage();
    this.instance.tree.setLanguage();
  }

  prepareDisconnect(): Promise<boolean> {
    return this.instance?.manager.prepareDisconnect() ?? Promise.resolve(true);
  }

  hasUnsavedEditorChanges(): boolean {
    return this.instance?.manager.hasUnsavedEditorChanges() ?? false;
  }

  setListView(view: FileListView | null): void {
    this.instance?.manager.setListView(view);
  }

  sortBy(key: FileSortKey): void {
    this.instance?.manager.sortBy(key);
  }

  selectEntry(index: number, modifiers?: { toggle?: boolean; range?: boolean }): void {
    this.instance?.manager.selectEntry(index, modifiers);
  }

  activateIndex(index: number): void {
    this.instance?.manager.activateIndex(index);
  }

  destroy(): void {
    this.disposed = true;
    this.pendingAttachUrl = null;
    this.treeReady = false;
    const instance = this.instance;
    this.instance = null;
    if (!instance) return;
    instance.manager.reset();
    instance.tree.setReady(false);
    instance.tree.destroy();
  }

  private ensureInstance(): Promise<FileWorkspaceInstance> {
    if (this.instance) return Promise.resolve(this.instance);
    if (this.loading) return this.loading;
    if (this.disposed) return Promise.reject(new Error('File workspace disposed'));
    this.loading = (async () => {
      const [{ FileManager }, { collectFileManagerElements }, { FileTree }] = await Promise.all([
        import('./manager'),
        import('./elements'),
        import('./tree'),
      ]);
      if (this.disposed) throw new Error('File workspace disposed');
      const manager = new FileManager({
        elements: collectFileManagerElements(),
        getLanguage: this.options.getLanguage,
        onError: this.options.onError,
        onStatus: this.options.onStatus,
      });
      const tree = new FileTree({
        container: this.options.treeContainer,
        fetchEntries: (path) => manager.fetchDirectoryEntries(path),
        getLanguage: this.options.getLanguage,
        onNavigate: (path) => manager.navigate(path),
        onError: this.options.onError,
        initialRoot: '/',
      });
      manager.onCwdChange((cwd) => tree.setCwd(cwd));
      if (this.hostId !== undefined) manager.setHostId(this.hostId);
      if (this.languageDirty) {
        manager.setLanguage();
        tree.setLanguage();
        this.languageDirty = false;
      }
      const instance = { manager, tree };
      this.instance = instance;
      if (this.pendingAttachUrl) {
        const url = this.pendingAttachUrl;
        this.pendingAttachUrl = null;
        manager.attach(url);
      }
      if (this.treeReady) tree.setReady(true);
      return instance;
    })().catch((error: unknown) => {
      this.loading = null;
      if (!this.disposed) this.options.onError(bilingual('文件管理组件加载失败，请刷新页面重试。', "Failed to load the file manager. Refresh the page and try again."));
      throw error;
    });
    return this.loading;
  }
}
