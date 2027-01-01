import type { ConnectionStageResult } from '../../../../src/shared/connection-diagnostics';
import { bilingual } from '../../shared/i18n.ts';

export type HostFormControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** 主机编辑对话框的共享 DOM 访问与表单结果展示。 */
export class HostEditorDom {
  constructor(
    readonly root: HTMLElement,
    readonly form: HTMLFormElement,
    readonly dialog: HTMLDialogElement,
  ) {}

  get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  field(name: string): HostFormControl {
    return this.form.elements.namedItem(name) as HostFormControl;
  }

  showResult(
    message: string,
    ok: boolean,
    diagnostics?: { stages: ConnectionStageResult[]; suggestion?: string },
  ): void {
    const node = this.get('#host-form-error');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
    this.showStages(diagnostics?.stages ?? [], diagnostics?.suggestion);
  }

  private showStages(stages: ConnectionStageResult[], suggestion?: string): void {
    const container = this.get('#host-connection-stages');
    container.replaceChildren();
    if (!stages.length) { container.hidden = true; return; }
    const statusLabels: Record<string, string> = { ok: bilingual('通过', "Passed"), failed: bilingual('失败', "Failed"), skipped: bilingual('未执行', "Not run"), pending: bilingual('进行中', "In progress") };
    const list = document.createElement('ol');
    list.className = 'connection-stage-list';
    for (const stage of stages) {
      const item = document.createElement('li');
      item.className = `connection-stage-item is-${stage.status}`;
      const badge = document.createElement('span');
      badge.className = 'connection-stage-status';
      badge.textContent = statusLabels[stage.status] ?? stage.status;
      const body = document.createElement('div');
      body.className = 'connection-stage-body';
      const title = document.createElement('strong');
      title.textContent = stage.label;
      const detail = document.createElement('span');
      detail.textContent = stage.detail;
      body.append(title, detail);
      item.append(badge, body);
      list.append(item);
    }
    container.append(list);
    if (suggestion) {
      const tip = document.createElement('p');
      tip.className = 'connection-suggestion';
      tip.textContent = bilingual(`修复建议：${suggestion}`, `Suggested fix: ${suggestion}`);
      container.append(tip);
    }
    container.hidden = false;
  }
}
