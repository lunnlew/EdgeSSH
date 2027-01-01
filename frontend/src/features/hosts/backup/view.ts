export function backupDialogTemplate(): string {
  return `
<dialog id="backup-dialog" class="host-dialog backup-dialog" aria-labelledby="backup-dialog-title">
        <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED BACKUP</p><h2 id="backup-dialog-title"><span data-i18n-zh="备份与恢复" data-i18n-en="Backup &amp; restore">备份与恢复</span></h2></div><button type="button" class="home-button" id="close-backup-dialog" aria-label="关闭" data-i18n-aria-label-zh="关闭" data-i18n-aria-label-en="Close">×</button></div>
        <p class="dialog-intro"><span data-i18n-zh="使用口令在浏览器本地加密全部主机与密钥链凭据，与 CLI" data-i18n-en="Encrypt all host and keychain credentials locally in your browser with a passphrase, compatible with the CLI">使用口令在浏览器本地加密全部主机与密钥链凭据，与 CLI</span> <code>edgessh export/import</code> <span data-i18n-zh="格式兼容。文件包含敏感凭据，请与口令分开保管。" data-i18n-en=" format-compatible. The file contains sensitive credentials; store it separately from the passphrase.">格式兼容。文件包含敏感凭据，请与口令分开保管。</span></p>
        <section class="backup-section" aria-labelledby="backup-export-title">
          <h3 id="backup-export-title"><span data-i18n-zh="导出加密备份" data-i18n-en="Export encrypted backup">导出加密备份</span></h3>
          <div class="host-form-grid">
            <label><span data-i18n-zh="备份口令" data-i18n-en="Backup passphrase">备份口令</span><input id="backup-export-passphrase" type="password" autocomplete="new-password" maxlength="1024" placeholder="至少 12 字节（UTF-8）" data-i18n-placeholder-zh="至少 12 字节（UTF-8）" data-i18n-placeholder-en="At least 12 bytes (UTF-8)"></label>
            <label><span data-i18n-zh="确认口令" data-i18n-en="Confirm passphrase">确认口令</span><input id="backup-export-confirm" type="password" autocomplete="new-password" maxlength="1024" placeholder="再次输入" data-i18n-placeholder-zh="再次输入" data-i18n-placeholder-en="Enter again"></label>
          </div>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="backup-export-button"><span data-i18n-zh="导出并下载" data-i18n-en="Export &amp; download">导出并下载</span></button></div>
          <p id="backup-export-status" class="backup-status" role="status" hidden></p>
        </section>
        <section class="backup-section" aria-labelledby="backup-import-title">
          <h3 id="backup-import-title"><span data-i18n-zh="从备份恢复" data-i18n-en="Restore from backup">从备份恢复</span></h3>
          <div class="host-form-grid">
            <label class="wide"><span data-i18n-zh="备份文件" data-i18n-en="Backup file">备份文件</span><input id="backup-import-file" type="file" accept=".json,application/json"></label>
            <label class="wide"><span data-i18n-zh="备份口令" data-i18n-en="Backup passphrase">备份口令</span><input id="backup-import-passphrase" type="password" autocomplete="off" maxlength="1024"></label>
          </div>
          <label class="backup-check"><input id="backup-import-dry-run" type="checkbox"> <span data-i18n-zh="仅校验文件与口令，不写入主机或密钥链" data-i18n-en="Validate the file and passphrase only; do not write hosts or keychain">仅校验文件与口令，不写入主机或密钥链</span></label>
          <div class="dialog-actions"><button type="button" class="home-button" id="backup-import-button"><span data-i18n-zh="校验 / 恢复" data-i18n-en="Validate / restore">校验 / 恢复</span></button></div>
          <p id="backup-import-status" class="backup-status" role="status" hidden></p>
        </section>
        <p class="credential-help backup-disclosure"><span data-i18n-zh="导出会顺序调用现有 API 读取每台主机和密钥链凭据；恢复会创建新的密钥链密钥与主机（不覆盖已有记录），不是事务，中途失败可能留下已创建的部分数据。所有加解密均在浏览器内完成，不增加后台任务或新数据表。安全中心「云端加密备份」下载的快照数据文件（edgessh-backup-data）可直接在此导入校验或恢复，此类文件无需口令；其中的片段/Runbook、转发规则与定时任务会一并重建，主机与 Runbook 引用按恢复后的新记录重映射，未能重建的条目会在结果中逐项列出。" data-i18n-en="Export reads each host and keychain credential sequentially through existing APIs. Restore creates new keychain keys and hosts (without overwriting existing records) and is not transactional; a partial failure may leave some created data. All encryption and decryption happen in the browser, with no background jobs or new tables. Snapshot data files downloaded from Security &amp; audit &quot;Cloud encrypted backup&quot; (edgessh-backup-data) can be imported here for validation or restore without a passphrase; snippets/Runbooks, forwarding rules and scheduled tasks are recreated too, host and Runbook references are remapped to the restored records, and anything that could not be recreated is listed in the result.">导出会顺序调用现有 API 读取每台主机和密钥链凭据；恢复会创建新的密钥链密钥与主机（不覆盖已有记录），不是事务，中途失败可能留下已创建的部分数据。所有加解密均在浏览器内完成，不增加后台任务或新数据表。安全中心「云端加密备份」下载的快照数据文件（edgessh-backup-data）可直接在此导入校验或恢复，此类文件无需口令；其中的片段/Runbook、转发规则与定时任务会一并重建，主机与 Runbook 引用按恢复后的新记录重映射，未能重建的条目会在结果中逐项列出。</span></p>
      </dialog>
      `;
}
