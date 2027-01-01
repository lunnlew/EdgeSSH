import { bilingual } from '../../../shared/i18n.ts';
/** 首页加密备份/恢复对话框：浏览器本地加解密，导出下载与校验/恢复。 */
export class BackupDialog {
  private readonly dialog: HTMLDialogElement;
  private busy = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: { refresh(): Promise<void> },
  ) {
    this.dialog = this.get<HTMLDialogElement>('#backup-dialog');
    this.get('#close-backup-dialog').addEventListener('click', () => this.close());
    this.dialog.addEventListener('cancel', (event) => { if (this.busy) event.preventDefault(); });
    this.dialog.addEventListener('close', () => this.reset());
    this.get('#backup-export-button').addEventListener('click', () => void this.exportBackup());
    this.get('#backup-import-button').addEventListener('click', () => void this.importBackup());
  }

  get isOpen(): boolean { return this.dialog.open; }
  get isBusy(): boolean { return this.busy; }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }

  /**
   * 自动化资产（片段/Runbook、转发规则、定时任务）的计数后缀：旧格式快照没有这三段时返回空串，
   * 保证既有提示文案逐字不变。
   */
  private static automationSummary(result: {
    snippets: number; forwardRules: number; scheduledJobs: number;
    restoredSnippets: number; restoredForwardRules: number; restoredScheduledJobs: number;
  }, restored = false): string {
    if (result.snippets + result.forwardRules + result.scheduledJobs === 0) return '';
    return restored
      ? bilingual(`、${result.restoredSnippets} 个片段/Runbook、${result.restoredForwardRules} 条转发规则、${result.restoredScheduledJobs} 个定时任务`, `, ${result.restoredSnippets} snippet/Runbook, ${result.restoredForwardRules} forwarding rule(s) and ${result.restoredScheduledJobs} scheduled task(s)`)
      : bilingual(`、${result.snippets} 个片段/Runbook、${result.forwardRules} 条转发规则、${result.scheduledJobs} 个定时任务`, `, ${result.snippets} snippet/Runbook, ${result.forwardRules} forwarding rule(s) and ${result.scheduledJobs} scheduled task(s)`);
  }

  open(): void {
    if (this.busy || this.dialog.open) return;
    this.reset();
    this.dialog.showModal();
    this.get<HTMLInputElement>('#backup-export-passphrase').focus();
  }

  close(): void {
    if (this.busy) return;
    this.dialog.close();
  }

  reset(): void {
    for (const id of ['backup-export-passphrase', 'backup-export-confirm', 'backup-import-passphrase']) {
      const input = this.get<HTMLInputElement>(`#${id}`);
      input.value = '';
    }
    const file = this.get<HTMLInputElement>('#backup-import-file');
    file.value = '';
    this.get<HTMLInputElement>('#backup-import-dry-run').checked = false;
    this.setBackupStatus('backup-export-status', '');
    this.setBackupStatus('backup-import-status', '');
  }

  setBackupStatus(id: 'backup-export-status' | 'backup-import-status', message: string, tone?: 'success' | 'error'): void {
    const node = this.get(`#${id}`);
    node.textContent = message;
    node.classList.toggle('is-success', tone === 'success');
    node.classList.toggle('is-error', tone === 'error');
    node.hidden = !message;
  }

  setBackupControlsDisabled(disabled: boolean): void {
    this.busy = disabled;
    this.get<HTMLButtonElement>('#backup-export-button').disabled = disabled;
    this.get<HTMLButtonElement>('#backup-import-button').disabled = disabled;
    this.get<HTMLButtonElement>('#close-backup-dialog').disabled = disabled;
    this.get<HTMLInputElement>('#backup-export-passphrase').disabled = disabled;
    this.get<HTMLInputElement>('#backup-export-confirm').disabled = disabled;
    this.get<HTMLInputElement>('#backup-import-passphrase').disabled = disabled;
    this.get<HTMLInputElement>('#backup-import-file').disabled = disabled;
    this.get<HTMLInputElement>('#backup-import-dry-run').disabled = disabled;
  }

  async exportBackup(): Promise<void> {
    if (this.busy) return;
    const passphrase = this.get<HTMLInputElement>('#backup-export-passphrase').value;
    const confirmation = this.get<HTMLInputElement>('#backup-export-confirm').value;
    if (passphrase !== confirmation) {
      this.setBackupStatus('backup-export-status', bilingual('两次输入的口令不一致。', "The passphrases do not match."), 'error');
      return;
    }
    this.setBackupControlsDisabled(true);
    this.setBackupStatus('backup-export-status', bilingual('正在准备导出…', "Preparing export…"));
    try {
      const { createBrowserBackup } = await import('./client');
      const result = await createBrowserBackup(passphrase, (message) => this.setBackupStatus('backup-export-status', message));
      const blob = new Blob([result.text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `edgessh-backup-${result.createdAt.replace(/[:.]/g, '-')}.json`;
      anchor.rel = 'noopener';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.setBackupStatus('backup-export-status', bilingual(`已导出 ${result.hosts} 台主机、${result.keychain} 个密钥链密钥；加密文件已下载。`, `Exported ${result.hosts} hosts and ${result.keychain} keychain keys; the encrypted file was downloaded.`), 'success');
    } catch (error) {
      this.setBackupStatus('backup-export-status', error instanceof Error ? error.message : bilingual('导出失败。', "Export failed."), 'error');
    } finally {
      this.get<HTMLInputElement>('#backup-export-passphrase').value = '';
      this.get<HTMLInputElement>('#backup-export-confirm').value = '';
      this.setBackupControlsDisabled(false);
    }
  }

  async importBackup(): Promise<void> {
    if (this.busy) return;
    const fileInput = this.get<HTMLInputElement>('#backup-import-file');
    const file = fileInput.files?.[0];
    if (!file) {
      this.setBackupStatus('backup-import-status', bilingual('请选择要恢复的备份文件。', "Select a backup file to restore."), 'error');
      return;
    }
    if (file.size > 32 * 1024 * 1024) {
      this.setBackupStatus('backup-import-status', bilingual('备份文件超过 32 MiB 上限。', "The backup file exceeds the 32 MiB limit."), 'error');
      return;
    }
    const passphrase = this.get<HTMLInputElement>('#backup-import-passphrase').value;
    const dryRun = this.get<HTMLInputElement>('#backup-import-dry-run').checked;
    this.setBackupControlsDisabled(true);
    this.setBackupStatus('backup-import-status', bilingual('正在读取备份文件…', "Reading the backup file…"));
    try {
      let text: string;
      try { text = await file.text(); }
      catch { throw new Error(bilingual('读取备份文件失败。', "Failed to read the backup file.")); }
      const { restoreBrowserBackup } = await import('./client');
      const result = await restoreBrowserBackup(text, passphrase, {
        dryRun, onProgress: (message) => this.setBackupStatus('backup-import-status', message),
      });
      if (result.dryRun) {
        this.setBackupStatus('backup-import-status',
          bilingual(`校验通过：备份包含 ${result.hosts} 台主机、${result.keychain} 个密钥链密钥${BackupDialog.automationSummary(result)}（未写入）。`, `Validation passed: the backup contains ${result.hosts} hosts and ${result.keychain} keychain keys${BackupDialog.automationSummary(result)} (nothing was written).`), 'success');
      } else {
        await this.deps.refresh();
        fileInput.value = '';
        // 自动化资产逐项重建：失败项不中断整体恢复，但必须让用户看到哪些没有恢复及原因。
        const summary = bilingual(`已恢复 ${result.restoredHosts} 台主机、${result.restoredKeychain} 个密钥链密钥${BackupDialog.automationSummary(result, true)}。`, `Restored ${result.restoredHosts} hosts and ${result.restoredKeychain} keychain keys${BackupDialog.automationSummary(result, true)}.`);
        if (result.failures.length > 0) {
          this.setBackupStatus('backup-import-status', bilingual(`${summary}另有 ${result.failures.length} 项未恢复：${result.failures.join('；')}`, `${summary} ${result.failures.length} item(s) could not be restored: ${result.failures.join('; ')}`), 'error');
        } else {
          this.setBackupStatus('backup-import-status', summary, 'success');
        }
      }
    } catch (error) {
      this.setBackupStatus('backup-import-status', error instanceof Error ? error.message : bilingual('恢复失败。', "Restore failed."), 'error');
    } finally {
      this.get<HTMLInputElement>('#backup-import-passphrase').value = '';
      this.setBackupControlsDisabled(false);
    }
  }
}
