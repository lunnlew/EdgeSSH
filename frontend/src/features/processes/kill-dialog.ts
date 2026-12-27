import type { ProcessClientMessage, ProcessKillResultMessage } from '../../../../src/shared/protocol';

// Hard cap on the stdout/stderr text we render from a kill result. Backend already truncates
// the wire payload, but the frontend keeps its own ceiling so a malformed payload cannot fill
// the dialog / toast with megabytes of text.
const KILL_RESULT_TEXT_LIMIT = 2048;

interface PendingKillContext {
  pid: number;
  command: string;
}

export interface ProcessKillDialogElements {
  dialog: HTMLDialogElement;
  pid: HTMLElement;
  command: HTMLElement;
  result: HTMLElement;
  confirmButton: HTMLButtonElement;
}

export interface ProcessKillDialogOptions {
  elements: ProcessKillDialogElements;
  getLanguage: () => 'zh-CN' | 'en';
  canSend: () => boolean;
  send: (message: ProcessClientMessage) => void;
  toast: (zh: string, en: string, kind?: 'info' | 'error') => void;
  render: () => void;
}

/** 进程结束确认对话框：维护 pending kill、请求去重、结果渲染与失败回滚。 */
export class ProcessKillDialog {
  private readonly options: ProcessKillDialogOptions;
  private readonly elements: ProcessKillDialogElements;
  // requestId -> pending kill request context. The backend matches by requestId, so the map is
  // keyed that way; we keep the PID alongside so the dialog can render against the right row.
  private readonly pendingKills = new Map<string, PendingKillContext>();
  // pid -> requestId for the kill that is currently awaiting an SSH response. Used to dedupe
  // accidental repeat clicks on the same row while a previous request is still in flight.
  private readonly pendingKillsByPid = new Map<number, string>();

  constructor(options: ProcessKillDialogOptions) {
    this.options = options;
    this.elements = options.elements;
    this.bind();
  }

  isPending(pid: number): boolean { return this.pendingKillsByPid.has(pid); }

  reset(): void {
    for (const requestId of this.pendingKills.keys()) {
      this.pendingKillsByPid.delete(this.pendingKills.get(requestId)!.pid);
    }
    this.pendingKills.clear();
    const dialog = this.elements.dialog;
    if (dialog.open) dialog.close('reject');
    this.elements.result.hidden = true;
    this.elements.result.removeAttribute('data-state');
    this.elements.result.textContent = '';
    dialog.removeAttribute('data-state');
    dialog.removeAttribute('data-request-id');
    dialog.removeAttribute('data-pid');
    dialog.removeAttribute('data-command');
  }

  handleResult(value: Record<string, unknown>): void {
    const requestId = typeof value.requestId === 'string' ? value.requestId : '';
    const context = requestId ? this.pendingKills.get(requestId) : undefined;
    if (!context) return;
    this.pendingKills.delete(requestId);
    this.pendingKillsByPid.delete(context.pid);
    const result: ProcessKillResultMessage = {
      type: 'process_kill_result',
      pid: typeof value.pid === 'number' ? value.pid : context.pid,
      requestId,
      ok: value.ok === true,
      exitStatus: typeof value.exitStatus === 'number' && Number.isFinite(value.exitStatus) ? value.exitStatus : null,
      stdout: typeof value.stdout === 'string' ? value.stdout : '',
      stderr: typeof value.stderr === 'string' ? value.stderr : '',
    };
    if (this.elements.dialog.open && this.elements.dialog.dataset.requestId === requestId) {
      this.renderKillDialogResult(result);
    } else {
      this.toastKillResult(result);
    }
  }

  private bind(): void {
    const dialog = this.elements.dialog;
    // Native <dialog method="dialog"> form submissions will close the dialog. We intercept the
    // confirm button so we can flip it into a pending state, fire the WebSocket message, and
    // keep the dialog open until the server responds.
    this.elements.confirmButton.addEventListener('click', (event) => {
      const dataset = dialog.dataset;
      if (dataset.state === 'pending') {
        // The user clicked again while waiting for the server; ignore the repeat.
        event.preventDefault();
        return;
      }
      if (dataset.state === 'done') {
        // After a result, the same button acts as "Close" — let the form submit normally.
        return;
      }
      const pid = Number.parseInt(dataset.pid ?? '', 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        event.preventDefault();
        dialog.close('reject');
        return;
      }
      if (!this.options.canSend()) {
        event.preventDefault();
        this.bilingualToast('进程监控尚未就绪，无法发送请求。', 'The process monitor is not ready yet; cannot send the request.', 'error');
        dialog.close('reject');
        return;
      }
      if (this.pendingKillsByPid.has(pid)) {
        event.preventDefault();
        this.bilingualToast(`PID ${pid} 的结束请求仍在处理中。`, `A kill request for PID ${pid} is already in progress.`, 'error');
        dialog.close('reject');
        return;
      }
      event.preventDefault();
      const requestId = this.generateRequestId();
      dataset.state = 'pending';
      dataset.requestId = requestId;
      this.pendingKills.set(requestId, { pid, command: dataset.command ?? '' });
      this.pendingKillsByPid.set(pid, requestId);
      this.setKillConfirmPending(true);
      try {
        this.options.send({ type: 'process_kill', pid, requestId });
      } catch (error) {
        // Synchronous failure (closed socket, etc.) — roll back and surface to the user.
        const detail = error instanceof Error ? error.message : String(error);
        this.pendingKills.delete(requestId);
        this.pendingKillsByPid.delete(pid);
        dataset.state = '';
        delete dataset.requestId;
        this.setKillConfirmPending(false);
        this.bilingualToast(`无法发送结束请求：${detail}`, `Could not send the kill request: ${detail}`, 'error');
        dialog.close('reject');
        this.options.render();
      }
    });
    dialog.addEventListener('close', () => {
      const dataset = dialog.dataset;
      const pendingRequestId = dataset.state === 'pending' ? dataset.requestId ?? '' : '';
      // If the user dismissed the dialog while a kill was still pending, keep the request
      // alive on the wire so the result still flows back as a toast. Only the local UI state
      // resets here.
      dataset.state = '';
      delete dataset.requestId;
      this.elements.result.hidden = true;
      this.elements.result.removeAttribute('data-state');
      this.elements.result.textContent = '';
      this.setKillConfirmPending(false);
      // If the dialog closed with the cancel button (or Esc) before confirmation, no
      // requestId was ever registered, so this is a no-op.
      if (pendingRequestId) {
        // The result handler will fall back to a toast because the dialog is no longer open.
      }
      this.options.render();
    });
  }

  open(pid: number, command: string): void {
    const existing = this.pendingKillsByPid.get(pid);
    if (existing) {
      this.bilingualToast(`PID ${pid} 的结束请求仍在处理中。`, `A kill request for PID ${pid} is already in progress.`, 'error');
      return;
    }
    const dialog = this.elements.dialog;
    const dataset = dialog.dataset;
    dataset.pid = String(pid);
    dataset.command = command;
    dataset.state = '';
    delete dataset.requestId;
    this.elements.pid.textContent = String(pid);
    this.elements.command.textContent = command || '--';
    this.elements.result.hidden = true;
    this.elements.result.removeAttribute('data-state');
    this.elements.result.textContent = '';
    this.setKillConfirmPending(false);
    if (typeof dialog.showModal === 'function') {
      if (dialog.open) dialog.close('reject');
      dialog.showModal();
    }
  }

  private setKillConfirmPending(pending: boolean): void {
    const button = this.elements.confirmButton;
    const labelPending = this.options.getLanguage() === 'zh-CN' ? '发送中…' : 'Sending…';
    const labelDone = this.options.getLanguage() === 'zh-CN' ? '完成' : 'Done';
    const labelIdle = this.options.getLanguage() === 'zh-CN' ? '确定结束' : 'Terminate';
    if (pending) {
      button.disabled = true;
      button.dataset.pendingLabel = labelPending;
      button.textContent = labelPending;
      button.dataset.state = 'pending';
    } else {
      button.disabled = false;
      delete button.dataset.pendingLabel;
      delete button.dataset.state;
      if (this.elements.dialog.dataset.requestId && this.elements.dialog.dataset.state === 'done') {
        button.textContent = labelDone;
      } else {
        button.textContent = labelIdle;
      }
    }
  }

  private renderKillDialogResult(result: ProcessKillResultMessage): void {
    const dialog = this.elements.dialog;
    const target = this.elements.result;
    const language = this.options.getLanguage();
    dialog.dataset.state = 'done';
    const lines: string[] = [];
    if (result.ok) {
      target.dataset.state = 'success';
      lines.push(language === 'zh-CN'
        ? `已向远端发送 SIGTERM 信号 (PID ${result.pid})。`
        : `Sent SIGTERM to PID ${result.pid} on the remote host.`);
    } else {
      target.dataset.state = 'error';
      const reason = result.stderr.trim() || result.stdout.trim() || (language === 'zh-CN' ? '远端未返回原因' : 'No reason returned by the remote host');
      lines.push(language === 'zh-CN' ? `结束失败：${reason}` : `Terminate failed: ${reason}`);
    }
    if (result.stdout.trim()) {
      lines.push('--- stdout ---');
      lines.push(this.truncateForDisplay(result.stdout));
    }
    if (result.stderr.trim()) {
      lines.push('--- stderr ---');
      lines.push(this.truncateForDisplay(result.stderr));
    }
    target.textContent = lines.join('\n');
    target.hidden = false;
    this.setKillConfirmPending(false);
    // After the result arrives, let the user close the dialog with a click on the confirm
    // button (which now reads "Done").
  }

  private toastKillResult(result: ProcessKillResultMessage): void {
    const reason = result.stderr.trim() || result.stdout.trim();
    let zh: string;
    let en: string;
    if (result.ok) {
      zh = `已结束 PID ${result.pid}`;
      en = `Terminated PID ${result.pid}`;
    } else if (reason) {
      zh = `结束 PID ${result.pid} 失败：${reason.slice(0, 240)}`;
      en = `Failed to terminate PID ${result.pid}: ${reason.slice(0, 240)}`;
    } else {
      zh = `结束 PID ${result.pid} 失败`;
      en = `Failed to terminate PID ${result.pid}`;
    }
    const kind: 'info' | 'error' = result.ok ? 'info' : 'error';
    this.bilingualToast(zh, en, kind);
  }

  private bilingualToast(zh: string, en: string, kind: 'info' | 'error' = 'info'): void {
    this.options.toast(zh, en, kind);
  }

  private truncateForDisplay(text: string): string {
    if (text.length <= KILL_RESULT_TEXT_LIMIT) return text;
    return `${text.slice(0, KILL_RESULT_TEXT_LIMIT)}\n…`;
  }

  private generateRequestId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    // Fallback for environments without crypto.randomUUID — still unique enough for a short
    // session, and bounded to 64 characters to satisfy the backend validator.
    const random = Math.random().toString(36).slice(2, 10);
    return `req-${Date.now().toString(36)}-${random}`;
  }

}
