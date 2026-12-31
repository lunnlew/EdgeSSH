import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';

const fingerprint = `SHA256:${'A'.repeat(43)}`;

function host(overrides: Record<string, unknown> = {}) {
  return {
    id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 22, username: 'root',
    group: '测试主机', authMethod: 'password', initialCommand: '', termType: 'xterm-256color',
    encoding: 'utf-8', fingerprint: '', location: null, system: null, hasCredential: true, updatedAt: 1,
    ...overrides,
  };
}

async function apiRoutes(page: Page, target: Record<string, unknown>, credentials: Record<string, string> = { password: 'test-only-password' }) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [target] } });
    if (path === '/api/hosts/status' && route.request().method() === 'POST') return route.fulfill({ json: { results: {} } });
    if (path.endsWith('/credentials')) return route.fulfill({ json: credentials });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId: crypto.randomUUID() } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { available: false, trustedAvailable: true } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    return route.fulfill({ json: {} });
  });
}

async function terminalFixture(page: Page, onMessage: (ws: WebSocketRoute, message: any) => void) {
  const connections: any[] = [];
  const responses: any[] = [];
  const sockets: WebSocketRoute[] = [];
  await apiRoutes(page, host());
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return;
      const message = JSON.parse(raw);
      if (message.type === 'connect') connections.push(message);
      if (message.type === 'auth_response') responses.push(message);
      onMessage(ws, message);
    });
  });
  await page.goto('/');
  await expect(page.locator('#host-list')).toContainText('Tokyo production');
  return { connections, responses, sockets };
}

test('主终端通过共享对话框完成多轮 keyboard-interactive 验证', { tag: '@auth' }, async ({ page }) => {
  const f = await terminalFixture(page, (ws, message) => {
    if (message.type === 'connect') {
      ws.send(JSON.stringify({ type: 'status', event: 'auth_interactive' }));
      ws.send(JSON.stringify({
        type: 'auth_prompt', id: 'mfa-1', name: 'MFA', instruction: '请输入动态验证码',
        prompts: [{ text: 'Verification code: ', echo: false }],
      }));
    } else if (message.type === 'auth_response' && message.id === 'mfa-1') {
      ws.send(JSON.stringify({
        type: 'auth_prompt', id: 'mfa-2', name: 'MFA', instruction: '请输入备用码与 PIN',
        prompts: [{ text: 'Backup code: ', echo: true }, { text: 'PIN: ', echo: false }],
      }));
    } else if (message.type === 'auth_response' && message.id === 'mfa-2') {
      ws.send(JSON.stringify({ type: 'ready' }));
    }
  });

  await page.locator('.connect-host').first().click();
  const dialog = page.locator('#auth-prompt-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#auth-prompt-title')).toHaveText('MFA');
  await expect(dialog.locator('#auth-prompt-target')).toContainText('192.0.2.10');
  await expect(dialog.locator('#auth-prompt-description')).toHaveText('请输入动态验证码');
  const code = dialog.getByLabel('Verification code: ');
  await expect(code).toHaveAttribute('type', 'password');
  await code.fill('123456');
  await dialog.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(() => f.responses.length).toBe(1);
  expect(f.responses[0]).toEqual({ type: 'auth_response', id: 'mfa-1', responses: ['123456'] });

  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#auth-prompt-description')).toHaveText('请输入备用码与 PIN');
  const backup = dialog.getByLabel('Backup code: ');
  const pin = dialog.getByLabel('PIN: ');
  await expect(backup).toHaveAttribute('type', 'text');
  await expect(pin).toHaveAttribute('type', 'password');
  await backup.fill('backup-code');
  await pin.fill('9999');
  await dialog.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(() => f.responses.length).toBe(2);
  expect(f.responses[1]).toEqual({ type: 'auth_response', id: 'mfa-2', responses: ['backup-code', '9999'] });
  await expect(dialog).toBeHidden();
  await expect(page.locator('#connect-button')).toHaveAttribute('data-action', 'disconnect');
});

test('取消主终端交互验证会向服务端发送 cancelled 并显示失败原因', { tag: '@auth' }, async ({ page }) => {
  const f = await terminalFixture(page, (ws, message) => {
    if (message.type === 'connect') {
      ws.send(JSON.stringify({
        type: 'auth_prompt', id: 'cancel-1', name: '', instruction: '',
        prompts: [{ text: 'OTP: ', echo: false }],
      }));
    } else if (message.type === 'auth_response' && message.cancelled) {
      ws.send(JSON.stringify({
        type: 'error', event: 'read_error', retryable: false,
        message: 'SSH keyboard-interactive authentication was cancelled or timed out',
      }));
    }
  });

  await page.locator('.connect-host').first().click();
  const dialog = page.locator('#auth-prompt-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#auth-prompt-title')).toHaveText('SSH 需要额外验证');
  await dialog.getByRole('button', { name: '取消连接', exact: true }).click();
  await expect.poll(() => f.responses.length).toBe(1);
  expect(f.responses[0]).toEqual({ type: 'auth_response', id: 'cancel-1', cancelled: true });
  await expect(dialog).toBeHidden();
  await expect(page.locator('#event-log')).toContainText('SSH 交互验证已取消或超时');
  await expect(page.locator('#connect-button')).toHaveAttribute('data-action', 'connect');
});

test('连接测试在共享对话框中提交交互验证后报告认证成功', { tag: '@auth' }, async ({ page }) => {
  const responses: any[] = [];
  const connections: any[] = [];
  const keychainId = '00000000-0000-4000-8000-000000000099';
  const target = host({ authMethod: 'publickey', keychainId });
  await apiRoutes(page, target, { keychainId });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'connect') {
        connections.push(message);
        ws.send(JSON.stringify({
          type: 'auth_prompt', hop: 'target', id: 'test-1', name: 'MFA', instruction: 'Enter one-time code',
          prompts: [{ text: 'OTP: ', echo: false }],
        }));
      } else if (message.type === 'auth_response') {
        responses.push(message);
        if (!message.cancelled) ws.send(JSON.stringify({ type: 'ready' }));
      }
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const hostDialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await hostDialog.getByRole('button', { name: '测试连接', exact: true }).click();
  const prompt = page.locator('#auth-prompt-dialog');
  await expect(prompt).toBeVisible();
  await expect(prompt.locator('#auth-prompt-target')).toHaveText('192.0.2.10:22');
  await prompt.getByLabel('OTP: ').fill('654321');
  await prompt.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(() => responses.length).toBe(1);
  expect(responses[0]).toEqual({ type: 'auth_response', id: 'test-1', responses: ['654321'] });
  await expect(hostDialog.locator('#host-form-error')).toContainText('SSH 认证成功');
  expect(connections[0]).toMatchObject({ mode: 'forward', keychainId });
  await expect(prompt).toBeHidden();
});

test('取消连接测试的交互验证后恢复按钮并提示已取消', { tag: '@auth' }, async ({ page }) => {
  const responses: any[] = [];
  const keychainId = '00000000-0000-4000-8000-000000000099';
  const target = host({ authMethod: 'publickey', keychainId });
  await apiRoutes(page, target, { keychainId });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'connect') {
        ws.send(JSON.stringify({
          type: 'auth_prompt', id: 'test-cancel', name: 'MFA', instruction: '',
          prompts: [{ text: 'OTP: ', echo: false }],
        }));
      } else if (message.type === 'auth_response') responses.push(message);
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const hostDialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await hostDialog.getByRole('button', { name: '测试连接', exact: true }).click();
  const prompt = page.locator('#auth-prompt-dialog');
  await expect(prompt).toBeVisible();
  await prompt.getByRole('button', { name: '取消连接', exact: true }).click();
  await expect.poll(() => responses.length).toBe(1);
  expect(responses[0]).toEqual({ type: 'auth_response', id: 'test-cancel', cancelled: true });
  await expect(hostDialog.locator('#host-form-error')).toContainText('交互式验证已取消');
  await expect(hostDialog.getByRole('button', { name: '测试连接', exact: true })).toBeEnabled();
  await expect(prompt).toBeHidden();
});

test('端口转发连接在启动预览前通过共享对话框完成交互验证', { tag: '@auth' }, async ({ page }) => {
  const sessionId = 'a'.repeat(64);
  const rule = { id: 'rule-trusted', name: '开发服务', hostId: 'alpha', port: 8080, mode: 'trusted', updatedAt: 1 };
  const calls: Array<Record<string, any>> = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host({ fingerprint })] } });
    if (path === '/api/hosts/status' && route.request().method() === 'POST') return route.fulfill({ json: { results: {} } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [rule] } });
    if (path.endsWith('/credentials')) return route.fulfill({ json: { password: 'test-only-password' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId } });
    if (path === '/api/forwarding' && route.request().method() === 'POST') {
      return route.fulfill({ json: { url: `http://127.0.0.1:5173/_forward/${sessionId}/`, expiresAt: Date.now() + 3600000 } });
    }
    if (path === '/api/forwarding' && route.request().method() === 'DELETE') {
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/forwarding') {
      return route.fulfill({ json: new URL(route.request().url()).searchParams.has('session') ? { active: false } : { available: true } });
    }
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      calls.push(message);
      if (message.type === 'connect') {
        ws.send(JSON.stringify({
          type: 'auth_prompt', hop: 'target', id: 'forward-1', name: 'MFA', instruction: 'Forward verification',
          prompts: [{ text: 'OTP: ', echo: false }],
        }));
      } else if (message.type === 'auth_response' && !message.cancelled) {
        ws.send(JSON.stringify({ type: 'ready' }));
      }
    });
  });
  await page.goto('/');
  await page.locator('#rail-forward').click();
  await page.getByRole('button', { name: '选择规则 开发服务' }).click();
  await page.locator('.forward-page input[name="trusted"]').check();
  await page.locator('.forward-card button[type="submit"]').click();
  const prompt = page.locator('#auth-prompt-dialog');
  await expect(prompt).toBeVisible();
  await expect(prompt.locator('#auth-prompt-target')).toHaveText('Tokyo production (192.0.2.10)');
  await prompt.getByLabel('OTP: ').fill('112233');
  await prompt.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(() => calls.find((call) => call.type === 'auth_response')?.responses).toEqual(['112233']);
  await expect(page.locator('[data-preview-link]')).toHaveAttribute('href', `http://127.0.0.1:5173/_forward/${sessionId}/`);
  await expect(prompt).toBeHidden();
});
