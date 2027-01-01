export function processManagerPanelTemplate(): string {
  return `<section id="process-manager-panel" class="process-manager" role="tabpanel" aria-labelledby="process-manager-tab" tabindex="0" hidden>
  <div class="process-table-wrap">
    <table class="process-table" aria-describedby="process-manager-status">
      <thead>
        <tr>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="pid" data-i18n-zh="PID" data-i18n-en="PID">PID</button></th>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="user" data-i18n-zh="用户" data-i18n-en="User">用户</button></th>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="memoryBytes" data-i18n-zh="内存" data-i18n-en="Memory">内存</button></th>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="memoryPercent" data-i18n-zh="MEM%" data-i18n-en="MEM%">MEM%</button></th>
          <th scope="col" aria-sort="descending"><button class="process-sort" type="button" data-process-sort="cpuPercent" data-i18n-zh="CPU%" data-i18n-en="CPU%">CPU%</button></th>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="state" data-i18n-zh="状态" data-i18n-en="State">状态</button></th>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="time" data-i18n-zh="时间" data-i18n-en="Time">时间</button></th>
          <th scope="col" aria-sort="none"><button class="process-sort" type="button" data-process-sort="command" data-i18n-zh="名称/命令行" data-i18n-en="Name / command">名称/命令行</button></th>
          <th scope="col" class="process-kill-column" data-i18n-zh="操作" data-i18n-en="Actions">操作</th>
        </tr>
      </thead>
      <tbody id="process-table-body"></tbody>
    </table>
    <div id="process-manager-empty" class="process-manager-state" hidden data-i18n-zh="没有可显示的进程" data-i18n-en="No processes to display">没有可显示的进程</div>
    <div id="process-manager-error" class="process-manager-state error" role="alert" hidden></div>
  </div>
  <div class="process-statusbar">
    <span id="process-manager-status" role="status" aria-live="polite" data-i18n-zh="连接 SSH 后即可查看实时进程" data-i18n-en="Connect to SSH to view live processes">连接 SSH 后即可查看实时进程</span>
    <span><span data-i18n-zh="最后更新" data-i18n-en="Last update">最后更新</span> <strong id="process-updated">--</strong></span>
  </div>
</section>`;
}

export function processLogsDialogTemplate(): string {
  return `<dialog id="process-logs-dialog" class="process-logs-dialog" aria-labelledby="process-logs-title">
  <div class="process-logs-shell">
    <header class="process-logs-header">
      <div>
        <p class="eyebrow" data-i18n-zh="进程日志" data-i18n-en="Process logs">进程日志</p>
        <h2 id="process-logs-title" data-i18n-zh="查看进程日志" data-i18n-en="View process logs">查看进程日志</h2>
        <p class="process-logs-target"><span data-i18n-zh="PID" data-i18n-en="PID">PID</span> <strong id="process-logs-pid">--</strong> · <span id="process-logs-command">--</span></p>
      </div>
      <button id="process-logs-close" class="secondary-button" type="button" data-i18n-zh="关闭" data-i18n-en="Close">关闭</button>
    </header>
    <div class="process-logs-controls">
      <label><span data-i18n-zh="来源" data-i18n-en="Source">来源</span>
        <select id="process-logs-source">
          <option value="auto" data-i18n-zh="自动（journal 优先）" data-i18n-en="Auto (journal first)">自动（journal 优先）</option>
          <option value="journal" data-i18n-zh="journald" data-i18n-en="journald">journald</option>
          <option value="file" data-i18n-zh="日志文件" data-i18n-en="Log file">日志文件</option>
        </select>
      </label>
      <label class="process-logs-path-field"><span data-i18n-zh="路径" data-i18n-en="Path">路径</span>
        <input id="process-logs-path" type="text" autocomplete="off" spellcheck="false" placeholder="/var/log/syslog" aria-label="/var/log/ path">
      </label>
      <label><span data-i18n-zh="行数" data-i18n-en="Lines">行数</span>
        <input id="process-logs-lines" type="number" min="1" max="2000" value="200" inputmode="numeric">
      </label>
      <label class="process-logs-check"><input id="process-logs-follow" type="checkbox" checked>
        <span data-i18n-zh="跟随" data-i18n-en="Follow">跟随</span>
      </label>
      <button id="process-logs-start" class="primary-button" type="button" data-i18n-zh="开始读取" data-i18n-en="Start">开始读取</button>
      <button id="process-logs-pause" class="secondary-button" type="button" data-i18n-zh="暂停" data-i18n-en="Pause">暂停</button>
      <button id="process-logs-clear" class="secondary-button" type="button" data-i18n-zh="清空" data-i18n-en="Clear">清空</button>
      <button id="process-logs-stop" class="secondary-button" type="button" data-i18n-zh="停止" data-i18n-en="Stop">停止</button>
    </div>
    <div id="process-logs-status" class="process-logs-status" role="status" aria-live="polite"></div>
    <div id="process-logs-error" class="process-logs-error" role="alert" hidden></div>
    <pre id="process-logs-output" class="process-logs-output" tabindex="0" aria-label="Process log output"></pre>
  </div>
</dialog>`;
}

export function processKillDialogTemplate(): string {
  return `<dialog id="process-kill-dialog" class="process-kill-dialog" aria-labelledby="process-kill-title">
  <form method="dialog">
    <span class="dialog-icon" aria-hidden="true">!</span>
    <div>
      <p class="eyebrow" data-i18n-zh="危险操作" data-i18n-en="Destructive action">危险操作</p>
      <h2 id="process-kill-title" data-i18n-zh="确认结束进程？" data-i18n-en="Terminate process?">确认结束进程？</h2>
      <p id="process-kill-description" data-i18n-zh="将通过 SSH 向远端主机发送 SIGTERM 信号。该操作不可撤销。" data-i18n-en="This will send a SIGTERM signal to the remote process via SSH. This action cannot be undone.">将通过 SSH 向远端主机发送 SIGTERM 信号。该操作不可撤销。</p>
    </div>
    <dl>
      <div><dt data-i18n-zh="PID" data-i18n-en="PID">PID</dt><dd id="process-kill-target-pid">--</dd></div>
      <div><dt data-i18n-zh="命令" data-i18n-en="Command">命令</dt><dd id="process-kill-target-command" class="process-kill-command">--</dd></div>
    </dl>
    <div id="process-kill-result" class="process-kill-result" role="status" aria-live="polite" hidden></div>
    <div class="dialog-actions">
      <button id="reject-process-kill" class="secondary-button" value="reject" type="submit" data-i18n-zh="取消" data-i18n-en="Cancel">取消</button>
      <button id="confirm-process-kill" class="primary-button is-danger" value="confirm" type="submit" data-i18n-zh="确定结束" data-i18n-en="Terminate">确定结束</button>
    </div>
  </form>
</dialog>`;
}
