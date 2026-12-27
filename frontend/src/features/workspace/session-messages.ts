import { bilingual, bilingualServerMessage, messageTranslation, type LocalizedMessage } from '../../shared/i18n';
import type { FileManager } from '../files/manager';
import type { FileTree } from '../files/tree';
import type { ProcessManager } from '../processes/manager';
import type { WorkspaceChrome } from './chrome';
import type { ConnectionForm } from './connection-form';
import type { SessionPromptController } from './session-prompts';
import type { SessionMessage } from './session-types';

export interface SessionMessageHost {
  readonly prompts: SessionPromptController;
  readonly form: ConnectionForm;
  readonly chrome: WorkspaceChrome;
  readonly fileManager: FileManager;
  readonly fileTree: FileTree;
  readonly processManager: ProcessManager;
  socket(): WebSocket | null;
  targetKey(): string;
  updateConnectionStatus(message: LocalizedMessage): void;
  markReady(message: string): void;
  failActiveConnection(socket: WebSocket | null, closeReason: string, displayReason: LocalizedMessage): void;
  resetReconnect(): void;
}

/** 分发主 SSH 会话的控制消息；交互提示由 SessionPromptController 处理。 */
export function handleSessionMessage(message: SessionMessage, host: SessionMessageHost): void {
  if (host.prompts.handle(message)) return;
  const type = message.type ?? 'status';
  if (type === 'system_info') {
    const system = host.form.readServerSystemInfo(message.system);
    if (!system) {
      host.chrome.event(bilingual('收到无效的系统探测结果。', 'Received an invalid system probe result.'), 'protocol', true);
      return;
    }
    const label = [system.name, system.version, system.architecture].filter(Boolean).join(' · ');
    host.chrome.event(bilingual(`已探测操作系统：${label}`, `Detected operating system: ${label}`), 'system');
    void host.form.persistDetectedSystem(host.targetKey(), system);
    return;
  }
  if (type === 'sftp_attach') {
    if (typeof message.url !== 'string' || !message.url.startsWith('/api/sftp?')) {
      host.chrome.event(bilingual('收到无效的文件管理连接信息。', 'Received invalid file-management connection details.'), 'protocol', true);
      return;
    }
    try {
      host.fileManager.attach(message.url);
    } catch {
      host.chrome.event(bilingual('无法打开文件管理连接。', 'Could not open the file-management connection.'), 'sftp', true);
      return;
    }
    host.fileTree.setReady(true);
    host.chrome.event(bilingual('文件管理通道已可用。', 'File management channel is available.'), 'sftp');
    return;
  }
  if (type === 'process_attach') {
    if (typeof message.url !== 'string' || !message.url.startsWith('/api/processes?')) {
      host.chrome.event(bilingual('收到无效的进程监控连接信息。', 'Received invalid process-monitor connection details.'), 'protocol', true);
      return;
    }
    try {
      host.processManager.attach(message.url);
    } catch {
      host.chrome.event(bilingual('无法打开进程监控连接。', 'Could not open the process-monitor connection.'), 'process', true);
      return;
    }
    host.chrome.event(bilingual('进程监控通道已可用。', 'Process monitor channel is available.'), 'process');
    return;
  }
  if (type === 'ready') {
    host.markReady(bilingualServerMessage(message.message, message.event ?? 'ready', 'Interactive shell ready'));
    return;
  }
  if (type === 'error') {
    const text = bilingualServerMessage(message.message, message.event, 'The SSH session failed.', 'SSH 错误');
    const failedSocket = host.socket();
    host.chrome.event(text, message.event ?? 'error', true);
    host.form.showFormError(text);
    host.chrome.toast(text, 'error');
    if (message.retryable === false) {
      // 客户端随后以 4000 关闭会遮住服务端关闭码，先停止重连才能避免重试旧凭据。
      host.resetReconnect();
    }
    host.failActiveConnection(failedSocket, 'SSH session failed', messageTranslation(text));
    return;
  }
  if (type === 'debug') {
    host.chrome.event(bilingualServerMessage(message.message, message.event, 'Debug event'), 'debug');
    return;
  }
  if (type === 'status') {
    if (message.event === 'kex_negotiated' && message.message) {
      host.chrome.event(bilingual(`密钥交换算法（KEX）：${message.message}`, `Key exchange algorithm (KEX): ${message.message}`), 'protocol');
      return;
    }
    const text = bilingualServerMessage(message.message, message.event, 'SSH handshake in progress');
    host.chrome.event(text, message.event ?? 'status');
    host.updateConnectionStatus(messageTranslation(text));
    if (message.event === 'idle_timeout') {
      // 服务端主动结束会话且关闭码为 1000；清除重连参数避免任何后续自动重连。
      host.resetReconnect();
    }
    if (message.event === 'shell_ready' || message.event === 'ready') host.markReady(text);
  }
}
