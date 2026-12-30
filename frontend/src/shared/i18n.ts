export type Language = 'zh-CN' | 'en';
export type Translation = readonly [zh: string, en: string];

export interface LocalizedMessage {
  zh: string;
  en: string;
}

const LANGUAGE_STORAGE_KEY = 'workers-webssh.language';

export function loadLanguage(): Language {
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored === 'zh-CN' || stored === 'en') return stored;
  } catch {
    // Fall back to the browser language when storage is unavailable.
  }
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

let currentLanguage = loadLanguage();

export function getLanguage(): Language {
  return currentLanguage;
}

export function setLanguage(language: Language, persist = false): void {
  currentLanguage = language;
  if (!persist) return;
  try { localStorage.setItem(LANGUAGE_STORAGE_KEY, language); } catch { /* Language still applies for this page. */ }
}
const generatedTranslations = new Map<string, LocalizedMessage>();

export function bilingual(zh: string, en: string): string {
  const translation = localized(zh, en);
  generatedTranslations.set(zh, translation);
  generatedTranslations.set(en, translation);
  return currentLanguage === 'zh-CN' ? zh : en;
}

export function localized(zh: string, en: string): LocalizedMessage {
  return { zh, en };
}

export function localize(message: LocalizedMessage): string {
  return bilingual(message.zh, message.en);
}

const STATIC_MESSAGE_TRANSLATIONS: Record<string, string> = {
  '请输入有效的主机名或 IP 地址。': 'Enter a valid hostname or IP address.',
  '端口必须介于 1 和 65535 之间。': 'Port must be between 1 and 65535.',
  '请输入有效的 SSH 用户名。': 'Enter a valid SSH username.',
  '主机指纹必须使用 SHA256:base64 格式。': 'Host fingerprint must use the SHA256:base64 format.',
  '主机 CA 公钥格式无效，请填写单行 OpenSSH 公钥。': 'Invalid host CA key; enter a single OpenSSH public key line.',
  '主机公钥格式无效，请填写单行 OpenSSH 公钥。': 'Invalid host public key; enter a single OpenSSH public key line.',
  '主机公钥格式无效。': 'Invalid host public key.',
  '主机公钥与指纹不匹配。': 'The host public key does not match the fingerprint.',
  '没有需要更新的主机密钥信息。': 'No host key information to update.',
  '请粘贴或选择私钥。': 'Paste or choose a private key.',
  '私钥大于 64 KiB。': 'The private key is larger than 64 KiB.',
  '仅支持 OpenSSH、PEM 或 PKCS#8 私钥。': 'Only OpenSSH, PEM, or PKCS#8 private keys are supported.',
  '请检查必填项和字段格式。': 'Check the required fields and their formats.',
};

export function messageTranslation(message: string, alternate?: string): LocalizedMessage {
  if (alternate) return currentLanguage === 'zh-CN' ? localized(message, alternate) : localized(alternate, message);
  const generated = generatedTranslations.get(message);
  if (generated) return generated;
  const english = STATIC_MESSAGE_TRANSLATIONS[message];
  if (english) return localized(message, english);
  const staticChinese = Object.entries(STATIC_MESSAGE_TRANSLATIONS).find(([, value]) => value === message)?.[0];
  if (staticChinese) return localized(staticChinese, message);
  const chinese = SERVER_MESSAGE_TRANSLATIONS[message];
  if (chinese) return localized(chinese, message);
  const serverEnglish = Object.entries(SERVER_MESSAGE_TRANSLATIONS).find(([, value]) => value === message)?.[0];
  if (serverEnglish) return localized(message, serverEnglish);
  return localized(message, message);
}

export function translate([zh, en]: Translation): string {
  return bilingual(zh, en);
}

export const EVENT_LABELS: Record<string, Translation> = {
  session: ['会话', 'session'],
  connect: ['连接', 'connect'],
  transport: ['传输', 'transport'],
  authorization: ['授权', 'authorization'],
  disconnect: ['断开', 'disconnect'],
  protocol: ['协议', 'protocol'],
  status: ['状态', 'status'],
  ready: ['就绪', 'ready'],
  error: ['错误', 'error'],
  debug: ['调试', 'debug'],
  'host-key': ['主机密钥', 'host key'],
  auth: ['交互验证', 'auth'],
  sftp: ['文件管理', 'files'],
  system: ['系统', 'system'],
};

const SERVER_EVENT_MESSAGES: Record<string, Translation> = {
  version_exchange: ['正在交换 SSH 协议版本', 'Exchanging SSH protocol versions'],
  version_ready: ['版本交换完成，正在协商密钥', 'Version exchange complete; negotiating keys'],
  tcp_connecting: ['正在连接 SSH 服务器', 'Connecting to the SSH server'],
  tcp_connected: ['TCP 连接已建立', 'TCP connection established'],
  authenticating: ['加密传输已建立，正在认证', 'Encrypted transport established; authenticating'],
  host_key_confirmation: ['发送凭据前请确认此主机密钥', 'Confirm this host key before credentials are sent'],
  auth_success: ['SSH 认证成功，正在打开终端', 'SSH authentication succeeded; opening terminal'],
  shell_ready: ['Shell 已就绪', 'Shell is ready'],
  ready: ['交互式 Shell 已就绪', 'Interactive shell ready'],
  remote_closed: ['SSH 服务器已关闭连接', 'The SSH server closed the connection'],
  remote_eof: ['SSH 服务器已结束输出', 'SSH server finished sending output'],
  session_ended: ['SSH 会话已结束', 'SSH session ended'],
  idle_timeout: ['交互终端空闲超时，已自动断开', 'Interactive session closed after inactivity'],
  keepalive_timeout: ['SSH 保活响应超时', 'SSH keepalive timed out'],
  rekey_started: ['SSH 正在重新交换密钥', 'SSH key re-exchange started'],
  rekey_complete: ['SSH 密钥重新交换完成', 'SSH key re-exchange complete'],
  auth_interactive: ['等待完成 SSH 交互验证', 'Waiting for SSH interactive verification'],
};

const SERVER_MESSAGE_TRANSLATIONS: Record<string, string> = {
  'Invalid request origin': '请求来源无效',
  'Expected application/json': '请求必须使用 application/json',
  'Unable to create a session ticket': '无法创建会话票据',
  'Invalid SSH host': 'SSH 主机无效',
  'Invalid SSH port': 'SSH 端口无效',
  'Invalid SSH username': 'SSH 用户名无效',
  'Invalid authentication method': '身份认证方式无效',
  'Unsupported connection field': '包含不支持的连接字段',
  'Invalid terminal size': '终端尺寸无效',
  'Invalid host key fingerprint': '主机密钥指纹无效',
  'SSH authentication failed': 'SSH 认证失败',
  'Waiting for SSH keyboard-interactive authentication input': '等待用户完成 SSH 交互验证',
  'SSH keyboard-interactive authentication was cancelled or timed out': 'SSH 交互验证已取消或超时',
  'Interactive SSH keyboard-interactive authentication requires the interactive terminal': '当前连接方式无法完成 SSH 交互验证，请使用交互式终端',
  'Too many SSH keyboard-interactive challenge rounds': 'SSH 交互验证轮次过多，已停止连接',
  'Too many SSH keyboard-interactive authentication rounds': 'SSH 交互验证轮次过多，已停止连接',
  'SSH authentication requires an unsupported additional factor': '服务器要求不支持的额外认证方式',
  'Host key was not accepted': '主机密钥未被接受',
  'SSH host key signature verification failed': 'SSH 主机密钥签名验证失败',
  'The server does not support SSH 2.0': '服务器不支持 SSH 2.0',
  'SSH compression is not supported': '不支持 SSH 压缩',
  'The SSH server closed the connection': 'SSH 服务器已关闭连接',
  'SSH session ended': 'SSH 会话已结束',
  'SSH session closed after 30 minutes of inactivity': 'SSH 交互终端空闲 30 分钟，已自动断开以节省配额',
  'Shell is ready': 'Shell 已就绪',
  'Terminal is not ready': '终端尚未就绪',
  'Terminal input queue limit exceeded': '终端输入队列已超出限制',
  'SSH keepalive timed out': 'SSH 保活响应超时',
  'Session closed': '会话已关闭',
  'SSH session failed': 'SSH 会话失败',
  'session_revoked': '登录会话已被吊销，请重新登录。',
  '登录会话已被吊销，请重新登录。': '登录会话已被吊销，请重新登录。',
};

export function bilingualServerMessage(message: string | undefined, eventName?: string, fallback?: string, summary = 'SSH 状态更新'): string {
  const english = message?.trim() || fallback || eventName || 'SSH status';
  const eventText = eventName ? SERVER_EVENT_MESSAGES[eventName] : undefined;
  if (eventText && (!message || message === eventName || eventText[1] === english)) return translate(eventText);
  if (currentLanguage === 'en') return english;
  if (/[\u3400-\u9fff]/.test(english)) return english;
  const chinese = SERVER_MESSAGE_TRANSLATIONS[english];
  return chinese ?? english ?? summary;
}

