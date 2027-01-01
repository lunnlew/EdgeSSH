import type { JumpHostInput } from '../../shared/cloud-api';
import type { LocalizedMessage } from '../../shared/i18n.ts';
import type { FilePage } from '../files/page';
import type { FileWorkspace } from '../files/workspace';
import type { HostStore } from '../hosts/store';
import type { ProcessWorkspace } from '../processes/workspace';
import type { AuthMethod } from './connection-types';
import type { ConnectionForm } from './connection-form';
import type { NetworkMetricsController } from './network-metrics';
import type { WorkspaceChrome } from './chrome';
import type { WorkspaceTerminal } from './terminal-ui';

export interface SessionMessage {
  type?: string;
  event?: string;
  message?: string;
  retryable?: boolean;
  fingerprint?: string;
  expectedFingerprint?: string;
  hop?: 'jump' | 'target';
  hopIndex?: number;
  keyType?: string;
  trusted?: boolean;
  verifiedBy?: string;
  latency?: number;
  colo?: string;
  ts?: number;
  algorithms?: Record<string, string>;
  url?: string;
  system?: unknown;
  id?: string;
  name?: string;
  instruction?: string;
  prompts?: unknown;
}

export interface ConnectionConfig {
  type: 'connect';
  host: string;
  port: number;
  username: string;
  password?: string;
  authMethod: AuthMethod;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  cols: number;
  rows: number;
  term: string;
  expectedFingerprint?: string;
  hostCaKey?: string;
  record?: boolean;
  jump?: Record<string, unknown>;
}

export interface ConnectionParams {
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  expectedFingerprint?: string;
  hostCaKey?: string;
  jump?: JumpHostInput;
  term: string;
  record?: boolean;
}

export interface ReconnectParams extends ConnectionParams {
  encoding: string;
  hostId?: string;
}

export interface SessionElements {
  acceptHostKey: HTMLButtonElement;
  certificate: HTMLTextAreaElement;
  connect: HTMLButtonElement;
  encoding: HTMLSelectElement;
  fingerprint: HTMLInputElement;
  formError: HTMLElement;
  fullscreenFiles: HTMLButtonElement;
  host: HTMLInputElement;
  hostCaKey: HTMLTextAreaElement;
  recordSession: HTMLInputElement;
  hostKeyDescription: HTMLElement;
  hostKeyDialog: HTMLDialogElement;
  hostKeyExpectedFingerprint: HTMLElement;
  hostKeyExpectedRow: HTMLElement;
  hostKeyEyebrow: HTMLElement;
  hostKeyFingerprint: HTMLElement;
  hostKeyIcon: HTMLElement;
  hostKeyTarget: HTMLElement;
  hostKeyTitle: HTMLElement;
  hostKeyType: HTMLElement;
  initialCommand: HTMLInputElement;
  keyPassphrase: HTMLInputElement;
  keychainId: HTMLSelectElement;
  liveOrb: HTMLElement;
  liveOrbLabel: HTMLElement;
  metricHostKey: HTMLElement;
  metricUptime: HTMLElement;
  password: HTMLInputElement;
  port: HTMLInputElement;
  privateKey: HTMLTextAreaElement;
  rememberHostKey: HTMLInputElement;
  rememberHostKeyLabel: HTMLElement;
  sessionSubtitle: HTMLElement;
  sessionTitle: HTMLElement;
  termType: HTMLSelectElement;
  terminalEmpty: HTMLElement;
  username: HTMLInputElement;
}

export interface SessionDeps {
  form: ConnectionForm;
  hostStore: HostStore;
  networkMetrics: NetworkMetricsController;
  terminal: WorkspaceTerminal;
  chrome: WorkspaceChrome;
  files: FileWorkspace;
  processes: ProcessWorkspace;
  filePage(): FilePage | undefined;
  ensureWorkspaceRoute(): void;
}
