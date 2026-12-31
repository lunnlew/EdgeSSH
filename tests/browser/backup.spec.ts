import { test, expect, type Page } from '@playwright/test';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

const host = {
  id: 'alpha', name: 'Alpha host', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', keychainId: 'key-old', certificate: 'ssh-ed25519-cert host-cert',
  initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
  fingerprint: `SHA256:${'A'.repeat(43)}`, hostCaKey: 'ssh-ed25519 CAKEY demo',
  sessionPlacement: 'apac', system: null,
  jump: {
    host: '203.0.113.20', port: 2222, username: 'bastion', authMethod: 'publickey',
    keychainId: 'key-old', certificate: 'ssh-ed25519-cert jump-cert', fingerprint: `SHA256:${'B'.repeat(43)}`,
    hasCredential: true,
    jump: {
      host: '203.0.113.21', port: 22, username: 'inner', authMethod: 'password',
      fingerprint: `SHA256:${'C'.repeat(43)}`, hasCredential: true,
    },
  },
  location: null, hasCredential: true, updatedAt: Date.now(),
};

interface WriteCapture { method: string; path: string; search: string; body: Record<string, unknown> | null }

async function backupFixture(page: Page, writes: WriteCapture[], requests: string[]) {
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    requests.push(`${method} ${path}${url.search}`);
    if (method !== 'GET' && method !== 'HEAD' && path !== '/api/hosts/status') {
      let body: Record<string, unknown> | null = null;
      try { body = request.postDataJSON() as Record<string, unknown>; } catch { body = null; }
      writes.push({ method, path, search: url.search, body });
    }
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/hosts/status' && method === 'POST') {
      return route.fulfill({ json: { results: {} } });
    }
    if (path === '/api/hosts' && method === 'GET') {
      const restored = writes.some((write) => write.path === '/api/hosts' && write.method === 'POST');
      return route.fulfill({ json: { hosts: restored ? [...hostsAfterRestore()] : [host] } });
    }
    if (path === '/api/hosts' && method === 'POST') {
      return route.fulfill({ json: { host: { id: 'new-host-1' } } });
    }
    if (path === '/api/hosts/alpha/credentials') {
      return route.fulfill({ json: { keychainId: 'key-old', certificate: 'ssh-ed25519-cert host-cert' } });
    }
    if (path === '/api/hosts/alpha/jump-credentials') {
      if (url.searchParams.get('hop') === '1') return route.fulfill({ json: { password: 'jump-secret' } });
      return route.fulfill({ json: { keychainId: 'key-old', certificate: 'ssh-ed25519-cert jump-cert' } });
    }
    if (path === '/api/keychain' && method === 'GET') {
      return route.fulfill({ json: { keys: [{ id: 'key-old', name: 'Deploy key' }] } });
    }
    if (path === '/api/keychain' && method === 'POST') {
      return route.fulfill({ json: { key: { id: 'new-key-1', name: 'Imported key' } } });
    }
    if (path === '/api/keychain/key-old/private-key') {
      return route.fulfill({ json: { privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nDEMO\n-----END OPENSSH PRIVATE KEY-----\n', passphrase: 'key-pass' } });
    }
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    if (path === '/api/mesh/config') return route.fulfill({ json: { enabled: false } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  await expect(page.locator('#host-list')).toContainText(host.name);
}

function hostsAfterRestore() {
  return [{ ...host, id: 'new-host-1', name: 'Restored Host', keychainId: undefined, jump: undefined }];
}

function cliBackup(payload: Record<string, unknown>, passphrase: string): string {
  const plaintext = Buffer.from(JSON.stringify({
    format: 'edgessh-backup-data', version: 1, exportedAt: new Date().toISOString(), ...payload,
  }), 'utf8');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('edgessh-backup:v1'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return JSON.stringify({
    format: 'edgessh-backup', version: 1, createdAt: new Date().toISOString(),
    kdf: { name: 'scrypt', N: 32768, r: 8, p: 1, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') },
    ciphertext: ciphertext.toString('base64'),
  }, null, 2);
}

function nodeDecrypt(text: string, passphrase: string): any {
  const envelope = JSON.parse(text);
  const key = scryptSync(passphrase, Buffer.from(envelope.kdf.salt, 'base64'), 32, {
    N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
  });
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.cipher.iv, 'base64'));
  decipher.setAAD(Buffer.from('edgessh-backup:v1'));
  decipher.setAuthTag(Buffer.from(envelope.cipher.tag, 'base64'));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final(),
  ]).toString('utf8'));
}

function restoredBackup(passphrase: string): string {
  return cliBackup({
    hosts: [{
      name: 'Restored Host', group: '导入', host: '192.0.2.77', port: 22, username: 'ops', authMethod: 'publickey',
      keychainId: 'old-key', certificate: 'ssh-ed25519-cert imported-host', initialCommand: '',
      termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
      jump: {
        host: '203.0.113.30', port: 22, username: 'jump', authMethod: 'publickey', keychainId: 'old-key',
        fingerprint: '',
        jump: {
          host: '203.0.113.31', port: 22, username: 'jump2', authMethod: 'password', password: 'jump-secret', fingerprint: '',
        },
      },
    }],
    keychain: [{
      id: 'old-key', name: 'Imported key',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nIMPORTED\n-----END OPENSSH PRIVATE KEY-----\n',
      passphrase: 'key-pass', certificate: 'ssh-ed25519-cert imported-key',
    }],
  }, passphrase);
}

test('网页端加密导出与恢复：本地加解密、顺序写入、重映射密钥链且不上传备份口令', { tag: '@backup' }, async ({ page }) => {
  const writes: WriteCapture[] = [];
  const requests: string[] = [];
  await backupFixture(page, writes, requests);

  const exportPassphrase = 'browser backup pass 2026';
  const restorePassphrase = 'restore backup pass 2026';
  await page.locator('#open-backup').click();
  const dialog = page.getByRole('dialog', { name: '备份与恢复' });
  await expect(dialog).toBeVisible();

  await page.locator('#backup-export-passphrase').fill(exportPassphrase);
  await page.locator('#backup-export-confirm').fill('browser backup pass 2027');
  await page.locator('#backup-export-button').click();
  await expect(page.locator('#backup-export-status')).toContainText('两次输入的口令不一致');
  expect(writes).toHaveLength(0);

  await page.locator('#backup-export-confirm').fill(exportPassphrase);
  const exportStart = requests.length;
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#backup-export-button').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^edgessh-backup-\d{4}-\d{2}-\d{2}T.*\.json$/);
  const path = await download.path();
  expect(path).toBeTruthy();
  const text = readFileSync(path!, 'utf8');
  await expect(page.locator('#backup-export-status')).toContainText('已导出 1 台主机、1 个密钥链密钥');
  await expect(page.locator('#backup-export-passphrase')).toHaveValue('');

  const envelope = JSON.parse(text);
  expect(envelope.format).toBe('edgessh-backup');
  expect(envelope.version).toBe(1);
  expect(envelope.kdf).toMatchObject({ name: 'scrypt', N: 32768, r: 8, p: 1 });
  expect(envelope.cipher.name).toBe('aes-256-gcm');
  expect(text).not.toContain('Alpha host');
  expect(text).not.toContain('key-secret');
  const exported = nodeDecrypt(text, exportPassphrase);
  expect(exported.keychain).toEqual([{
    id: 'key-old', name: 'Deploy key',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nDEMO\n-----END OPENSSH PRIVATE KEY-----\n',
    passphrase: 'key-pass',
  }]);
  expect(exported.hosts).toHaveLength(1);
  expect(exported.hosts[0]).toMatchObject({
    name: 'Alpha host', host: '192.0.2.10', port: 2222, username: 'deploy', authMethod: 'publickey',
    keychainId: 'key-old', certificate: 'ssh-ed25519-cert host-cert',
    fingerprint: `SHA256:${'A'.repeat(43)}`, hostCaKey: 'ssh-ed25519 CAKEY demo', sessionPlacement: 'apac',
  });
  expect(exported.hosts[0].jump).toMatchObject({
    host: '203.0.113.20', authMethod: 'publickey', keychainId: 'key-old',
    jump: { host: '203.0.113.21', authMethod: 'password', password: 'jump-secret' },
  });
  expect(requests.slice(exportStart)).toEqual([
    'GET /api/keychain',
    'POST /api/keychain/key-old/private-key',
    'GET /api/hosts',
    'POST /api/hosts/alpha/credentials',
    'POST /api/hosts/alpha/jump-credentials',
    'POST /api/hosts/alpha/jump-credentials?hop=1',
  ]);

  const dryRunBackup = restoredBackup(restorePassphrase);
  await page.locator('#backup-import-file').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(dryRunBackup, 'utf8'),
  });
  await page.locator('#backup-import-passphrase').fill(restorePassphrase);
  await page.locator('#backup-import-dry-run').check();
  const dryRunStart = requests.length;
  await page.locator('#backup-import-button').click();
  await expect(page.locator('#backup-import-status')).toContainText('校验通过：备份包含 1 台主机、1 个密钥链密钥（未写入）');
  expect(requests.slice(dryRunStart)).toEqual([]);
  expect(writes.filter((write) => write.path === '/api/keychain' || write.path === '/api/hosts')).toHaveLength(0);

  await page.locator('#backup-import-dry-run').uncheck();
  await expect(page.locator('#backup-import-passphrase')).toHaveValue('');
  await page.locator('#backup-import-passphrase').fill(restorePassphrase);
  const restoreStart = requests.length;
  await page.locator('#backup-import-button').click();
  await expect(page.locator('#backup-import-status')).toContainText('已恢复 1 台主机、1 个密钥链密钥');
  await expect(page.locator('#host-list')).toContainText('Restored Host');
  const keychainWrite = writes.find((write) => write.path === '/api/keychain' && write.method === 'POST');
  expect(keychainWrite?.body).toEqual({
    name: 'Imported key',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nIMPORTED\n-----END OPENSSH PRIVATE KEY-----\n',
    passphrase: 'key-pass', certificate: 'ssh-ed25519-cert imported-key',
  });
  const hostWrite = writes.find((write) => write.path === '/api/hosts' && write.method === 'POST');
  expect(hostWrite?.body).toMatchObject({
    name: 'Restored Host', host: '192.0.2.77', authMethod: 'publickey', keychainId: 'new-key-1',
    certificate: 'ssh-ed25519-cert imported-host',
    jump: {
      host: '203.0.113.30', keychainId: 'new-key-1',
      jump: { host: '203.0.113.31', authMethod: 'password', password: 'jump-secret' },
    },
  });
  expect(hostWrite?.body).not.toHaveProperty('id');
  expect(keychainWrite?.body).not.toHaveProperty('id');
  expect(requests.slice(restoreStart).slice(0, 3)).toEqual([
    'POST /api/keychain', 'POST /api/hosts', 'GET /api/hosts',
  ]);
  expect(requests.filter((entry) => entry === 'POST /api/keychain')).toHaveLength(1);
  expect(requests.filter((entry) => entry === 'POST /api/hosts')).toHaveLength(1);
  const serializedRequests = JSON.stringify(writes);
  expect(serializedRequests).not.toContain(exportPassphrase);
  expect(serializedRequests).not.toContain(restorePassphrase);
  await expect(page.locator('#backup-import-passphrase')).toHaveValue('');
});
