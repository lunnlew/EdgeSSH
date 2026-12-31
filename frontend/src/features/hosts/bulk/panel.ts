/**
 * 主机列表批量操作面板（Q3）：打标签 / 改分组 / 批量删除。
 * 按需加载（进入批量模式时才 import），样式与逻辑不占首屏体积。
 */
import './bulk.css';
import type { CloudHost } from '../../../../../src/shared/host-contracts';
import { bulkDeleteHosts, bulkUpdateHosts } from './api';

export { downloadHostsExport } from './api';

export interface HostBulkPanelDependencies {
  root: HTMLElement;
  hosts(): CloudHost[];
  selected(): string[];
  setSelected(ids: string[]): void;
  visibleHostIds(): string[];
  refresh(): Promise<void>;
  notice(message: string): void;
  onSelectionChange(): void;
  exit(): void;
}

function parseTagsInput(value: string): string[] {
  const tags = value.split(',').map((tag) => tag.trim()).filter(Boolean);
  return [...new Set(tags)];
}

function summarizeFailures(failed: Array<{ id: string; reason: string }>): string {
  if (failed.length === 0) return '';
  const first = failed[0];
  return failed.length === 1
    ? `，1 台失败：${first.reason}`
    : `，${failed.length} 台失败（如「${first.reason}」）。`;
}

/** 批量操作栏：进入批量模式时挂载到 #host-bulk-bar，退出或完成操作后卸载。 */
export class HostBulkPanel {
  private readonly bar: HTMLElement;

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: HostBulkPanelDependencies,
  ) {
    this.bar = this.root.querySelector<HTMLElement>('#host-bulk-bar')!;
    this.bar.innerHTML = `
      <div class="host-bulk-bar" role="toolbar" aria-label="批量操作主机">
        <span class="host-bulk-count">已选 <strong data-bulk-count>0</strong> 台</span>
        <button type="button" class="home-text-button" data-bulk-select-all>全选当前筛选</button>
        <button type="button" class="home-text-button" data-bulk-select-none>清空选择</button>
        <label class="host-bulk-field">添加标签<input type="text" data-bulk-tags placeholder="prod,web（逗号分隔，合并到已有标签）" maxlength="256"></label>
        <button type="button" class="home-text-button" data-bulk-tag>打标签</button>
        <label class="host-bulk-field">移动到分组<input type="text" data-bulk-group placeholder="输入分组名称" maxlength="40" list="host-groups"></label>
        <button type="button" class="home-text-button" data-bulk-group-apply>改分组</button>
        <button type="button" class="home-text-button delete" data-bulk-delete>删除所选</button>
        <button type="button" class="home-text-button" data-bulk-done>完成</button>
      </div>`;
    this.bar.querySelector<HTMLButtonElement>('[data-bulk-select-all]')!.addEventListener('click', () => this.selectAll());
    this.bar.querySelector<HTMLButtonElement>('[data-bulk-select-none]')!.addEventListener('click', () => this.selectNone());
    this.bar.querySelector<HTMLButtonElement>('[data-bulk-tag]')!.addEventListener('click', () => void this.applyTags());
    this.bar.querySelector<HTMLButtonElement>('[data-bulk-group-apply]')!.addEventListener('click', () => void this.applyGroup());
    this.bar.querySelector<HTMLButtonElement>('[data-bulk-delete]')!.addEventListener('click', () => void this.deleteSelected());
    this.bar.querySelector<HTMLButtonElement>('[data-bulk-done]')!.addEventListener('click', () => this.deps.exit());
  }

  get isBusy(): boolean { return this.bar.dataset.busy === 'true'; }

  mount(): void {
    this.bar.hidden = false;
    this.renderCount();
  }

  unmount(): void {
    this.bar.hidden = true;
  }

  /** 选中数变化（checkbox 切换、全选/清空）后刷新计数与按钮可用态。 */
  renderCount(): void {
    const count = this.deps.selected().length;
    this.bar.querySelector<HTMLElement>('[data-bulk-count]')!.textContent = String(count);
    for (const selector of ['[data-bulk-tag]', '[data-bulk-group-apply]', '[data-bulk-delete]']) {
      this.bar.querySelector<HTMLButtonElement>(selector)!.disabled = count === 0;
    }
  }

  private setBusy(busy: boolean): void {
    this.bar.dataset.busy = String(busy);
    for (const button of this.bar.querySelectorAll<HTMLButtonElement>('button')) button.disabled = busy;
  }

  private selectAll(): void {
    const current = new Set(this.deps.selected());
    for (const id of this.deps.visibleHostIds()) current.add(id);
    this.deps.setSelected([...current]);
    this.deps.onSelectionChange();
    this.renderCount();
  }

  private selectNone(): void {
    this.deps.setSelected([]);
    this.deps.onSelectionChange();
    this.renderCount();
  }

  private selectedIds(): string[] {
    const ids = this.deps.selected();
    if (ids.length === 0) {
      this.deps.notice('请先选择要操作的主机。');
      return [];
    }
    return ids;
  }

  private async applyTags(): Promise<void> {
    if (this.isBusy) return;
    const ids = this.selectedIds();
    if (ids.length === 0) return;
    const input = this.bar.querySelector<HTMLInputElement>('[data-bulk-tags]')!;
    const tags = parseTagsInput(input.value);
    if (tags.length === 0) {
      this.deps.notice('请输入要添加的标签（逗号分隔）。');
      return;
    }
    this.setBusy(true);
    try {
      const result = await bulkUpdateHosts(ids, { tags });
      this.deps.notice(`已为 ${result.updated} 台主机添加标签${summarizeFailures(result.failed)}`);
      input.value = '';
      await this.deps.refresh();
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : '批量打标签失败，请重试。');
    } finally {
      this.setBusy(false);
      this.renderCount();
    }
  }

  private async applyGroup(): Promise<void> {
    if (this.isBusy) return;
    const ids = this.selectedIds();
    if (ids.length === 0) return;
    const input = this.bar.querySelector<HTMLInputElement>('[data-bulk-group]')!;
    const group = input.value.trim();
    if (!group) {
      this.deps.notice('请输入目标分组名称。');
      return;
    }
    this.setBusy(true);
    try {
      const result = await bulkUpdateHosts(ids, { group });
      this.deps.notice(`已将 ${result.updated} 台主机移动到分组「${group}」${summarizeFailures(result.failed)}`);
      input.value = '';
      await this.deps.refresh();
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : '批量改分组失败，请重试。');
    } finally {
      this.setBusy(false);
      this.renderCount();
    }
  }

  private async deleteSelected(): Promise<void> {
    if (this.isBusy) return;
    const ids = this.selectedIds();
    if (ids.length === 0) return;
    const names = ids.map((id) => this.deps.hosts().find((host) => host.id === id)?.name ?? id);
    if (!confirm(`删除所选 ${ids.length} 台主机（${names.slice(0, 5).join('、')}${names.length > 5 ? ' 等' : ''}）及保存的凭据？此操作不会删除服务器。`)) return;
    this.setBusy(true);
    try {
      const result = await bulkDeleteHosts(ids);
      this.deps.notice(`已删除 ${result.deleted} 台主机${summarizeFailures(result.failed)}`);
      await this.deps.refresh();
      this.deps.exit();
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : '批量删除失败，请重试。');
    } finally {
      this.setBusy(false);
      this.renderCount();
    }
  }
}
