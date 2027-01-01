import type { Terminal } from '@xterm/xterm';
import { bilingual } from '../../shared/i18n.ts';
import type { FitAddon } from '@xterm/addon-fit';
import './page.css';
import { currentColorScheme, terminalTheme } from '../workspace/theme';
import { getRecording, listRecordings, type RecordingEvent, type RecordingMetadata } from '../../shared/cloud-api';
import { fetchRecordingCast } from './export';

function formatTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDate(ms: number): string {
  try { return new Date(ms).toLocaleString(); } catch { return String(ms); }
}

/** 会话录制回放页：列出账号录制，复用 xterm 主题/引擎按时间戳重放脱敏后的输出事件。 */
export class RecordingsPage {
  readonly root = document.createElement('section');
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly player: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly terminalHost: HTMLElement;
  private readonly playButton: HTMLButtonElement;
  private readonly exportButton: HTMLButtonElement;
  private readonly progress: HTMLProgressElement;
  private readonly timeLabel: HTMLElement;
  private readonly speedSelect: HTMLSelectElement;
  private term: Terminal | null = null;
  private fit: FitAddon | null = null;
  private events: RecordingEvent[] = [];
  private index = 0;
  private playing = false;
  private offsetMs = 0;
  private startWall = 0;
  private speed = 1;
  private eventTimer: number | null = null;
  private progressTimer: number | null = null;
  private selectedId: string | null = null;
  private loadToken = 0;
  private exporting = false;

  constructor() {
    this.root.className = 'recordings-page';
    this.root.hidden = true;
    this.root.setAttribute('aria-labelledby', 'recordings-heading');
    this.root.innerHTML = `
      <header class="recordings-heading">
        <div><h1 id="recordings-heading" tabindex="-1"><span data-i18n-zh="录制回放" data-i18n-en="Recordings">录制回放</span></h1>
        <p><span data-i18n-zh="回放已录制并脱敏的终端 / exec 输出。录制文件加密保存，访问仅限当前账号与授权令牌；可按 asciicast v2（.cast）导出用于离线回放，启用 MFA 时导出需二次验证。" data-i18n-en="Replay recorded and redacted terminal / exec output. Recordings are stored encrypted and restricted to the current account and authorized tokens; export as asciicast v2 (.cast) for offline replay, with verification required when MFA is enabled.">回放已录制并脱敏的终端 / exec 输出。录制文件加密保存，访问仅限当前账号与授权令牌；可按 asciicast v2（.cast）导出用于离线回放，启用 MFA 时导出需二次验证。</span></p></div>
        <button type="button" class="home-button" id="recordings-refresh"><span data-i18n-zh="刷新 ↻" data-i18n-en="Refresh ↻">刷新 ↻</span></button>
      </header>
      <p class="recordings-status" id="recordings-status" role="status"><span data-i18n-zh="正在加载录制列表…" data-i18n-en="Loading recordings…">正在加载录制列表…</span></p>
      <div class="recordings-layout">
        <div class="recordings-list" id="recordings-list" role="list"></div>
        <section class="recordings-player" id="recording-player" hidden aria-label="录制回放" data-i18n-aria-label-zh="录制回放" data-i18n-aria-label-en="Recordings">
          <div class="recordings-meta" id="recording-meta"></div>
          <div class="recordings-controls">
            <button type="button" class="home-button primary" id="recording-play"><span data-i18n-zh="播放" data-i18n-en="Play">播放</span></button>
            <button type="button" class="home-button" id="recording-restart"><span data-i18n-zh="重播" data-i18n-en="Replay">重播</span></button>
            <button type="button" class="home-button" id="recording-export"><span data-i18n-zh="导出 .cast" data-i18n-en="Export .cast">导出 .cast</span></button>
            <label><span data-i18n-zh="速度" data-i18n-en="Speed">速度</span> <select id="recording-speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
            <progress id="recording-progress" max="1" value="0"></progress>
            <span id="recording-time" class="recordings-time">00:00 / 00:00</span>
          </div>
          <div id="recording-terminal" class="recordings-terminal" aria-label="录制终端回放" data-i18n-aria-label-zh="录制终端回放" data-i18n-aria-label-en="Recording terminal playback"></div>
        </section>
      </div>`;
    this.list = this.root.querySelector('#recordings-list')!;
    this.status = this.root.querySelector('#recordings-status')!;
    this.player = this.root.querySelector('#recording-player')!;
    this.meta = this.root.querySelector('#recording-meta')!;
    this.terminalHost = this.root.querySelector('#recording-terminal')!;
    this.playButton = this.root.querySelector('#recording-play')!;
    this.exportButton = this.root.querySelector('#recording-export')!;
    this.progress = this.root.querySelector('#recording-progress')!;
    this.timeLabel = this.root.querySelector('#recording-time')!;
    this.speedSelect = this.root.querySelector('#recording-speed')!;
    this.root.querySelector('#recordings-refresh')!.addEventListener('click', () => { void this.load(); });
    this.playButton.addEventListener('click', () => { if (this.playing) this.pause(); else this.play(); });
    this.root.querySelector('#recording-restart')!.addEventListener('click', () => this.restart());
    this.exportButton.addEventListener('click', () => { void this.exportCast(); });
    this.speedSelect.addEventListener('change', () => {
      this.speed = Number(this.speedSelect.value) || 1;
      if (this.playing) {
        this.offsetMs = this.currentOffset();
        this.startWall = performance.now();
        this.clearEventTimer();
        this.scheduleNext();
      }
    });
    window.addEventListener('resize', () => { if (!this.root.hidden) this.fitTerminal(); });
    window.addEventListener('edgessh:language-change', () => { if (!this.root.hidden) void this.load(); });
  }

  show(): void {
    this.root.hidden = false;
    this.root.querySelector<HTMLElement>('h1')!.focus({ preventScroll: true });
    void this.load();
  }

  hide(): void {
    this.pause();
    this.root.hidden = true;
  }

  private setStatus(message: string): void {
    this.status.textContent = message;
  }

  private async load(): Promise<void> {
    const token = ++this.loadToken;
    this.setStatus(bilingual('正在加载录制列表…', "Loading recordings…"));
    try {
      const { recordings } = await listRecordings();
      if (token !== this.loadToken || this.root.hidden) return;
      this.renderList(recordings);
      this.setStatus(recordings.length
        ? bilingual(`共 ${recordings.length} 条未过期录制`, `${recordings.length} recording${recordings.length === 1 ? '' : 's'} before expiry`)
        : bilingual('暂无录制。连接时在高级选项勾选「录制会话输出」即可开始录制。', "No recordings yet. Enable \"Record session output\" in Advanced options when connecting to start recording."));
      if (this.selectedId && recordings.some((item) => item.id === this.selectedId)) {
        // 保留当前选择；若正在播放则不打断。
      } else if (recordings.length > 0) {
        void this.select(recordings[0].id);
      } else {
        this.player.hidden = true;
        this.selectedId = null;
      }
    } catch (error) {
      if (token !== this.loadToken) return;
      this.setStatus(error instanceof Error ? error.message : bilingual('加载录制失败，请重试。', "Failed to load recordings. Please try again."));
    }
  }

  private renderList(recordings: RecordingMetadata[]): void {
    this.list.replaceChildren();
    for (const item of recordings) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `recording-item${item.id === this.selectedId ? ' selected' : ''}`;
      button.dataset.recordingId = item.id;
      button.setAttribute('role', 'listitem');
      const title = document.createElement('strong');
      title.textContent = `${item.mode === 'exec' ? 'exec' : bilingual('终端', "Terminal")} · ${item.hostId ? item.hostId.slice(0, 8) : bilingual('直连', "Direct")}`;
      const detail = document.createElement('small');
      detail.textContent = `${formatDate(item.startedAt)} · ${formatBytes(item.sizeBytes)}${item.truncated ? bilingual(' · 已截断', ' · truncated') : ''}${item.redactedCount > 0 ? bilingual(` · 脱敏 ${item.redactedCount}`, ` · ${item.redactedCount} redacted`) : ''}`;
      button.append(title, detail);
      button.addEventListener('click', () => { void this.select(item.id); });
      this.list.append(button);
    }
  }

  private async ensureTerminal(): Promise<void> {
    if (this.term) return;
    const [xterm, _css, fitModule] = await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/xterm/css/xterm.css'),
      import('@xterm/addon-fit'),
    ]);
    const term = new xterm.Terminal({
      convertEol: false,
      cursorBlink: false,
      disableStdin: true,
      fontFamily: 'Cascadia Code, SFMono-Regular, Consolas, Liberation Mono, monospace',
      fontSize: 13,
      lineHeight: 1.18,
      scrollback: 10_000,
      theme: terminalTheme(currentColorScheme()),
    });
    const fitAddon = new fitModule.FitAddon();
    term.loadAddon(fitAddon);
    term.open(this.terminalHost);
    this.term = term;
    this.fit = fitAddon;
    this.fitTerminal();
  }

  private fitTerminal(): void {
    try { this.fit?.fit(); } catch { /* 容器暂不可见时忽略 */ }
  }

  private async select(id: string): Promise<void> {
    const token = ++this.loadToken;
    this.pause();
    this.selectedId = id;
    this.root.querySelectorAll<HTMLElement>('.recording-item').forEach((node) => {
      node.classList.toggle('selected', node.dataset.recordingId === id);
    });
    this.setStatus(bilingual('正在加载录制内容…', "Loading recording…"));
    try {
      const detail = await getRecording(id);
      if (token !== this.loadToken || this.root.hidden) return;
      await this.ensureTerminal();
      if (token !== this.loadToken) return;
      this.events = [...detail.events].sort((left, right) => left.t - right.t);
      this.index = 0;
      this.offsetMs = 0;
      this.term?.reset();
      this.fitTerminal();
      this.renderMeta(detail.recording);
      this.player.hidden = false;
      this.exportButton.disabled = false;
      this.playButton.textContent = bilingual('播放', "Play");
      this.updateProgress();
      this.setStatus(detail.recording.truncated
        ? bilingual('录制内容因大小/配额上限已截断，回放仅包含已保存部分。', "The recording was truncated by the size/quota limit; playback includes only the saved portion.")
        : bilingual(`已加载 ${this.events.length} 个回放事件。`, `Loaded ${this.events.length} replay event${this.events.length === 1 ? '' : 's'}.`));
    } catch (error) {
      if (token !== this.loadToken) return;
      this.player.hidden = true;
      this.setStatus(error instanceof Error ? error.message : bilingual('加载录制失败，请重试。', "Failed to load recordings. Please try again."));
    }
  }

  private async exportCast(): Promise<void> {
    if (!this.selectedId || this.exporting) return;
    const id = this.selectedId;
    this.exporting = true;
    this.exportButton.disabled = true;
    this.setStatus(bilingual('正在导出 asciicast v2 录制文件…', "Exporting asciicast v2 recording…"));
    try {
      const { filename, blob } = await fetchRecordingCast(id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.setStatus(bilingual(`已导出 ${filename}（asciicast v2），可使用支持 asciicast v2 的播放器离线回放。`, `Exported ${filename} (asciicast v2); replay it offline with any asciicast v2 player.`));
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : bilingual('导出录制失败，请重试。', "Failed to export the recording. Please try again."));
    } finally {
      this.exporting = false;
      this.exportButton.disabled = !this.selectedId;
    }
  }

  private renderMeta(item: RecordingMetadata): void {
    const parts = [
      bilingual(`模式：${item.mode === 'exec' ? 'exec' : '终端'}`, `Mode: ${item.mode === 'exec' ? 'exec' : 'terminal'}`),
      bilingual(`存储：${item.storage === 'r2' ? 'R2' : 'D1'}`, `Storage: ${item.storage === 'r2' ? 'R2' : 'D1'}`),
      bilingual(`状态：${item.status}`, `Status: ${item.status}`),
      bilingual(`大小：${formatBytes(item.sizeBytes)}`, `Size: ${formatBytes(item.sizeBytes)}`),
      bilingual(`开始：${formatDate(item.startedAt)}`, `Started: ${formatDate(item.startedAt)}`),
      bilingual(`到期：${formatDate(item.expiresAt)}`, `Expires: ${formatDate(item.expiresAt)}`),
    ];
    if (item.redactedCount > 0) parts.push(bilingual(`脱敏命中：${item.redactedCount}`, `Redactions: ${item.redactedCount}`));
    if (item.truncated) parts.push(bilingual('已截断', "Truncated"));
    this.meta.textContent = parts.join(' · ');
  }

  private duration(): number {
    return this.events.length ? this.events[this.events.length - 1].t : 0;
  }

  private currentOffset(): number {
    if (!this.playing) return this.offsetMs;
    return this.offsetMs + (performance.now() - this.startWall) * this.speed;
  }

  private clearEventTimer(): void {
    if (this.eventTimer !== null) { window.clearTimeout(this.eventTimer); this.eventTimer = null; }
  }

  private clearProgressTimer(): void {
    if (this.progressTimer !== null) { window.clearInterval(this.progressTimer); this.progressTimer = null; }
  }

  private play(): void {
    if (this.events.length === 0) return;
    if (this.index >= this.events.length) this.restart();
    this.playing = true;
    this.startWall = performance.now();
    this.playButton.textContent = bilingual('暂停', "Pause");
    this.clearProgressTimer();
    this.progressTimer = window.setInterval(() => this.updateProgress(), 100);
    this.scheduleNext();
  }

  private pause(finished = false): void {
    if (!this.playing) return;
    const offset = this.currentOffset();
    this.playing = false;
    this.offsetMs = finished ? this.duration() : offset;
    this.clearEventTimer();
    this.clearProgressTimer();
    this.playButton.textContent = finished ? bilingual('重播', "Replay") : bilingual('继续', "Resume");
    this.updateProgress();
  }

  private restart(): void {
    this.pause();
    this.index = 0;
    this.offsetMs = 0;
    this.term?.reset();
    this.playButton.textContent = bilingual('播放', "Play");
    this.updateProgress();
    this.play();
  }

  private scheduleNext(): void {
    if (!this.playing || !this.term) return;
    const offset = this.currentOffset();
    while (this.index < this.events.length && this.events[this.index].t <= offset) {
      this.term.write(this.events[this.index].d);
      this.index++;
    }
    this.updateProgress();
    if (this.index >= this.events.length) {
      this.pause(true);
      return;
    }
    const delay = Math.max(0, (this.events[this.index].t - offset) / this.speed);
    this.eventTimer = window.setTimeout(() => this.scheduleNext(), delay);
  }

  private updateProgress(): void {
    const duration = this.duration();
    const offset = Math.min(duration, Math.max(0, this.currentOffset()));
    this.progress.max = duration > 0 ? duration : 1;
    this.progress.value = duration > 0 ? offset : (this.index >= this.events.length && this.events.length > 0 ? 1 : 0);
    this.timeLabel.textContent = `${formatTime(offset)} / ${formatTime(duration)}`;
  }
}
