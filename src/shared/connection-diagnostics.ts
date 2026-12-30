/**
 * 连接分层诊断（M-5）：TCP → KEX → 认证 → 主机密钥。
 * 纯数据模块，同时被 Worker 侧错误分类与前端连接测试使用；不包含任何凭据或命令内容。
 */

export type ConnectionStageId = 'tcp' | 'kex' | 'auth' | 'host_key';
export type ConnectionStageStatus = 'pending' | 'ok' | 'failed' | 'skipped';

export interface ConnectionStageResult {
  id: ConnectionStageId;
  label: string;
  status: ConnectionStageStatus;
  detail: string;
  reason?: string;
  suggestion?: string;
}

export const CONNECTION_STAGE_ORDER: readonly ConnectionStageId[] = ['tcp', 'kex', 'auth', 'host_key'];

export const CONNECTION_STAGE_LABELS: Record<ConnectionStageId, string> = {
  tcp: 'TCP 连接',
  kex: '密钥交换（KEX）',
  auth: '身份认证',
  host_key: '主机密钥',
};

const STAGE_BY_EVENT: Record<string, ConnectionStageId> = {
  tcp_connecting: 'tcp',
  tcp_connected: 'tcp',
  forward_opened: 'tcp',
  version_exchange: 'kex',
  version_ready: 'kex',
  kex_negotiated: 'kex',
  host_key_confirmation: 'host_key',
  host_key_verified: 'host_key',
  authenticating: 'auth',
  auth_success: 'auth',
  auth_interactive: 'auth',
  auth_agent: 'auth',
  shell_ready: 'auth',
  ready: 'auth',
};

export function connectionStageForEvent(event: string | undefined): ConnectionStageId | undefined {
  return event ? STAGE_BY_EVENT[event] : undefined;
}

function isStageId(value: unknown): value is ConnectionStageId {
  return value === 'tcp' || value === 'kex' || value === 'auth' || value === 'host_key';
}

/** 把服务端错误分类（errorKind）与握手阶段映射到四层诊断阶段。 */
export function connectionStageForError(
  errorKind: string | undefined,
  phase?: string,
  event?: string,
  message?: string,
): ConnectionStageId {
  const text = message ?? '';
  if (errorKind === 'host_key' || /host key|host certificate|host ca key|fingerprint|主机密钥|主机指纹/i.test(text)) {
    return 'host_key';
  }
  if (errorKind === 'keychain' || errorKind === 'auth') return 'auth';
  if (/会话已被吊销|请重新登录|登录会话/.test(text)) return 'auth';
  if (errorKind === 'kex' || errorKind === 'version') return 'kex';
  if (errorKind === 'network' || errorKind === 'timeout' || errorKind === 'policy' || errorKind === 'cancelled') {
    return 'tcp';
  }
  if (event === 'keepalive_timeout' || event === 'session_timeout') return 'tcp';
  if (errorKind === 'protocol') {
    if (phase === 'auth') return 'auth';
    if (phase === 'host-confirm') return 'host_key';
    if (phase === 'kex' || phase === 'version') return 'kex';
    return 'tcp';
  }
  switch (phase) {
    case 'auth': return 'auth';
    case 'kex': return 'kex';
    case 'host-confirm': return 'host_key';
    case 'version': return 'kex';
    default: return 'tcp';
  }
}

export interface ConnectionFailureInput {
  message?: string;
  event?: string;
  stage?: string;
  errorKind?: string;
  errorCode?: string;
  activeStage?: ConnectionStageId;
}

export interface ConnectionFailureClassification {
  stage: ConnectionStageId;
  reason: string;
  detail: string;
  suggestion: string;
}

function stageSuggestion(stage: ConnectionStageId): string {
  switch (stage) {
    case 'tcp': return '检查主机地址、端口、网络连通性与防火墙/安全组设置。';
    case 'kex': return '确认服务器运行 SSH 2.0 且密钥交换/加密算法配置与客户端兼容。';
    case 'auth': return '核对用户名、认证方式与凭据，并确认服务器允许该认证方式。';
    case 'host_key': return '核对服务器主机密钥指纹或主机 CA 配置。';
  }
}

interface Rule {
  pattern: RegExp;
  stage: ConnectionStageId;
  reason: string;
  detail: string;
  suggestion: string;
}

const RULES: readonly Rule[] = [
  {
    pattern: /^invalid ssh (?:host|port|username|authentication method)|^invalid connect|^unsupported connection field|^invalid terminal size|^invalid host key fingerprint|^invalid authentication method/i,
    stage: 'tcp', reason: 'invalid_config',
    detail: '连接配置无效。',
    suggestion: '检查主机地址、端口、用户名、认证方式与主机指纹格式。',
  },
  {
    pattern: /host key mismatch|host key changed|fingerprint mismatch|主机指纹不匹配|主机密钥指纹与/i,
    stage: 'host_key', reason: 'host_key_mismatch',
    detail: '主机密钥指纹与已保存的指纹不一致。',
    suggestion: '核对服务器指纹；若服务器确实更换了密钥，请更新高级设置中的主机指纹后再连接。',
  },
  {
    pattern: /host certificate|host ca key|主机证书|主机 CA/i,
    stage: 'host_key', reason: 'host_certificate_failed',
    detail: 'SSH 主机证书验证失败。',
    suggestion: '确认主机 CA 公钥正确、服务器主机证书未过期且主机名匹配。',
  },
  {
    pattern: /host key signature|signature verification failed/i,
    stage: 'host_key', reason: 'host_key_signature',
    detail: 'SSH 主机密钥签名验证失败。',
    suggestion: '可能存在中间人攻击或服务器密钥异常，请核对服务器后重试。',
  },
  {
    pattern: /host key was not accepted|host key rejected|主机密钥未被接受/i,
    stage: 'host_key', reason: 'host_key_rejected',
    detail: '主机密钥未被接受。',
    suggestion: '核对服务器指纹并确认信任后重新测试连接。',
  },
  {
    pattern: /host key/i,
    stage: 'host_key', reason: 'host_key_failed',
    detail: 'SSH 主机密钥校验失败。',
    suggestion: stageSuggestion('host_key'),
  },
  {
    pattern: /incorrect private key passphrase|bad password/i,
    stage: 'auth', reason: 'passphrase_invalid',
    detail: '私钥口令不正确。',
    suggestion: '检查并更正私钥口令后重试。',
  },
  {
    pattern: /provide its passphrase|passphrase is required/i,
    stage: 'auth', reason: 'passphrase_missing',
    detail: '私钥已加密但未提供口令。',
    suggestion: '填写私钥口令后重试。',
  },
  {
    pattern: /密钥不存在|keychain.*not found/i,
    stage: 'auth', reason: 'keychain_missing',
    detail: '密钥链中找不到所选密钥。',
    suggestion: '在密钥链中重新选择密钥，或重新保存该密钥。',
  },
  {
    pattern: /keychain|密钥链/i,
    stage: 'auth', reason: 'keychain_unavailable',
    detail: '密钥链读取失败。',
    suggestion: '刷新密钥链并确认密钥仍存在后重试。',
  },
  {
    pattern: /certificate/i,
    stage: 'auth', reason: 'certificate_invalid',
    detail: 'SSH 用户证书无效或与私钥不匹配。',
    suggestion: '确认证书为有效用户证书且与所选私钥匹配，必要时重新签发。',
  },
  {
    pattern: /cancelled or timed out/i,
    stage: 'auth', reason: 'auth_interactive_cancelled',
    detail: 'SSH 交互式验证已取消或超时。',
    suggestion: '重新测试并在验证窗口内完成输入。',
  },
  {
    pattern: /requires the interactive terminal/i,
    stage: 'auth', reason: 'auth_interactive_unavailable',
    detail: '服务器要求交互式验证，当前连接方式无法完成。',
    suggestion: '使用支持交互验证的连接方式，或改用密钥/密码认证。',
  },
  {
    pattern: /too many ssh keyboard-interactive/i,
    stage: 'auth', reason: 'auth_interactive_too_many',
    detail: 'SSH 交互验证轮次过多，已停止连接。',
    suggestion: '检查服务器 PAM 或多因素认证配置是否异常。',
  },
  {
    pattern: /keyboard-interactive/i,
    stage: 'auth', reason: 'auth_interactive_failed',
    detail: 'SSH 交互式验证失败。',
    suggestion: '核对服务器要求的验证信息后重试。',
  },
  {
    pattern: /additional factor|unsupported additional/i,
    stage: 'auth', reason: 'auth_mfa_unsupported',
    detail: '服务器要求不支持的额外认证方式。',
    suggestion: '确认服务器允许密码或公钥认证，或使用交互式终端完成多因素验证。',
  },
  {
    pattern: /会话已被吊销|请重新登录|登录会话|session revoked/i,
    stage: 'auth', reason: 'session_revoked',
    detail: '登录会话已失效或被吊销。',
    suggestion: '重新登录后再测试连接。',
  },
  {
    pattern: /authentication failed/i,
    stage: 'auth', reason: 'auth_failed',
    detail: '认证失败：用户名或凭据未被服务器接受。',
    suggestion: '核对用户名、认证方式与凭据，并确认服务器允许该认证方式。',
  },
  {
    pattern: /does not support ssh 2\.0/i,
    stage: 'kex', reason: 'ssh2_unsupported',
    detail: '服务器不支持 SSH 2.0 协议。',
    suggestion: '确认目标端口运行的是 SSH 2.0 服务。',
  },
  {
    pattern: /strict kex/i,
    stage: 'kex', reason: 'strict_kex_failed',
    detail: 'SSH 严格密钥交换（strict KEX）校验失败。',
    suggestion: '服务器可能不兼容严格 KEX，请检查服务器 SSH 实现与版本。',
  },
  {
    pattern: /no common|negotiate|key exchange algorithm|cipher|compression|unsupported key exchange|mac/i,
    stage: 'kex', reason: 'kex_negotiation_failed',
    detail: 'SSH 算法协商失败：客户端与服务器没有共同支持的算法。',
    suggestion: '检查服务器 sshd_config 中的 KexAlgorithms、Ciphers、MACs 与 HostKeyAlgorithms 配置。',
  },
  {
    pattern: /key exchange|kex/i,
    stage: 'kex', reason: 'kex_failed',
    detail: 'SSH 密钥交换失败。',
    suggestion: stageSuggestion('kex'),
  },
  {
    pattern: /banner|identification|version/i,
    stage: 'kex', reason: 'version_exchange_failed',
    detail: 'SSH 版本交换失败。',
    suggestion: '确认目标端口返回有效的 SSH 2.0 标识。',
  },
  {
    pattern: /enotfound|getaddrinfo|did not resolve|\bdns\b/i,
    stage: 'tcp', reason: 'dns_failed',
    detail: '主机地址无法解析。',
    suggestion: '检查域名或 IP 是否正确，以及 DNS 解析是否可用。',
  },
  {
    pattern: /econnrefused|connection refused/i,
    stage: 'tcp', reason: 'connection_refused',
    detail: '连接被拒绝：目标端口未开放或服务未运行。',
    suggestion: '确认 SSH 服务已启动、端口正确且防火墙允许访问。',
  },
  {
    pattern: /econnreset|connection reset|socket hang up/i,
    stage: 'tcp', reason: 'connection_reset',
    detail: '连接被重置：服务器或中间网络中断了连接。',
    suggestion: '检查防火墙、负载均衡器与服务器状态后重试。',
  },
  {
    pattern: /timed out|timeout|etimedout/i,
    stage: 'tcp', reason: 'tcp_timeout',
    detail: '连接超时：目标主机不可达。',
    suggestion: '检查网络连通性、防火墙与安全组规则。',
  },
  {
    pattern: /port 25/i,
    stage: 'tcp', reason: 'port_blocked',
    detail: 'Cloudflare Workers 禁止连接 25 端口。',
    suggestion: '改用受支持的 SSH 端口（如 22 或 2222）。',
  },
  {
    pattern: /private and reserved|resolves to a private|reserved ssh target|public address|private internal target|nested jump|jump host|too many jump|mesh/i,
    stage: 'tcp', reason: 'target_not_allowed',
    detail: '目标地址不符合网络访问策略。',
    suggestion: '公网主机可直接连接；内网主机请配置跳板机或 Mesh。',
  },
  {
    pattern: /cancelled/i,
    stage: 'tcp', reason: 'cancelled',
    detail: '连接测试已取消。',
    suggestion: '重新发起连接测试。',
  },
  {
    pattern: /no verified target|no address|address is available/i,
    stage: 'tcp', reason: 'connect_failed',
    detail: '没有可用的目标地址。',
    suggestion: stageSuggestion('tcp'),
  },
];

/** 将服务端错误/本地失败归并为受控的阶段、原因码、中文说明与修复建议。 */
export function classifyConnectionFailure(input: ConnectionFailureInput): ConnectionFailureClassification {
  const raw = (input.message ?? '').trim();
  for (const rule of RULES) {
    if (rule.pattern.test(raw)) {
      return { stage: rule.stage, reason: rule.reason, detail: rule.detail, suggestion: rule.suggestion };
    }
  }
  const stageHint = isStageId(input.stage) ? input.stage : undefined;
  const stage = stageHint
    ?? connectionStageForError(input.errorKind, undefined, input.event, raw)
    ?? input.activeStage
    ?? 'tcp';
  return {
    stage,
    reason: input.errorCode || `${stage}_failed`,
    detail: raw ? `${CONNECTION_STAGE_LABELS[stage]}失败：${raw}` : `${CONNECTION_STAGE_LABELS[stage]}失败。`,
    suggestion: stageSuggestion(stage),
  };
}

export interface ConnectionHostKeyInfo {
  fingerprint?: string;
  keyType?: string;
  trusted?: boolean;
  verifiedBy?: string;
}

interface StageState {
  status: ConnectionStageStatus;
  detail: string;
  reason?: string;
  suggestion?: string;
}

/**
 * 逐事件累积连接诊断阶段。所有输入都是服务端状态/错误帧，不包含密码、私钥、口令或命令。
 */
export class ConnectionDiagnosticsTracker {
  private readonly stages: Record<ConnectionStageId, StageState> = {
    tcp: { status: 'pending', detail: '等待建立 TCP 连接。' },
    kex: { status: 'pending', detail: '等待 SSH 版本交换与密钥交换。' },
    auth: { status: 'pending', detail: '等待身份认证。' },
    host_key: { status: 'pending', detail: '等待主机密钥校验。' },
  };
  private active: ConnectionStageId = 'tcp';
  private kexName?: string;
  private hostKeyFingerprint?: string;
  private finished = false;

  onStatus(event: string, message?: string): void {
    if (this.finished) return;
    switch (event) {
      case 'tcp_connecting':
        this.active = 'tcp';
        this.set('tcp', 'pending', message ? `正在连接 ${message.replace(/^Connecting to (?:jump(?: \d+\/\d+)? )?/, '')}。` : '正在建立 TCP 连接。');
        return;
      case 'tcp_connected':
        this.complete('tcp', message ? `TCP 连接已建立：${message.replace(/^(?:Jump )?TCP connected to /, '')}。` : 'TCP 连接已建立。');
        this.active = 'kex';
        return;
      case 'forward_opened':
        this.complete('tcp', message ? `跳板机隧道已建立：${message.replace(/^Jump(?: \d+\/\d+)? tunnel opened to /, '')}。` : '跳板机隧道已建立。');
        this.active = 'kex';
        return;
      case 'version_exchange':
        this.active = 'kex';
        this.set('kex', 'pending', '正在交换 SSH 协议版本。');
        return;
      case 'version_ready':
        this.active = 'kex';
        this.set('kex', 'pending', 'SSH 版本交换完成，正在协商密钥。');
        return;
      case 'kex_negotiated':
        this.kexName = message;
        this.active = 'kex';
        this.set('kex', 'pending', message ? `已协商密钥交换算法：${message}。` : '已协商密钥交换算法。');
        return;
      case 'host_key_confirmation':
        this.set('host_key', 'pending', '等待确认主机密钥指纹。');
        return;
      case 'host_key_verified': {
        const keyType = message ? /\(([^)]+)\)/.exec(message)?.[1] : undefined;
        this.complete('host_key', keyType ? `主机密钥已验证（${keyType}）。` : '主机密钥已验证。');
        return;
      }
      case 'authenticating':
        this.complete('kex', this.kexName ? `密钥交换完成（${this.kexName}），已建立加密传输。` : '密钥交换完成，已建立加密传输。');
        this.active = 'auth';
        this.set('auth', 'pending', '正在验证凭据。');
        return;
      case 'auth_interactive':
      case 'auth_agent':
        this.active = 'auth';
        this.set('auth', 'pending', message || '正在等待交互式认证。');
        return;
      case 'auth_success':
        this.complete('auth', '身份认证成功。');
        return;
      default: {
        const stage = connectionStageForEvent(event);
        if (stage && stage !== 'host_key' && stage !== 'auth') this.active = stage;
      }
    }
  }

  onHostKey(info: ConnectionHostKeyInfo): void {
    if (this.finished) return;
    if (typeof info.fingerprint === 'string') this.hostKeyFingerprint = info.fingerprint;
    if (info.trusted === true || info.verifiedBy === 'certificate') {
      const fingerprint = this.hostKeyFingerprint ? `（${this.hostKeyFingerprint}）` : '';
      const suffix = info.verifiedBy === 'certificate' ? '，由主机证书验证' : '';
      this.stages.host_key = { status: 'ok', detail: `主机密钥已验证${fingerprint}${suffix}。` };
    } else if (info.fingerprint) {
      this.set('host_key', 'pending', `等待确认主机密钥指纹（${info.fingerprint}）。`);
    }
  }

  onInteractivePrompt(): void {
    if (this.finished) return;
    this.active = 'auth';
    this.set('auth', 'pending', '等待输入交互式验证信息。');
  }

  onReady(): void {
    if (this.finished) return;
    this.finished = true;
    this.complete('tcp', this.stages.tcp.status === 'ok' ? this.stages.tcp.detail : 'TCP 连接已建立。');
    this.complete('kex', this.kexName ? `密钥交换完成（${this.kexName}）。` : '密钥交换完成。');
    this.complete('auth', '身份认证成功。');
    this.complete('host_key', this.stages.host_key.status === 'ok' ? this.stages.host_key.detail : '主机密钥已验证。');
    this.active = 'host_key';
  }

  onFailure(input: ConnectionFailureInput): ConnectionStageId {
    if (this.finished) return this.failedStage() ?? 'tcp';
    const classification = classifyConnectionFailure({ ...input, activeStage: input.activeStage ?? this.active });
    this.applyFailure(classification.stage, classification.reason, classification.detail, classification.suggestion);
    return classification.stage;
  }

  onTimeout(message?: string): ConnectionStageId {
    if (this.finished) return this.failedStage() ?? this.active;
    const stage = this.active;
    this.applyFailure(
      stage,
      `${stage}_timeout`,
      message || `${CONNECTION_STAGE_LABELS[stage]}超时。`,
      stageSuggestion(stage),
    );
    return stage;
  }

  onClosed(code?: number): ConnectionStageId {
    if (this.finished) return this.failedStage() ?? this.active;
    const stage = this.active;
    const suffix = typeof code === 'number' ? `（代码 ${code}）` : '';
    this.applyFailure(
      stage,
      'connection_closed',
      `SSH 连接在完成前被关闭${suffix}。`,
      stageSuggestion(stage),
    );
    return stage;
  }

  onTransportError(message?: string): ConnectionStageId {
    if (this.finished) return this.failedStage() ?? 'tcp';
    this.applyFailure(
      'tcp',
      'websocket_failed',
      message || 'WebSocket 连接失败，无法到达 SSH 会话服务。',
      '检查 Worker 部署、登录状态与网络连接后重试。',
    );
    return 'tcp';
  }

  results(): ConnectionStageResult[] {
    return CONNECTION_STAGE_ORDER.map((id) => {
      const stage = this.stages[id];
      return {
        id,
        label: CONNECTION_STAGE_LABELS[id],
        status: stage.status,
        detail: stage.detail,
        ...(stage.reason ? { reason: stage.reason } : {}),
        ...(stage.suggestion ? { suggestion: stage.suggestion } : {}),
      };
    });
  }

  failedStage(): ConnectionStageId | undefined {
    return CONNECTION_STAGE_ORDER.find((id) => this.stages[id].status === 'failed');
  }

  suggestion(): string | undefined {
    const failed = this.failedStage();
    return failed ? this.stages[failed].suggestion : undefined;
  }

  private set(id: ConnectionStageId, status: ConnectionStageStatus, detail: string): void {
    this.stages[id] = { status, detail };
  }

  private complete(id: ConnectionStageId, detail: string): void {
    const existing = this.stages[id];
    if (existing.status === 'ok') return;
    this.stages[id] = { status: 'ok', detail };
  }

  private applyFailure(stage: ConnectionStageId, reason: string, detail: string, suggestion: string): void {
    this.finished = true;
    switch (stage) {
      case 'tcp':
        this.skip('kex'); this.skip('auth'); this.skip('host_key');
        break;
      case 'kex':
        this.complete('tcp', this.stages.tcp.status === 'ok' ? this.stages.tcp.detail : 'TCP 连接已建立。');
        this.skip('auth'); this.skip('host_key');
        break;
      case 'auth':
        this.complete('tcp', this.stages.tcp.status === 'ok' ? this.stages.tcp.detail : 'TCP 连接已建立。');
        this.complete('kex', this.kexName ? `密钥交换完成（${this.kexName}）。` : '密钥交换完成。');
        // 主机密钥在认证之前完成校验；认证失败时它已经通过。
        this.complete('host_key', this.stages.host_key.status === 'ok' ? this.stages.host_key.detail : '主机密钥已验证。');
        break;
      case 'host_key':
        this.complete('tcp', this.stages.tcp.status === 'ok' ? this.stages.tcp.detail : 'TCP 连接已建立。');
        this.complete('kex', this.kexName ? `密钥交换完成（${this.kexName}）。` : '密钥交换完成。');
        // 主机密钥校验发生在认证之前，认证阶段不会执行。
        this.skip('auth');
        break;
    }
    this.stages[stage] = { status: 'failed', detail, reason, suggestion };
    this.active = stage;
  }

  private skip(id: ConnectionStageId): void {
    this.stages[id] = { status: 'skipped', detail: '因前置阶段失败未执行。' };
  }
}
