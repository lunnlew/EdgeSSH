export interface AuthPromptChallenge {
  id: string;
  name: string;
  instruction: string;
  prompts: { text: string; echo: boolean }[];
  hop?: 'jump' | 'target';
  hopIndex?: number;
}

const AUTH_PROMPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_AUTH_PROMPTS = 16;
const MAX_AUTH_PROMPT_TEXT = 4096;

/** 校验服务端下发的 auth_prompt 控制帧，避免异常字段进入对话框。 */
export function readAuthPrompt(message: Record<string, unknown>): AuthPromptChallenge | null {
  if (typeof message.id !== 'string' || !AUTH_PROMPT_ID_PATTERN.test(message.id)) return null;
  if (typeof message.name !== 'string' || message.name.length > MAX_AUTH_PROMPT_TEXT) return null;
  if (typeof message.instruction !== 'string' || message.instruction.length > MAX_AUTH_PROMPT_TEXT) return null;
  if (message.hop !== undefined && message.hop !== 'jump' && message.hop !== 'target') return null;
  if (message.hopIndex !== undefined && (typeof message.hopIndex !== 'number' || !Number.isInteger(message.hopIndex)
    || message.hopIndex < 1 || message.hopIndex > 32)) return null;
  if (!Array.isArray(message.prompts) || message.prompts.length < 1 || message.prompts.length > MAX_AUTH_PROMPTS) return null;
  const prompts: AuthPromptChallenge['prompts'] = [];
  for (const item of message.prompts) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const prompt = item as Record<string, unknown>;
    if (typeof prompt.text !== 'string' || prompt.text.length === 0 || prompt.text.length > MAX_AUTH_PROMPT_TEXT
      || typeof prompt.echo !== 'boolean') return null;
    prompts.push({ text: prompt.text, echo: prompt.echo });
  }
  return {
    id: message.id,
    name: message.name,
    instruction: message.instruction,
    prompts,
    ...(message.hop ? { hop: message.hop as 'jump' | 'target' } : {}),
    ...(message.hopIndex !== undefined ? { hopIndex: message.hopIndex as number } : {}),
  };
}

/**
 * 多轮 keyboard-interactive / MFA 提示对话框。每次 prompt 只对应一个网关下发的
 * auth_prompt，提交或取消后关闭；返回 null 表示用户取消连接。
 */
export class AuthPromptDialog {
  private pending: { resolve: (responses: string[] | null) => void } | null = null;

  constructor(
    private readonly dialog: HTMLDialogElement,
    form: HTMLFormElement,
    private readonly title: HTMLElement,
    private readonly target: HTMLElement,
    private readonly description: HTMLElement,
    private readonly fields: HTMLElement,
  ) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!this.pending) return;
      const inputs = [...fields.querySelectorAll<HTMLInputElement>('input')];
      this.finish(inputs.map((input) => input.value));
    });
    dialog.querySelector('[data-auth-prompt-cancel]')?.addEventListener('click', () => this.cancel());
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.cancel();
    });
  }

  get isOpen(): boolean {
    return this.pending !== null;
  }

  prompt(challenge: AuthPromptChallenge, targetLabel: string): Promise<string[] | null> {
    if (this.pending) this.finish(null);
    const fallbackTitle = document.documentElement.lang === 'en'
      ? 'Additional verification required'
      : 'SSH 需要额外验证';
    this.title.textContent = challenge.name.trim() || fallbackTitle;
    this.target.textContent = targetLabel || '--';
    const instruction = challenge.instruction.trim();
    this.description.textContent = instruction;
    this.description.hidden = !instruction;
    const labels = challenge.prompts.map((prompt, index) => {
      const label = document.createElement('label');
      label.className = 'auth-prompt-field';
      const text = document.createElement('span');
      text.textContent = prompt.text;
      const input = document.createElement('input');
      input.type = prompt.echo ? 'text' : 'password';
      input.name = `response-${index}`;
      input.maxLength = 4096;
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.setAttribute('aria-label', prompt.text);
      label.append(text, input);
      return label;
    });
    this.fields.replaceChildren(...labels);
    return new Promise<string[] | null>((resolve) => {
      this.pending = { resolve };
      if (!this.dialog.open) {
        this.dialog.returnValue = '';
        this.dialog.showModal();
      }
      requestAnimationFrame(() => this.fields.querySelector<HTMLInputElement>('input')?.focus());
    });
  }

  cancel(): void {
    this.finish(null);
  }

  private finish(responses: string[] | null): void {
    const pending = this.pending;
    if (!pending) {
      if (this.dialog.open) this.dialog.close();
      return;
    }
    this.pending = null;
    this.fields.replaceChildren();
    this.title.textContent = '';
    this.target.textContent = '';
    this.description.textContent = '';
    if (this.dialog.open) this.dialog.close();
    pending.resolve(responses);
  }
}

let dialogInstance: AuthPromptDialog | null = null;

/** 主页面初始化时绑定共享对话框；终端、连接测试与转发共用同一套提示 UI。 */
export function initAuthPromptDialog(dialog: AuthPromptDialog): void {
  dialogInstance = dialog;
}

export function promptAuth(challenge: AuthPromptChallenge, targetLabel: string): Promise<string[] | null> {
  if (!dialogInstance) throw new Error('Auth prompt dialog is not initialized');
  return dialogInstance.prompt(challenge, targetLabel);
}

export function cancelAuthPrompt(): void {
  dialogInstance?.cancel();
}

