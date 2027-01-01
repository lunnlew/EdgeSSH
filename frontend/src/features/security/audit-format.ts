import { bilingual } from '../../shared/i18n.ts';
/** 与后端 src/shared/audit-actions.ts 保持一致（tests/audit-format.test.ts 校验）。 */
export const AUDIT_ACTIONS = [
  'auth.login',
  'auth.logout',
  'auth.session_revoke',
  'host.create',
  'host.update',
  'host.delete',
  'host.import',
  'host.bulk_update',
  'host.credentials.read',
  'host.jump_credentials.read',
  'keychain.create',
  'keychain.update',
  'keychain.delete',
  'keychain.private_key.export',
  'keychain.diagnostics',
  'session.create',
  'process.logs',
  'batch.exec',
  'batch.exec.host_ok',
  'batch.exec.host_failed',
  'dangerous_command',
  'security.otp.enable',
  'security.otp.disable',
  'security.passkey.add',
  'security.passkey.remove',
  'security.recovery.generate',
  'security.recovery.use',
  'push.subscribe',
  'push.unsubscribe',
  'alert_channel.create',
  'alert_channel.update',
  'alert_channel.delete',
  'alert_channel.test',
  'alert_routes.update',
  'event_subscription.create',
  'event_subscription.update',
  'event_subscription.delete',
  'event_subscription.test',
  'event_subscription.secret_rotate',
  'cli_token.create',
  'cli_token.revoke',
  'mcp.tool.call',
  'backup.create',
  'backup.download',
  'backup.restore',
  'scheduled_job.create',
  'scheduled_job.update',
  'scheduled_job.delete',
  'recording.export',
  'folder_export.create',
  'folder_export.download',
  'folder_export.cancel',
  'folder_export.retry',
  'sftp.chown',
  'sftp.extract',
  'audit.archive.download',
] as const;

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'auth.login': bilingual('登录', "Sign in"),
  'auth.logout': bilingual('退出登录', "Sign out"),
  'auth.session_revoke': bilingual('退出此设备', "Sign out of this device"),
  'host.create': bilingual('新建主机', "Add host"),
  'host.update': bilingual('修改主机', "Update host"),
  'host.delete': bilingual('删除主机', "Delete host"),
  'host.import': bilingual('批量导入主机', "Bulk import hosts"),
  'host.bulk_update': bilingual('批量修改主机', "Bulk update hosts"),
  'host.credentials.read': bilingual('查看主机凭据', "View host credentials"),
  'host.jump_credentials.read': bilingual('查看跳板机凭据', "View jump host credentials"),
  'keychain.create': bilingual('新建密钥', "Create key"),
  'keychain.update': bilingual('修改密钥', "Update key"),
  'keychain.delete': bilingual('删除密钥', "Delete key"),
  'keychain.private_key.export': bilingual('导出私钥', "Export private key"),
  'keychain.diagnostics': bilingual('密钥链体检', "Keychain health check"),
  'session.create': bilingual('建立会话', "Open session"),
  'process.logs': bilingual('查看进程日志', "View process logs"),
  'batch.exec': bilingual('批量执行', "Batch execution"),
  'batch.exec.host_ok': bilingual('批量执行成功', "Batch execution succeeded"),
  'batch.exec.host_failed': bilingual('批量执行失败', "Batch execution failed"),
  'dangerous_command': bilingual('危险命令确认', "Dangerous command confirmation"),
  'security.otp.enable': bilingual('启用二次验证', "Enable verification"),
  'security.otp.disable': bilingual('关闭二次验证', "Disable verification"),
  'security.passkey.add': bilingual('注册 Passkey', "Register passkey"),
  'security.passkey.remove': bilingual('移除 Passkey', "Remove passkey"),
  'security.recovery.generate': bilingual('生成恢复码', "Generate recovery codes"),
  'security.recovery.use': bilingual('使用恢复码', "Use recovery code"),
  'push.subscribe': bilingual('登记 Web Push 订阅', "Register Web Push subscription"),
  'push.unsubscribe': bilingual('解除 Web Push 订阅', "Remove Web Push subscription"),
  'alert_channel.create': bilingual('新建告警渠道', "Create alert channel"),
  'alert_channel.update': bilingual('修改告警渠道', "Update alert channel"),
  'alert_channel.delete': bilingual('删除告警渠道', "Delete alert channel"),
  'alert_channel.test': bilingual('测试发送告警渠道', "Send alert channel test"),
  'alert_routes.update': bilingual('更新告警事件路由', "Update alert event routes"),
  'event_subscription.create': bilingual('新建事件订阅', "Create event subscription"),
  'event_subscription.update': bilingual('修改事件订阅', "Update event subscription"),
  'event_subscription.delete': bilingual('删除事件订阅', "Delete event subscription"),
  'event_subscription.test': bilingual('测试发送事件订阅', "Send event subscription test"),
  'event_subscription.secret_rotate': bilingual('轮换事件订阅密钥', "Rotate event subscription secret"),
  'cli_token.create': bilingual('创建 CLI 令牌', "Create CLI token"),
  'cli_token.revoke': bilingual('撤销 CLI 令牌', "Revoke CLI token"),
  'mcp.tool.call': bilingual('MCP 工具调用', "MCP tool call"),
  'backup.create': bilingual('创建云端备份', "Create cloud backup"),
  'backup.download': bilingual('下载云端备份', "Download cloud backup"),
  'backup.restore': bilingual('恢复云端快照', "Restore cloud snapshot"),
  'scheduled_job.create': bilingual('创建定时任务', "Create scheduled task"),
  'scheduled_job.update': bilingual('修改定时任务', "Update scheduled task"),
  'scheduled_job.delete': bilingual('删除定时任务', "Delete scheduled task"),
  'recording.export': bilingual('导出会话录制', "Export session recording"),
  'folder_export.create': bilingual('创建目录后台导出', "Create folder background export"),
  'folder_export.download': bilingual('下载目录后台导出', "Download folder background export"),
  'folder_export.cancel': bilingual('取消目录后台导出', "Cancel folder background export"),
  'folder_export.retry': bilingual('重试目录后台导出', "Retry folder background export"),
  'sftp.chown': bilingual('修改文件属主', "Change file owner"),
  'sftp.extract': bilingual('解压远端压缩包', "Extract remote archive"),
  'audit.archive.download': bilingual('下载审计归档', "Download audit archive"),
};

const TARGET_TYPE_LABELS: Record<string, string> = {
  auth: bilingual('登录', "Sign in"),
  host: bilingual('主机', "host"),
  keychain: bilingual('密钥', "Keychain"),
  session: bilingual('会话', "Session"),
  process_logs: bilingual('进程日志', "Process logs"),
  batch: bilingual('批量任务', "Batch task"),
  security: bilingual('安全', "Security"),
  cli_token: bilingual('CLI 令牌', "CLI tokens"),
  mcp: 'MCP',
  backup: bilingual('云端备份', "Cloud backups"),
  scheduled: bilingual('定时任务', "Scheduled tasks"),
  recording: bilingual('会话录制', "Session recordings"),
  folder_export: bilingual('目录导出', "Folder exports"),
  audit_archive: bilingual('审计归档', "Audit archive"),
  push: 'Web Push',
  alert_channel: bilingual('告警渠道', "Alert channels"),
  alert_routes: bilingual('告警路由', "Alert routes"),
  event_subscription: bilingual('事件订阅', "Event subscriptions"),
  sftp: bilingual('SFTP 文件', "SFTP files"),
};

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

export function auditTargetTypeLabel(targetType: string): string {
  return TARGET_TYPE_LABELS[targetType] ?? targetType;
}

/** 仅展示类型与资源 ID（或当前列表中的已知主机名），不展示凭据内容。 */
export function auditTargetLabel(targetType: string, targetId: string | null, resolvedName?: string | null): string {
  const type = auditTargetTypeLabel(targetType);
  if (resolvedName) return `${type} · ${resolvedName}`;
  if (!targetId) return type === bilingual('会话', "Session") ? bilingual('临时连接', "Quick connect") : type;
  return `${type} · ${targetId}`;
}

/** 审计来源展示：web/access/cli:<令牌名称>；旧记录或未知来源统一显示为「未知来源」。 */
export function auditSourceLabel(source: string | null | undefined): string {
  if (source === null || source === undefined) return bilingual('未知来源', "Unknown source");
  const value = source.trim();
  if (!value || value === 'unknown') return bilingual('未知来源', "Unknown source");
  if (value === 'web') return 'Web';
  if (value === 'access') return 'Access';
  if (value === 'cli') return 'CLI';
  if (value.startsWith('cli:')) {
    const name = value.slice(4).trim();
    return name ? `CLI · ${name}` : 'CLI';
  }
  return value;
}
