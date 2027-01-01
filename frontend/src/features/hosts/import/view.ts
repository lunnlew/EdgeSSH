import { HOST_CSV_HEADER_HINT } from '../../../../../src/shared/host-csv';

/** 主机 CSV 批量导入向导模板：输入（上传/粘贴）→ 预览 → 失败回执。 */
export function hostImportDialogTemplate(): string {
  return `
<dialog id="host-import-dialog" class="host-dialog host-import-dialog" aria-labelledby="host-import-title">
        <div class="dialog-heading"><div><p class="home-eyebrow">CSV BULK IMPORT</p><h2 id="host-import-title">批量导入主机</h2></div><button type="button" class="home-button" id="close-host-import" aria-label="关闭">×</button></div>
        <section class="host-import-step" id="host-import-input-step" aria-labelledby="host-import-input-title">
          <h3 id="host-import-input-title">1 · 选择 CSV 文件或粘贴内容</h3>
          <p class="dialog-intro">CSV 只含主机元数据（名称 / 地址 / 端口 / 用户 / 分组 / 标签，以及可选的跳板链 / 主机指纹 / 主机 CA 公钥），<strong>不含也不接受凭据列</strong>；导入的主机没有保存凭据，连接时现场输入。支持中文或英文表头。</p>
          <div class="host-form-grid">
            <label class="wide">选择文件<input id="host-import-file" type="file" accept=".csv,text/csv,text/plain"></label>
            <label class="wide">或粘贴 CSV 文本<textarea id="host-import-text" rows="8" spellcheck="false" placeholder="${HOST_CSV_HEADER_HINT}&#10;Tokyo VPS,203.0.113.10,22,deploy,生产环境,&quot;prod,web&quot;&#10;NAS,10.0.0.5,2200,admin,内部网络,nas,bastion@203.0.113.5:22,,"></textarea><small class="credential-help">表头：<code>${HOST_CSV_HEADER_HINT}</code>（name/host/port/username 为必需列，group/tags/jump/fingerprint/hostCaKey 可省略；旧 CSV 完全兼容）。</small></label>
          </div>
          <p id="host-import-error" class="host-form-error" role="alert" hidden></p>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="host-import-parse">解析并预览</button></div>
        </section>
        <section class="host-import-step" id="host-import-preview-step" aria-labelledby="host-import-preview-title" hidden>
          <h3 id="host-import-preview-title">2 · 预览并确认</h3>
          <p id="host-import-preview-summary" class="host-import-summary" role="status"></p>
          <div class="host-import-table-wrap" aria-live="polite">
            <table class="host-import-table" id="host-import-table">
              <thead><tr><th>行号</th><th>名称</th><th>地址</th><th>端口</th><th>用户</th><th>分组</th><th>标签</th><th>跳板链</th><th>指纹</th><th>主机 CA</th><th>状态</th></tr></thead>
              <tbody id="host-import-table-body"></tbody>
            </table>
          </div>
          <div class="dialog-actions">
            <button type="button" class="home-button" id="host-import-back">重新编辑</button>
            <button type="button" class="home-button primary" id="host-import-submit">开始导入</button>
          </div>
        </section>
        <section class="host-import-step" id="host-import-receipt-step" aria-labelledby="host-import-receipt-title" hidden>
          <h3 id="host-import-receipt-title">3 · 导入结果</h3>
          <p id="host-import-receipt-summary" class="host-import-summary" role="status"></p>
          <div id="host-import-receipt-failures" class="host-import-failures"></div>
          <p class="credential-help host-import-disclosure">导入成功的主机已加密写入主机库（元数据索引同步更新）；失败行未写入，可按回执修正后重新导入。审计只记录导入计数与来源，不记录主机明细。</p>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="host-import-done">完成</button></div>
        </section>
      </dialog>
      `;
}
