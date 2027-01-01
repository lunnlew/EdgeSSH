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
  'auth.login': '登录',
  'auth.logout': '退出登录',
  'auth.session_revoke': '退出此设备',
  'host.create': '新建主机',
  'host.update': '修改主机',
  'host.delete': '删除主机',
  'host.import': '批量导入主机',
  'host.bulk_update': '批量修改主机',
  'host.credentials.read': '查看主机凭据',
  'host.jump_credentials.read': '查看跳板机凭据',
  'keychain.create': '新建密钥',
  'keychain.update': '修改密钥',
  'keychain.delete': '删除密钥',
  'keychain.private_key.export': '导出私钥',
  'keychain.diagnostics': '密钥链体检',
  'session.create': '建立会话',
  'process.logs': '查看进程日志',
  'batch.exec': '批量执行',
  'batch.exec.host_ok': '批量执行成功',
  'batch.exec.host_failed': '批量执行失败',
  'dangerous_command': '危险命令确认',
  'security.otp.enable': '启用二次验证',
  'security.otp.disable': '关闭二次验证',
  'security.passkey.add': '注册 Passkey',
  'security.passkey.remove': '移除 Passkey',
  'security.recovery.generate': '生成恢复码',
  'security.recovery.use': '使用恢复码',
  'push.subscribe': '登记 Web Push 订阅',
  'push.unsubscribe': '解除 Web Push 订阅',
  'alert_channel.create': '新建告警渠道',
  'alert_channel.update': '修改告警渠道',
  'alert_channel.delete': '删除告警渠道',
  'alert_channel.test': '测试发送告警渠道',
  'alert_routes.update': '更新告警事件路由',
  'cli_token.create': '创建 CLI 令牌',
  'cli_token.revoke': '撤销 CLI 令牌',
  'mcp.tool.call': 'MCP 工具调用',
  'backup.create': '创建云端备份',
  'backup.download': '下载云端备份',
  'backup.restore': '恢复云端快照',
  'scheduled_job.create': '创建定时任务',
  'scheduled_job.update': '修改定时任务',
  'scheduled_job.delete': '删除定时任务',
  'recording.export': '导出会话录制',
  'folder_export.create': '创建目录后台导出',
  'folder_export.download': '下载目录后台导出',
  'folder_export.cancel': '取消目录后台导出',
  'folder_export.retry': '重试目录后台导出',
  'sftp.chown': '修改文件属主',
  'sftp.extract': '解压远端压缩包',
  'audit.archive.download': '下载审计归档',
};

const TARGET_TYPE_LABELS: Record<string, string> = {
  auth: '登录',
  host: '主机',
  keychain: '密钥',
  session: '会话',
  process_logs: '进程日志',
  batch: '批量任务',
  security: '安全',
  cli_token: 'CLI 令牌',
  mcp: 'MCP',
  backup: '云端备份',
  scheduled: '定时任务',
  recording: '会话录制',
  folder_export: '目录导出',
  audit_archive: '审计归档',
  push: 'Web Push',
  alert_channel: '告警渠道',
  alert_routes: '告警路由',
  sftp: 'SFTP 文件',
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
  if (!targetId) return type === '会话' ? '临时连接' : type;
  return `${type} · ${targetId}`;
}

/** 审计来源展示：web/access/cli:<令牌名称>；旧记录或未知来源统一显示为「未知来源」。 */
export function auditSourceLabel(source: string | null | undefined): string {
  if (source === null || source === undefined) return '未知来源';
  const value = source.trim();
  if (!value || value === 'unknown') return '未知来源';
  if (value === 'web') return 'Web';
  if (value === 'access') return 'Access';
  if (value === 'cli') return 'CLI';
  if (value.startsWith('cli:')) {
    const name = value.slice(4).trim();
    return name ? `CLI · ${name}` : 'CLI';
  }
  return value;
}
