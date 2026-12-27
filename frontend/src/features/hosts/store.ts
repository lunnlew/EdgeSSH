import { APIError, getHost, listHosts, removeHost, saveHost, updateHostSystem, type Credentials, type HostInput } from '../../shared/cloud-api';
import { hostIdentityKey } from '../../shared/host-identity';
import type { CloudHost, HostSystemInfo } from '../../../../src/shared/host-contracts';

export type SavedProfile = CloudHost & Credentials;

function fingerprintMap(hosts: readonly SavedProfile[]): Record<string, string> {
  return Object.fromEntries(hosts
    .filter((host) => host.fingerprint)
    .map((host) => [hostIdentityKey(host.host, host.port, host.username), host.fingerprint]));
}

/** 主机集合与主机密钥指纹的前端唯一状态源；列表与单主机直达共用。 */
export class HostStore {
  private hosts: SavedProfile[] = [];
  private fingerprints: Record<string, string> = {};

  get profiles(): SavedProfile[] {
    return this.hosts;
  }

  setProfiles(hosts: SavedProfile[]): void {
    this.hosts = hosts;
    this.fingerprints = fingerprintMap(hosts);
  }

  find(predicate: (host: SavedProfile) => boolean): SavedProfile | undefined {
    return this.hosts.find(predicate);
  }

  async load(): Promise<SavedProfile[]> {
    this.setProfiles(await listHosts());
    return this.hosts;
  }

  async lookupHost(hostId: string): Promise<CloudHost | null> {
    const cached = this.hosts.find((host) => host.id === hostId);
    if (cached) return cached;
    try {
      const host = await getHost(hostId);
      this.setProfiles([host]);
      return host;
    } catch (error) {
      if (error instanceof APIError && error.status === 404) return null;
      throw error;
    }
  }

  update(updated: CloudHost): void {
    this.hosts = this.hosts.map((host) => host.id === updated.id ? { ...host, ...updated } : host);
  }

  async updateSystem(hostId: string, system: HostSystemInfo): Promise<void> {
    const updated = await updateHostSystem(hostId, system);
    this.update(updated);
  }

  async save(input: HostInput, id?: string): Promise<void> {
    await saveHost(input, id);
    await this.load();
  }

  async remove(id: string): Promise<void> {
    await removeHost(id);
    await this.load();
  }

  fingerprintFor(host: Pick<SavedProfile, 'host' | 'port' | 'username'>): string {
    return this.fingerprints[hostIdentityKey(host.host, host.port, host.username)] || '';
  }

  fingerprintForTarget(target: string): string {
    return this.fingerprints[target] || '';
  }

  rememberFingerprint(target: string, fingerprint: string): void {
    this.fingerprints[target] = fingerprint;
  }
}
