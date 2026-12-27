/** 浏览器原生下载响应头工具：文件名只通过安全的 ASCII 回退与 RFC 5987 编码输出。 */

export const DOWNLOAD_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export function downloadContentDisposition(filename: string): string {
  const fallback = filename
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 150) || 'download';
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, (char) => (
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  ));
  const quoted = fallback.replace(/[\\"]/g, '_');
  return 'attachment; filename="' + quoted + '"; filename*=UTF-8\'\'' + encoded;
}
