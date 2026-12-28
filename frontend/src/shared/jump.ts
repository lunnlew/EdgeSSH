/**
 * 跳板机（ProxyJump）链的纯数据工具：类型、表单→协议字段映射与跳数计算。
 * 不含 CSS 或 DOM 依赖，便于前端状态机单测直接加载。
 */
export interface JumpHostInput {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  certificate?: string;
  keychainId?: string;
  keyPassphrase?: string;
  fingerprint?: string;
  hostCaKey?: string;
  jump?: JumpHostInput;
}

/** 前端表单字段与 Worker 的 SSH 连接报文字段对齐。 */
export function toWireJump(jump: JumpHostInput): Record<string, unknown> {
  return {
    host: jump.host, port: jump.port, username: jump.username, authMethod: jump.authMethod,
    ...(jump.password !== undefined ? { password: jump.password } : {}),
    ...(jump.privateKey !== undefined ? { privateKey: jump.privateKey } : {}),
    ...(jump.certificate !== undefined ? { certificate: jump.certificate } : {}),
    ...(jump.keychainId !== undefined ? { keychainId: jump.keychainId } : {}),
    ...(jump.keyPassphrase !== undefined ? { keyPassphrase: jump.keyPassphrase } : {}),
    ...(jump.fingerprint ? { expectedFingerprint: jump.fingerprint } : {}),
    ...(jump.hostCaKey ? { hostCaKey: jump.hostCaKey } : {}),
    ...(jump.jump ? { jump: toWireJump(jump.jump) } : {}),
  };
}

export function jumpAtHop<T extends { jump?: T }>(jump: T | undefined, hopIndex = 1): T | undefined {
  if (!Number.isInteger(hopIndex) || hopIndex < 1) return undefined;
  let current = jump;
  for (let index = 1; current && index < hopIndex; index++) current = current.jump;
  return current;
}

export function jumpHopCount<T extends { jump?: T }>(jump?: T): number {
  let count = 0;
  for (let hop = jump; hop; hop = hop.jump) count++;
  return count;
}
