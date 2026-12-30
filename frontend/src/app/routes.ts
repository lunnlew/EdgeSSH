export type RouteName =
  | 'home'
  | 'connect'
  | 'workspace'
  | 'files'
  | 'snippets'
  | 'forward'
  | 'keychain'
  | 'recordings'
  | 'agent-cli'
  | 'batch'
  | 'scheduled'
  | 'ops';

export interface RouteParams {
  hostId?: string;
}

export interface RouteLocation {
  name: RouteName;
  params: RouteParams;
}

interface RouteDefinition {
  name: RouteName;
  pattern: RegExp;
  keys: (keyof RouteParams)[];
}

const ROUTE_DEFINITIONS: readonly RouteDefinition[] = [
  { name: 'home', pattern: /^\/$/, keys: [] },
  { name: 'connect', pattern: /^\/connect\/([^/]+)\/?$/, keys: ['hostId'] },
  { name: 'workspace', pattern: /^\/workspace\/?$/, keys: [] },
  { name: 'files', pattern: /^\/files\/?$/, keys: [] },
  { name: 'snippets', pattern: /^\/snippets\/?$/, keys: [] },
  { name: 'forward', pattern: /^\/forward\/?$/, keys: [] },
  { name: 'keychain', pattern: /^\/keychain\/?$/, keys: [] },
  { name: 'recordings', pattern: /^\/recordings\/?$/, keys: [] },
  { name: 'agent-cli', pattern: /^\/agent-cli\/?$/, keys: [] },
  { name: 'batch', pattern: /^\/batch\/?$/, keys: [] },
  { name: 'scheduled', pattern: /^\/scheduled\/?$/, keys: [] },
  { name: 'ops', pattern: /^\/ops\/?$/, keys: [] },
];

export function matchRoute(pathname: string): RouteLocation | null {
  for (const definition of ROUTE_DEFINITIONS) {
    const match = definition.pattern.exec(pathname);
    if (!match) continue;
    const params: RouteParams = {};
    for (const [index, key] of definition.keys.entries()) {
      let value: string;
      try {
        value = decodeURIComponent(match[index + 1]);
      } catch {
        return null;
      }
      if (!value) return null;
      params[key] = value;
    }
    return { name: definition.name, params };
  }
  return null;
}

export function routePath(name: RouteName, params: RouteParams = {}): string {
  switch (name) {
    case 'home':
      return '/';
    case 'connect':
      return params.hostId ? `/connect/${encodeURIComponent(params.hostId)}` : '/';
    case 'workspace':
      return '/workspace';
    case 'files':
      return '/files';
    case 'snippets':
      return '/snippets';
    case 'forward':
      return '/forward';
    case 'keychain':
      return '/keychain';
    case 'recordings':
      return '/recordings';
    case 'agent-cli':
      return '/agent-cli';
    case 'batch':
      return '/batch';
    case 'scheduled':
      return '/scheduled';
    case 'ops':
      return '/ops';
  }
}

export function sameRoute(left: RouteLocation, right: RouteLocation): boolean {
  return left.name === right.name && (left.params.hostId ?? '') === (right.params.hostId ?? '');
}
