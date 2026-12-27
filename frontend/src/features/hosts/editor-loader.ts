import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { HostEditor, HostEditorDependencies } from './editor';

export type HostEditorHandle = Pick<HostEditor, 'open' | 'close' | 'isOpen' | 'isBusy'>;

/** 首页主机编辑对话框按需加载：首次打开时才加载模板与控制器并挂载。 */
export class LazyHostEditor implements HostEditorHandle {
  private instance: HostEditor | null = null;
  private loading: Promise<HostEditor> | null = null;
  private pendingOpen = false;
  private pendingHost?: CloudHost;

  constructor(
    private readonly deps: HostEditorDependencies,
    private readonly onError: (message: string) => void,
  ) {}

  get isOpen(): boolean { return this.instance?.isOpen ?? false; }
  get isBusy(): boolean { return this.instance?.isBusy ?? false; }

  open(host?: CloudHost): void {
    if (this.instance) {
      this.instance.open(host);
      return;
    }
    this.pendingHost = host;
    this.pendingOpen = true;
    if (this.loading) return;
    void this.load().then(
      (editor) => {
        if (!this.pendingOpen) return;
        this.pendingOpen = false;
        editor.open(this.pendingHost);
      },
      () => {
        this.pendingOpen = false;
        this.onError('主机编辑器加载失败，请刷新页面重试。');
      },
    );
  }

  close(): void {
    this.pendingOpen = false;
    this.instance?.close();
  }

  private load(): Promise<HostEditor> {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const [{ HostEditor }, { hostEditorTemplate }] = await Promise.all([
        import('./editor'),
        import('./view'),
      ]);
      if (!this.deps.root.querySelector('#host-editor-dialog')) {
        this.deps.root.insertAdjacentHTML('beforeend', hostEditorTemplate());
      }
      const editor = new HostEditor(this.deps);
      this.instance = editor;
      return editor;
    })().catch((error: unknown) => {
      this.loading = null;
      throw error;
    });
    return this.loading;
  }
}
