import {
  parseKeyboardInteractiveResponse,
  type KeyboardInteractiveChallenge,
} from '../ssh/auth-password';

interface PendingJumpHostKey {
  fingerprint: string;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (accepted: boolean) => void;
}
interface PendingJumpAuthPrompt {
  id: string;
  promptCount: number;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (responses: string[] | null) => void;
}
const AUTH_PROMPT_TIMEOUT_MS = 5 * 60_000;

/**
 * 跳板机握手期间的浏览器提示：主机密钥确认与键盘交互认证。
 * 提示按 WebSocket 独占到取消/响应，超时或连接清理时解除等待。
 */
export class JumpPromptController {
  private readonly pendingJumpHostKeys = new Map<WebSocket, PendingJumpHostKey>();
  private readonly pendingJumpAuthPrompts = new Map<WebSocket, PendingJumpAuthPrompt>();
  private nextJumpAuthPromptId = 0;

  confirmHostKey(
    ws: WebSocket,
    fingerprint: string,
    keyType: string,
    expectedFingerprint?: string,
    hopIndex = 1,
  ): Promise<boolean> {
    if (this.pendingJumpHostKeys.has(ws)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const finish = (accepted: boolean): void => {
        const current = this.pendingJumpHostKeys.get(ws);
        if (current?.fingerprint === fingerprint) {
          clearTimeout(current.timeout);
          this.pendingJumpHostKeys.delete(ws);
        }
        resolve(accepted);
      };
      const timeout = setTimeout(() => finish(false), 30_000);
      this.pendingJumpHostKeys.set(ws, { fingerprint, timeout, resolve: finish });
      try {
        ws.send(JSON.stringify({ type: 'host_key', fingerprint, keyType, trusted: false, expectedFingerprint, hop: 'jump', hopIndex }));
      } catch {
        finish(false);
      }
    });
  }

  promptKeyboardInteractive(
    ws: WebSocket,
    challenge: KeyboardInteractiveChallenge,
    hopIndex = 1,
  ): Promise<string[] | null> {
    if (this.pendingJumpAuthPrompts.has(ws)) return Promise.resolve(null);
    return new Promise<string[] | null>((resolve) => {
      const id = `jump-${++this.nextJumpAuthPromptId}`;
      const finish = (responses: string[] | null): void => {
        const current = this.pendingJumpAuthPrompts.get(ws);
        if (current?.id === id) {
          clearTimeout(current.timeout);
          this.pendingJumpAuthPrompts.delete(ws);
        }
        resolve(responses);
      };
      const timeout = setTimeout(() => finish(null), AUTH_PROMPT_TIMEOUT_MS);
      this.pendingJumpAuthPrompts.set(ws, { id, promptCount: challenge.prompts.length, timeout, resolve: finish });
      try {
        ws.send(JSON.stringify({
          type: 'auth_prompt',
          id,
          name: challenge.name,
          instruction: challenge.instruction,
          prompts: challenge.prompts.map((prompt) => ({ text: prompt.text, echo: prompt.echo })),
          hop: 'jump',
          hopIndex,
        }));
      } catch {
        finish(null);
      }
    });
  }

  /** 尝试处理跳板机提示响应；返回 false 表示该连接当前没有待处理的跳板提示。 */
  handleMessage(ws: WebSocket, message: string | ArrayBuffer): boolean {
    const jumpPrompt = this.pendingJumpAuthPrompts.get(ws);
    if (jumpPrompt) {
      if (typeof message !== 'string' || message.length > 160 * 1024) throw new Error('Invalid SSH authentication response');
      let answer: unknown;
      try { answer = JSON.parse(message); } catch { throw new Error('Invalid SSH authentication response'); }
      if (answer && typeof answer === 'object' && (answer as { type?: unknown }).type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* already closed */ }
        return true;
      }
      const responses = parseKeyboardInteractiveResponse(answer, jumpPrompt.id, jumpPrompt.promptCount);
      this.pendingJumpAuthPrompts.delete(ws);
      clearTimeout(jumpPrompt.timeout);
      jumpPrompt.resolve(responses);
      return true;
    }
    const jumpKey = this.pendingJumpHostKeys.get(ws);
    if (jumpKey) {
      if (typeof message !== 'string' || message.length > 4096) throw new Error('Invalid host key decision');
      let decision: unknown;
      try { decision = JSON.parse(message); } catch { throw new Error('Invalid host key decision'); }
      const value = decision as { type?: unknown; accept?: unknown; fingerprint?: unknown } | null;
      if (!value || value.type !== 'host_key_decision' || typeof value.accept !== 'boolean'
        || value.fingerprint !== jumpKey.fingerprint) throw new Error('Invalid host key decision');
      this.pendingJumpHostKeys.delete(ws);
      clearTimeout(jumpKey.timeout);
      jumpKey.resolve(value.accept);
      return true;
    }
    return false;
  }

  /** 连接清理：释放定时器并解除等待中的提示。 */
  cleanup(ws: WebSocket): void {
    const pendingJumpKey = this.pendingJumpHostKeys.get(ws);
    if (pendingJumpKey) {
      clearTimeout(pendingJumpKey.timeout);
      this.pendingJumpHostKeys.delete(ws);
      pendingJumpKey.resolve(false);
    }
    const pendingJumpAuth = this.pendingJumpAuthPrompts.get(ws);
    if (pendingJumpAuth) {
      clearTimeout(pendingJumpAuth.timeout);
      this.pendingJumpAuthPrompts.delete(ws);
      pendingJumpAuth.resolve(null);
    }
  }
}
