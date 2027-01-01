import { api, jumpAtHop, toWireJump, type JumpHostInput } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { cancelAuthPrompt, promptAuth, readAuthPrompt } from '../../shared/auth-prompt';
import {
  ConnectionDiagnosticsTracker, type ConnectionStageId, type ConnectionStageResult,
} from '../../../../src/shared/connection-diagnostics';

export interface TestConnectionInput {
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

export interface TestConnectionResult {
  ok: boolean;
  message: string;
  fingerprint?: string;
  publicKey?: string;
  /** TCP → KEX → 认证 → 主机密钥 的分阶段诊断结果。 */
  stages: ConnectionStageResult[];
  failedStage?: ConnectionStageId;
  suggestion?: string;
}

interface ServerMessage {
  type?: string;
  event?: string;
  message?: string;
  fingerprint?: string;
  publicKey?: string;
  keyType?: string;
  trusted?: boolean;
  verifiedBy?: string;
  expectedFingerprint?: string;
  hop?: 'jump' | 'target';
  hopIndex?: number;
  stage?: string;
  errorKind?: string;
  errorCode?: string;
  retryable?: boolean;
  id?: string;
  name?: string;
  instruction?: string;
  prompts?: unknown;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function failureMessage(stages: ConnectionStageResult[]): string {
  return stages.find((stage) => stage.status === 'failed')?.detail ?? bilingual('连接失败，请检查主机信息与凭据后重试。', "Connection failed. Check the host details and credentials and try again.");
}

/**
 * 保存前的连通性探测，与“加密保存”完全解耦：不写入 D1、不写入本地历史，
 * 只用一次性的会话票据走标准 /api/ssh 握手。
 *
 * 关键点：connect 报文带 mode:'forward'，服务端在收到 USERAUTH_SUCCESS 后
 * 直接下发 { type:'ready' } 并跳过 pty/shell 请求（见 session.ts 的
 * SSH_MSG_USERAUTH_SUCCESS 分支），因此测试不会在服务器上开启终端会话，
 * 仅留下一次登录审计记录。
 */
export async function testConnection(
  input: TestConnectionInput,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<TestConnectionResult> {
  const diagnostics = new ConnectionDiagnosticsTracker();
  if (location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
    diagnostics.onFailure({
      message: bilingual('发送 SSH 凭据前必须使用 HTTPS。', "HTTPS is required before sending SSH credentials."), stage: 'tcp', errorCode: 'https_required',
    });
    return {
      ok: false,
      message: bilingual('发送 SSH 凭据前必须使用 HTTPS。', "HTTPS is required before sending SSH credentials."),
      stages: diagnostics.results(),
      failedStage: 'tcp',
      ...(diagnostics.suggestion() ? { suggestion: diagnostics.suggestion() } : {}),
    };
  }

  const ticket = await api<{ ticket: string; sessionId: string }>('/api/session', 'POST', {});
  const url = new URL('/api/ssh', location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket.ticket);
  url.searchParams.set('session', ticket.sessionId);

  const config: Record<string, unknown> = {
    type: 'connect',
    mode: 'forward',
    host: input.host,
    port: input.port,
    username: input.username,
    authMethod: input.authMethod,
  };
  if (input.authMethod === 'password') config.password = input.password ?? '';
  else if (input.keychainId) config.keychainId = input.keychainId;
  else config.privateKey = input.privateKey ?? '';
  if (input.authMethod === 'publickey' && input.certificate) config.certificate = input.certificate;
  if (input.authMethod === 'publickey' && input.keyPassphrase) config.keyPassphrase = input.keyPassphrase;
  if (input.fingerprint) config.expectedFingerprint = input.fingerprint;
  if (input.hostCaKey) config.hostCaKey = input.hostCaKey;
  if (input.jump) config.jump = toWireJump(input.jump);

  return await new Promise<TestConnectionResult>((resolve) => {
    const socket = new WebSocket(url);
    let settled = false;
    let serverFingerprint: string | undefined;
    let serverPublicKey: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: Omit<TestConnectionResult, 'stages' | 'failedStage' | 'suggestion'>): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      cancelAuthPrompt();
      try { socket.close(1000, 'Connection test finished'); } catch { /* already closed */ }
      const failedStage = diagnostics.failedStage();
      const suggestion = diagnostics.suggestion();
      resolve({
        ...result,
        stages: diagnostics.results(),
        ...(failedStage ? { failedStage } : {}),
        ...(suggestion ? { suggestion } : {}),
      });
    };
    const armTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        const message = bilingual(`连接测试超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络可达性与防火墙设置。`, `Connection test timed out (${Math.round(timeoutMs / 1000)}s). Check network reachability and firewall settings.`);
        diagnostics.onTimeout(message);
        finish({ ok: false, message, fingerprint: serverFingerprint });
      }, timeoutMs);
    };
    armTimer();

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify(config));
    });

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let message: ServerMessage;
      try { message = JSON.parse(event.data) as ServerMessage; } catch { return; }

      if (message.type === 'status') {
        if (message.event) diagnostics.onStatus(message.event, message.message);
        return;
      }
      if (message.type === 'auth_prompt') {
        diagnostics.onInteractivePrompt();
        const challenge = readAuthPrompt(message as unknown as Record<string, unknown>);
        if (!challenge) {
          diagnostics.onFailure({
            message: bilingual('收到无效的 SSH 验证请求。', "Received an invalid SSH verification request."), stage: 'auth', errorKind: 'auth', errorCode: 'auth_prompt_invalid',
          });
          finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
          return;
        }
        if (timer !== undefined) clearTimeout(timer);
        const hopIndex = challenge.hopIndex ?? 1;
        const jumpHop = challenge.hop === 'jump' ? jumpAtHop(input.jump, hopIndex) : undefined;
        const targetLabel = challenge.hop === 'jump'
          ? `${jumpHop?.host ?? bilingual('跳板机', "Jump host")}:${jumpHop?.port ?? 22}${hopIndex > 1 ? bilingual(`（跳板机 #${hopIndex}）`, ` (jump host #${hopIndex})`) : bilingual('（跳板机）', ' (jump host)')}`
          : `${input.host}:${input.port}`;
        void promptAuth(challenge, targetLabel).then((responses) => {
          if (settled) return;
          if (socket.readyState !== WebSocket.OPEN) {
            diagnostics.onFailure({
              message: bilingual('SSH 连接在验证完成前已关闭。', "The SSH connection closed before verification completed."), stage: 'auth', errorKind: 'auth', errorCode: 'connection_closed',
            });
            finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
            return;
          }
          if (responses === null) {
            socket.send(JSON.stringify({ type: 'auth_response', id: challenge.id, cancelled: true }));
            diagnostics.onFailure({
              message: bilingual('交互式验证已取消。', "Interactive verification was cancelled."), stage: 'auth', errorKind: 'auth', errorCode: 'auth_interactive_cancelled',
            });
            finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
            return;
          }
          socket.send(JSON.stringify({ type: 'auth_response', id: challenge.id, responses }));
          armTimer();
        }).catch(() => {
          if (settled) return;
          diagnostics.onFailure({
            message: bilingual('交互式验证失败，请重试。', "Interactive verification failed. Please try again."), stage: 'auth', errorKind: 'auth', errorCode: 'auth_interactive_failed',
          });
          finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
        });
        return;
      }
      if (message.type === 'host_key') {
        const isJump = message.hop === 'jump';
        const hopIndex = message.hopIndex ?? 1;
        const jumpHop = isJump ? jumpAtHop(input.jump, hopIndex) : undefined;
        const pinned = isJump ? jumpHop?.fingerprint : input.fingerprint;
        if (!isJump) {
          serverFingerprint = message.fingerprint;
          if (typeof message.publicKey === 'string'
            && /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/.test(message.publicKey)) {
            serverPublicKey = message.publicKey;
          }
        }
        diagnostics.onHostKey({
          ...(message.fingerprint ? { fingerprint: message.fingerprint } : {}),
          ...(message.keyType ? { keyType: message.keyType } : {}),
          ...(message.trusted !== undefined ? { trusted: message.trusted } : {}),
          ...(message.verifiedBy ? { verifiedBy: message.verifiedBy } : {}),
        });
        if (pinned && message.fingerprint !== pinned) {
          const text = isJump
            ? bilingual(`跳板机${hopIndex > 1 ? ` #${hopIndex}` : ''}指纹不匹配：请核对跳板机指纹。`, `Jump host${hopIndex > 1 ? ` #${hopIndex}` : ''} fingerprint mismatch: verify the jump host fingerprint.`)
            : bilingual('主机指纹不匹配：请核对服务器指纹与高级设置里的主机指纹。', "Host key fingerprint mismatch: verify the server fingerprint and the pinned host fingerprint in Advanced options.");
          diagnostics.onFailure({ message: text, stage: 'host_key', errorKind: 'host_key', errorCode: 'host_key_mismatch' });
          finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
          return;
        }
        // 测试只是核对，不会真正落下 shell；这里接受指纹以便握手继续，
        // 并把真实指纹带回给调用方展示。
        if (message.trusted === false && message.fingerprint) {
          socket.send(JSON.stringify({ type: 'host_key_decision', accept: true, fingerprint: message.fingerprint }));
        }
        return;
      }
      if (message.type === 'ready') {
        diagnostics.onReady();
        finish({
          ok: true,
          message: serverFingerprint && !input.fingerprint && !input.hostCaKey
            ? bilingual('SSH 认证成功，请核对下方指纹后保存。', "SSH authentication succeeded; verify the fingerprint below before saving.")
            : bilingual('SSH 认证成功，可以保存这台主机。', "SSH authentication succeeded; this host can now be saved."),
          fingerprint: serverFingerprint,
          ...(serverPublicKey ? { publicKey: serverPublicKey } : {}),
        });
        return;
      }
      if (message.type === 'error') {
        diagnostics.onFailure({
          ...(message.message ? { message: message.message } : {}),
          ...(message.event ? { event: message.event } : {}),
          ...(message.stage ? { stage: message.stage } : {}),
          ...(message.errorKind ? { errorKind: message.errorKind } : {}),
          ...(message.errorCode ? { errorCode: message.errorCode } : {}),
        });
        finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
      }
    });

    socket.addEventListener('close', (event) => {
      diagnostics.onClosed(event.code);
      finish({ ok: false, message: failureMessage(diagnostics.results()), fingerprint: serverFingerprint });
    });

    socket.addEventListener('error', () => {
      const message = bilingual('WebSocket 连接失败，请检查 Worker 部署与登录状态。', "WebSocket connection failed. Check the Worker deployment and your sign-in state.");
      diagnostics.onTransportError(message);
      finish({ ok: false, message, fingerprint: serverFingerprint });
    });
  });
}
