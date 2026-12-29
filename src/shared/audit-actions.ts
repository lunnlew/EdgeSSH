/** 审计动作白名单：后端校验过滤参数与前端筛选项共用同一份清单。 */
export const AUDIT_ACTIONS = [
  'auth.login',
  'auth.logout',
  'auth.session_revoke',
  'host.create',
  'host.update',
  'host.delete',
  'host.credentials.read',
  'host.jump_credentials.read',
  'keychain.create',
  'keychain.update',
  'keychain.delete',
  'keychain.private_key.export',
  'session.create',
  'security.otp.enable',
  'security.otp.disable',
  'cli_token.create',
  'cli_token.revoke',
  'mcp.tool.call',
] as const;
export type AuditAction = typeof AUDIT_ACTIONS[number];
