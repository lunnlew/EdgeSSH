export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'auth.login': '登录',
  'auth.logout': '退出登录',
  'auth.session_revoke': '退出此设备',
  'host.create': '新建主机',
  'host.update': '修改主机',
  'host.delete': '删除主机',
  'host.credentials.read': '查看主机凭据',
  'host.jump_credentials.read': '查看跳板机凭据',
  'keychain.create': '新建密钥',
  'keychain.update': '修改密钥',
  'keychain.delete': '删除密钥',
  'keychain.private_key.export': '导出私钥',
  'session.create': '建立会话',
  'security.otp.enable': '启用二次验证',
  'security.otp.disable': '关闭二次验证',
  'cli_token.create': '创建 CLI 令牌',
  'cli_token.revoke': '撤销 CLI 令牌',
};

const TARGET_TYPE_LABELS: Record<string, string> = {
  auth: '登录',
  host: '主机',
  keychain: '密钥',
  session: '会话',
  security: '安全',
  cli_token: 'CLI 令牌',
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
