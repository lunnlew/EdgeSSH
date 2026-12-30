# 移动端触控终端（M-2）

工作台终端在粗指针设备（手机、平板触屏）上新增独立的虚拟按键区，并把软键盘弹出/收起与 `visualViewport` 同步到终端尺寸。桌面与键鼠设备行为完全不变：虚拟按键区不渲染，布局与 PTY 尺寸逻辑保持原样。

## 虚拟按键区

- **入口与形态**：终端工具条下方新增 `#terminal-mobile-keys` 按键区（`role="toolbar"`，带中英文 aria-label），仅在 `@media (pointer: coarse)` 时以 4 列网格显示；包含 Esc、Tab、Ctrl、Alt 与 ↑↓←→ 八个按键。非粗指针设备保持 `display: none`。
- **虚拟修饰键**：Ctrl/Alt 是「下一次输入」开关——点亮（`aria-pressed="true"`）后下一次按键以组合键发送，随后自动复位。方向键组合发送标准参数序列（Ctrl+← 为 `\x1b[1;5D`、Alt+↑ 为 `\x1b[1;3A`、Ctrl+Alt+方向键为参数 7），普通字符按 Ctrl/Alt 控制字符规则转义（如 Ctrl+C 发送 `\x03`）；Esc/Tab 直接发送 `\x1b`/`\x09`。
- **与桌面工具条共用一套状态机**：移动按键与既有的 `data-terminal-modifier`/`data-terminal-key` 按钮共享同一个修饰键状态与发送逻辑（`createTerminalTools`），两侧修饰键互相同步，不会出现两份独立状态。
- **触控目标与安全区**：所有触控按键不小于 44×44px（`min-width/min-height: 44px`），`touch-action: manipulation` 消除双击缩放延迟；按键区底部预留 `env(safe-area-inset-bottom)`，键盘区自身 `user-select: none`，但不影响终端输出与命令编辑器的文本选择。

## visualViewport 同步

- 监听 `window.visualViewport` 的 `resize` 与 `scroll` 事件；仅粗指针设备在可视视口收缩（软键盘弹出）时，把可视高度写入 `--visual-viewport-height` 自定义属性，`html`/`body`/`#app` 高度随之收缩，并触发终端重新 fit、同步 PTY 行列（行列按新的可视高度重算）。
- 键盘收起后清除该自定义属性，PTY 行列随之还原；视口尺寸没有实际变化时不会重复触发 resize。
- `frontend/index.html` 的 viewport meta 追加 `interactive-widget=resizes-content`，与该属性配合，让软键盘挤压的是应用内容高度而不是被固定布局视口掩盖。
- 桌面（fine pointer）不设置 `--visual-viewport-height`，也不改变原有高度/布局行为；`fit` 的重算只在尺寸确实变化时发生。

## 防误触与手势边界

- **不触发下拉刷新**：粗指针下 `html`/`body`/`#app` 设置 `overscroll-behavior-y: none`。
- **滚动不外溢**：终端区、快捷键栏、命令编辑器、事件流与连接面板设置 `overscroll-behavior: contain`，滚动到边界不会把手势传染给页面。
- **保留必要的触摸滚动**：终端区与 xterm 视口 `touch-action: pan-y`，纵向滚动与文本选择仍然可用；快捷键栏 `touch-action: pan-x`，横向滑动只滚动按键栏本身，不会引起页面纵向滚动或下拉刷新；页面不产生横向溢出。

## 实现位置

- 前端模板与样式：`frontend/src/features/workspace/workspace-main-view.ts`（按键区模板）、`frontend/src/styles/workspace.css`（粗指针样式与触控边界）
- 按键状态机与视口同步：`frontend/src/features/terminal/tools.ts`、`frontend/src/features/workspace/terminal-ui.ts`
- 测试：`tests/browser/mobile-terminal.spec.ts`（`@terminal @mobile @critical` 标签）
