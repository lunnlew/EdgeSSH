import { createMeshNode, deleteMeshNode, getMeshNodeStatus, meshConfig } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import type { CloudHost } from '../../../../src/shared/host-contracts';
import type { HostEditorDom } from './editor-dom';

export interface HostMeshHost {
  dom: HostEditorDom;
  editing(): CloudHost | undefined;
  isBusy(): boolean;
  setBusy(busy: boolean): void;
}

/** Mesh 入网向导：可用性探测、节点创建、轮询上线与清理。 */
export class HostMeshOnboarding {
  private available = false;
  private nodeId: string | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private ipValue: string | null = null;
  private originIpValue: string | null = null;

  constructor(private readonly host: HostMeshHost) {}

  get ip(): string | null { return this.ipValue; }
  get originIp(): string | null { return this.originIpValue; }

  async loadAvailability(): Promise<void> {
    try {
      const { enabled } = await meshConfig();
      this.available = enabled;
    } catch {
      this.available = false;
    }
    this.updateModeOptions();
  }

  reset(): void {
    this.stopPoll();
    this.nodeId = null;
    this.ipValue = null;
    this.originIpValue = null;
    const { dom } = this.host;
    dom.get<HTMLTextAreaElement>('#mesh-command').value = '';
    dom.get('#mesh-command-field').hidden = true;
    dom.get('#copy-mesh-command').hidden = true;
    dom.get('#cleanup-mesh-node').hidden = true;
    dom.get('#create-mesh-node').hidden = false;
    const status = dom.get('#mesh-status');
    status.hidden = true;
    status.textContent = '';
    status.classList.remove('is-success');
  }

  showStatus(message: string, ok = false): void {
    const node = this.host.dom.get('#mesh-status');
    node.textContent = message;
    node.classList.toggle('is-success', ok);
    node.hidden = false;
  }

  updateModeOptions(): void {
    const { dom } = this.host;
    const select = dom.field('onboardingMode') as HTMLSelectElement;
    const meshOption = select.querySelector<HTMLOptionElement>('option[value="mesh"]');
    const meshAllowed = this.available && !this.host.editing();
    if (meshOption) {
      meshOption.hidden = !meshAllowed;
      meshOption.disabled = !meshAllowed;
    }
    if (!meshAllowed && select.value === 'mesh') select.value = 'direct';
    dom.get('#cloud-mode-field').hidden = false;
  }

  updateFields(): void {
    const { dom } = this.host;
    const mesh = this.available && dom.field('onboardingMode').value === 'mesh' && !this.host.editing();
    dom.get('#mesh-onboarding').hidden = !mesh;
    dom.field('meshNodeName').required = mesh;
    const hostField = dom.field('host').closest('label');
    if (hostField) hostField.hidden = mesh;
    dom.field('host').required = !mesh;
    if (mesh && !this.nodeId) this.syncName();
    if (!mesh) this.stopPoll();
  }

  syncName(): void {
    const { dom } = this.host;
    if (dom.field('onboardingMode').value === 'mesh' && !this.nodeId) {
      dom.field('meshNodeName').value = dom.field('name').value.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 60);
    }
  }

  async copyCommand(): Promise<void> {
    const text = this.host.dom.get<HTMLTextAreaElement>('#mesh-command').value;
    try { await navigator.clipboard.writeText(text); this.showStatus(bilingual('命令已复制，请在目标服务器执行。', "Command copied. Run it on the target server.")); }
    catch { this.showStatus(bilingual('复制失败，请手动选中命令复制。', "Copy failed. Select the command and copy it manually.")); }
  }

  async create(): Promise<void> {
    const { dom } = this.host;
    if (this.host.isBusy() || !dom.form.reportValidity()) return;
    const name = dom.field('meshNodeName').value.trim();
    if (!name) { this.showStatus(bilingual('请先填写 Mesh 节点标识。', "Enter a Mesh node identifier first.")); return; }
    this.host.setBusy(true);
    const button = dom.get<HTMLButtonElement>('#create-mesh-node');
    button.disabled = true; button.textContent = bilingual('创建中…', "Creating…");
    try {
      const { id, command } = await createMeshNode(name);
      this.nodeId = id; this.ipValue = null;
      this.stopPoll();
      dom.get<HTMLTextAreaElement>('#mesh-command').value = command;
      dom.get('#mesh-command-field').hidden = false;
      dom.get('#copy-mesh-command').hidden = false;
      dom.get('#cleanup-mesh-node').hidden = false;
      button.hidden = true;
      this.showStatus(bilingual('节点已创建，等待在目标服务器执行安装命令…', "Node created. Run the installation command on the target server…"));
      this.poll = setInterval(() => void this.pollNode(), 4000);
      void this.pollNode();
    } catch (error) {
      this.showStatus(error instanceof Error ? error.message : bilingual('创建 Mesh 节点失败。', "Failed to create the Mesh node."));
    } finally {
      this.host.setBusy(false); button.disabled = false; button.textContent = bilingual('创建 Mesh 节点并生成命令', "Create Mesh node and generate command");
    }
  }

  async cleanup(silent = false): Promise<void> {
    this.stopPoll();
    const id = this.nodeId;
    this.nodeId = null; this.ipValue = null;
    if (!id) return;
    const button = this.host.dom.get<HTMLButtonElement>('#cleanup-mesh-node');
    if (!silent) { button.disabled = true; button.textContent = bilingual('清理中…', "Cleaning up…"); }
    try {
      await deleteMeshNode(id);
      this.reset();
      if (!silent) this.showStatus(bilingual('Mesh 节点已清理。', "Mesh node cleaned up."));
    } catch (error) {
      if (!silent) this.showStatus(error instanceof Error ? error.message : bilingual('清理 Mesh 节点失败，请到 Cloudflare 面板手动删除。', "Failed to clean up the Mesh node. Delete it manually in the Cloudflare dashboard."));
    } finally {
      if (!silent) { button.disabled = false; button.textContent = bilingual('清理节点', "Clean up node"); }
    }
  }

  private stopPoll(): void {
    if (this.poll) { clearInterval(this.poll); this.poll = null; }
  }

  private async pollNode(): Promise<void> {
    const id = this.nodeId;
    if (!id) return;
    const { dom } = this.host;
    try {
      const { status, meshIp, originIp } = await getMeshNodeStatus(id);
      if (status === 'down' || status === 'inactive') {
        dom.get('#mesh-status').hidden = false;
        dom.get('#mesh-status').textContent = bilingual('节点尚未连接，等待执行安装命令…', "The node has not connected yet; waiting for the installation command…");
        return;
      }
      if (meshIp) {
        this.ipValue = meshIp;
        this.originIpValue = originIp;
        this.stopPoll();
        dom.field('host').value = meshIp;
        this.showStatus(bilingual(`节点已上线，Mesh IP：${meshIp}${originIp ? `，出口 IP：${originIp}（用于位置解析）` : ''}。请填写 SSH 凭据并测试连接后保存。`, `Node is online. Mesh IP: ${meshIp}${originIp ? `, egress IP: ${originIp} (used for geolocation)` : ''}. Enter SSH credentials, test the connection and save.`), true);
      } else {
        this.showStatus(bilingual(`节点状态：${status}，正在获取 Mesh IP…`, `Node status: ${status}; fetching Mesh IP…`));
      }
    } catch (error) {
      this.showStatus(error instanceof Error ? error.message : bilingual('查询节点状态失败。', "Failed to query node status."));
    }
  }
}
