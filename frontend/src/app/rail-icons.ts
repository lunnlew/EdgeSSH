import { Bot, Clock, KeyRound, Layers, createElement } from 'lucide';

/** 首页侧栏图标：独立懒加载 chunk，只打包 4 个静态图标，避免动态导入整个 lucide 包。 */
export function mountRailIcons(root: HTMLElement): void {
  root.querySelector('#rail-keychain')?.prepend(createElement(KeyRound));
  root.querySelector('#rail-agent-cli')?.prepend(createElement(Bot));
  root.querySelector('#rail-batch')?.prepend(createElement(Layers));
  root.querySelector('#rail-scheduled')?.prepend(createElement(Clock));
}
