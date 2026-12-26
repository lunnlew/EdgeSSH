/**
 * Wire contracts shared by the Worker API and browser/CLI clients.
 * Keep this module type-only: it is bundled into both Workers and Vite builds.
 */

export interface HostLocation {
  ip?: string;
  city: string;
  region?: string;
  country: string;
  countryCode: string;
  latitude: number;
  longitude: number;
}

export interface HostSystemInfo {
  family: 'linux' | 'darwin' | 'freebsd' | 'windows' | 'unknown';
  distribution: string;
  name: string;
  version: string;
  architecture: string;
}

export interface CloudHostJump {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  certificate?: string;
  fingerprint: string;
  hostCaKey?: string;
  hasCredential: boolean;
  jump?: CloudHostJump;
}

export interface CloudHost {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  certificate?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  hostCaKey?: string;
  location: HostLocation | null;
  system: HostSystemInfo | null;
  hasCredential: boolean;
  jump?: CloudHostJump;
  updatedAt: number;
}
