/**
 * forward 模式 SSH 握手的共用助手：正式转发与端口自检走同一条
 * connect / auth_prompt / host_key 流程，这里只放两边完全一致的报文拼装、
 * 控制帧解析与交互验证回写，避免在自检里再复制一份敏感分支。
 */
import { jumpAtHop, toWireJump, type Credentials, type JumpHostInput } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { promptAuth, readAuthPrompt, type AuthPromptChallenge } from '../../shared/auth-prompt';
import type { CloudHost } from '../../../../src/shared/host-contracts';

/** 服务端控制帧的固定允许值：分支判定只用这些字面量。 */
export type ForwardFrameKind =
  | 'auth_prompt'
  | 'host_key'
  | 'ready'
  | 'forward_open_ok'
  | 'forward_open_error'
  | 'forward_error'
  | 'error'
  | 'unknown';

/** 严格结构校验：只接受 JSON 对象帧，其余（非字符串、坏 JSON、数组、null）一律丢弃。 */
export function readServerFrame(data: unknown): Record<string, unknown> | null {
  if (typeof data !== 'string') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(data); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/**
 * 把报文里的 type 归一化成固定允许值，调用方据此进入分支：敏感动作的判定不再直接
 * 依赖服务端（用户可控）报文里的原始字符串。
 */
export function forwardFrameKind(frame: Record<string, unknown>): ForwardFrameKind {
  const type = frame.type;
  if (typeof type !== 'string') return 'unknown';
  switch (type) {
    case 'auth_prompt': return 'auth_prompt';
    case 'host_key': return 'host_key';
    case 'ready': return 'ready';
    case 'forward_open_ok': return 'forward_open_ok';
    case 'forward_open_error': return 'forward_open_error';
    case 'forward_error': return 'forward_error';
    case 'error': return 'error';
    default: return 'unknown';
  }
}

export interface ForwardConnectInput {
  host: CloudHost;
  credentials: Credentials;
  jump?: JumpHostInput;
}

/** 连接握手帧：两处会话共用同一份字段拼装，自检不会另起一套连接参数。 */
export function forwardConnectFrame({ host, credentials, jump }: ForwardConnectInput): Record<string, unknown> {
  return {
    type: 'connect', mode: 'forward', host: host.host, port: host.port,
    username: host.username, authMethod: host.authMethod, ...credentials,
    ...(host.fingerprint ? { expectedFingerprint: host.fingerprint } : {}),
    ...(host.hostCaKey ? { hostCaKey: host.hostCaKey } : {}),
    ...(jump ? { jump: toWireJump(jump) } : {}),
  };
}

/** 发送握手帧后立刻清空凭据引用，避免明文长期留在闭包里。 */
export function sendForwardConnect(socket: WebSocket, input: ForwardConnectInput): void {
  socket.send(JSON.stringify(forwardConnectFrame(input)));
  input.credentials.password = undefined;
  input.credentials.privateKey = undefined;
}

/** 会话票据换成 /api/ssh 的 WebSocket 地址。 */
export function forwardSocketUrl(ticket: { ticket: string; sessionId: string }): URL {
  const url = new URL('/api/ssh', location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket.ticket);
  url.searchParams.set('session', ticket.sessionId);
  return url;
}

/** 交互验证弹窗的目标标签：跳板机按跳数标注，其余落到目标主机。 */
export function authPromptTargetLabel(challenge: AuthPromptChallenge, host: CloudHost, jump?: JumpHostInput): string {
  const hopIndex = challenge.hopIndex ?? 1;
  const isJump = challenge.hop === 'jump';
  const jumpHop = isJump ? jumpAtHop(jump, hopIndex) : undefined;
  return isJump
    ? bilingual(`${jumpHop?.host ?? '跳板机'}:${jumpHop?.port ?? 22}（跳板机${hopIndex > 1 ? ` #${hopIndex}` : ''}）`, `${jumpHop?.host ?? 'Jump host'}:${jumpHop?.port ?? 22} (jump host${hopIndex > 1 ? ` #${hopIndex}` : ''})`)
    : `${host.name} (${host.host})`;
}

export interface InteractiveAuthHandlers {
  host: CloudHost;
  jump?: JumpHostInput;
  socket: WebSocket;
  /** 会话是否仍然有效（代次已变化或自检已结束时返回 false）。 */
  isActive(): boolean;
  /** 报文结构不合法：直接结束本次会话。 */
  onInvalid(): void;
  /** 用户取消交互验证；带上 challengeId 便于调用方回一个 cancelled 帧。 */
  onCancelled(challengeId: string): void;
  onFailed(): void;
  /** 弹出验证框之前调用：正式连接用它停掉超时计时并提示等待。 */
  onPrompted?(): void;
  /** 响应已回写服务端之后调用：正式连接用它重新计时。 */
  onSubmitted?(): void;
}

/** auth_prompt 的唯一处理入口：结构校验 → 弹窗 → 回写 auth_response。 */
export function respondToAuthPrompt(frame: Record<string, unknown>, handlers: InteractiveAuthHandlers): void {
  const challenge = readAuthPrompt(frame);
  if (!challenge) { handlers.onInvalid(); return; }
  handlers.onPrompted?.();
  const { socket } = handlers;
  void promptAuth(challenge, authPromptTargetLabel(challenge, handlers.host, handlers.jump)).then((responses) => {
    if (!handlers.isActive() || socket.readyState !== WebSocket.OPEN) return;
    if (responses === null) { handlers.onCancelled(challenge.id); return; }
    socket.send(JSON.stringify({ type: 'auth_response', id: challenge.id, responses }));
    handlers.onSubmitted?.();
  }).catch(() => handlers.onFailed());
}
