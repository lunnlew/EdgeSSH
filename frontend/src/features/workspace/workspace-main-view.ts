import { fileManagerPanelTemplate } from '../files/view';
import { processManagerPanelTemplate } from '../processes/view';

export function workspaceMainTemplate(): string {
  return `  <main class="workspace">
    <section id="terminal-card" class="terminal-card">
      <div class="terminal-pane">
        <div class="terminal-toolbar">
          <div
            class="session-target"
            aria-label="实时连接状态" data-i18n-aria-label-zh="实时连接状态" data-i18n-aria-label-en="Live connection status"
          >
            <span class="live-orb idle" id="live-orb" role="status" aria-live="polite" aria-atomic="true" title="离线" data-i18n-title-zh="离线" data-i18n-title-en="Offline">
              <span id="live-orb-label" class="sr-only"><span data-i18n-zh="离线" data-i18n-en="Offline">离线</span></span>
            </span>
            <div>
              <strong id="session-title"><span data-i18n-zh="无活动会话" data-i18n-en="No active session">无活动会话</span></strong>
              <span id="session-subtitle"><span data-i18n-zh="选择目标并连接" data-i18n-en="Choose a target and connect">选择目标并连接</span></span>
            </div>
          </div>
          <div class="resource-metrics" aria-label="系统资源" data-i18n-aria-label-zh="系统资源" data-i18n-aria-label-en="System resources">
            <div class="resource-metric resource-cpu">
              <div class="resource-metric-line">
                <span data-i18n-zh="CPU" data-i18n-en="CPU">CPU</span>
                <strong id="resource-cpu-value" class="resource-percentage">--</strong>
                <strong id="resource-cpu-load" class="resource-detail">-- / -- / --</strong>
              </div>
              <progress id="resource-cpu-progress" max="100" value="0" aria-label="CPU 使用率" data-i18n-aria-label-zh="CPU 使用率" data-i18n-aria-label-en="CPU usage"></progress>
            </div>
            <div class="resource-metric resource-memory">
              <div class="resource-metric-line">
                <span data-i18n-zh="内存" data-i18n-en="MEM">内存</span>
                <strong id="resource-memory-value" class="resource-percentage">--</strong>
                <strong id="resource-memory-amount" class="resource-detail">--/--</strong>
              </div>
              <progress id="resource-memory-progress" max="100" value="0" aria-label="内存使用率" data-i18n-aria-label-zh="内存使用率" data-i18n-aria-label-en="Memory usage"></progress>
            </div>
            <div class="resource-metric resource-swap">
              <div class="resource-metric-line">
                <span data-i18n-zh="Swap" data-i18n-en="SWAP">Swap</span>
                <strong id="resource-swap-value" class="resource-percentage">--</strong>
                <strong id="resource-swap-amount" class="resource-detail">--/--</strong>
              </div>
              <progress id="resource-swap-progress" max="100" value="0" aria-label="Swap 使用率" data-i18n-aria-label-zh="Swap 使用率" data-i18n-aria-label-en="Swap usage"></progress>
            </div>
            <div class="resource-metric resource-network" id="resource-network" hidden>
              <div class="resource-metric-line">
                <strong id="resource-network-iface" class="resource-detail">-</strong>
                <select id="resource-network-select" class="resource-network-select" hidden aria-label="网卡选择" data-i18n-aria-label-zh="网卡选择" data-i18n-aria-label-en="Network interface"></select>
                <div class="resource-network-rates">
                  <strong id="resource-network-rate-up">↑ 0 B/s</strong>
                  <strong id="resource-network-rate-down">↓ 0 B/s</strong>
                </div>
              </div>
              <canvas id="resource-network-sparkline" class="resource-sparkline" width="184" height="12" aria-label="网络速率" data-i18n-aria-label-zh="网络速率" data-i18n-aria-label-en="Network rate"></canvas>
            </div>
          </div>
          <div class="session-metrics">
            <div><span data-i18n-zh="时长" data-i18n-en="UPTIME">时长</span><strong id="metric-uptime">00:00</strong></div>
            <div><span data-i18n-zh="主机密钥" data-i18n-en="HOST KEY">主机密钥</span><strong id="metric-host-key">--</strong></div>
          </div>
          <div class="terminal-actions">
            <button id="terminal-highlight" class="toolbar-button" type="button" aria-pressed="true" aria-label="语义高亮" data-i18n-aria-label-zh="语义高亮" data-i18n-aria-label-en="Semantic highlighting" title="语义高亮" data-i18n-title-zh="语义高亮" data-i18n-title-en="Semantic highlighting">
              <svg class="toolbar-button-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="m13 18 7.5-7.5a2.1 2.1 0 0 0-3-3L10 15l-1 4zM15.5 9.5l3 3M3 20h4" />
              </svg>
              <span class="button-label" data-i18n-zh="高亮" data-i18n-en="Highlight">高亮</span>
            </button>
            <button id="terminal-search-toggle" class="toolbar-button" type="button" aria-pressed="false" aria-label="搜索终端输出" data-i18n-aria-label-zh="搜索终端输出" data-i18n-aria-label-en="Search terminal output" aria-controls="terminal-search">
              <svg class="toolbar-button-icon" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="10" cy="10" r="6" />
                <path d="m15 15 5 5" />
              </svg>
              <span class="button-label" data-i18n-zh="搜索" data-i18n-en="Search">搜索</span>
            </button>
            <button id="clear-terminal" class="toolbar-button" type="button" aria-label="清屏" data-i18n-aria-label-zh="清屏" data-i18n-aria-label-en="Clear">
              <svg class="toolbar-button-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 6h18" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" x2="10" y1="11" y2="17" />
                <line x1="14" x2="14" y1="11" y2="17" />
              </svg>
              <span class="button-label" data-i18n-zh="清空" data-i18n-en="Clear">清屏</span>
            </button>
            <button id="fullscreen-terminal" class="toolbar-button" type="button" aria-label="全屏" data-i18n-aria-label-zh="全屏" data-i18n-aria-label-en="Fullscreen">
              <svg class="toolbar-button-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
              </svg>
              <span class="button-label" data-i18n-zh="全屏" data-i18n-en="Fullscreen">全屏</span>
            </button>
          </div>
        </div>
        <div id="terminal-stage" class="terminal-stage">
          <div
            id="terminal"
            role="application"
            aria-label="SSH 终端" data-i18n-aria-label-zh="SSH 终端" data-i18n-aria-label-en="SSH terminal"
          ></div>
          <div id="terminal-empty" class="terminal-empty">
            <div class="empty-glyph" aria-hidden="true">&gt;_</div>
            <h2 data-i18n-zh="终端已就绪" data-i18n-en="Your terminal is ready">终端已就绪</h2>
            <p
             
              data-i18n-zh="从连接面板建立 SSH 连接，开始加密的边缘会话。" data-i18n-en="Open an SSH connection from the panel to start an encrypted edge session."
            >从连接面板建立 SSH 连接，开始加密的边缘会话。</p>
            <button id="empty-connect" class="small-button" type="button" data-i18n-zh="配置连接" data-i18n-en="Configure connection">配置连接</button>
          </div>
          <div id="terminal-search" class="terminal-search" role="search" aria-label="搜索终端输出" data-i18n-aria-label-zh="搜索终端输出" data-i18n-aria-label-en="Search terminal output" hidden>
            <input id="terminal-search-input" type="search" placeholder="查找终端输出…" aria-label="查找终端输出" data-i18n-placeholder-zh="查找终端输出…" data-i18n-placeholder-en="Find in terminal output…" data-i18n-aria-label-zh="查找终端输出" data-i18n-aria-label-en="Find in terminal output" autocomplete="off" spellcheck="false" enterkeyhint="search" />
            <span id="terminal-search-count" class="terminal-search-count" role="status" aria-live="polite"></span>
            <button id="terminal-search-case" class="terminal-search-button" type="button" aria-pressed="false" aria-label="区分大小写" data-i18n-aria-label-zh="区分大小写" data-i18n-aria-label-en="Match case" title="区分大小写" data-i18n-title-zh="区分大小写" data-i18n-title-en="Match case">Aa</button>
            <button id="terminal-search-prev" class="terminal-search-button" type="button" aria-label="上一个匹配" data-i18n-aria-label-zh="上一个匹配" data-i18n-aria-label-en="Previous match" title="上一个匹配（Shift+Enter）" data-i18n-title-zh="上一个匹配（Shift+Enter）" data-i18n-title-en="Previous match (Shift+Enter)">↑</button>
            <button id="terminal-search-next" class="terminal-search-button" type="button" aria-label="下一个匹配" data-i18n-aria-label-zh="下一个匹配" data-i18n-aria-label-en="Next match" title="下一个匹配（Enter）" data-i18n-title-zh="下一个匹配（Enter）" data-i18n-title-en="Next match (Enter)">↓</button>
            <button id="terminal-search-close" class="terminal-search-button" type="button" aria-label="关闭搜索" data-i18n-aria-label-zh="关闭搜索" data-i18n-aria-label-en="Close search" title="关闭搜索（Esc）" data-i18n-title-zh="关闭搜索（Esc）" data-i18n-title-en="Close search (Esc)">×</button>
          </div>
        </div>

        <div id="terminal-tools" class="terminal-tools">
          <div class="terminal-keybar">
            <div class="terminal-key-scroll" role="toolbar" aria-label="终端快捷键" data-i18n-aria-label-zh="终端快捷键" data-i18n-aria-label-en="Terminal shortcuts">
              <button class="terminal-key terminal-key-fn" type="button" data-terminal-key="esc" aria-label="Esc">Esc</button>
              <button class="terminal-key terminal-key-fn" type="button" data-terminal-key="tab" aria-label="Tab">Tab</button>
              <button class="terminal-key terminal-key-modifier" type="button" data-terminal-modifier="ctrl" aria-pressed="false" aria-label="Ctrl，下一次输入使用 Ctrl 组合键" data-i18n-aria-label-zh="Ctrl，下一次输入使用 Ctrl 组合键" data-i18n-aria-label-en="Ctrl, apply to the next input">Ctrl</button>
              <button class="terminal-key terminal-key-modifier" type="button" data-terminal-modifier="alt" aria-pressed="false" aria-label="Alt，下一次输入使用 Alt 组合键" data-i18n-aria-label-zh="Alt，下一次输入使用 Alt 组合键" data-i18n-aria-label-en="Alt, apply to the next input">Alt</button>
              <button class="terminal-key terminal-key-arrow" type="button" data-terminal-key="up" aria-label="上方向键" data-i18n-aria-label-zh="上方向键" data-i18n-aria-label-en="Up arrow">↑</button>
              <button class="terminal-key terminal-key-arrow" type="button" data-terminal-key="down" aria-label="下方向键" data-i18n-aria-label-zh="下方向键" data-i18n-aria-label-en="Down arrow">↓</button>
              <button class="terminal-key terminal-key-arrow" type="button" data-terminal-key="left" aria-label="左方向键" data-i18n-aria-label-zh="左方向键" data-i18n-aria-label-en="Left arrow">←</button>
              <button class="terminal-key terminal-key-arrow" type="button" data-terminal-key="right" aria-label="右方向键" data-i18n-aria-label-zh="右方向键" data-i18n-aria-label-en="Right arrow">→</button>
              <button class="terminal-key terminal-key-control" type="button" data-terminal-key="ctrl-c" aria-label="Ctrl+C 中断" data-i18n-aria-label-zh="Ctrl+C 中断" data-i18n-aria-label-en="Ctrl+C Interrupt">Ctrl+C</button>
              <button class="terminal-key terminal-key-control" type="button" data-terminal-key="ctrl-d" aria-label="Ctrl+D 退出" data-i18n-aria-label-zh="Ctrl+D 退出" data-i18n-aria-label-en="Ctrl+D Exit">Ctrl+D</button>
              <button class="terminal-key terminal-key-control" type="button" data-terminal-key="ctrl-z" aria-label="Ctrl+Z 挂起" data-i18n-aria-label-zh="Ctrl+Z 挂起" data-i18n-aria-label-en="Ctrl+Z Suspend">Ctrl+Z</button>
              <button class="terminal-key terminal-key-control" type="button" data-terminal-key="ctrl-l" aria-label="Ctrl+L 清屏" data-i18n-aria-label-zh="Ctrl+L 清屏" data-i18n-aria-label-en="Ctrl+L Clear">Ctrl+L</button>
              <span class="terminal-key-divider" aria-hidden="true"></span>
              <button id="terminal-font-decrease" class="terminal-key terminal-key-font" type="button" aria-label="减小终端字号" data-i18n-aria-label-zh="减小终端字号" data-i18n-aria-label-en="Decrease terminal font size" title="减小终端字号" data-i18n-title-zh="减小终端字号" data-i18n-title-en="Decrease terminal font size">A-</button>
              <button id="terminal-font-increase" class="terminal-key terminal-key-font" type="button" aria-label="增大终端字号" data-i18n-aria-label-zh="增大终端字号" data-i18n-aria-label-en="Increase terminal font size" title="增大终端字号" data-i18n-title-zh="增大终端字号" data-i18n-title-en="Increase terminal font size">A+</button>
              <button id="terminal-font-reset" class="terminal-key terminal-key-font terminal-key-font-size" type="button" aria-label="重置终端字号" data-i18n-aria-label-zh="重置终端字号" data-i18n-aria-label-en="Reset terminal font size" title="重置终端字号" data-i18n-title-zh="重置终端字号" data-i18n-title-en="Reset terminal font size">13</button>
            </div>
            <button id="command-editor-toggle" class="command-editor-toggle" type="button" aria-controls="command-editor" aria-expanded="true" aria-label="收起命令编辑器" data-i18n-aria-label-zh="收起命令编辑器" data-i18n-aria-label-en="Collapse command editor" title="命令编辑器" data-i18n-title-zh="命令编辑器" data-i18n-title-en="Command editor">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" /></svg>
              <span data-i18n-zh="命令" data-i18n-en="Command">命令</span>
            </button>
          </div>

          <div id="terminal-mobile-keys" class="terminal-mobile-keys" role="toolbar" aria-label="移动端终端快捷键" data-i18n-aria-label-zh="移动端终端快捷键" data-i18n-aria-label-en="Mobile terminal shortcuts">
            <button class="terminal-key terminal-key-fn" type="button" data-mobile-terminal-key="esc" aria-label="Esc">Esc</button>
            <button class="terminal-key terminal-key-fn" type="button" data-mobile-terminal-key="tab" aria-label="Tab">Tab</button>
            <button class="terminal-key terminal-key-modifier" type="button" data-mobile-terminal-modifier="ctrl" aria-pressed="false" aria-label="Ctrl，下一次输入使用 Ctrl 组合键" data-i18n-aria-label-zh="Ctrl，下一次输入使用 Ctrl 组合键" data-i18n-aria-label-en="Ctrl, apply to the next input">Ctrl</button>
            <button class="terminal-key terminal-key-modifier" type="button" data-mobile-terminal-modifier="alt" aria-pressed="false" aria-label="Alt，下一次输入使用 Alt 组合键" data-i18n-aria-label-zh="Alt，下一次输入使用 Alt 组合键" data-i18n-aria-label-en="Alt, apply to the next input">Alt</button>
            <button class="terminal-key terminal-key-arrow" type="button" data-mobile-terminal-key="up" aria-label="上方向键" data-i18n-aria-label-zh="上方向键" data-i18n-aria-label-en="Up arrow">↑</button>
            <button class="terminal-key terminal-key-arrow" type="button" data-mobile-terminal-key="down" aria-label="下方向键" data-i18n-aria-label-zh="下方向键" data-i18n-aria-label-en="Down arrow">↓</button>
            <button class="terminal-key terminal-key-arrow" type="button" data-mobile-terminal-key="left" aria-label="左方向键" data-i18n-aria-label-zh="左方向键" data-i18n-aria-label-en="Left arrow">←</button>
            <button class="terminal-key terminal-key-arrow" type="button" data-mobile-terminal-key="right" aria-label="右方向键" data-i18n-aria-label-zh="右方向键" data-i18n-aria-label-en="Right arrow">→</button>
          </div>

          <section id="command-editor" class="command-editor" aria-labelledby="command-editor-title">
            <header class="command-editor-header">
              <strong id="command-editor-title" data-i18n-zh="命令编辑器" data-i18n-en="Command editor">命令编辑器</strong>
              <button id="command-editor-close" class="command-editor-close" type="button" aria-label="收起命令编辑器" data-i18n-aria-label-zh="收起命令编辑器" data-i18n-aria-label-en="Collapse command editor" title="收起" data-i18n-title-zh="收起" data-i18n-title-en="Collapse">×</button>
            </header>
            <textarea id="command-editor-input" rows="5" spellcheck="false" autocomplete="off" placeholder="在这里编辑要发送到终端的命令…" data-i18n-placeholder-zh="在这里编辑要发送到终端的命令…" data-i18n-placeholder-en="Edit commands to send to the terminal…"></textarea>
            <footer class="command-editor-actions">
              <button id="command-editor-clear" class="command-editor-action" type="button" data-i18n-zh="清空" data-i18n-en="Clear">清空</button>
              <button id="command-editor-insert" class="command-editor-action" type="button" disabled data-i18n-zh="插入终端" data-i18n-en="Insert into terminal" title="插入到当前提示符但不执行" data-i18n-title-zh="插入到当前提示符但不执行" data-i18n-title-en="Insert at the current prompt without running">插入终端</button>
              <div class="command-send-group">
                <button id="command-editor-send" class="command-editor-send" type="button" disabled data-i18n-zh="发送" data-i18n-en="Send">发送</button>
                <button id="command-editor-send-menu" class="command-editor-send-menu" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="command-send-options" aria-label="选择发送方式" data-i18n-aria-label-zh="选择发送方式" data-i18n-aria-label-en="Choose send mode">▾</button>
                <div id="command-send-options" class="command-send-options" role="menu" hidden>
                  <button type="button" role="menuitem" data-command-send="all" data-i18n-zh="发送全部" data-i18n-en="Send all">发送全部</button>
                  <button type="button" role="menuitem" data-command-send="line" data-i18n-zh="发送当前行" data-i18n-en="Send current line">发送当前行</button>
                  <div role="separator"></div>
                  <button type="button" id="command-auto-clear" role="menuitemcheckbox" aria-checked="false" data-i18n-zh="发送后自动清空" data-i18n-en="Clear after sending" title="仅发送全部时清空" data-i18n-title-zh="仅发送全部时清空" data-i18n-title-en="Only clear after sending all commands">发送后自动清空</button>
                </div>
              </div>
            </footer>
          </section>
        </div>
      </div>

      <div class="workspace-dock">
        <div class="event-bar">
          <span id="event-message"><span data-i18n-zh="Worker 运行时待命" data-i18n-en="Worker runtime standby">Worker 运行时待命</span></span>
          <div class="dock-tabs" role="tablist" aria-label="工作区面板" data-i18n-aria-label-zh="工作区面板" data-i18n-aria-label-en="Workspace panels">
            <button
              id="file-manager-tab"
              class="dock-tab"
              type="button"
              role="tab"
              aria-selected="false"
              aria-controls="file-manager-panel"
              aria-expanded="false"
              tabindex="0"
              aria-label="文件管理"
             
              data-i18n-aria-label-zh="文件管理" data-i18n-aria-label-en="Files"
            >
              <svg class="dock-tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h6l2-2h9a1.5 1.5 0 0 1 1.5 1.5v11a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 2 18V9a1.5 1.5 0 0 1 1.5-1.5Z" /></svg>
              <span class="button-label" data-i18n-zh="文件管理" data-i18n-en="Files">文件管理</span>
            </button>
            <button
              id="process-manager-tab"
              class="dock-tab"
              type="button"
              role="tab"
              aria-selected="false"
              aria-controls="process-manager-panel"
              aria-expanded="false"
              tabindex="-1"
              aria-label="进程管理" data-i18n-aria-label-zh="进程管理" data-i18n-aria-label-en="Processes"
            >
              <svg class="dock-tab-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 2.5 2.5L7 14M12.5 14H17" /></svg>
              <span class="button-label" data-i18n-zh="进程管理" data-i18n-en="Processes">进程管理</span>
            </button>
            <button
              id="event-toggle"
              class="dock-tab"
              type="button"
              role="tab"
              aria-selected="false"
              aria-controls="event-log"
              aria-expanded="false"
              tabindex="-1"
              aria-label="会话日志" data-i18n-aria-label-zh="会话日志" data-i18n-aria-label-en="Session log"
            >
              <svg class="dock-tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2.5h9l4 4V21H6a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2Z" /><path d="M15 2.5V7h4M8 11h7M8 15h7" /></svg>
              <span class="button-label" data-i18n-zh="会话日志" data-i18n-en="Session log">会话日志</span>
            </button>
          </div>
        </div>

        ${fileManagerPanelTemplate()}
        ${processManagerPanelTemplate()}
        <div id="event-log" class="event-log" role="tabpanel" aria-labelledby="event-toggle" tabindex="0" hidden aria-live="polite"></div>
      </div>
    </section>
  </main>`;
}
