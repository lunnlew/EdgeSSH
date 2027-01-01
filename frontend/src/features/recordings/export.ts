/**
 * 会话录制导出 asciicast v2（.cast）的客户端：录制回放页懒加载使用。
 * 服务端在启用 MFA 时要求 step-up，遇到 403 step_up_required 自动完成二次验证并重试一次。
 */
import { APIError, performRequest } from '../../shared/cloud-api';
import { bilingual } from '../../shared/i18n.ts';
import { clearStepUpToken, requestStepUpToken } from '../../shared/step-up';

export async function fetchRecordingCast(id: string): Promise<{ filename: string; blob: Blob }> {
  const path = `/api/recording/${encodeURIComponent(id)}/export`;
  const perform = () => performRequest(path, 'GET', undefined, true);
  let response = await perform();
  if (response.status === 403) {
    const data = await response.clone().json().catch(() => ({}) as Record<string, unknown>) as Record<string, unknown>;
    if (data.code === 'step_up_required' || data.stepUp === 'otp') {
      const token = await requestStepUpToken();
      if (!token) throw new APIError(bilingual('已取消二次验证，请稍后重试。', "Verification was cancelled. Please try again later."), 403);
      response = await perform();
    }
  }
  if (!response.ok) {
    let message = bilingual('导出录制失败，请重试。', "Failed to export the recording. Please try again.");
    try {
      const data = await response.json() as { error?: string };
      if (typeof data.error === 'string' && data.error) message = data.error;
    } catch { /* 非 JSON 错误响应沿用默认文案。 */ }
    if (response.status === 401) {
      clearStepUpToken();
      window.dispatchEvent(new Event('auth-required'));
    }
    throw new APIError(message, response.status);
  }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  const blob = await response.blob();
  // step-up 令牌单次使用，成功消费后清除缓存，避免下次请求复用已失效令牌。
  clearStepUpToken();
  return {
    filename: match?.[1] ?? `edgessh-recording-${id}.cast`,
    blob: new Blob([blob], { type: response.headers.get('Content-Type') ?? 'application/x-asciicast' }),
  };
}
