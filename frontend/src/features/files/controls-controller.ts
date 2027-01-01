import type { FileManagerElements } from './elements';
import { sizeExceedsLimit, type LocalizedText, type SFTPEntry } from './model';

export interface FileControlsDeps {
  elements: FileManagerElements;
  isReady: () => boolean;
  hasTransfer: () => boolean;
  canStartDownload: () => boolean;
  selectedEntry: () => SFTPEntry | null;
  selectedEntries: () => SFTPEntry[];
  canGoBack: () => boolean;
  canGoUp: () => boolean;
  atHome: () => boolean;
  canEdit: (entry: SFTPEntry) => boolean;
  editHint: (entry: SFTPEntry | null) => string;
  hasEditorSession: () => boolean;
  isUploadConfirmationPending: () => boolean;
  isSearchActive: () => boolean;
  localize: (copy: LocalizedText) => string;
  showError: (message: string) => void;
  navigate: (path: string) => void;
  markPathInput: () => void;
  goBack: () => void;
  goUp: () => void;
  goHome: () => void;
  refresh: () => void;
  upload: (file: File) => void;
  uploadFolder: (files: File[]) => void;
  downloadSelected: () => void;
  exportSelected: () => void;
  canExportSelected: () => boolean;
  editSelected: () => void;
  cancelTransfer: () => void;
  createDirectory: () => void;
  createSymlink: () => void;
  readlinkSelected: () => void;
  search: () => void;
  renameSelected: () => void;
  chmodSelected: () => void;
  chownSelected: () => void;
  extractSelected: () => void;
  deleteSelected: () => void;
  bindBrowser: (signal: AbortSignal) => void;
}

/** 文件管理工具栏的事件绑定与按钮启用状态。 */
export class FileControlsController {
  private readonly deps: FileControlsDeps;
  private readonly elements: FileManagerElements;

  constructor(deps: FileControlsDeps) {
    this.deps = deps;
    this.elements = deps.elements;
  }

  bind(signal: AbortSignal): void {
    const elements = this.elements;
    elements.path.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      this.deps.navigate(elements.path.value);
    }, { signal });
    // 用户开始编辑路径时，迟到的「恢复上次目录」不得覆盖输入。
    elements.path.addEventListener('input', () => {
      this.deps.markPathInput();
    }, { signal });
    elements.back.addEventListener('click', () => this.deps.goBack(), { signal });
    elements.up.addEventListener('click', () => this.deps.goUp(), { signal });
    elements.home.addEventListener('click', () => this.deps.goHome(), { signal });
    elements.refresh.addEventListener('click', () => this.deps.refresh(), { signal });
    elements.upload.addEventListener('click', () => elements.uploadInput.click(), { signal });
    elements.uploadInput.addEventListener('change', () => {
      const file = elements.uploadInput.files?.[0];
      elements.uploadInput.value = '';
      if (file) this.deps.upload(file);
    }, { signal });
    elements.uploadFolder.addEventListener('click', () => elements.uploadFolderInput.click(), { signal });
    elements.uploadFolderInput.addEventListener('change', () => {
      const files = Array.from(elements.uploadFolderInput.files ?? []);
      elements.uploadFolderInput.value = '';
      if (files.length > 0) this.deps.uploadFolder(files);
      else this.deps.showError(this.deps.localize({
        zh: '所选目录中没有可上传的文件（空目录请使用 CLI `put -r`）。',
        en: 'The selected folder has no files to upload (use CLI `put -r` for empty folders).',
      }));
    }, { signal });
    elements.download.addEventListener('click', () => this.deps.downloadSelected(), { signal });
    elements.export.addEventListener('click', () => this.deps.exportSelected(), { signal });
    elements.edit.addEventListener('click', () => this.deps.editSelected(), { signal });
    elements.progressCancel.addEventListener('click', () => this.deps.cancelTransfer(), { signal });
    elements.mkdir.addEventListener('click', () => this.deps.createDirectory(), { signal });
    elements.symlink.addEventListener('click', () => this.deps.createSymlink(), { signal });
    elements.readlink.addEventListener('click', () => this.deps.readlinkSelected(), { signal });
    elements.search.addEventListener('click', () => this.deps.search(), { signal });
    elements.rename.addEventListener('click', () => this.deps.renameSelected(), { signal });
    elements.chmod.addEventListener('click', () => this.deps.chmodSelected(), { signal });
    elements.chown.addEventListener('click', () => this.deps.chownSelected(), { signal });
    elements.extract.addEventListener('click', () => this.deps.extractSelected(), { signal });
    elements.delete.addEventListener('click', () => this.deps.deleteSelected(), { signal });
    this.deps.bindBrowser(signal);
  }

  update(): void {
    const elements = this.elements;
    const ready = this.deps.isReady();
    const selectedEntries = this.deps.selectedEntries();
    const selected = selectedEntries.length === 1 ? selectedEntries[0] : this.deps.selectedEntry();
    const multi = selectedEntries.length > 1;
    const idle = ready && !this.deps.hasTransfer() && !this.deps.isUploadConfirmationPending();
    elements.path.disabled = !ready;
    elements.filter.disabled = !ready;
    elements.tableWrap.querySelectorAll<HTMLButtonElement>('.file-table button[data-sort-key]')
      .forEach((button) => { button.disabled = !ready; });
    elements.back.disabled = !ready || !this.deps.canGoBack();
    elements.up.disabled = !ready || !this.deps.canGoUp();
    // 列目录失败时 cwd 仍是上次成功路径，允许用主目录按钮恢复，而不把错误页锁在原处。
    elements.home.disabled = !ready || (this.deps.atHome() && elements.error.hidden);
    elements.refresh.disabled = !ready;
    elements.search.disabled = !ready || this.deps.isSearchActive() || this.deps.hasTransfer();
    elements.upload.disabled = !idle;
    elements.uploadFolder.disabled = !idle;
    elements.mkdir.disabled = !idle;
    elements.symlink.disabled = !idle;
    elements.readlink.disabled = !idle || multi || selected?.type !== 'symlink';
    elements.chmod.disabled = !idle || multi || !selected || (selected.type !== 'file' && selected.type !== 'directory');
    elements.chown.disabled = !idle || multi || !selected || (selected.type !== 'file' && selected.type !== 'directory');
    elements.extract.disabled = !idle || multi || !selected || selected.type !== 'file' || !/\.zip$/i.test(selected.name);
    const downloadableEntries = selectedEntries.filter((entry) => (
      entry.type === 'directory' || (entry.type === 'file' && !sizeExceedsLimit(entry.size))
    ));
    const downloadAllowed = ready && this.deps.canStartDownload() && !this.deps.isUploadConfirmationPending();
    elements.download.disabled = !downloadAllowed || downloadableEntries.length === 0;
    const downloadHint = multi
      ? this.deps.localize({ zh: `下载所选 ${downloadableEntries.length} 项`, en: `Download ${downloadableEntries.length} selected items` })
      : selected?.type === 'directory'
        ? this.deps.localize({ zh: '下载目录（打包为 ZIP）', en: 'Download folder (as ZIP)' })
        : this.deps.localize({ zh: '下载', en: 'Download' });
    elements.download.title = downloadHint;
    elements.download.setAttribute('aria-label', downloadHint);
    const exportAllowed = ready && this.deps.canExportSelected() && !this.deps.isUploadConfirmationPending();
    elements.export.disabled = !exportAllowed;
    const exportHint = exportAllowed
      ? this.deps.localize({
        zh: '后台打包导出此目录（适合大目录，突破 64 MiB 同步上限）',
        en: 'Export this folder in the background (for large folders beyond the 64 MiB sync limit)',
      })
      : selected?.type === 'directory'
        ? this.deps.localize({
          zh: '后台打包导出需要连接已保存的主机并选择单个目录',
          en: 'Background export requires a saved host and a single selected folder',
        })
        : this.deps.localize({
          zh: '后台打包导出（请选择单个目录）',
          en: 'Background export (select a single folder)',
        });
    elements.export.title = exportHint;
    elements.export.setAttribute('aria-label', exportHint);
    const editable = selected !== null && this.deps.canEdit(selected);
    elements.edit.disabled = !idle || multi || this.deps.hasEditorSession() || !editable;
    const editLabel = editable || !selected
      ? this.deps.localize({ zh: '编辑', en: 'Edit' })
      : this.deps.editHint(selected);
    elements.edit.title = editLabel;
    elements.edit.setAttribute('aria-label', editLabel);
    elements.rename.disabled = !idle || multi || !selected;
    elements.delete.disabled = !idle || multi || !selected;
  }
}
