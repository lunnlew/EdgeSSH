import type { SftpClientMessage } from '../../../../src/shared/protocol';
import {
  entryPath, joinPath, parseNewDirectoryPath,
  type LocalizedText, type SFTPEntry, type JsonRecord, type NewDirectoryPath,
} from './model';

const MUTATION_OPERATIONS = ['mkdir', 'mkdirp', 'rename', 'delete', 'rmdir', 'rmtree', 'chmod', 'symlink'];

export interface FileActionDeps {
  localize(copy: LocalizedText): string;
  confirmAction(message: string): boolean | Promise<boolean>;
  promptAction(message: string, defaultValue?: string): string | null | Promise<string | null>;
  isReady(): boolean;
  hasTransfer(): boolean;
  cwd(): string;
  generation(): number;
  selectedEntry(): SFTPEntry | null;
  createRequest(operation: string, path: string): string;
  deletePending(requestId: string): void;
  pendingOperation(requestId: string): { generation: number; operation: string } | undefined;
  send(message: SftpClientMessage): void;
  setStatus(copy: LocalizedText): void;
  showError(message: string): void;
  refresh(): void;
}

/** 文件操作命令：新建目录、重命名、删除与修改权限。 */
export class FileActionController {
  private readonly deps: FileActionDeps;

  constructor(deps: FileActionDeps) {
    this.deps = deps;
  }

  async createDirectory(): Promise<void> {
    if (!this.deps.isReady() || this.deps.hasTransfer()) return;
    const input = await this.deps.promptAction(this.deps.localize({
      zh: '新文件夹路径（单级名称，或 a/b/c 多级路径；以 / 开头为绝对路径）',
      en: 'New folder path (a name, nested a/b/c, or absolute /path)',
    }), '');
    if (input === null) return;
    let target: NewDirectoryPath;
    try {
      target = parseNewDirectoryPath(this.deps.cwd(), input);
    } catch {
      this.deps.showError(this.deps.localize({
        zh: '文件夹路径无效（不能为空、包含 .. 段或控制字符）。',
        en: 'The folder path is invalid (empty, contains a ".." segment, or has control characters).',
      }));
      return;
    }
    const requestId = this.deps.createRequest(target.recursive ? 'mkdirp' : 'mkdir', target.path);
    this.deps.send(target.recursive
      ? { type: 'sftp_mkdirp', requestId, path: target.path }
      : { type: 'sftp_mkdir', requestId, path: target.path });
    this.deps.setStatus({ zh: '正在新建文件夹…', en: 'Creating folder…' });
  }

  async renameSelected(): Promise<void> {
    const entry = this.deps.selectedEntry();
    if (!this.deps.isReady() || !entry || this.deps.hasTransfer()) return;
    const input = await this.deps.promptAction(this.deps.localize({ zh: '输入新名称', en: 'Enter a new name' }), entry.name);
    if (input === null || input === entry.name) return;
    let newPath: string;
    try { newPath = joinPath(this.deps.cwd(), input); } catch {
      this.deps.showError(this.deps.localize({ zh: '文件名无效。', en: 'The file name is invalid.' }));
      return;
    }
    const oldPath = entryPath(this.deps.cwd(), entry);
    const requestId = this.deps.createRequest('rename', oldPath);
    this.deps.send({ type: 'sftp_rename', requestId, oldPath, newPath });
    this.deps.setStatus({ zh: '正在重命名…', en: 'Renaming…' });
  }

  async deleteSelected(): Promise<void> {
    const entry = this.deps.selectedEntry();
    if (!this.deps.isReady() || !entry || this.deps.hasTransfer()) return;
    const directory = entry.type === 'directory';
    const confirmed = await this.deps.confirmAction(directory ? this.deps.localize({
      zh: `确定要删除目录“${entry.name}”及其中的所有内容吗？此操作无法撤销。`,
      en: `Delete the folder “${entry.name}” and everything inside it? This cannot be undone.`,
    }) : this.deps.localize({
      zh: `确定要删除“${entry.name}”吗？此操作无法撤销。`,
      en: `Delete “${entry.name}”? This cannot be undone.`,
    }));
    if (!confirmed) return;
    const path = entryPath(this.deps.cwd(), entry);
    const operation = directory ? 'rmtree' : 'delete';
    const requestId = this.deps.createRequest(operation, path);
    this.deps.send(directory
      ? { type: 'sftp_rmtree', requestId, path }
      : { type: 'sftp_delete', requestId, path });
    this.deps.setStatus({ zh: '正在删除…', en: 'Deleting…' });
  }

  async chmodSelected(): Promise<void> {
    const entry = this.deps.selectedEntry();
    if (!this.deps.isReady() || !entry || this.deps.hasTransfer() || (entry.type !== 'file' && entry.type !== 'directory')) return;
    const raw = typeof entry.permissionsRaw === 'number'
      ? entry.permissionsRaw & 0o7777
      : typeof entry.permissionsRaw === 'string' && /^\d+$/.test(entry.permissionsRaw)
        ? Number(entry.permissionsRaw) & 0o7777
        : 0o644;
    const input = await this.deps.promptAction(this.deps.localize({
      zh: `输入“${entry.name}”的新权限（八进制，例如 644 或 755）`,
      en: `Enter the new permissions for “${entry.name}” (octal, e.g. 644 or 755)`,
    }), raw.toString(8).padStart(3, '0'));
    if (input === null) return;
    const trimmed = input.trim();
    if (!/^[0-7]{3,4}$/.test(trimmed) || Number.parseInt(trimmed, 8) > 0o7777) {
      this.deps.showError(this.deps.localize({ zh: '权限必须是 3 到 4 位八进制数（000–7777）。', en: 'Permissions must be a 3–4 digit octal mode (000–7777).' }));
      return;
    }
    const mode = Number.parseInt(trimmed, 8);
    const path = entryPath(this.deps.cwd(), entry);
    const requestId = this.deps.createRequest('chmod', path);
    this.deps.send({ type: 'sftp_chmod', requestId, path, mode });
    this.deps.setStatus({ zh: '正在修改权限…', en: 'Updating permissions…' });
  }

  async createSymlink(): Promise<void> {
    const ops = await import('./search-controller.ts');
    await ops.createSymlink(this.deps);
  }

  readlinkSelected(): void {
    void import('./search-controller.ts').then((ops) => ops.readlinkSelected(this.deps));
  }

  handleMutationResult(message: JsonRecord): void {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const pending = this.deps.pendingOperation(requestId);
    if (!pending || pending.generation !== this.deps.generation() || !MUTATION_OPERATIONS.includes(pending.operation)) return;
    this.deps.deletePending(requestId);
    this.deps.setStatus({ zh: '操作完成', en: 'Operation completed' });
    this.deps.refresh();
  }
}
