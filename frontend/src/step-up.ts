import './security.css';

// 二次验证令牌只保存在当前页面内存中，5 分钟后失效；登出或 401 时清除。
const STEP_UP_HEADER = 'X-Step-Up-Token';
let cachedToken = '';
let cachedUntil = 0;
let activePrompt: Promise<string | null> | null = null;
let dialog: HTMLDialogElement | null = null;
let resolvePrompt: ((token: string | null) => void) | null = null;
let authListenerInstalled = false;

export function clearStepUpToken(): void {
  cachedToken = '';
  cachedUntil = 0;
}

export function cachedStepUpToken(): string | null {
  if (!cachedToken) return null;
  if (Date.now() >= cachedUntil - 5_000) {
    clearStepUpToken();
    return null;
  }
  return cachedToken;
}

export { STEP_UP_HEADER };

function installAuthListener(): void {
  if (authListenerInstalled || typeof window === 'undefined') return;
  authListenerInstalled = true;
  window.addEventListener('auth-required', () => clearStepUpToken());
}

function createDialog(): HTMLDialogElement {
  if (dialog) return dialog;
  const element = document.createElement('dialog');
  element.id = 'step-up-dialog';
  element.className = 'host-dialog step-up-dialog';
  element.setAttribute('aria-labelledby', 'step-up-title');
  element.innerHTML = `
    <form id="step-up-form" autocomplete="off">
      <div class="dialog-heading"><div><p class="home-eyebrow">STEP-UP VERIFICATION</p><h2 id="step-up-title">二次验证</h2></div></div>
      <p class="dialog-intro">此操作需要二次验证码。打开身份验证器，输入当前 6 位验证码；通过后 5 分钟内的敏感操作无需重复输入。</p>
      <div class="host-form-grid">
        <label class="wide">验证码<input id="step-up-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字"></label>
      </div>
      <p id="step-up-error" class="backup-status" role="status" hidden></p>
      <div class="dialog-actions"><button type="button" class="home-button" id="step-up-cancel">取消</button><button type="submit" class="home-button primary" id="step-up-submit">验证</button></div>
    </form>`;
  const host = document.getElementById('dashboard') ?? document.body;
  host.append(element);
  dialog = element;
  const input = element.querySelector<HTMLInputElement>('#step-up-code')!;
  const error = element.querySelector<HTMLElement>('#step-up-error')!;
  const submit = element.querySelector<HTMLButtonElement>('#step-up-submit')!;
  const setError = (message: string) => {
    error.textContent = message;
    error.classList.toggle('is-error', Boolean(message));
    error.hidden = !message;
  };
  const finishing = (token: string | null) => {
    if (element.open) element.close();
    submit.disabled = false;
    input.disabled = false;
    const resolve = resolvePrompt;
    resolvePrompt = null;
    activePrompt = null;
    resolve?.(token);
  };
  element.querySelector('#step-up-cancel')!.addEventListener('click', () => finishing(null));
  element.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!submit.disabled) finishing(null);
  });
  element.addEventListener('click', (event) => {
    if (event.target === element && !submit.disabled) finishing(null);
  });
  element.querySelector<HTMLFormElement>('#step-up-form')!.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const code = input.value.trim();
    if (!/^\d{6}$/.test(code)) {
      setError('请输入 6 位数字验证码。');
      input.focus();
      return;
    }
    submit.disabled = true;
    input.disabled = true;
    setError('');
    try {
      const response = await fetch('/api/security/step-up', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      let data: Record<string, unknown> = {};
      try { data = await response.json() as Record<string, unknown>; } catch { data = {}; }
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('auth-required'));
        throw new Error(typeof data.error === 'string' ? data.error : '二次验证失败，请重试。');
      }
      if (typeof data.token !== 'string' || !data.token) throw new Error('二次验证响应无效，请重试。');
      const expiresIn = typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) ? data.expiresIn : 300;
      cachedToken = data.token;
      cachedUntil = Date.now() + Math.max(1, expiresIn) * 1000;
      input.value = '';
      finishing(data.token);
    } catch (failure) {
      submit.disabled = false;
      input.disabled = false;
      setError(failure instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : failure instanceof Error ? failure.message : '二次验证失败，请重试。');
      input.focus();
      input.select();
    }
  });
  return element;
}

export async function requestStepUpToken(): Promise<string | null> {
  const cached = cachedStepUpToken();
  if (cached) return cached;
  installAuthListener();
  if (activePrompt) return activePrompt;
  if (typeof document === 'undefined') return null;
  const element = createDialog();
  const input = element.querySelector<HTMLInputElement>('#step-up-code')!;
  const error = element.querySelector<HTMLElement>('#step-up-error')!;
  const submit = element.querySelector<HTMLButtonElement>('#step-up-submit')!;
  input.value = '';
  input.disabled = false;
  submit.disabled = false;
  error.hidden = true;
  error.textContent = '';
  activePrompt = new Promise<string | null>((resolve) => { resolvePrompt = resolve; });
  if (!element.open) element.showModal();
  input.focus();
  return activePrompt;
}
