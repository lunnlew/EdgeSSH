import { hostCredentials, resolveJumpHostInput, type Credentials, type JumpHostInput } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { fillKeychainSelect } from '../keychain/select';
import type { SavedProfile } from '../hosts/store';
import type { HostSystemInfo } from '../../../../src/shared/host-contracts';
import type { AuthMethod } from './connection-types';
import type { ConnectionFormDeps, ConnectionFormElements, PendingHistory } from './connection-form-types';

type HistoryMutation =
  | { kind: 'upsert'; profile: SavedProfile }
  | { kind: 'delete'; target: string };

interface HistoryMutationResult {
  persisted: boolean;
  applied: boolean;
}

export interface ConnectionHistoryHost {
  readonly ui: ConnectionFormElements;
  readonly deps: ConnectionFormDeps;
  pendingHistory: PendingHistory | null;
  historyPasswordLoading: boolean;
  historyPasswordLoadGeneration: number;
  historyMutationSequence: number;
  profileSaveTask: Promise<void>;
  passwordDirty: boolean;
  readonly latestHistoryMutation: Map<string, number>;
  passwordContext(profile: Pick<SavedProfile, 'host' | 'port' | 'username'>): string;
  targetKey(host?: string, port?: number, username?: string): string;
  authMethod(): AuthMethod;
  usesKeychain(): boolean;
  setAuthMethod(method: AuthMethod | 'keychain'): void;
  clearCredentials(): void;
  clearForm(): void;
  renderProfiles(): void;
}

export function readServerSystemInfo(value: unknown): HostSystemInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const family = record.family;
  if (!['linux', 'darwin', 'freebsd', 'windows', 'unknown'].includes(String(family))) return null;
  const { distribution, name, version, architecture } = record;
  if (typeof distribution !== 'string' || typeof name !== 'string' || typeof version !== 'string' || typeof architecture !== 'string') return null;
  if (distribution.length > 40 || name.length > 120 || version.length > 80 || architecture.length > 32) return null;
  return {
    family: family as HostSystemInfo['family'],
    distribution,
    name,
    version,
    architecture,
  };
}

/** 连接历史的凭据回填、保存、删除、指纹更新与系统信息持久化。 */
export class ConnectionHistory {
  constructor(private readonly host: ConnectionHistoryHost) {}

  async replaceRememberedHostKey(target: string, fingerprint: string): Promise<void> {
    const { deps } = this.host;
    deps.hostStore.rememberFingerprint(target, fingerprint);
    const profile = deps.hostStore.find((host) => this.host.passwordContext(host) === target);
    if (!profile) return;
    try {
      await deps.hostStore.save({ ...profile, fingerprint }, profile.id);
    } catch {
      deps.toast(bilingual('当前连接已接受指纹，但云端保存失败。', 'Fingerprint accepted for this session, but cloud saving failed.'), 'error');
    }
    this.host.renderProfiles();
  }

  async applyProfile(profile: SavedProfile): Promise<void> {
    const { ui, deps } = this.host;
    const loadGeneration = ++this.host.historyPasswordLoadGeneration;
    const context = this.host.passwordContext(profile);
    deps.setActiveJump(undefined);
    this.host.clearCredentials();
    ui.profileId.value = profile.id;
    ui.host.value = profile.host;
    ui.port.value = String(profile.port);
    ui.username.value = profile.username;
    ui.initialCommand.value = profile.initialCommand;
    ui.termType.value = profile.termType;
    ui.encoding.value = profile.encoding;
    ui.fingerprint.value = profile.fingerprint || deps.hostStore.fingerprintFor(profile) || '';
    ui.hostCaKey.value = profile.hostCaKey ?? '';
    this.host.setAuthMethod(profile.keychainId ? 'keychain' : profile.authMethod);
    if (profile.keychainId) {
      fillKeychainSelect(ui.keychainId, deps.keychainKeys(), profile.keychainId);
      deps.loadKeychain();
    }
    this.host.passwordDirty = false;
    this.host.historyPasswordLoading = true;
    deps.refreshState();
    this.host.renderProfiles();
    let credentials: Credentials;
    let loadedJump: JumpHostInput | undefined;
    try {
      [credentials, loadedJump] = await Promise.all([
        hostCredentials(profile.id),
        profile.jump ? resolveJumpHostInput(profile.id, profile.jump) : Promise.resolve(undefined),
      ]);
    } catch (error) {
      if (loadGeneration === this.host.historyPasswordLoadGeneration) {
        this.host.historyPasswordLoading = false;
        deps.refreshState();
      }
      throw error;
    }
    if (loadGeneration !== this.host.historyPasswordLoadGeneration) return;
    deps.setActiveJump(loadedJump);
    this.host.historyPasswordLoading = false;
    const selectionUnchanged = ui.profileId.value === profile.id
      && this.host.targetKey() === context
      && this.host.authMethod() === profile.authMethod
      && !this.host.passwordDirty;
    if (selectionUnchanged) {
      ui.password.value = credentials.password ?? '';
      ui.privateKey.value = credentials.privateKey ?? '';
      // 口令必须一并回填：终端页只对服务端发送私钥/密钥链引用，口令单独走 keyPassphrase 字段。
      // 漏掉这一项时加密私钥能保存也能「连接测试」通过，正式进终端却报「私钥已加密，请提供口令」。
      ui.keyPassphrase.value = credentials.keyPassphrase ?? '';
      ui.certificate.value = credentials.certificate ?? '';
    }
    deps.refreshState();
  }

  async saveConnectedProfile(): Promise<void> {
    const { ui, deps } = this.host;
    if (!this.host.pendingHistory || this.host.pendingHistory.generation !== deps.connectGeneration()) return;
    const operation = this.host.pendingHistory;
    this.host.pendingHistory = null;
    const connectedAt = Date.now();
    const mutation = ++this.host.historyMutationSequence;
    this.host.latestHistoryMutation.set(operation.target, mutation);
    let profile: SavedProfile;
    try {
      profile = await operation.profile;
    } catch {
      return;
    }
    if (this.host.passwordContext(profile) !== operation.target || this.host.latestHistoryMutation.get(operation.target) !== mutation) return;
    const key = this.host.targetKey(profile.host, profile.port, profile.username);
    const rememberedFingerprint = key === deps.currentTargetKey() && deps.currentRememberedFingerprint()
      ? deps.currentRememberedFingerprint()
      : deps.hostStore.fingerprintForTarget(key) || profile.fingerprint || '';
    const saved: SavedProfile = {
      ...profile,
      fingerprint: rememberedFingerprint,
      updatedAt: connectedAt,
    };
    if (this.host.historyPasswordLoading && this.host.targetKey() === operation.target) {
      this.host.historyPasswordLoadGeneration++;
      this.host.historyPasswordLoading = false;
      deps.refreshState();
    }
    const result = await this.persistHistoryMutation({ kind: 'upsert', profile: saved });
    if (!result.persisted) {
      this.host.renderProfiles();
      throw new Error('History persistence failed');
    }
    const retained = deps.hostStore.find((item) => this.host.passwordContext(item) === operation.target);
    if (this.host.targetKey() === operation.target && retained) ui.profileId.value = retained.id;
    this.host.renderProfiles();
    if (!result.applied) return;
    deps.toast(bilingual('主机已加密保存至云端。', 'Host encrypted and saved to the cloud.'));
  }

  async deleteProfile(id: string): Promise<void> {
    const { deps } = this.host;
    const removed = deps.hostStore.find((profile) => profile.id === id);
    if (!removed) return;
    const target = this.host.passwordContext(removed);
    this.host.latestHistoryMutation.set(target, ++this.host.historyMutationSequence);
    const result = await this.persistHistoryMutation({ kind: 'delete', target });
    if (!result.persisted) {
      this.host.renderProfiles();
      deps.toast(bilingual('无法删除此历史记录。', 'This history entry could not be deleted.'), 'error');
      return;
    }
    if (this.host.targetKey() === target) this.host.clearForm();
    else this.host.renderProfiles();
  }

  async persistDetectedSystem(target: string, system: HostSystemInfo): Promise<void> {
    const { deps } = this.host;
    await this.host.profileSaveTask;
    const profile = deps.hostStore.find((item) => this.host.passwordContext(item) === target);
    if (!profile || JSON.stringify(profile.system) === JSON.stringify(system)) return;
    try {
      await deps.hostStore.updateSystem(profile.id, system);
      this.host.renderProfiles();
    } catch {
      deps.toast(bilingual('系统信息已探测，但无法保存到主机记录。', 'System information was detected but could not be saved.'), 'error');
    }
  }

  private async persistHistoryMutation(mutation: HistoryMutation): Promise<HistoryMutationResult> {
    const { deps } = this.host;
    try {
      if (mutation.kind === 'upsert') {
        const profile = mutation.profile;
        const existing = deps.hostStore.find((host) => host.id === profile.id);
        await deps.hostStore.save(profile, existing?.id);
      } else {
        const profile = deps.hostStore.find((host) => this.host.passwordContext(host) === mutation.target);
        if (profile) await deps.hostStore.remove(profile.id);
      }
      return { persisted: true, applied: true };
    } catch {
      return { persisted: false, applied: false };
    }
  }
}
