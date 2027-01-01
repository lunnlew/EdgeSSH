/**
 * 主机列表批量操作面板（Q3）：打标签 / 改分组 / 批量删除。
 * 按需加载（进入批量模式时才 import），样式与逻辑不占首屏体积。
 */
import './bulk.css';
import { bilingual } from '../../../shared/i18n.ts';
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
    ? bilingual(`，1 台失败：${first.reason}`, `, 1 host failed: ${first.reason}`)
    : bilingual(`，${failed.length} 台失败（如「${first.reason}」）。`, `, ${failed.length} hosts failed (e.g. "${first.reason}").`);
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
      <div class="host-bulk-bar" role="toolbar" aria-label="批量操作主机" data-i18n-aria-label-zh="批量操作主机" data-i18n-aria-label-en="Bulk host actions">
        <span class="host-bulk-count"><span data-i18n-zh="已选" data-i18n-en="Selected">已选</span> <strong data-bulk-count>0</strong> <span data-i18n-zh="台" data-i18n-en="host(s)">台</span></span>
        <button type="button" class="home-text-button" data-bulk-select-all><span data-i18n-zh="全选当前筛选" data-i18n-en="Select filtered hosts">全选当前筛选</span></button>
        <button type="button" class="home-text-button" data-bulk-select-none><span data-i18n-zh="清空选择" data-i18n-en="Clear selection">清空选择</span></button>
        <label class="host-bulk-field"><span data-i18n-zh="添加标签" data-i18n-en="Add tags">添加标签</span><input type="text" data-bulk-tags placeholder="prod,web（逗号分隔，合并到已有标签）" data-i18n-placeholder-zh="prod,web（逗号分隔，合并到已有标签）" data-i18n-placeholder-en="prod,web (comma-separated, merged with existing tags)" maxlength="256"></label>
        <button type="button" class="home-text-button" data-bulk-tag><span data-i18n-zh="打标签" data-i18n-en="Add tags">打标签</span></button>
        <label class="host-bulk-field"><span data-i18n-zh="移动到分组" data-i18n-en="Move to group">移动到分组</span><input type="text" data-bulk-group placeholder="输入分组名称" data-i18n-placeholder-zh="输入分组名称" data-i18n-placeholder-en="Enter group name" maxlength="40" list="host-groups"></label>
        <button type="button" class="home-text-button" data-bulk-group-apply><span data-i18n-zh="改分组" data-i18n-en="Change group">改分组</span></button>
        <button type="button" class="home-text-button delete" data-bulk-delete><span data-i18n-zh="删除所选" data-i18n-en="Delete selected">删除所选</span></button>
        <button type="button" class="home-text-button" data-bulk-done><span data-i18n-zh="完成" data-i18n-en="Done">完成</span></button>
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
      this.deps.notice(bilingual('请先选择要操作的主机。', "Select at least one host first."));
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
      this.deps.notice(bilingual('请输入要添加的标签（逗号分隔）。', "Enter tags to add (comma-separated)."));
      return;
    }
    this.setBusy(true);
    try {
      const result = await bulkUpdateHosts(ids, { tags });
      this.deps.notice(bilingual(`已为 ${result.updated} 台主机添加标签${summarizeFailures(result.failed)}`, `Tagged ${result.updated} host(s)${summarizeFailures(result.failed)}`));
      input.value = '';
      await this.deps.refresh();
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : bilingual('批量打标签失败，请重试。', "Failed to tag hosts in bulk. Please try again."));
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
      this.deps.notice(bilingual('请输入目标分组名称。', "Enter a target group name."));
      return;
    }
    this.setBusy(true);
    try {
      const result = await bulkUpdateHosts(ids, { group });
      this.deps.notice(bilingual(`已将 ${result.updated} 台主机移动到分组「${group}」${summarizeFailures(result.failed)}`, `Moved ${result.updated} host(s) to group "${group}"${summarizeFailures(result.failed)}`));
      input.value = '';
      await this.deps.refresh();
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : bilingual('批量改分组失败，请重试。', "Failed to change groups in bulk. Please try again."));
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
    if (!confirm(bilingual(`删除所选 ${ids.length} 台主机（${names.slice(0, 5).join('、')}${names.length > 5 ? ' 等' : ''}）及保存的凭据？此操作不会删除服务器。`, `Delete the selected ${ids.length} host(s) (${names.slice(0, 5).join(', ')}${names.length > 5 ? ', etc.' : ''}) and their saved credentials? This does not delete the servers.`))) return;
    this.setBusy(true);
    try {
      const result = await bulkDeleteHosts(ids);
      this.deps.notice(bilingual(`已删除 ${result.deleted} 台主机${summarizeFailures(result.failed)}`, `Deleted ${result.deleted} host(s)${summarizeFailures(result.failed)}`));
      await this.deps.refresh();
      this.deps.exit();
    } catch (error) {
      this.deps.notice(error instanceof Error ? error.message : bilingual('批量删除失败，请重试。', "Failed to delete hosts in bulk. Please try again."));
    } finally {
      this.setBusy(false);
      this.renderCount();
    }
  }
}
