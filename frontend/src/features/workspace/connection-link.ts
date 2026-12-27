import { routePath } from '../../app/routes';

export interface ConnectionLinkPrefill {
  host?: string;
  port?: string;
  username?: string;
  term?: string;
  encoding?: string;
}

const LINK_PARAMETERS = ['host', 'port', 'username', 'term', 'encoding'] as const;

/** 连接链接只允许非敏感预填参数；凭据、命令与自动连接参数都不会被读取。 */
export function readConnectionLink(search: string): ConnectionLinkPrefill | null {
  const params = new URLSearchParams(search);
  const prefill: ConnectionLinkPrefill = {};
  let found = false;
  for (const key of LINK_PARAMETERS) {
    const value = params.get(key);
    if (value === null) continue;
    found = true;
    prefill[key] = value;
  }
  return found ? prefill : null;
}

export function hasConnectionLinkParameters(search: string): boolean {
  return readConnectionLink(search) !== null;
}

export function buildConnectionLink(values: ConnectionLinkPrefill, origin: string): string {
  const url = new URL(routePath('workspace'), origin);
  for (const key of LINK_PARAMETERS) {
    const value = values[key];
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}
