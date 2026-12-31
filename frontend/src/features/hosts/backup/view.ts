export function backupDialogTemplate(): string {
  return `
<dialog id="backup-dialog" class="host-dialog backup-dialog" aria-labelledby="backup-dialog-title">
        <div class="dialog-heading"><div><p class="home-eyebrow">ENCRYPTED BACKUP</p><h2 id="backup-dialog-title">备份与恢复</h2></div><button type="button" class="home-button" id="close-backup-dialog" aria-label="关闭">×</button></div>
        <p class="dialog-intro">使用口令在浏览器本地加密全部主机与密钥链凭据，与 CLI <code>edgessh export/import</code> 格式兼容。文件包含敏感凭据，请与口令分开保管。</p>
        <section class="backup-section" aria-labelledby="backup-export-title">
          <h3 id="backup-export-title">导出加密备份</h3>
          <div class="host-form-grid">
            <label>备份口令<input id="backup-export-passphrase" type="password" autocomplete="new-password" maxlength="1024" placeholder="至少 12 字节（UTF-8）"></label>
            <label>确认口令<input id="backup-export-confirm" type="password" autocomplete="new-password" maxlength="1024" placeholder="再次输入"></label>
          </div>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="backup-export-button">导出并下载</button></div>
          <p id="backup-export-status" class="backup-status" role="status" hidden></p>
        </section>
        <section class="backup-section" aria-labelledby="backup-import-title">
          <h3 id="backup-import-title">从备份恢复</h3>
          <div class="host-form-grid">
            <label class="wide">备份文件<input id="backup-import-file" type="file" accept=".json,application/json"></label>
            <label class="wide">备份口令<input id="backup-import-passphrase" type="password" autocomplete="off" maxlength="1024"></label>
          </div>
          <label class="backup-check"><input id="backup-import-dry-run" type="checkbox"> 仅校验文件与口令，不写入主机或密钥链</label>
          <div class="dialog-actions"><button type="button" class="home-button" id="backup-import-button">校验 / 恢复</button></div>
          <p id="backup-import-status" class="backup-status" role="status" hidden></p>
        </section>
        <p class="credential-help backup-disclosure">导出会顺序调用现有 API 读取每台主机和密钥链凭据；恢复会创建新的密钥链密钥与主机（不覆盖已有记录），不是事务，中途失败可能留下已创建的部分数据。所有加解密均在浏览器内完成，不增加后台任务或新数据表。安全中心「云端加密备份」下载的快照数据文件（edgessh-backup-data）可直接在此导入校验或恢复，此类文件无需口令；其中的片段/Runbook、转发规则与定时任务会一并重建，主机与 Runbook 引用按恢复后的新记录重映射，未能重建的条目会在结果中逐项列出。</p>
      </dialog>
      `;
}
