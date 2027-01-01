import { getLanguage, type Language } from '../shared/i18n.ts';

/** 把当前语言写到 `html` 与所有通用 `data-i18n-*` 节点；懒加载视图挂载后可重复调用。 */
export function applyLanguageAttributes(language: Language = getLanguage(), root: ParentNode = document): void {
  if (root === document || root === document.documentElement) {
    document.documentElement.lang = language;
    document.documentElement.dataset.language = language;
  }

  const query = <T extends HTMLElement>(selector: string): HTMLElement[] => {
    const matches: HTMLElement[] = [];
    if (root instanceof HTMLElement && root.matches(selector)) matches.push(root);
    for (const node of root.querySelectorAll<T>(selector)) matches.push(node);
    return matches;
  };

  // Templates keep the Chinese text as the default fallback and pair it with
  // `data-i18n-zh`/`data-i18n-en` (or only `data-i18n-en`, in which case the
  // Chinese source is captured into `dataset.i18nZh` on first application).
  for (const node of query<HTMLElement>('[data-i18n-en]')) {
    if (node.dataset.i18nZh === undefined) node.dataset.i18nZh = node.textContent ?? '';
    node.textContent = language === 'zh-CN' ? node.dataset.i18nZh : node.dataset.i18nEn!;
  }
  for (const node of query<HTMLElement>('[data-i18n-placeholder-zh][data-i18n-placeholder-en], [data-i18n-placeholder-en]')) {
    if (node.dataset.i18nPlaceholderZh === undefined) node.dataset.i18nPlaceholderZh = node.getAttribute('placeholder') ?? '';
    node.setAttribute('placeholder', language === 'zh-CN' ? node.dataset.i18nPlaceholderZh : node.dataset.i18nPlaceholderEn!);
  }
  for (const node of query<HTMLElement>('[data-i18n-aria-label-zh][data-i18n-aria-label-en], [data-i18n-aria-label-en]')) {
    if (node.dataset.i18nAriaLabelZh === undefined) node.dataset.i18nAriaLabelZh = node.getAttribute('aria-label') ?? '';
    node.setAttribute('aria-label', language === 'zh-CN' ? node.dataset.i18nAriaLabelZh : node.dataset.i18nAriaLabelEn!);
  }
  for (const node of query<HTMLElement>('[data-i18n-title-zh][data-i18n-title-en], [data-i18n-title-en]')) {
    if (node.dataset.i18nTitleZh === undefined) node.dataset.i18nTitleZh = node.getAttribute('title') ?? '';
    node.setAttribute('title', language === 'zh-CN' ? node.dataset.i18nTitleZh : node.dataset.i18nTitleEn!);
  }
  for (const node of query<HTMLElement>('[data-i18n-content-zh][data-i18n-content-en], [data-i18n-content-en]')) {
    if (node.dataset.i18nContentZh === undefined) node.dataset.i18nContentZh = node.getAttribute('content') ?? '';
    node.setAttribute('content', language === 'zh-CN' ? node.dataset.i18nContentZh : node.dataset.i18nContentEn!);
  }

  const toggle = root === document ? document.getElementById('language-toggle') : null;
  if (toggle) {
    const toggleLabel = language === 'zh-CN' ? '切换到英文' : 'Switch to Chinese';
    toggle.dataset.language = language;
    toggle.setAttribute('aria-label', toggleLabel);
    toggle.title = toggleLabel;
  }
}
