import './import.css';
import { importHosts, type HostImportResult } from '../../../shared/cloud-api';
import type { CloudHost } from '../../../../../src/shared/host-contracts';
import { hostCsvIdentityKey, parseHostCsv, type HostCsvRow } from '../../../../../src/shared/host-csv';

export interface HostImportWizardDependencies {
  hosts(): CloudHost[];
  refresh(): Promise<void>;
}

interface PreviewRow {
  row: HostCsvRow;
  issue: string | null;
}

const MAX_CSV_BYTES = 200 * 1024;

/** 客户端预览级校验（服务端仍是权威）：端口/长度/标签格式/文件内与既有主机重复。 */
function previewIssue(row: HostCsvRow, seen: Set<string>, existingKeys: Set<string>): string | null {
  const key = hostCsvIdentityKey(row.host, row.port, row.username);
  if (seen.has(key)) return '与文件内前面的行重复（同一地址、端口与用户名）。';
  seen.add(key);
  if (existingKeys.has(key)) return '该主机已存在（同一地址、端口与用户名）。';
  const rawPort = row.port.trim();
  if (!/^\d+$/.test(rawPort)) return '端口必须是 1–65535 的整数。';
  const port = Number(rawPort);
  if (port < 1 || port > 65535) return '端口必须是 1–65535 的整数。';
  if (port === 25) return '不支持端口 25。';
  if (row.name.length > 80) return '名称不能超过 80 个字符。';
  if (row.group.length > 40) return '分组不能超过 40 个字符。';
  if (row.tags) {
    const tags = row.tags.split(',');
    if (tags.length > 20) return '标签最多 20 个。';
    for (const raw of tags) {
      const tag = raw.trim();
      if (!tag) continue;
      if (tag.length > 32 || /[\u0000-\u001f\u007f]/.test(tag)) return '标签格式无效（每个不超过 32 个字符）。';
    }
  }
  return null;
}

/** 首页 CSV 批量导入向导：上传/粘贴 → 本地预览 → 服务端导入 → 失败回执。 */
export class HostImportWizard {
  private readonly dialog: HTMLDialogElement;
  private busy = false;
  private preview: PreviewRow[] = [];
  private result: HostImportResult | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: HostImportWizardDependencies,
  ) {
    this.dialog = this.get<HTMLDialogElement>('#host-import-dialog');
    this.get('#close-host-import').addEventListener('click', () => this.close());
    this.get('#host-import-file').addEventListener('change', () => void this.readFile());
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => {
      // 无论点击「完成」还是 Escape 关闭，只要本次有成功导入就刷新主机列表。
      const imported = this.result?.imported ?? 0;
      this.reset();
      if (imported > 0) void this.deps.refresh();
    });
    this.get('#host-import-parse').addEventListener('click', () => void this.parse());
    this.get('#host-import-back').addEventListener('click', () => this.showStep('input'));
    this.get('#host-import-submit').addEventListener('click', () => void this.submit());
    this.get('#host-import-done').addEventListener('click', () => this.close());
  }

  get isOpen(): boolean { return this.dialog.open; }
  get isBusy(): boolean { return this.busy; }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  open(): void {
    if (this.busy || this.dialog.open) return;
    this.reset();
    this.dialog.showModal();
    this.get<HTMLTextAreaElement>('#host-import-text').focus();
  }

  close(): void {
    if (this.busy) return;
    this.dialog.close();
  }

  private reset(): void {
    this.busy = false;
    this.preview = [];
    this.result = null;
    const file = this.get<HTMLInputElement>('#host-import-file');
    file.value = '';
    this.get<HTMLTextAreaElement>('#host-import-text').value = '';
    this.get('#host-import-error').hidden = true;
    this.showStep('input');
  }

  private showStep(step: 'input' | 'preview' | 'receipt'): void {
    this.get('#host-import-input-step').hidden = step !== 'input';
    this.get('#host-import-preview-step').hidden = step !== 'preview';
    this.get('#host-import-receipt-step').hidden = step !== 'receipt';
  }

  private setError(message: string): void {
    const node = this.get('#host-import-error');
    node.textContent = message;
    node.hidden = !message;
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    for (const id of ['close-host-import', 'host-import-parse', 'host-import-back', 'host-import-submit']) {
      this.get<HTMLButtonElement>(`#${id}`).disabled = busy;
    }
    this.get<HTMLInputElement>('#host-import-file').disabled = busy;
    this.get<HTMLTextAreaElement>('#host-import-text').disabled = busy;
  }

  private async readFile(): Promise<void> {
    const input = this.get<HTMLInputElement>('#host-import-file');
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > MAX_CSV_BYTES) {
      this.setError('CSV 文件超过 200 KiB 上限，请拆分后分批导入。');
      input.value = '';
      return;
    }
    try {
      this.get<HTMLTextAreaElement>('#host-import-text').value = await file.text();
    } catch {
      this.setError('读取 CSV 文件失败，请重试。');
      input.value = '';
    }
  }

  private currentCsv(): string {
    return this.get<HTMLTextAreaElement>('#host-import-text').value;
  }

  private async parse(): Promise<void> {
    if (this.busy) return;
    const csv = this.currentCsv();
    this.setError('');
    if (!csv.trim()) {
      this.setError('请先选择 CSV 文件或粘贴 CSV 文本。');
      return;
    }
    this.setBusy(true);
    try {
      const parsed = parseHostCsv(csv);
      if (parsed.headerErrors.length > 0) {
        this.setError(`CSV 格式无效：${parsed.headerErrors.join('')}`);
        return;
      }
      const existingKeys = new Set(this.deps.hosts().map((host) =>
        hostCsvIdentityKey(host.host, String(host.port), host.username)));
      const seen = new Set<string>();
      this.preview = [
        ...parsed.rows.map((row) => ({ row, issue: previewIssue(row, seen, existingKeys) })),
        ...parsed.rowErrors.map((error) => ({
          row: { line: error.line, name: '', host: '', port: '', username: '', group: '', tags: '' } satisfies HostCsvRow,
          issue: error.reason,
        })),
      ];
      this.renderPreview();
      this.showStep('preview');
    } finally {
      this.setBusy(false);
    }
  }

  private renderPreview(): void {
    const rows = this.preview;
    const problemCount = rows.filter((item) => item.issue !== null).length;
    this.get('#host-import-preview-summary').textContent = rows.length === 0
      ? '没有解析到数据行，请检查 CSV 内容。'
      : `共 ${rows.length} 行 · ${rows.length - problemCount} 行可导入 · ${problemCount} 行存在问题（最终以服务端校验结果为准）。`;
    const body = this.get('#host-import-table-body');
    body.replaceChildren();
    for (const { row, issue } of rows) {
      const tr = document.createElement('tr');
      tr.dataset.importLine = String(row.line);
      for (const value of [
        String(row.line), row.name, row.host, row.port, row.username, row.group, row.tags,
        row.jump ?? '', row.fingerprint ?? '', row.hostCaKey ?? '',
      ]) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      const status = document.createElement('td');
      status.className = issue ? 'host-import-status problem' : 'host-import-status ok';
      status.textContent = issue ?? '可导入';
      status.title = issue ?? '';
      tr.append(status);
      body.append(tr);
    }
  }

  private async submit(): Promise<void> {
    if (this.busy || this.preview.length === 0) return;
    this.setBusy(true);
    try {
      this.result = await importHosts(this.currentCsv());
      const summary = this.get('#host-import-receipt-summary');
      const failed = this.result.failed;
      summary.textContent = failed.length === 0
        ? `全部 ${this.result.imported} 行导入成功。`
        : `成功导入 ${this.result.imported} 行，${failed.length} 行失败（未写入）。`;
      const failures = this.get('#host-import-receipt-failures');
      failures.replaceChildren();
      if (failed.length === 0) {
        failures.hidden = true;
      } else {
        failures.hidden = false;
        const list = document.createElement('ul');
        list.className = 'host-import-failure-list';
        for (const item of failed) {
          const li = document.createElement('li');
          li.textContent = `第 ${item.line} 行${item.name ? ` · ${item.name}` : ''}：${item.reason}`;
          list.append(li);
        }
        failures.append(list);
      }
      this.showStep('receipt');
    } catch (error) {
      this.setError(error instanceof Error ? error.message : '导入失败，请重试。');
      this.showStep('input');
    } finally {
      this.setBusy(false);
    }
  }
}
