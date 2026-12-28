/**
 * 转发规则面板的纯状态机：规则列表、加载代际（竞态）、错误、选择与保存互斥。
 * 不触碰 DOM / localStorage / 网络，由 ForwardRuleController 驱动。
 */
export const FORWARD_RULE_SESSION_KEY = 'edgessh.forwarding-rule';

export interface ForwardRule {
  id: string;
  name: string;
  hostId: string;
  port: number;
  mode: 'trusted' | 'isolated';
  updatedAt: number;
}

export class ForwardRulesState {
  private rulesValue: ForwardRule[] = [];
  private loadingValue = false;
  private errorValue = '';
  private generationValue = 0;
  private selectedIdValue?: string;
  private editingIdValue?: string;
  private savingValue = false;

  get rules(): readonly ForwardRule[] {
    return this.rulesValue;
  }

  get loading(): boolean {
    return this.loadingValue;
  }

  get error(): string {
    return this.errorValue;
  }

  get generation(): number {
    return this.generationValue;
  }

  get selectedId(): string | undefined {
    return this.selectedIdValue;
  }

  get editingId(): string | undefined {
    return this.editingIdValue;
  }

  get saving(): boolean {
    return this.savingValue;
  }

  /** 开始一次加载并返回代际号；只有最新代际的结果会被接受。 */
  beginLoad(): number {
    const generation = ++this.generationValue;
    this.loadingValue = true;
    this.errorValue = '';
    return generation;
  }

  /** 当前代际的加载成功；过期代际返回 false 且不改动状态。 */
  resolveLoad(generation: number, rules: ForwardRule[]): boolean {
    if (generation !== this.generationValue) return false;
    this.rulesValue = rules;
    return true;
  }

  /** 当前代际的加载失败：记录错误；过期代际忽略。 */
  rejectLoad(generation: number, message: string): boolean {
    if (generation !== this.generationValue) return false;
    this.errorValue = message;
    return true;
  }

  /** 结束加载：仅当前代际允许清掉 loading 标志。 */
  finishLoad(generation: number): boolean {
    if (generation !== this.generationValue) return false;
    this.loadingValue = false;
    return true;
  }

  /** 重置（连接断开 / 切换主机）：作废在途加载并清空选择与错误。 */
  reset(): void {
    this.generationValue++;
    this.rulesValue = [];
    this.errorValue = '';
    this.selectedIdValue = undefined;
  }

  selectedRule(): ForwardRule | undefined {
    return this.rulesValue.find((rule) => rule.id === this.selectedIdValue);
  }

  selectedRuleForMode(mode: ForwardRule['mode']): ForwardRule | undefined {
    return this.rulesValue.find((item) => item.id === this.selectedIdValue && item.mode === mode);
  }

  select(id: string | undefined): void {
    this.selectedIdValue = id;
  }

  clearSelection(): void {
    this.selectedIdValue = undefined;
  }

  setEditingId(id: string | undefined): void {
    this.editingIdValue = id;
  }

  beginSaving(): void {
    this.savingValue = true;
  }

  endSaving(): void {
    this.savingValue = false;
  }

  setError(message: string): void {
    this.errorValue = message;
  }

  /** 保存成功：更新/前置规则并选中它（同一 id 不重复）。 */
  applySavedRule(rule: ForwardRule): void {
    this.rulesValue = [rule, ...this.rulesValue.filter((item) => item.id !== rule.id)];
    this.selectedIdValue = rule.id;
  }

  /** 删除成功：移除规则，选中项被删时清空选择。 */
  removeRule(id: string): void {
    this.rulesValue = this.rulesValue.filter((item) => item.id !== id);
    if (this.selectedIdValue === id) this.selectedIdValue = undefined;
  }
}
