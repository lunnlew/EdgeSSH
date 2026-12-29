import './security.css';
import { getPasskeyAssertion, isPasskeySupported, passkeyErrorMessage } from './webauthn';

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

async function postStepUp(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch('/api/security/step-up', {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data: Record<string, unknown> = {};
  try { data = await response.json() as Record<string, unknown>; } catch { data = {}; }
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('auth-required'));
    throw new Error(typeof data.error === 'string' ? data.error : '二次验证失败，请重试。');
  }
  if (typeof data.token !== 'string' || !data.token) throw new Error('二次验证响应无效，请重试。');
  return data;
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
      <p class="dialog-intro">此操作需要二次验证。可输入身份验证器中的 6 位验证码、使用已注册的 Passkey，或输入一次性恢复码；通过后 5 分钟内的敏感操作无需重复输入。</p>
      <div class="host-form-grid">
        <label class="wide" id="step-up-code-field">验证码<input id="step-up-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字"></label>
        <label class="wide" id="step-up-recovery-field" hidden>恢复码<input id="step-up-recovery-code" maxlength="32" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
      </div>
      <p id="step-up-error" class="backup-status" role="status" hidden></p>
      <div class="dialog-actions step-up-actions">
        <button type="button" class="home-text-button" id="step-up-recovery-toggle">使用恢复码</button>
        <button type="button" class="home-button" id="step-up-passkey" hidden>使用 Passkey</button>
        <button type="button" class="home-button" id="step-up-cancel">取消</button>
        <button type="submit" class="home-button primary" id="step-up-submit">验证</button>
      </div>
    </form>`;
  const host = document.getElementById('dashboard') ?? document.body;
  host.append(element);
  dialog = element;
  const form = element.querySelector<HTMLFormElement>('#step-up-form')!;
  const input = element.querySelector<HTMLInputElement>('#step-up-code')!;
  const recoveryInput = element.querySelector<HTMLInputElement>('#step-up-recovery-code')!;
  const codeField = element.querySelector<HTMLElement>('#step-up-code-field')!;
  const recoveryField = element.querySelector<HTMLElement>('#step-up-recovery-field')!;
  const error = element.querySelector<HTMLElement>('#step-up-error')!;
  const submit = element.querySelector<HTMLButtonElement>('#step-up-submit')!;
  const cancel = element.querySelector<HTMLButtonElement>('#step-up-cancel')!;
  const passkeyButton = element.querySelector<HTMLButtonElement>('#step-up-passkey')!;
  const recoveryToggle = element.querySelector<HTMLButtonElement>('#step-up-recovery-toggle')!;
  element.dataset.mode = 'totp';
  const isRecoveryMode = () => element.dataset.mode === 'recovery';
  if (isPasskeySupported()) passkeyButton.hidden = false;
  const setError = (message: string) => {
    error.textContent = message;
    error.classList.toggle('is-error', Boolean(message));
    error.hidden = !message;
  };
  const setBusy = (busy: boolean) => {
    submit.disabled = busy;
    cancel.disabled = busy;
    input.disabled = busy;
    recoveryInput.disabled = busy;
    passkeyButton.disabled = busy;
    recoveryToggle.disabled = busy;
  };
  const applyMode = (recovery: boolean) => {
    element.dataset.mode = recovery ? 'recovery' : 'totp';
    codeField.hidden = recovery;
    recoveryField.hidden = !recovery;
    recoveryToggle.textContent = recovery ? '使用动态验证码' : '使用恢复码';
    if (recovery) recoveryInput.focus();
    else input.focus();
  };
  const finishing = (token: string | null) => {
    if (element.open) element.close();
    setBusy(false);
    const resolve = resolvePrompt;
    resolvePrompt = null;
    activePrompt = null;
    resolve?.(token);
  };
  const acceptToken = (data: Record<string, unknown>, keepInputs = false) => {
    const expiresIn = typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) ? data.expiresIn : 300;
    cachedToken = data.token as string;
    cachedUntil = Date.now() + Math.max(1, expiresIn) * 1000;
    if (!keepInputs) {
      input.value = '';
      recoveryInput.value = '';
    }
    finishing(cachedToken);
  };
  cancel.addEventListener('click', () => { if (!submit.disabled) finishing(null); });
  element.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!submit.disabled) finishing(null);
  });
  element.addEventListener('click', (event) => {
    if (event.target === element && !submit.disabled) finishing(null);
  });
  recoveryToggle.addEventListener('click', () => {
    setError('');
    applyMode(!isRecoveryMode());
  });
  passkeyButton.addEventListener('click', async () => {
    if (submit.disabled) return;
    setBusy(true);
    setError('');
    try {
      const optionsResponse = await fetch('/api/security/step-up/passkey/options', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      let optionsData: Record<string, unknown> = {};
      try { optionsData = await optionsResponse.json() as Record<string, unknown>; } catch { optionsData = {}; }
      if (!optionsResponse.ok) {
        throw new Error(typeof optionsData.error === 'string' ? optionsData.error : '无法获取 Passkey 验证选项。');
      }
      if (typeof optionsData.challengeId !== 'string' || !optionsData.publicKey) throw new Error('Passkey 验证选项无效。');
      const credential = await getPasskeyAssertion(optionsData.publicKey as any);
      const data = await postStepUp({ challengeId: optionsData.challengeId, credential });
      acceptToken(data);
    } catch (failure) {
      setBusy(false);
      setError(passkeyErrorMessage(failure, 'Passkey 验证失败，请重试。'));
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    setError('');
    if (isRecoveryMode()) {
      const recoveryCode = recoveryInput.value.trim();
      if (!recoveryCode) {
        setError('请输入一次性恢复码。');
        recoveryInput.focus();
        return;
      }
      setBusy(true);
      try {
        acceptToken(await postStepUp({ recoveryCode }));
      } catch (failure) {
        setBusy(false);
        setError(failure instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : failure instanceof Error ? failure.message : '二次验证失败，请重试。');
        recoveryInput.focus();
        recoveryInput.select();
      }
      return;
    }
    const code = input.value.trim();
    if (!/^\d{6}$/.test(code)) {
      setError('请输入 6 位数字验证码。');
      input.focus();
      return;
    }
    setBusy(true);
    try {
      acceptToken(await postStepUp({ code }));
    } catch (failure) {
      setBusy(false);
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
  const recoveryInput = element.querySelector<HTMLInputElement>('#step-up-recovery-code')!;
  const error = element.querySelector<HTMLElement>('#step-up-error')!;
  const submit = element.querySelector<HTMLButtonElement>('#step-up-submit')!;
  const cancel = element.querySelector<HTMLButtonElement>('#step-up-cancel')!;
  const passkeyButton = element.querySelector<HTMLButtonElement>('#step-up-passkey')!;
  const recoveryToggle = element.querySelector<HTMLButtonElement>('#step-up-recovery-toggle')!;
  const codeField = element.querySelector<HTMLElement>('#step-up-code-field')!;
  const recoveryField = element.querySelector<HTMLElement>('#step-up-recovery-field')!;
  input.value = '';
  recoveryInput.value = '';
  input.disabled = false;
  recoveryInput.disabled = false;
  submit.disabled = false;
  cancel.disabled = false;
  passkeyButton.disabled = false;
  recoveryToggle.disabled = false;
  element.dataset.mode = 'totp';
  codeField.hidden = false;
  recoveryField.hidden = true;
  recoveryToggle.textContent = '使用恢复码';
  error.hidden = true;
  error.textContent = '';
  activePrompt = new Promise<string | null>((resolve) => { resolvePrompt = resolve; });
  if (!element.open) element.showModal();
  input.focus();
  return activePrompt;
}
