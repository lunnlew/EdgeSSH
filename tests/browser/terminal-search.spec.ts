import { test, expect, type Page } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

async function openConnectedTerminal(page: Page) {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-search-toggle')).toBeVisible();
  await expect.poll(() => fixture.calls.findLast((call) => call.type === 'resize')?.cols).toBeGreaterThan(20);
  return fixture;
}

test('终端搜索支持匹配计数、上下跳转、大小写和快捷键', { tag: ['@terminal', '@critical'] }, async ({ page }) => {
  const fixture = await openConnectedTerminal(page);
  fixture.sshSockets.at(-1)!.send(Buffer.from('needle one\r\nNEEDLE two\r\nneedle three\r\nbeta\r\n'));
  const rows = page.locator('#terminal .xterm-rows');
  await expect(rows).toContainText('needle three');

  const toggle = page.locator('#terminal-search-toggle');
  const search = page.locator('#terminal-search');
  const input = search.locator('#terminal-search-input');
  const count = search.locator('#terminal-search-count');
  await expect(search).toBeHidden();
  await toggle.click();
  await expect(search).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(input).toBeFocused();

  await input.fill('needle');
  await expect(count).toHaveText(/^[123] \/ 3$/);
  const first = await count.textContent();
  await input.press('Enter');
  await expect.poll(() => count.textContent()).not.toBe(first);
  await search.locator('#terminal-search-prev').click();
  await expect(count).toHaveText(first!);

  const caseButton = search.locator('#terminal-search-case');
  await caseButton.click();
  await expect(caseButton).toHaveAttribute('aria-pressed', 'true');
  await expect(count).toHaveText(/^[12] \/ 2$/);
  await caseButton.click();
  await expect(count).toHaveText(/^[123] \/ 3$/);

  await input.fill('does-not-exist');
  await expect(count).toHaveText('无结果');
  await expect(count).toHaveClass(/\bempty\b/);
  await input.press('Escape');
  await expect(search).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused();

  const inputCalls = () => fixture.calls.filter((call) => call.type === 'input').length;
  const before = inputCalls();
  await page.keyboard.press('Control+Shift+F');
  await expect(search).toBeVisible();
  await expect(input).toBeFocused();
  expect(inputCalls()).toBe(before);
  await input.fill('NEEDLE');
  await expect(count).toHaveText(/^[123] \/ 3$/);
  await search.locator('#terminal-search-close').click();
  await expect(search).toBeHidden();
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused();
});

test('终端搜索插件在首次打开搜索时才下载', { tag: '@terminal' }, async ({ page }) => {
  const addonRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('addon-search')) addonRequests.push(request.url());
  });
  const fixture = await openConnectedTerminal(page);
  fixture.sshSockets.at(-1)!.send(Buffer.from('needle one\r\n'));
  const rows = page.locator('#terminal .xterm-rows');
  await expect(rows).toContainText('needle one');
  expect(addonRequests).toHaveLength(0);

  await page.locator('#terminal-search-toggle').click();
  const search = page.locator('#terminal-search');
  await expect(search).toBeVisible();
  await expect.poll(() => addonRequests.length).toBeGreaterThan(0);
  const input = search.locator('#terminal-search-input');
  await input.fill('needle');
  await expect(search.locator('#terminal-search-count')).toHaveText('1 / 1');
});

test('终端字号可增减、重置并在刷新后保留', { tag: '@terminal' }, async ({ page }) => {
  await openConnectedTerminal(page);
  const decrease = page.locator('#terminal-font-decrease');
  const increase = page.locator('#terminal-font-increase');
  const reset = page.locator('#terminal-font-reset');
  const fontSize = () => page.locator('#terminal .xterm-rows').evaluate((node) => getComputedStyle(node).fontSize);

  await expect(reset).toHaveText('13');
  await expect(decrease).toBeEnabled();
  await expect(reset).toBeDisabled();
  expect(await fontSize()).toBe('13px');

  await increase.click();
  await expect(reset).toHaveText('14');
  await expect(reset).toBeEnabled();
  await expect(decrease).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.terminalFontSize'))).toBe('14');
  await expect.poll(fontSize).toBe('14px');

  await reset.click();
  await expect(reset).toHaveText('13');
  await expect(reset).toBeDisabled();
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.terminalFontSize'))).toBe('13');
  await expect.poll(fontSize).toBe('13px');

  await increase.click();
  await increase.click();
  await expect(reset).toHaveText('15');
  await page.reload();
  expect(await page.evaluate(() => localStorage.getItem('workers-webssh.terminalFontSize'))).toBe('15');
  await page.locator('#rail-files').click();
  await expect(reset).toHaveText('15');
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect.poll(fontSize).toBe('15px');
});
