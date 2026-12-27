const hookedSanitizers = new WeakSet<object>();

/** 按需加载 marked 与 DOMPurify，并把远端 Markdown 清理成安全的预览 HTML。 */
export async function renderMarkdownPreview(content: string): Promise<string> {
  const [{ marked }, purifyModule] = await Promise.all([import('marked'), import('dompurify')]);
  const DOMPurify = purifyModule.default;
  if (!hookedSanitizers.has(DOMPurify)) {
    hookedSanitizers.add(DOMPurify);
    DOMPurify.addHook('afterSanitizeAttributes', (node: Node) => {
      if (!(node instanceof Element)) return;
      if (node.tagName === 'A') {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
      if (node.tagName === 'IMG') {
        node.setAttribute('loading', 'lazy');
        node.setAttribute('referrerpolicy', 'no-referrer');
      }
    });
  }
  const raw = await marked.parse(content);
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'select', 'textarea', 'iframe', 'object', 'embed', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style'],
    ALLOW_DATA_ATTR: false,
  });
}
