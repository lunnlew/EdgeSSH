import type { StorageLike } from './paths';

type FilePathsModule = typeof import('./paths.ts');

/** localStorage 在隐私模式 / 被禁用时可能直接抛错，这里统一降级为「不记录」。 */
function resolvePathStorage(): Pick<StorageLike, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export type RememberedDirectoryResult =
  | { valid: false }
  | { valid: true; directory: string | null };

/** 按主机 id 延迟加载路径存储模块，恢复/记录最后访问的目录（临时连接不记录）。 */
export class DirectoryPathMemory {
  private hostId: string | null = null;
  private readonly pathStorage: Pick<StorageLike, 'getItem' | 'setItem'> | null;
  private paths: FilePathsModule | null = null;
  private pathsLoading: Promise<FilePathsModule | null> | null = null;

  constructor() {
    this.pathStorage = resolvePathStorage();
  }

  setHostId(hostId: string | null): void {
    this.hostId = hostId;
  }

  /** 延迟加载 paths 模块后读取上次目录；加载期间代际/导航若已变化则返回 valid: false。 */
  async readRememberedDirectory(isCurrent: () => boolean): Promise<RememberedDirectoryResult> {
    const paths = await this.loadPathModule();
    if (!isCurrent()) return { valid: false };
    const directory = paths && this.hostId
      ? paths.readRememberedPath(this.pathStorage, this.hostId)?.directory ?? null
      : null;
    return { valid: true, directory };
  }

  /** 记录该主机最后成功列出的目录（localStorage 只存主机 id、路径、时间戳）。 */
  remember(directory: string): void {
    if (!this.hostId || !this.paths) return;
    this.paths.writeRememberedPath(this.pathStorage, this.hostId, directory);
  }

  private loadPathModule(): Promise<FilePathsModule | null> {
    this.pathsLoading ??= import('./paths.ts').then(
      (module) => {
        this.paths = module;
        return module;
      },
      () => null,
    );
    return this.pathsLoading;
  }
}
