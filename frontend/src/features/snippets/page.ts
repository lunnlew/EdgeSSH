import { SnippetStore } from './store';
import type { Snippet } from '../../../../src/accounts/snippet-data';
import { SnippetEditor } from './editor';
import { SnippetList } from './list';
import { SnippetPanel } from './panel';
import './page.css';
import { snippetsPageTemplate } from './view';

export class Snippets {
  readonly page = document.createElement('section');
  private readonly store = new SnippetStore();

  constructor(container: HTMLElement, use: (snippet: Snippet) => void, openTerminal: () => void, openLibrary: () => void) {
    const editor = new SnippetEditor(this.store);
    this.page.id = 'snippets-page';
    this.page.className = 'snippet-page snippet-surface';
    this.page.hidden = true;
    this.page.setAttribute('aria-labelledby', 'snippets-heading');
    this.page.innerHTML = snippetsPageTemplate();
    this.page.querySelector('.snippet-open-terminal')!.addEventListener('click', openTerminal);
    this.page.append(new SnippetList(this.store, editor).root);
    new SnippetPanel(container, this.store, editor, use, openLibrary);
    window.addEventListener('edgessh:language-change', () => { if (!this.page.hidden) void this.store.load(true); });
  }

  show(): void {
    this.page.hidden = false; void this.store.load(true);
    this.page.querySelector<HTMLElement>('h1')!.focus();
  }

  hide(): void { this.page.hidden = true; }
  load(): void { void this.store.load(true); }
  clear(): void { this.store.clear(); }
}
