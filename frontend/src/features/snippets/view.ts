export function snippetsPageTemplate(): string {
  return `<header class="snippet-page-heading"><span class="snippet-symbol" aria-hidden="true">{ }</span>
      <div><p>YOUR COMMAND LIBRARY</p><h1 id="snippets-heading" tabindex="-1"><span data-i18n-zh="代码片段" data-i18n-en="Snippets">代码片段</span></h1>
      <p><span data-i18n-zh="把常用命令留在手边，不必每次从头输入。" data-i18n-en="Keep common commands at hand; no need to retype them each time.">把常用命令留在手边，不必每次从头输入。</span></p></div>
      <button type="button" class="snippet-open-terminal"><span data-i18n-zh="打开 SSH 终端 ↗" data-i18n-en="Open SSH terminal ↗">打开 SSH 终端 ↗</span></button></header>`;
}
