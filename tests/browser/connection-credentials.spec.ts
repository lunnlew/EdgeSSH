import { test, expect, type Page } from '@playwright/test';

const keyId = '00000000-0000-4000-8000-000000000099';
const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-only-encrypted-key\n-----END OPENSSH PRIVATE KEY-----';
const passphrase = 'test-only-host-passphrase';
const fingerprint = `SHA256:${'A'.repeat(43)}`;
const changedFingerprint = `SHA256:${'B'.repeat(43)}`;
const expectedHostKeyMismatch = '主机密钥指纹与已保存的指纹不一致。';
const expectedClosedBeforeReady = 'SSH 连接在完成前被关闭（代码 1000）。';
type Credentials = { privateKey?: string; keychainId?: string; keyPassphrase?: string; certificate?: string };

async function fixture(page: Page, credentials: Credentials = { keychainId: keyId, keyPassphrase: passphrase },
  result: 'ready' | 'changed-key' | 'closed' | 'certificate-key' = 'ready',
  connection: { hostCaKey?: string; jump?: any } = {}) {
  const host = {
    id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 22, username: 'deploy',
    group: '测试主机', authMethod: 'publickey', keychainId: credentials.keychainId,
    ...(credentials.certificate ? { certificate: credentials.certificate } : {}),
    ...(connection.hostCaKey ? { hostCaKey: connection.hostCaKey } : {}),
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: result === 'changed-key' ? fingerprint : '',
    ...(connection.jump ? { jump: connection.jump } : {}),
    location: null, system: null, hasCredential: true, updatedAt: 1,
  };
  const connections: any[] = [];
  const decisions: any[] = [];
  const writes: any[] = [];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    if (path === '/api/hosts' && method === 'GET') return route.fulfill({ json: { hosts: [host] } });
    if (path === '/api/hosts/status' && method === 'POST') {
      const ids = (route.request().postDataJSON() as { ids?: string[] } | null)?.ids ?? [];
      const results = Object.fromEntries(ids.map((id) => [id, {
        status: 'online', scope: 'target', host: host.host, port: host.port, checkedAt: Date.now(), latencyMs: 12,
      }]));
      return route.fulfill({ json: { results } });
    }
    if (path.endsWith('/jump-credentials')) {
      const hop = Number(url.searchParams.get('hop') ?? 0);
      return route.fulfill({ json: hop === 0 ? { password: 'outer-jump-pass' } : { password: 'inner-jump-pass' } });
    }
    if (path.endsWith('/credentials')) return route.fulfill({ json: credentials });
    if (path.startsWith('/api/hosts') && (method === 'POST' || method === 'PUT')) {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { host } });
    }
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [{ id: keyId, name: 'Saved key', publicKey: '', fingerprint, updatedAt: 1 }] } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test-ticket', sessionId: crypto.randomUUID() } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { available: false, trustedAvailable: true } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    return route.fulfill({ json: {} });
  });
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'connect') {
        connections.push(message);
        if (result === 'closed') { void ws.close({ code: 1000 }); return; }
        if (result === 'changed-key') {
          ws.send(JSON.stringify({ type: 'host_key', trusted: false, fingerprint: changedFingerprint, expectedFingerprint: fingerprint }));
        } else if (result === 'certificate-key') {
          ws.send(JSON.stringify({
            type: 'host_key', trusted: true, verifiedBy: 'certificate',
            fingerprint: changedFingerprint, keyType: 'ssh-ed25519-cert-v01@openssh.com',
          }));
          ws.send(JSON.stringify({ type: 'ready' }));
        } else ws.send(JSON.stringify({ type: 'ready' }));
      } else if (message.type === 'host_key_decision') {
        decisions.push(message);
        if (message.accept) ws.send(JSON.stringify({ type: 'ready' }));
      }
    });
  });
  await page.goto('/');
  await expect(page.locator('#host-list')).toContainText(host.name);
  return { connections, decisions, writes };
}

test('从密钥链切换到填写私钥后，测试与保存使用同一份新凭据', { tag: ['@connection', '@critical'] }, async ({ page }) => {
  const f = await fixture(page);
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await dialog.locator('[name="authMethod"]').selectOption('publickey');
  await dialog.locator('[name="privateKey"]').fill(privateKey);
  await dialog.locator('[name="keyPassphrase"]').fill('replacement-passphrase');
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(dialog.locator('#host-form-error')).toContainText('SSH 认证成功');
  expect(f.connections[0]).toMatchObject({ privateKey, keyPassphrase: 'replacement-passphrase' });
  expect(f.connections[0].keychainId).toBeUndefined();
  await dialog.getByRole('button', { name: '加密保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(f.writes[0]).toMatchObject({ privateKey, keyPassphrase: 'replacement-passphrase' });
  expect(f.writes[0].keychainId).toBeUndefined();
});

for (const credential of [{ privateKey }, { keychainId: keyId }]) {
  test(`编辑${credential.keychainId ? '密钥链' : '直接私钥'}主机时，留空测试沿用已保存的口令`, { tag: '@connection' }, async ({ page }) => {
    const f = await fixture(page, { ...credential, keyPassphrase: passphrase });
    await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
    const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
    await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
    await expect(dialog.locator('#host-form-error')).toContainText('SSH 认证成功');
    expect(f.connections[0]).toMatchObject({ ...credential, keyPassphrase: passphrase });
    expect(f.writes).toHaveLength(0);
  });
}

test('快速连接成功后保存私钥口令，改用无口令私钥时明确清除旧口令', { tag: '@connection' }, async ({ page }) => {
  const f = await fixture(page);
  await page.locator('#quick-connect').click();
  await page.locator('#host').fill('192.0.2.20');
  await page.getByRole('radio', { name: '私钥', exact: true }).check();
  await page.locator('#private-key').fill(privateKey);
  await page.locator('#key-passphrase').fill(passphrase);
  await page.locator('#connect-button').click();
  await expect.poll(() => f.writes.length).toBe(1);
  expect(f.connections[0]).toMatchObject({ privateKey, keyPassphrase: passphrase });
  expect(f.writes[0]).toMatchObject({ privateKey, keyPassphrase: passphrase });

  await page.locator('#panel-toggle').click();
  await page.locator('#connect-button').click();
  await expect(page.locator('#connect-button')).toHaveAttribute('data-action', 'connect');
  await page.locator('#private-key').fill(privateKey.replace('encrypted-key', 'unencrypted-key'));
  await page.locator('#key-passphrase').fill('');
  await page.locator('#connect-button').click();
  await expect.poll(() => f.writes.length).toBe(2);
  expect(f.writes[1].keyPassphrase).toBe('');
});

test('主机与快速连接都支持附加 SSH 用户证书，编辑时回填并随测试/保存提交', { tag: '@connection' }, async ({ page }) => {
  const certificate = 'ssh-ed25519-cert-v01@openssh.com AAAAC3NzaC1lZDI1NTE5AAAAIEdgeSSHTestOnly-cert test';
  const f = await fixture(page, { keychainId: keyId, certificate });
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await expect(dialog.locator('[name="certificate"]')).toHaveValue(certificate);
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(dialog.locator('#host-form-error')).toContainText('SSH 认证成功');
  expect(f.connections[0]).toMatchObject({ keychainId: keyId, certificate });
  await dialog.getByRole('button', { name: '加密保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(f.writes[0]).toMatchObject({ keychainId: keyId, certificate });

  await page.locator('#quick-connect').click();
  await page.locator('#host').fill('192.0.2.21');
  await page.getByRole('radio', { name: '私钥', exact: true }).check();
  await page.locator('#private-key').fill(privateKey);
  await page.locator('#certificate').fill(certificate);
  await page.locator('#connect-button').click();
  await expect.poll(() => f.writes.length).toBe(2);
  expect(f.connections[1]).toMatchObject({ privateKey, certificate });
  expect(f.writes[1]).toMatchObject({ privateKey, certificate });
});

test('连接测试拒绝与填写指纹不符的主机，不继续认证', { tag: '@connection' }, async ({ page }) => {
  const f = await fixture(page, { keychainId: keyId }, 'changed-key');
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(dialog.locator('#host-form-error')).toContainText(expectedHostKeyMismatch);
  expect(f.connections[0].expectedFingerprint).toBe(fingerprint);
  expect(f.decisions.some((message) => message.accept)).toBe(false);
});

test('主机与快速连接支持主机 CA 公钥并接受 CA 验证的主机证书', { tag: '@connection' }, async ({ page }) => {
  const hostCaKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEdgeSSHTestOnlyhostca';
  const f = await fixture(page, { keychainId: keyId }, 'certificate-key', { hostCaKey });
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await expect(dialog.locator('[name="hostCaKey"]')).toHaveValue(hostCaKey);
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(dialog.locator('#host-form-error')).toContainText('SSH 认证成功');
  expect(f.connections[0]).toMatchObject({ keychainId: keyId, hostCaKey });
  await expect(page.locator('#host-key-dialog')).not.toHaveAttribute('open', '');
  await dialog.getByRole('button', { name: '加密保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(f.writes[0]).toMatchObject({ keychainId: keyId, hostCaKey });

  await page.locator('#quick-connect').click();
  await page.locator('#host').fill('192.0.2.22');
  await page.getByRole('radio', { name: '私钥', exact: true }).check();
  await page.locator('#private-key').fill(privateKey);
  await page.locator('details.advanced-options summary').click();
  await page.locator('#host-ca-key').fill(hostCaKey);
  await page.locator('#connect-button').click();
  await expect.poll(() => f.writes.length).toBe(2);
  expect(f.connections[1]).toMatchObject({ privateKey, hostCaKey });
  expect(f.writes[1]).toMatchObject({ privateKey, hostCaKey });
  await expect(page.locator('#metric-host-key')).toHaveAttribute('title', changedFingerprint);
  await expect(page.locator('#host-key-dialog')).not.toHaveAttribute('open', '');
});

test('主机编辑支持多跳 ProxyJump 链：回填每跳凭据、逐跳新增并在保存时保持嵌套结构', { tag: '@connection' }, async ({ page }) => {
  const outerFingerprint = `SHA256:${'D'.repeat(43)}`;
  const innerFingerprint = `SHA256:${'E'.repeat(43)}`;
  const jump = {
    host: 'jump.example.com', port: 22, username: 'outer', authMethod: 'password',
    fingerprint: outerFingerprint, hasCredential: true,
    jump: {
      host: '10.0.0.6', port: 2223, username: 'inner', authMethod: 'password',
      fingerprint: innerFingerprint, hasCredential: true,
    },
  };
  const f = await fixture(page, { keychainId: keyId }, 'ready', { jump });
  const badge = page.locator('.host-row .host-jump-badge');
  await expect(badge).toHaveText('经 2 跳');
  await expect(badge).toHaveAttribute('title', /outer@jump\.example\.com:22 → inner@10\.0\.0\.6:2223 → deploy@192\.0\.2\.10:22/);
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  const rows = dialog.locator('#jump-upstream-hops [data-jump-hop]');
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0).locator('[data-hop-field="host"]')).toHaveValue('10.0.0.6');
  await expect(rows.nth(0).locator('[data-hop-field="port"]')).toHaveValue('2223');
  await expect(rows.nth(0).locator('[data-hop-field="username"]')).toHaveValue('inner');
  await expect(rows.nth(0).locator('[data-hop-field="password"]')).toHaveValue('inner-jump-pass');
  await expect(dialog.locator('[name="jumpHost"]')).toHaveValue('jump.example.com');
  await expect(dialog.locator('[name="jumpPassword"]')).toHaveValue('outer-jump-pass');
  await expect(dialog.locator('#jump-chain-route')).toContainText('Worker');
  await expect(dialog.locator('#jump-chain-route')).toContainText('#2 内网');
  await expect(dialog.locator('#jump-chain-route')).toContainText('内网目标');
  await expect(dialog.locator('.jump-target-note')).toContainText('内网目标请填写私网 IP');

  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(dialog.locator('#host-form-error')).toContainText('SSH 认证成功');
  expect(f.connections[0].jump).toMatchObject({
    host: 'jump.example.com', port: 22, password: 'outer-jump-pass', expectedFingerprint: outerFingerprint,
    jump: { host: '10.0.0.6', port: 2223, password: 'inner-jump-pass', expectedFingerprint: innerFingerprint },
  });

  await dialog.locator('#add-jump-hop').click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1).locator('[data-hop-label]')).toHaveText('#3');
  await expect(dialog.locator('#jump-chain-route')).toContainText('#3 内网');
  await rows.nth(1).locator('[data-hop-field="host"]').fill('10.0.0.7');
  await rows.nth(1).locator('[data-hop-field="port"]').fill('2224');
  await rows.nth(1).locator('[data-hop-field="username"]').fill('third');
  await rows.nth(1).locator('[data-hop-field="authMethod"]').selectOption('password');
  await rows.nth(1).locator('[data-hop-field="password"]').fill('third-jump-pass');
  await dialog.getByRole('button', { name: '加密保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(f.writes[0].jump).toMatchObject({
    host: 'jump.example.com', port: 22, password: 'outer-jump-pass',
    jump: {
      host: '10.0.0.6', port: 2223, password: 'inner-jump-pass',
      jump: { host: '10.0.0.7', port: 2224, password: 'third-jump-pass' },
    },
  });
  expect(f.writes[0].jump.jump.jump.jump).toBeUndefined();
});

test('连接测试在认证前正常关闭时立即报告失败并恢复按钮', { tag: '@connection' }, async ({ page }) => {
  await fixture(page, { keychainId: keyId }, 'closed');
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑主机', exact: true });
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(dialog.locator('#host-form-error')).toContainText(expectedClosedBeforeReady);
  await expect(dialog.getByRole('button', { name: '测试连接', exact: true })).toBeEnabled();
});

test('复制连接链接只含预填参数，打开后停留在工作台表单且不自动连接', { tag: '@connection' }, async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { (window as any).__copiedConnectionLink = value; } },
    });
  });
  const f = await fixture(page);
  await page.locator('#quick-connect').click();
  await page.locator('#host').fill('192.0.2.20');
  await page.locator('#port').fill('2222');
  await page.locator('#username').fill('deploy');
  await page.locator('#password').fill('must-not-be-shared');
  await page.locator('#share-link').click();
  await expect.poll(() => page.evaluate(() => (window as any).__copiedConnectionLink)).toContain('/workspace?');

  const copied = await page.evaluate(() => (window as any).__copiedConnectionLink) as string;
  const link = new URL(copied);
  expect(link.pathname).toBe('/workspace');
  expect(link.searchParams.get('host')).toBe('192.0.2.20');
  expect(link.searchParams.get('port')).toBe('2222');
  expect(link.searchParams.get('username')).toBe('deploy');
  expect(link.searchParams.get('term')).toBe('xterm-256color');
  expect(link.searchParams.has('password')).toBe(false);
  expect(link.searchParams.has('command')).toBe(false);

  const connectionsBefore = f.connections.length;
  await page.goto(copied);
  await expect(page.locator('body')).toHaveAttribute('data-route', 'workspace');
  await expect(page).toHaveURL(/\/workspace\?/);
  await expect(page.locator('#host')).toHaveValue('192.0.2.20');
  await expect(page.locator('#port')).toHaveValue('2222');
  await expect(page.locator('#username')).toHaveValue('deploy');
  await expect(page.locator('#password')).toHaveValue('');
  expect(f.connections.length).toBe(connectionsBefore);
});
