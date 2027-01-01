import { HOST_CSV_HEADER_HINT } from '../../../../../src/shared/host-csv';
import { bilingual } from '../../../shared/i18n.ts';

/** 主机 CSV 批量导入向导模板：输入（上传/粘贴）→ 预览 → 失败回执。 */
export function hostImportDialogTemplate(): string {
  return `
<dialog id="host-import-dialog" class="host-dialog host-import-dialog" aria-labelledby="host-import-title">
        <div class="dialog-heading"><div><p class="home-eyebrow">CSV BULK IMPORT</p><h2 id="host-import-title"><span data-i18n-zh="批量导入主机" data-i18n-en="Bulk import hosts">批量导入主机</span></h2></div><button type="button" class="home-button" id="close-host-import" aria-label="关闭" data-i18n-aria-label-zh="关闭" data-i18n-aria-label-en="Close">×</button></div>
        <section class="host-import-step" id="host-import-input-step" aria-labelledby="host-import-input-title">
          <h3 id="host-import-input-title"><span data-i18n-zh="1 · 选择 CSV 文件或粘贴内容" data-i18n-en="1 · Choose a CSV file or paste content">1 · 选择 CSV 文件或粘贴内容</span></h3>
          <p class="dialog-intro"><span data-i18n-zh="CSV 只含主机元数据（名称 / 地址 / 端口 / 用户 / 分组 / 标签，以及可选的跳板链 / 主机指纹 / 主机 CA 公钥），" data-i18n-en="CSV contains host metadata only (name / address / port / user / group / tags, plus optional jump chain / host fingerprint / host CA key), ">CSV 只含主机元数据（名称 / 地址 / 端口 / 用户 / 分组 / 标签，以及可选的跳板链 / 主机指纹 / 主机 CA 公钥），</span><strong><span data-i18n-zh="不含也不接受凭据列" data-i18n-en="does not include or accept credential columns">不含也不接受凭据列</span></strong><span data-i18n-zh="；导入的主机没有保存凭据，连接时现场输入。支持中文或英文表头。" data-i18n-en="; imported hosts have no saved credentials and ask for them when connecting. Chinese or English headers are supported.">；导入的主机没有保存凭据，连接时现场输入。支持中文或英文表头。</span></p>
          <div class="host-form-grid">
            <label class="wide"><span data-i18n-zh="选择文件" data-i18n-en="Choose file">选择文件</span><input id="host-import-file" type="file" accept=".csv,text/csv,text/plain"></label>
            <label class="wide"><span data-i18n-zh="或粘贴 CSV 文本" data-i18n-en="Or paste CSV text">或粘贴 CSV 文本</span><textarea id="host-import-text" rows="8" spellcheck="false" placeholder="${HOST_CSV_HEADER_HINT}&#10;Tokyo VPS,203.0.113.10,22,deploy,${bilingual('生产环境', 'Production')},&quot;prod,web&quot;&#10;NAS,10.0.0.5,2200,admin,${bilingual('内部网络', 'Internal')},nas,bastion@203.0.113.5:22,,"></textarea><small class="credential-help"><span data-i18n-zh="表头：" data-i18n-en="Headers: ">表头：</span><code>${HOST_CSV_HEADER_HINT}</code><span data-i18n-zh="（name/host/port/username 为必需列，group/tags/jump/fingerprint/hostCaKey 可省略；旧 CSV 完全兼容）。" data-i18n-en=" (name/host/port/username are required; group/tags/jump/fingerprint/hostCaKey are optional; older CSV files remain fully compatible).">（name/host/port/username 为必需列，group/tags/jump/fingerprint/hostCaKey 可省略；旧 CSV 完全兼容）。</span></small></label>
          </div>
          <p id="host-import-error" class="host-form-error" role="alert" hidden></p>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="host-import-parse"><span data-i18n-zh="解析并预览" data-i18n-en="Parse &amp; preview">解析并预览</span></button></div>
        </section>
        <section class="host-import-step" id="host-import-preview-step" aria-labelledby="host-import-preview-title" hidden>
          <h3 id="host-import-preview-title"><span data-i18n-zh="2 · 预览并确认" data-i18n-en="2 · Preview and confirm">2 · 预览并确认</span></h3>
          <p id="host-import-preview-summary" class="host-import-summary" role="status"></p>
          <div class="host-import-table-wrap" aria-live="polite">
            <table class="host-import-table" id="host-import-table">
              <thead><tr><th><span data-i18n-zh="行号" data-i18n-en="Row">行号</span></th><th><span data-i18n-zh="名称" data-i18n-en="Name">名称</span></th><th><span data-i18n-zh="地址" data-i18n-en="Address">地址</span></th><th><span data-i18n-zh="端口" data-i18n-en="Port">端口</span></th><th><span data-i18n-zh="用户" data-i18n-en="Owner">用户</span></th><th><span data-i18n-zh="分组" data-i18n-en="Group">分组</span></th><th><span data-i18n-zh="标签" data-i18n-en="Tags">标签</span></th><th><span data-i18n-zh="跳板链" data-i18n-en="Jump chain">跳板链</span></th><th><span data-i18n-zh="指纹" data-i18n-en="Fingerprint">指纹</span></th><th><span data-i18n-zh="主机 CA" data-i18n-en="Host CA">主机 CA</span></th><th><span data-i18n-zh="状态" data-i18n-en="Status">状态</span></th></tr></thead>
              <tbody id="host-import-table-body"></tbody>
            </table>
          </div>
          <div class="dialog-actions">
            <button type="button" class="home-button" id="host-import-back"><span data-i18n-zh="重新编辑" data-i18n-en="Edit again">重新编辑</span></button>
            <button type="button" class="home-button primary" id="host-import-submit"><span data-i18n-zh="开始导入" data-i18n-en="Start import">开始导入</span></button>
          </div>
        </section>
        <section class="host-import-step" id="host-import-receipt-step" aria-labelledby="host-import-receipt-title" hidden>
          <h3 id="host-import-receipt-title"><span data-i18n-zh="3 · 导入结果" data-i18n-en="3 · Import result">3 · 导入结果</span></h3>
          <p id="host-import-receipt-summary" class="host-import-summary" role="status"></p>
          <div id="host-import-receipt-failures" class="host-import-failures"></div>
          <p class="credential-help host-import-disclosure"><span data-i18n-zh="导入成功的主机已加密写入主机库（元数据索引同步更新）；失败行未写入，可按回执修正后重新导入。审计只记录导入计数与来源，不记录主机明细。" data-i18n-en="Successfully imported hosts are written encrypted to the host library (the metadata index is updated too); failed rows are not written and can be fixed from the receipt and re-imported. Audit records only import counts and source, not host details.">导入成功的主机已加密写入主机库（元数据索引同步更新）；失败行未写入，可按回执修正后重新导入。审计只记录导入计数与来源，不记录主机明细。</span></p>
          <div class="dialog-actions"><button type="button" class="home-button primary" id="host-import-done"><span data-i18n-zh="完成" data-i18n-en="Done">完成</span></button></div>
        </section>
      </dialog>
      `;
}
