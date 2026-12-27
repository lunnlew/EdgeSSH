import { bilingual } from '../../i18n';
import type { AuthMethod } from '../../connection-types';
import { routePath } from '../../app/routes';

export interface WSSHOptions {
  hostname?: string;
  host?: string;
  port?: string | number;
  username?: string;
  password?: string;
  privatekey?: string;
  privateKey?: string;
  certificate?: string;
  hostCaKey?: string;
  command?: string;
  term?: string;
  encoding?: string;
  fingerprint?: string;
}

export interface WSSHCompatibilityAPI {
  connect: ((options?: WSSHOptions) => Promise<void>) &
    ((host: string, port?: string | number, username?: string, password?: string, privateKey?: string) => Promise<void>);
  send: (data: string) => void;
  resize: () => void;
  set_encoding: (encoding: string) => void;
  reset_encoding: () => void;
  disconnect: () => void;
}

declare global {
  interface Window {
    wssh: WSSHCompatibilityAPI;
  }
}

export interface CompatibilityElements {
  host: HTMLInputElement;
  port: HTMLInputElement;
  username: HTMLInputElement;
  password: HTMLInputElement;
  privateKey: HTMLTextAreaElement;
  certificate: HTMLTextAreaElement;
  hostCaKey: HTMLTextAreaElement;
  initialCommand: HTMLInputElement;
  termType: HTMLSelectElement;
  encoding: HTMLSelectElement;
  fingerprint: HTMLInputElement;
  keychainId: HTMLSelectElement;
}

export interface CompatibilityDeps {
  elements: CompatibilityElements;
  isActive(): boolean;
  clearCredentials(): void;
  setAuthMethod(method: AuthMethod | 'keychain'): void;
  resetHistoryForOptions(): void;
  markPasswordDirty(): void;
  applyFormDefaults(): void;
  validateProfileFields(): string | null;
  showFormError(error: string): void;
  normalizeHost(host: string): string;
  toast(message: string, kind?: 'info' | 'error'): void;
  connect(): Promise<void>;
  disconnect(): Promise<boolean>;
  send(data: string): boolean;
  fit(): void;
  setDecoder(encoding: string): void;
}

const CONNECTION_LINK_PARAMETERS = ['hostname', 'host', 'port', 'username', 'term', 'encoding', 'fingerprint', 'title'] as const;

/** 连接链接只带非敏感预填参数；带这些参数打开的 `/workspace` 才允许保留工作台路由。 */
export function hasConnectionLinkParameters(search: string, hash: string): boolean {
  const query = new URLSearchParams(search);
  const fragment = new URLSearchParams(hash.replace(/^#/, ''));
  return CONNECTION_LINK_PARAMETERS.some((key) => query.has(key) || fragment.has(key));
}

export function setPortValue(portInput: HTMLInputElement, value: string | number, source: string): void {
  if (String(value).trim() === '') {
    portInput.value = '22';
    return;
  }
  const port = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(bilingual(`${source}中的端口无效`, `Invalid port in ${source}`));
  }
  portInput.value = String(port);
}

/** 兼容旧链接参数与 window.wssh 脚本入口；两者都只预填非敏感字段或经由表单校验再连接。 */
export class CompatibilityBridge {
  constructor(private readonly deps: CompatibilityDeps) {}

  applyURLParameters(): void {
    const { elements } = this.deps;
    const query = new URLSearchParams(location.search);
    const fragment = new URLSearchParams(location.hash.replace(/^#/, ''));
    const value = (key: string): string | null => query.get(key) ?? fragment.get(key);
    const host = value('hostname') ?? value('host');
    if (host) elements.host.value = host;
    const port = value('port');
    if (port !== null) {
      try {
        setPortValue(elements.port, port, bilingual('连接链接', 'connection link'));
      } catch (error) {
        this.deps.showFormError(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    if (value('username')) elements.username.value = value('username')!;
    if (value('term')) elements.termType.value = value('term')!;
    if (value('encoding')) elements.encoding.value = value('encoding')!;
    if (value('fingerprint')) elements.fingerprint.value = value('fingerprint')!;
    if (value('title')) document.title = value('title')!;

    // 链接只预填非敏感字段，不接受凭据、命令或自动连接，防止诱导执行远程命令。
    if (value('password') || value('command')) history.replaceState(null, '', location.pathname);
  }

  applyWSSHOptions(options: WSSHOptions): void {
    const { elements } = this.deps;
    this.deps.resetHistoryForOptions();
    this.deps.clearCredentials();
    elements.host.value = options.host ?? options.hostname ?? elements.host.value;
    setPortValue(elements.port, options.port ?? 22, 'wssh.connect()');
    elements.username.value = options.username?.trim() || 'root';
    if (options.password !== undefined) {
      this.deps.setAuthMethod('password');
      elements.password.value = options.password;
      this.deps.markPasswordDirty();
    }
    const key = options.privateKey ?? options.privatekey;
    if (key !== undefined) {
      this.deps.setAuthMethod('publickey');
      elements.privateKey.value = key;
    }
    if (options.certificate !== undefined) {
      this.deps.setAuthMethod('publickey');
      elements.certificate.value = options.certificate;
    }
    if (options.hostCaKey !== undefined) elements.hostCaKey.value = options.hostCaKey;
    if (options.command !== undefined) elements.initialCommand.value = options.command;
    if (options.term !== undefined) elements.termType.value = options.term;
    if (options.encoding !== undefined) elements.encoding.value = options.encoding;
    if (options.fingerprint !== undefined) elements.fingerprint.value = options.fingerprint;
  }

  copySafeLink(): void {
    const { elements } = this.deps;
    this.deps.applyFormDefaults();
    const error = this.deps.validateProfileFields();
    if (error) {
      this.deps.showFormError(error);
      return;
    }
    const url = new URL(routePath('workspace'), location.origin);
    url.searchParams.set('hostname', this.deps.normalizeHost(elements.host.value));
    url.searchParams.set('port', elements.port.value || '22');
    url.searchParams.set('username', elements.username.value.trim());
    url.searchParams.set('term', elements.termType.value);
    if (elements.encoding.value !== 'utf-8') url.searchParams.set('encoding', elements.encoding.value);
    void navigator.clipboard.writeText(url.toString()).then(
      () => this.deps.toast(bilingual('连接链接已复制（不含凭据）。', 'Connection link copied (credentials excluded).')),
      () => this.deps.toast(bilingual('无法访问剪贴板。', 'Could not access the clipboard.'), 'error'),
    );
  }

  installCompatibilityApi(): void {
    const compatibilityConnect = async (
      optionsOrHost: WSSHOptions | string = {},
      port?: string | number,
      username?: string,
      password?: string,
      privateKey?: string,
    ): Promise<void> => {
      if (this.deps.isActive()) {
        throw new Error(bilingual('已有活动的 SSH 连接', 'An SSH connection is already active'));
      }
      const options: WSSHOptions = typeof optionsOrHost === 'string'
        ? { host: optionsOrHost, port, username, password, privateKey }
        : optionsOrHost;
      this.applyWSSHOptions(options);
      await this.deps.connect();
    };
    window.wssh = {
      connect: compatibilityConnect as WSSHCompatibilityAPI['connect'],
      send: (data: string) => { this.deps.send(data); },
      resize: () => this.deps.fit(),
      set_encoding: (encoding: string) => {
        this.deps.elements.encoding.value = encoding;
        this.deps.setDecoder(encoding);
      },
      reset_encoding: () => {
        this.deps.elements.encoding.value = 'utf-8';
        this.deps.setDecoder('utf-8');
      },
      disconnect: () => { void this.deps.disconnect(); },
    };
  }
}
