/** 全局提示：入口通用外壳持有提示区域，首页与懒加载工作台共用。 */
export function showToast(
  message: string,
  kind: 'info' | 'error' = 'info',
  region: HTMLElement | null = document.getElementById('toast-region'),
): void {
  if (!region) return;
  const item = document.createElement('div');
  item.className = `toast${kind === 'error' ? ' error' : ''}`;
  item.textContent = message;
  region.append(item);
  window.setTimeout(() => item.remove(), 4_500);
}
