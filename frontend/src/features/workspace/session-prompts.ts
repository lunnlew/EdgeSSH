import { cancelAuthPrompt, promptAuth, readAuthPrompt } from '../../shared/auth-prompt';
import { jumpAtHop, type JumpHostInput } from '../../shared/cloud-api';
import { classifyHostKey, SSH_FINGERPRINT_RE, type HostKeyPrompt } from '../../shared/host-key';
import { bilingual, localized, type LocalizedMessage } from '../../shared/i18n.ts';
import type { WorkspaceChrome } from './chrome';
import type { ConnectionForm } from './connection-form';
import type { SessionElements, SessionMessage } from './session-types';

export interface SessionPromptHost {
  readonly ui: SessionElements;
  readonly form: ConnectionForm;
  readonly chrome: WorkspaceChrome;
  socket(): WebSocket | null;
  activeJump(): JumpHostInput | undefined;
  generation(): number;
  targetKey(): string;
  targetLabel(): string;
  expectedFingerprint(): string;
  sessionTitle(): string;
  updateConnectionStatus(message: LocalizedMessage): void;
  closeProtocolError(reason: string): void;
  rememberHostKey(fingerprint: string): void;
}

/** 处理服务端交互验证与主机密钥确认提示。 */
export class SessionPromptController {
  private pendingHostKey: HostKeyPrompt | null = null;
  private pendingHostKeyHop: 'jump' | 'target' | undefined;
  private awaitingHostKeyDecision = false;
  private pendingAuthPrompt: { token: number; id: string; socket: WebSocket; generation: number } | null = null;
  private authPromptToken = 0;

  constructor(private readonly host: SessionPromptHost) {}

  handle(message: SessionMessage): boolean {
    if (message.type === 'auth_prompt') {
      this.handleAuthPrompt(message);
      return true;
    }
    if (message.type === 'host_key') {
      this.handleHostKey(message);
      return true;
    }
    return false;
  }

  sendHostKeyDecision(accept: boolean): void {
    const socket = this.host.socket();
    if (!this.awaitingHostKeyDecision || !this.pendingHostKey || socket?.readyState !== WebSocket.OPEN) return;
    const hostKey = this.pendingHostKey;
    this.awaitingHostKeyDecision = false;
    this.pendingHostKey = null;
    socket.send(JSON.stringify({
      type: 'host_key_decision',
      accept,
      fingerprint: hostKey.fingerprint,
    }));
    if (this.pendingHostKeyHop === 'jump') {
      this.pendingHostKeyHop = undefined;
      return;
    }
    if (accept && this.host.ui.rememberHostKey.checked && this.host.targetKey()) {
      this.host.rememberHostKey(hostKey.fingerprint);
    }
    this.host.chrome.event(accept
      ? hostKey.trust === 'changed'
        ? bilingual('新的主机密钥已明确接受，可以继续认证。', 'The new host key was explicitly accepted; authentication may continue.')
        : bilingual('主机密钥已接受，可以继续认证。', 'Host key accepted; authentication may continue.')
      : bilingual('主机密钥已拒绝。', 'Host key rejected.'), 'host-key', !accept);
  }

  clearAuthPrompt(): void {
    this.pendingAuthPrompt = null;
    cancelAuthPrompt();
  }

  clearHostKeyPrompt(): void {
    this.awaitingHostKeyDecision = false;
    this.pendingHostKey = null;
    this.pendingHostKeyHop = undefined;
    const { ui } = this.host;
    if (ui.hostKeyDialog.open) ui.hostKeyDialog.close('reject');
    ui.hostKeyDialog.returnValue = '';
    this.clearAuthPrompt();
  }

  resetForConnect(): void {
    this.pendingHostKey = null;
    this.awaitingHostKeyDecision = false;
    this.clearAuthPrompt();
  }

  private handleAuthPrompt(message: SessionMessage): void {
    const { ui, chrome } = this.host;
    const challenge = readAuthPrompt(message as unknown as Record<string, unknown>);
    if (!challenge) {
      chrome.event(bilingual('收到无效的 SSH 验证请求。', 'Received an invalid SSH authentication prompt.'), 'protocol', true);
      this.host.closeProtocolError('Invalid authentication prompt');
      return;
    }
    if (this.pendingAuthPrompt) {
      chrome.event(bilingual('收到重复的 SSH 验证请求。', 'Received a duplicate SSH authentication prompt.'), 'protocol', true);
      this.clearAuthPrompt();
    }
    const activeSocket = this.host.socket();
    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return;
    const token = ++this.authPromptToken;
    const isJump = challenge.hop === 'jump';
    const hopIndex = challenge.hopIndex ?? 1;
    const activeHop = jumpAtHop(this.host.activeJump(), hopIndex);
    const label = isJump
      ? (activeHop
        ? bilingual(`${activeHop.host}:${activeHop.port}（跳板机${hopIndex > 1 ? ` #${hopIndex}` : ''}）`, `${activeHop.host}:${activeHop.port} (jump host${hopIndex > 1 ? ` #${hopIndex}` : ''})`)
        : bilingual('跳板机', "Jump host"))
      : (this.host.targetLabel() || ui.sessionTitle.textContent || this.host.targetKey() || bilingual('SSH 目标', "SSH target"));
    this.pendingAuthPrompt = { token, id: challenge.id, socket: activeSocket, generation: this.host.generation() };
    chrome.event(bilingual('服务器要求 SSH 交互验证，请在弹窗中填写。', 'The SSH server requested interactive verification; complete the prompt.'), 'auth');
    this.host.updateConnectionStatus(localized('等待完成 SSH 交互验证…', 'Waiting for SSH interactive verification…'));
    void promptAuth(challenge, label).then((responses) => {
      const pending = this.pendingAuthPrompt;
      if (!pending || pending.token !== token || pending.socket !== activeSocket) return;
      this.pendingAuthPrompt = null;
      if (activeSocket.readyState !== WebSocket.OPEN) return;
      if (responses === null) {
        activeSocket.send(JSON.stringify({ type: 'auth_response', id: challenge.id, cancelled: true }));
        chrome.event(bilingual('已取消 SSH 交互验证。', 'SSH interactive verification cancelled.'), 'auth', true);
        return;
      }
      activeSocket.send(JSON.stringify({ type: 'auth_response', id: challenge.id, responses }));
      chrome.event(bilingual('已提交 SSH 交互验证响应。', 'Submitted SSH interactive verification response.'), 'auth');
    }).catch(() => {
      const pending = this.pendingAuthPrompt;
      if (!pending || pending.token !== token) return;
      this.pendingAuthPrompt = null;
      chrome.event(bilingual('SSH 交互验证失败。', 'SSH interactive verification failed.'), 'auth', true);
    });
  }

  private handleHostKey(message: SessionMessage): void {
    const { ui, chrome } = this.host;
    const isJump = message.hop === 'jump';
    const hopIndex = message.hopIndex ?? 1;
    const activeHop = isJump ? jumpAtHop(this.host.activeJump(), hopIndex) : undefined;
    const fingerprint = message.fingerprint ?? '';
    const keyType = message.keyType ?? '';
    const verifiedByCertificate = message.verifiedBy === 'certificate';
    const expected = isJump
      ? (message.expectedFingerprint ?? '')
      : (message.expectedFingerprint ?? this.host.expectedFingerprint());
    if (!SSH_FINGERPRINT_RE.test(fingerprint)
      || !/^[A-Za-z0-9@._+-]{1,128}$/.test(keyType)
      || typeof message.trusted !== 'boolean'
      || (message.verifiedBy !== undefined && message.verifiedBy !== 'certificate')
      || (expected !== '' && !SSH_FINGERPRINT_RE.test(expected))
      || (!isJump && message.expectedFingerprint !== undefined && message.expectedFingerprint !== this.host.expectedFingerprint())) {
      chrome.event(bilingual('收到无效的主机密钥消息。', 'Received an invalid host key message.'), 'protocol', true);
      this.host.closeProtocolError('Invalid host key message');
      return;
    }
    ui.metricHostKey.textContent = keyType.replace('ssh-', '').replace('ecdsa-sha2-', '');
    ui.metricHostKey.title = fingerprint;
    const trust = classifyHostKey(expected, fingerprint);
    const shouldTrust = trust === 'matched' || (trust === 'first-seen' && verifiedByCertificate);
    if (message.trusted !== shouldTrust) {
      chrome.event(bilingual('收到不一致的主机密钥信任消息。', 'Received an inconsistent trusted host key message.'), 'protocol', true);
      this.host.closeProtocolError('Invalid trusted host key message');
      return;
    }
    if (trust === 'matched') {
      chrome.event(verifiedByCertificate
        ? bilingual('主机证书已验证，固定的主机密钥匹配。', 'Host certificate verified; pinned host key matched.')
        : bilingual('已固定的主机密钥匹配。', 'Pinned host key matched.'), 'host-key');
      return;
    }
    if (verifiedByCertificate) {
      chrome.event(bilingual('主机证书已通过配置的 CA 验证。', 'Host certificate verified by the configured CA.'), 'host-key');
      return;
    }
    this.pendingHostKey = { fingerprint, keyType, expectedFingerprint: expected, trust };
    this.pendingHostKeyHop = isJump ? 'jump' : 'target';
    this.awaitingHostKeyDecision = true;
    this.configureHostKeyDialog(this.pendingHostKey);
    ui.hostKeyTarget.textContent = isJump
      ? bilingual(`${activeHop?.host ?? '跳板机'}:${activeHop?.port ?? 22}（跳板机${hopIndex > 1 ? ` #${hopIndex}` : ''}）`, `${activeHop?.host ?? 'Jump host'}:${activeHop?.port ?? 22} (jump host${hopIndex > 1 ? ` #${hopIndex}` : ''})`)
      : (ui.sessionTitle.textContent ?? this.host.targetKey());
    ui.hostKeyType.textContent = keyType;
    ui.hostKeyFingerprint.textContent = fingerprint;
    ui.rememberHostKey.checked = true;
    chrome.event(trust === 'changed'
      ? bilingual(`认证已暂停：主机密钥从 ${expected} 变为 ${fingerprint}`, `Authentication paused: host key changed from ${expected} to ${fingerprint}`)
      : bilingual(`认证已暂停，请确认首次见到的主机密钥 ${fingerprint}`, `Authentication paused for first-seen host key ${fingerprint}`), 'host-key', trust === 'changed');
    if (!ui.hostKeyDialog.open) {
      ui.hostKeyDialog.returnValue = '';
      ui.hostKeyDialog.showModal();
    }
  }

  private configureHostKeyDialog(hostKey: HostKeyPrompt): void {
    const { ui } = this.host;
    const changed = hostKey.trust === 'changed';
    ui.hostKeyDialog.classList.toggle('changed', changed);
    ui.hostKeyIcon.textContent = changed ? bilingual('警告', 'ALERT') : bilingual('密钥', 'KEY');
    ui.hostKeyEyebrow.textContent = changed
      ? bilingual('主机身份已变化', 'HOST IDENTITY CHANGED')
      : bilingual('主机身份', 'HOST IDENTITY');
    ui.hostKeyTitle.textContent = changed
      ? bilingual('SSH 主机密钥不匹配', 'SSH host key mismatch')
      : bilingual('信任此 SSH 主机？', 'Trust this SSH host?');
    ui.hostKeyDescription.textContent = changed
      ? bilingual(
        '服务器密钥与之前保存的指纹不同。这可能是正常换钥，也可能是中间人攻击。仅在通过可信渠道确认新指纹后继续。',
        'The server key differs from the saved fingerprint. This can be a legitimate rotation or a man-in-the-middle attack. Continue only after verifying the new fingerprint through a trusted channel.',
      )
      : bilingual(
        '服务器提供了尚未为此目标固定的密钥。继续前，请通过可信渠道核验。',
        'The server presented a key that has not been pinned for this target. Verify it through a trusted channel before continuing.',
      );
    ui.hostKeyExpectedRow.hidden = !changed;
    ui.hostKeyExpectedFingerprint.textContent = changed ? hostKey.expectedFingerprint : '--';
    ui.rememberHostKeyLabel.textContent = changed
      ? bilingual('替换并记住这个新指纹', 'Replace the saved fingerprint with this new one')
      : bilingual('下次记住并验证此指纹', 'Remember and verify this fingerprint next time');
    ui.acceptHostKey.textContent = changed
      ? bilingual('我已核验，替换并继续', 'Verified: replace & continue')
      : bilingual('信任并继续', 'Trust & continue');
  }
}
