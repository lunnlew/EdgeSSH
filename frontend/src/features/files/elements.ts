export interface FileManagerElements {
  panel: HTMLElement;
  path: HTMLInputElement;
  filter: HTMLInputElement;
  back: HTMLButtonElement;
  up: HTMLButtonElement;
  home: HTMLButtonElement;
  refresh: HTMLButtonElement;
  upload: HTMLButtonElement;
  uploadFolder: HTMLButtonElement;
  download: HTMLButtonElement;
  export: HTMLButtonElement;
  edit: HTMLButtonElement;
  chmod: HTMLButtonElement;
  chown: HTMLButtonElement;
  extract: HTMLButtonElement;
  mkdir: HTMLButtonElement;
  search: HTMLButtonElement;
  readlink: HTMLButtonElement;
  symlink: HTMLButtonElement;
  rename: HTMLButtonElement;
  delete: HTMLButtonElement;
  uploadInput: HTMLInputElement;
  uploadFolderInput: HTMLInputElement;
  tableWrap: HTMLElement;
  tableBody: HTMLTableSectionElement;
  loading: HTMLElement;
  empty: HTMLElement;
  error: HTMLElement;
  status: HTMLElement;
  progress: HTMLElement;
  progressLabel: HTMLElement;
  progressBar: HTMLProgressElement;
  progressCancel: HTMLButtonElement;
  downloadQueue: HTMLElement;
  exportQueue: HTMLElement;
}

function requiredElement<T extends Element>(root: ParentNode, id: string): T {
  const node = root.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`Missing file manager element #${id}`);
  return node;
}

export function collectFileManagerElements(root: ParentNode = document): FileManagerElements {
  return {
    panel: requiredElement(root, 'file-manager-panel'),
    path: requiredElement(root, 'file-manager-path'),
    filter: requiredElement(root, 'file-filter'),
    back: requiredElement(root, 'file-back'),
    up: requiredElement(root, 'file-up'),
    home: requiredElement(root, 'file-home'),
    refresh: requiredElement(root, 'file-refresh'),
    upload: requiredElement(root, 'file-upload'),
    uploadFolder: requiredElement(root, 'file-upload-folder'),
    download: requiredElement(root, 'file-download'),
    export: requiredElement(root, 'file-export'),
    edit: requiredElement(root, 'file-edit'),
    chmod: requiredElement(root, 'file-chmod'),
    chown: requiredElement(root, 'file-chown'),
    extract: requiredElement(root, 'file-extract'),
    mkdir: requiredElement(root, 'file-mkdir'),
    search: requiredElement(root, 'file-search'),
    readlink: requiredElement(root, 'file-readlink'),
    symlink: requiredElement(root, 'file-symlink'),
    rename: requiredElement(root, 'file-rename'),
    delete: requiredElement(root, 'file-delete'),
    uploadInput: requiredElement(root, 'file-upload-input'),
    uploadFolderInput: requiredElement(root, 'file-upload-folder-input'),
    tableWrap: requiredElement(root, 'file-table-wrap'),
    tableBody: requiredElement(root, 'file-table-body'),
    loading: requiredElement(root, 'file-manager-loading'),
    empty: requiredElement(root, 'file-manager-empty'),
    error: requiredElement(root, 'file-manager-error'),
    status: requiredElement(root, 'file-manager-status'),
    progress: requiredElement(root, 'file-manager-progress'),
    progressLabel: requiredElement(root, 'file-manager-progress-label'),
    progressBar: requiredElement(root, 'file-manager-progress-bar'),
    progressCancel: requiredElement(root, 'file-manager-progress-cancel'),
    downloadQueue: requiredElement(root, 'file-manager-download-queue'),
    exportQueue: requiredElement(root, 'file-manager-export-queue'),
  };
}
