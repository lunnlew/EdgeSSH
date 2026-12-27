import type { PendingRequest } from './request-tracker';

/** 文件面板的当前目录、主目录与后退历史状态。 */
export class PathHistory {
  private current = '/';
  private home = '/';
  private entries = ['/'];
  private index = 0;

  get currentPath(): string {
    return this.current;
  }

  get homePath(): string {
    return this.home;
  }

  get canGoBack(): boolean {
    return this.index > 0;
  }

  get canGoUp(): boolean {
    return this.current !== '/';
  }

  get atHome(): boolean {
    return this.current === this.home;
  }

  get previousEntry(): string | undefined {
    return this.entries[this.index - 1];
  }

  get previousIndex(): number {
    return this.index - 1;
  }

  initialize(cwd: string): void {
    this.current = cwd;
    this.home = cwd;
    this.entries = [cwd];
    this.index = 0;
  }

  reset(): void {
    this.current = '/';
    this.home = '/';
    this.entries = ['/'];
    this.index = 0;
  }

  commit(path: string, mode: PendingRequest['historyMode'], historyIndex?: number): void {
    this.current = path;
    if (mode === 'push' && this.entries[this.index] !== path) {
      this.entries = this.entries.slice(0, this.index + 1);
      this.entries.push(path);
      this.index = this.entries.length - 1;
    } else if (mode === 'index' && historyIndex !== undefined) {
      this.index = historyIndex;
    }
  }
}
