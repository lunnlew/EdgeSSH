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

  showResult(message: string, ok: boolean): void {
    const node = this.get('#host-form-error');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }
}
