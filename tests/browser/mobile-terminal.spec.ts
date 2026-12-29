import { test, expect } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

test('visualViewport 变化触发终端 resize 并同步 PTY 行列', { tag: ['@terminal', '@mobile', '@critical'] }, async ({ page }) => {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-tools')).toBeVisible();

  const resizes = () => fixture.calls.filter((call) => call.type === 'resize');
  await expect.poll(() => resizes().length).toBeGreaterThan(0);
  const baseline = resizes().at(-1)!;
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);

  // 模拟软键盘弹出：布局视口不变，仅 visualViewport 收缩。
  const beforeShrink = resizes().length;
  const expectedHeight = await page.evaluate(() => {
    const keyboardHeight = innerHeight - 220;
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: keyboardHeight, writable: true });
    visualViewport.dispatchEvent(new Event('resize'));
    return `${keyboardHeight}px`;
  });
  await expect.poll(() => resizes().length).toBeGreaterThan(beforeShrink);
  if (coarse) {
    await expect.poll(() => resizes().at(-1)?.rows ?? 0).toBeLessThan(baseline.rows);
    expect(resizes().at(-1)?.cols).toBe(baseline.cols);
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--visual-viewport-height'))).toBe(expectedHeight);
  }

  // 键盘收起后恢复尺寸，PTY 行列随之还原。
  const beforeRestore = resizes().length;
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: innerHeight, writable: true });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await expect.poll(() => resizes().length).toBeGreaterThan(beforeRestore);
  if (coarse) {
    await expect.poll(() => resizes().at(-1)?.rows ?? 0).toBe(baseline.rows);
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--visual-viewport-height'))).toBe('');
  }
});

test('粗指针下虚拟修饰键与方向键可直接点按，触控区不小于 44px', { tag: ['@terminal', '@mobile', '@critical'] }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', '只核验粗指针触控面板');
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect(page.locator('#terminal-tools')).toBeVisible();

  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
  const pad = page.locator('#terminal-mobile-keys');
  await expect(pad).toBeVisible();
  const keys = ['esc', 'tab', 'ctrl', 'alt', 'up', 'down', 'left', 'right'];
  for (const key of keys) {
    const selector = ['ctrl', 'alt'].includes(key)
      ? `[data-mobile-terminal-modifier="${key}"]`
      : `[data-mobile-terminal-key="${key}"]`;
    const button = pad.locator(selector);
    await expect(button).toBeVisible();
    await expect(button).toBeInViewport();
    const box = (await button.boundingBox())!;
    expect(box.width, `${key} width`).toBeGreaterThanOrEqual(44);
    expect(box.height, `${key} height`).toBeGreaterThanOrEqual(44);
  }

  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data);
  const start = inputs().length;
  await pad.locator('[data-mobile-terminal-key="esc"]').tap();
  await pad.locator('[data-mobile-terminal-key="tab"]').tap();
  await pad.locator('[data-mobile-terminal-modifier="ctrl"]').tap();
  await expect(pad.locator('[data-mobile-terminal-modifier="ctrl"]')).toHaveAttribute('aria-pressed', 'true');
  await pad.locator('[data-mobile-terminal-key="left"]').tap();
  await expect(pad.locator('[data-mobile-terminal-modifier="ctrl"]')).toHaveAttribute('aria-pressed', 'false');
  await pad.locator('[data-mobile-terminal-modifier="alt"]').tap();
  await pad.locator('[data-mobile-terminal-key="up"]').tap();
  await pad.locator('[data-mobile-terminal-key="down"]').tap();
  await pad.locator('[data-mobile-terminal-key="right"]').tap();
  expect(inputs().slice(start)).toEqual(['\x1b', '\x09', '\x1b[1;5D', '\x1b[1;3A', '\x1b[B', '\x1b[C']);
});

test('触摸手势保持滚动与选择可用，不触发下拉刷新且不影响桌面布局', { tag: ['@terminal', '@mobile', '@critical'] }, async ({ page, context }, testInfo) => {
  await fileFixture(page, { noHosts: true });
  await page.locator('#files-terminal').click();
  await page.locator('#panel-toggle').click();
  await expect(page.locator('#connection-panel')).not.toHaveClass(/open/);
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  expect(coarse).toBe(testInfo.project.name === 'mobile');

  const styles = await page.evaluate(() => ({
    htmlOverscroll: getComputedStyle(document.documentElement).overscrollBehaviorY,
    bodyOverscroll: getComputedStyle(document.body).overscrollBehaviorY,
    keyScrollTouch: getComputedStyle(document.querySelector('.terminal-key-scroll')!).touchAction,
    keyScrollOverscroll: getComputedStyle(document.querySelector('.terminal-key-scroll')!).overscrollBehavior,
    terminalTouch: getComputedStyle(document.querySelector('.terminal-stage .xterm-viewport')!).touchAction,
    keyTouch: getComputedStyle(document.querySelector('.terminal-mobile-keys .terminal-key')!).touchAction,
    mobileKeysDisplay: getComputedStyle(document.querySelector('#terminal-mobile-keys')!).display,
  }));
  expect(styles.mobileKeysDisplay).toBe(coarse ? 'grid' : 'none');
  expect(styles.keyTouch).toBe('manipulation');
  if (coarse) {
    expect(styles.htmlOverscroll).toBe('none');
    expect(styles.bodyOverscroll).toBe('none');
    expect(styles.keyScrollTouch).toBe('pan-x');
    expect(styles.keyScrollOverscroll).toBe('contain');
    expect(styles.terminalTouch).toBe('pan-y');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 横向触摸滑动快捷键栏：应滚动按键栏，而不是触发页面下拉刷新或纵向滚动。
    const bar = await page.locator('.terminal-key-scroll').boundingBox();
    expect(bar).not.toBeNull();
    const y = Math.round(bar!.y + bar!.height / 2);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 250, y, id: 1 }] });
    for (const x of [220, 180, 140, 100, 60, 30]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] });
      await page.waitForTimeout(20);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => page.locator('.terminal-key-scroll').evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    // 文本选择仍可用（命令编辑器与终端输出不被 user-select: none 阻断）。
    const editor = page.locator('#command-editor-input');
    await editor.fill('edgessh mobile selection');
    await editor.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 7));
    expect(await editor.evaluate((element: HTMLTextAreaElement) => element.value.slice(element.selectionStart, element.selectionEnd))).toBe('edgessh');
  } else {
    expect(styles.keyScrollTouch).toBe('auto');
  }
});
