import './security.css';
import { bilingual } from './i18n';
import { getPasskeyAssertion, isPasskeySupported, passkeyErrorMessage, type PasskeyRequestOptionsJSON } from './webauthn';

interface LoginMfaOptions {
  methods: { passkey: boolean; totp: boolean; recovery: boolean };
  challengeId?: string;
  publicKey?: PasskeyRequestOptionsJSON;
}

interface LoginMfaVerifyResult { ok?: boolean; redirect?: string }

async function postJson(path: string, body: unknown): Promise<{ response: Response; data: Record<string, unknown> }> {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data: Record<string, unknown> = {};
  try { data = await response.json() as Record<string, unknown>; } catch { data = {}; }
  return { response, data };
}

function errorMessage(data: Record<string, unknown>, fallback: string): string {
  return typeof data.error === 'string' && data.error ? data.error : fallback;
}

/** 登录二次验证对话框：GitHub OAuth 回调发现账号已注册 Passkey 时，用 Passkey / TOTP / 恢复码完成登录。 */
export async function showLoginMfa(): Promise<void> {
  const host = document.getElementById('dashboard') ?? document.body;
  const element = document.createElement('dialog');
  element.id = 'login-mfa-dialog';
  element.className = 'host-dialog login-mfa-dialog';
  element.setAttribute('aria-labelledby', 'login-mfa-title');
  element.innerHTML = `
    <form id="login-mfa-form" autocomplete="off">
      <div class="dialog-heading"><div><p class="home-eyebrow">SIGN IN VERIFICATION</p><h2 id="login-mfa-title">${bilingual('登录二次验证', 'Sign-in verification')}</h2></div></div>
      <p class="dialog-intro">${bilingual('此账号已启用 Passkey 登录保护。请使用 Passkey、身份验证器中的 6 位动态验证码，或一次性恢复码完成登录。', 'This account is protected by passkey sign-in. Use a passkey, the 6-digit code from your authenticator, or a one-time recovery code to finish signing in.')}</p>
      <div id="login-mfa-methods" hidden>
        <div class="host-form-grid">
          <label class="wide" id="login-mfa-code-field">${bilingual('动态验证码', 'Authenticator code')}<input id="login-mfa-code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="${bilingual('6 位数字', '6 digits')}"></label>
          <label class="wide" id="login-mfa-recovery-field" hidden>${bilingual('恢复码', 'Recovery code')}<input id="login-mfa-recovery-code" maxlength="32" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
        </div>
      </div>
      <p id="login-mfa-message" class="backup-status" role="status" hidden></p>
      <div class="dialog-actions step-up-actions">
        <a class="home-text-button" id="login-mfa-relogin" href="/auth/login">${bilingual('重新登录', 'Sign in again')}</a>
        <button type="button" class="home-text-button" id="login-mfa-recovery-toggle" hidden>${bilingual('使用恢复码', 'Use recovery code')}</button>
        <button type="button" class="home-button" id="login-mfa-passkey" hidden>${bilingual('使用 Passkey', 'Use passkey')}</button>
        <button type="submit" class="home-button primary" id="login-mfa-submit" hidden>${bilingual('验证', 'Verify')}</button>
      </div>
    </form>`;
  host.append(element);
  const form = element.querySelector<HTMLFormElement>('#login-mfa-form')!;
  const methodsWrap = element.querySelector<HTMLElement>('#login-mfa-methods')!;
  const codeField = element.querySelector<HTMLElement>('#login-mfa-code-field')!;
  const recoveryField = element.querySelector<HTMLElement>('#login-mfa-recovery-field')!;
  const codeInput = element.querySelector<HTMLInputElement>('#login-mfa-code')!;
  const recoveryInput = element.querySelector<HTMLInputElement>('#login-mfa-recovery-code')!;
  const message = element.querySelector<HTMLElement>('#login-mfa-message')!;
  const passkeyButton = element.querySelector<HTMLButtonElement>('#login-mfa-passkey')!;
  const recoveryToggle = element.querySelector<HTMLButtonElement>('#login-mfa-recovery-toggle')!;
  const submit = element.querySelector<HTMLButtonElement>('#login-mfa-submit')!;
  const relogin = element.querySelector<HTMLAnchorElement>('#login-mfa-relogin')!;
  let options: LoginMfaOptions = { methods: { passkey: false, totp: false, recovery: false } };
  let mode: 'totp' | 'recovery' = 'totp';
  let busy = false;

  const setMessage = (text: string, tone?: 'success' | 'error'): void => {
    message.textContent = text;
    message.classList.toggle('is-error', tone === 'error');
    message.classList.toggle('is-success', tone === 'success');
    message.hidden = !text;
  };
  const setBusy = (value: boolean): void => {
    busy = value;
    passkeyButton.disabled = value;
    recoveryToggle.disabled = value;
    submit.disabled = value;
    codeInput.disabled = value;
    recoveryInput.disabled = value;
  };
  const applyMode = (next: 'totp' | 'recovery'): void => {
    mode = next;
    const recovery = next === 'recovery';
    codeField.hidden = recovery || !options.methods.totp;
    recoveryField.hidden = !recovery;
    recoveryToggle.textContent = recovery ? bilingual('使用动态验证码', 'Use authenticator code') : bilingual('使用恢复码', 'Use recovery code');
    if (recovery) recoveryInput.focus();
    else if (!codeField.hidden) codeInput.focus();
  };
  const finish = (data: Record<string, unknown>): void => {
    const result = data as LoginMfaVerifyResult;
    const target = typeof result.redirect === 'string' && result.redirect.startsWith('/') && !result.redirect.startsWith('//')
      ? result.redirect
      : '/';
    window.location.href = target;
  };
  const verify = async (body: Record<string, unknown>): Promise<void> => {
    setMessage('');
    setBusy(true);
    try {
      const { response, data } = await postJson('/api/auth/login/verify', body);
      if (!response.ok) {
        setBusy(false);
        setMessage(errorMessage(data, bilingual('验证失败，请重试。', 'Verification failed. Please try again.')), 'error');
        if (response.status === 401 && typeof data.error === 'string' && data.error.includes(bilingual('\u8fc7\u671f', "expired"))) {
          relogin.classList.add('is-emphasis');
        }
        return;
      }
      finish(data);
    } catch {
      setBusy(false);
      setMessage(bilingual('无法连接服务器，请检查网络后重试。', 'Could not reach the server. Check your network and try again.'), 'error');
    }
  };

  element.addEventListener('cancel', (event) => event.preventDefault());
  recoveryToggle.addEventListener('click', () => {
    if (busy) return;
    setMessage('');
    applyMode(mode === 'recovery' ? 'totp' : 'recovery');
  });
  passkeyButton.addEventListener('click', async () => {
    if (busy || !options.challengeId || !options.publicKey) return;
    setMessage('');
    setBusy(true);
    try {
      const credential = await getPasskeyAssertion(options.publicKey);
      const { response, data } = await postJson('/api/auth/login/verify', {
        challengeId: options.challengeId, credential,
      });
      if (!response.ok) {
        setBusy(false);
        setMessage(errorMessage(data, bilingual('Passkey 验证失败，请重试。', 'Passkey verification failed. Please try again.')), 'error');
        return;
      }
      finish(data);
    } catch (error) {
      setBusy(false);
      setMessage(passkeyErrorMessage(error, bilingual('Passkey 验证失败，请重试。', 'Passkey verification failed. Please try again.')), 'error');
    }
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !options.methods.totp && !options.methods.recovery) return;
    if (mode === 'recovery') {
      const recoveryCode = recoveryInput.value.trim();
      if (!recoveryCode) {
        setMessage(bilingual('请输入一次性恢复码。', 'Enter a one-time recovery code.'), 'error');
        recoveryInput.focus();
        return;
      }
      void verify({ recoveryCode });
      return;
    }
    const code = codeInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      setMessage(bilingual('请输入 6 位数字验证码。', 'Enter the 6-digit verification code.'), 'error');
      codeInput.focus();
      return;
    }
    void verify({ code });
  });

  element.showModal();
  try {
    const { response, data } = await postJson('/api/auth/login/options', {});
    if (!response.ok) {
      setMessage(
        response.status === 401
          ? bilingual('登录验证已过期，请点击「重新登录」重新开始。', 'Sign-in verification expired. Click "Sign in again" to restart.')
          : errorMessage(data, bilingual('无法读取二次验证选项，请重试。', 'Could not load verification options. Please try again.')),
        'error',
      );
      return;
    }
    const rawMethods = (data.methods ?? {}) as Partial<LoginMfaOptions['methods']>;
    options = {
      methods: { passkey: Boolean(rawMethods.passkey), totp: Boolean(rawMethods.totp), recovery: Boolean(rawMethods.recovery) },
      ...(typeof data.challengeId === 'string' ? { challengeId: data.challengeId } : {}),
      ...(data.publicKey && typeof data.publicKey === 'object' ? { publicKey: data.publicKey as unknown as PasskeyRequestOptionsJSON } : {}),
    };
    const { passkey, totp, recovery } = options.methods;
    passkeyButton.hidden = !(passkey && isPasskeySupported() && options.challengeId && options.publicKey);
    const hasCodeMethods = totp || recovery;
    methodsWrap.hidden = !hasCodeMethods;
    submit.hidden = !hasCodeMethods;
    recoveryToggle.hidden = !(totp && recovery);
    if (!passkey && !hasCodeMethods) {
      setMessage(bilingual('此账号没有可用的二次验证方式，请点击「重新登录」或联系管理员。', 'No verification methods are available for this account. Click "Sign in again" or contact an administrator.'), 'error');
      return;
    }
    if (!totp && recovery) applyMode('recovery');
    else applyMode('totp');
  } catch {
    setMessage(bilingual('无法连接服务器，请检查网络后重试。', 'Could not reach the server. Check your network and try again.'), 'error');
  }
}
