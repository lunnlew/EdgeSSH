import type { ConnectionState } from './connection-types';

/** 连接处于活动周期（连接中 / 在线 / 断开中）时的状态判定。 */
export function isActiveConnectionState(state: ConnectionState): boolean {
  return state === 'connecting' || state === 'connected' || state === 'disconnecting';
}

export function isConnectedConnectionState(state: ConnectionState): boolean {
  return state === 'connected';
}

/**
 * 连接请求落到活动会话时的路由决策：
 * - 同一目标：重复点击直接忽略，不重复拨号；
 * - 不同目标：校验表单后先断开旧会话再连接（切换主机）。
 */
export type ConnectRoute = 'proceed' | 'noop' | 'switch';

export function routeConnectRequest(active: boolean, sameTarget: boolean): ConnectRoute {
  if (!active) return 'proceed';
  return sameTarget ? 'noop' : 'switch';
}

/** 只有在线且 socket 打开、数据非空时才允许写入终端输入或尺寸消息。 */
export function canSendTerminalInput(state: ConnectionState, socketOpen: boolean, data: string): boolean {
  return state === 'connected' && socketOpen && data.length > 0;
}

export interface SocketCloseInput {
  code: number;
  reason: string;
  /** 关闭瞬间会话是否处于在线状态（决定是否提示 toast）。 */
  wasActive: boolean;
  /** 重连管理器是否仍在工作（意外断开交由它自动重连）。 */
  reconnectActive: boolean;
}

export type SocketCloseOutcome =
  | { kind: 'reconnect'; wasActive: boolean }
  | {
    kind: 'cleanup';
    unexpected: boolean;
    nextState: 'idle' | 'error';
    hasReason: boolean;
    code: number;
    wasActive: boolean;
  };

/**
 * 主 SSH WebSocket 关闭后的状态转换：意外断开且可重连时保持 connecting 交由重连器；
 * 其余情况做完整清理，正常关闭回 idle，意外/无法重连回 error。
 */
export function classifySocketClose(input: SocketCloseInput): SocketCloseOutcome {
  const unexpected = input.code !== 1000 && input.code !== 1005;
  if (unexpected && input.reconnectActive) {
    return { kind: 'reconnect', wasActive: input.wasActive };
  }
  return {
    kind: 'cleanup',
    unexpected,
    nextState: unexpected ? 'error' : 'idle',
    hasReason: input.reason !== '',
    code: input.code,
    wasActive: input.wasActive,
  };
}

/** 关闭原因文案来源：服务端 reason 优先，其次区分正常 1000 与其他关闭码。 */
export type CloseReasonKind =
  | { kind: 'server' }
  | { kind: 'normal' }
  | { kind: 'code'; code: number };

export function classifyCloseReason(code: number, reason: string): CloseReasonKind {
  if (reason !== '') return { kind: 'server' };
  if (code === 1000) return { kind: 'normal' };
  return { kind: 'code', code };
}

/** 迟到的 socket/代际事件必须被忽略（切换会话或重连后旧连接的回包）。 */
export function isCurrentSessionAttempt(
  activeSocket: unknown,
  currentSocket: unknown,
  generation: number,
  currentGeneration: number,
): boolean {
  return activeSocket === currentSocket && generation === currentGeneration;
}

/** 初始命令只在就绪后发送一次，且空命令不发送。 */
export function shouldSendInitialCommand(command: string, alreadySent: boolean): boolean {
  return command !== '' && !alreadySent;
}

/** 断开收尾只在代际未被新连接覆盖且仍处于 disconnecting 时回到 idle。 */
export function shouldSettleDisconnect(generation: number, currentGeneration: number, state: ConnectionState): boolean {
  return generation === currentGeneration && state === 'disconnecting';
}

/** 连接授权失败分类：用户取消（AbortError）与真实错误展示不同提示。 */
export function classifyConnectFailure(error: unknown): 'cancelled' | 'error' {
  return error instanceof DOMException && error.name === 'AbortError' ? 'cancelled' : 'error';
}
