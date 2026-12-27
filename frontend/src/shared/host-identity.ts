// 主机身份键只由用户名、主机与端口组成，用于指纹索引与连接历史去重。
export function hostIdentityKey(host: string, port: number, username: string): string {
  return `${username}@${host.toLowerCase()}:${port}`;
}

export function hostIdentityLabel(host: string, port: number, username: string): string {
  const displayHost = host.includes(':') ? `[${host}]` : host;
  return `${username}@${displayHost}:${port}`;
}
