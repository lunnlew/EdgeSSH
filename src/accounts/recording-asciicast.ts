import type { RecordingEvent, RecordingMetadata } from './recording.ts';

/** asciicast v2 默认终端尺寸（录制器不保存 PTY 行列，使用 asciinema 常见默认值）。 */
export const ASCICAST_DEFAULT_WIDTH = 80;
export const ASCICAST_DEFAULT_HEIGHT = 24;
export const ASCICAST_CONTENT_TYPE = 'application/x-asciicast; charset=utf-8';
export const ASCICAST_TITLE = 'EdgeSSH session recording';

const RECORDING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * asciicast v2 header 行：version=2 为必需字段，width/height/timestamp/title 为规范可选字段。
 * 不写入主机、账号、会话 ID 或环境变量，避免泄露部署与连接信息。
 */
export function asciicastHeader(
  recording: Pick<RecordingMetadata, 'startedAt'>,
  options: { width?: number; height?: number; title?: string } = {},
): string {
  const header: Record<string, unknown> = {
    version: 2,
    width: options.width ?? ASCICAST_DEFAULT_WIDTH,
    height: options.height ?? ASCICAST_DEFAULT_HEIGHT,
    timestamp: Math.floor(Number(recording.startedAt) / 1000),
    title: options.title ?? ASCICAST_TITLE,
  };
  return `${JSON.stringify(header)}\n`;
}

/**
 * 录制流到 asciicast v2 事件类型的映射：
 * - 终端输出（t）、stdout（o）、stderr（e）在 v2 中统一为 "o"（v2 没有独立 stderr 事件）；
 * - 录制不采集输入，因此不会产生 "i"；若未来出现输入事件则映射为 "i"。
 */
export function asciicastEventType(stream: RecordingEvent['s'] | 'i'): 'o' | 'i' {
  return stream === 'i' ? 'i' : 'o';
}

/** 事件时间：录制内相对开始的毫秒偏移 → 相对会话开始的秒（保留毫秒精度，非负）。 */
export function asciicastTimeSeconds(offsetMs: number): number {
  if (!Number.isFinite(offsetMs)) return 0;
  return Math.round(Math.max(0, offsetMs)) / 1000;
}

/**
 * 单条 asciicast v2 事件行 `[time, code, data]`。
 * 使用 JSON.stringify 转义引号、反斜杠、控制字符与任意 UTF-8 字符，输出始终是单行合法 JSON。
 */
export function asciicastEventLine(offsetMs: number, stream: RecordingEvent['s'] | 'i', data: string): string {
  return `${JSON.stringify([asciicastTimeSeconds(offsetMs), asciicastEventType(stream), data])}\n`;
}

/** 下载文件名：仅保留白名单 ID 字符，杜绝头注入与路径穿越。 */
export function recordingExportFilename(id: string): string {
  const safe = RECORDING_ID_PATTERN.test(id) ? id : 'recording';
  return `edgessh-recording-${safe}.cast`;
}
