import type { JumpHostInput, KeychainKey } from '../../shared/cloud-api';
import type { HostStore, SavedProfile } from '../hosts/store';

export interface ConnectionFormElements {
  form: HTMLFormElement;
  profileId: HTMLInputElement;
  host: HTMLInputElement;
  port: HTMLInputElement;
  username: HTMLInputElement;
  password: HTMLInputElement;
  passwordField: HTMLElement;
  revealPassword: HTMLButtonElement;
  keyField: HTMLElement;
  keychainField: HTMLElement;
  keychainId: HTMLSelectElement;
  privateKey: HTMLTextAreaElement;
  keyFile: HTMLInputElement;
  certificateField: HTMLElement;
  certificate: HTMLTextAreaElement;
  keyPassphraseField: HTMLElement;
  keyPassphrase: HTMLInputElement;
  keyFileName: HTMLElement;
  initialCommand: HTMLInputElement;
  termType: HTMLSelectElement;
  encoding: HTMLSelectElement;
  fingerprint: HTMLInputElement;
  hostCaKey: HTMLTextAreaElement;
  recordSession: HTMLInputElement;
  formError: HTMLElement;
  profileList: HTMLElement;
  profileCount: HTMLElement;
}

export interface ConnectionFormDeps {
  hostStore: HostStore;
  keychainKeys(): KeychainKey[];
  loadKeychain(): void;
  connectGeneration(): number;
  currentTargetKey(): string;
  currentRememberedFingerprint(): string;
  setActiveJump(jump: JumpHostInput | undefined): void;
  refreshState(): void;
  setHosts(profiles: SavedProfile[]): void;
  filePage(): { setMessage(message: string, error?: boolean): void } | undefined;
  toast(message: string, kind?: 'info' | 'error'): void;
  handleSubmit(): void;
  renderConnectionControl(): void;
}

export interface PendingHistory {
  generation: number;
  target: string;
  profile: Promise<SavedProfile>;
}
