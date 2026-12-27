export function snippetsPageTemplate(): string {
  return `<header class="snippet-page-heading"><span class="snippet-symbol" aria-hidden="true">{ }</span>
      <div><p>YOUR COMMAND LIBRARY</p><h1 id="snippets-heading" tabindex="-1">代码片段</h1>
      <p>把常用命令留在手边，不必每次从头输入。</p></div>
      <button type="button" class="snippet-open-terminal">打开 SSH 终端 ↗</button></header>`;
}
