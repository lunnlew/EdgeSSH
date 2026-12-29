/**
 * 危险命令识别：批量执行 / runbook 在真正连接主机前对替换后的完整命令做检测，
 * 命中时要求 step-up 二次验证或显式确认（默认拒绝）。
 *
 * 检测偏保守（宁可多要求一次确认），覆盖：
 * - `rm -rf` / `rm -fr` / `rm -r` / `rm -f` / `rm --recursive` / `rm --force`
 * - `dd`（带 if=/of= 或作为命令执行）
 * - `shutdown`、`reboot`、`poweroff`、`halt`
 * - `mkfs`（含 `mkfs.ext4` 等）、`mke2fs`、`wipefs`、`shred`
 * - 文件输出重定向 `>` / `>>`（排除 `2>&1`、`>&2` 与 `/dev/null`）
 */

const DANGEROUS_PATTERNS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  { reason: 'rm -rf', pattern: /\brm\s+(?:-[A-Za-z]*[rRf][A-Za-z]*|--(?:recursive|force)\b)/ },
  { reason: 'dd', pattern: /(?:^|[;&|(\n]\s*)(?:sudo\s+)?dd(?:\s|$)/ },
  { reason: 'dd', pattern: /\bdd\b[^\n;|&]*(?:\bif=|\bof=)/ },
  { reason: 'shutdown', pattern: /\bshutdown\b/ },
  { reason: 'reboot', pattern: /\breboot\b/ },
  { reason: 'poweroff', pattern: /\bpoweroff\b/ },
  { reason: 'halt', pattern: /\bhalt\b/ },
  { reason: 'mkfs', pattern: /\bmkfs(?:\.[A-Za-z0-9_-]+)?\b|\bmke2fs\b/ },
  { reason: 'wipefs', pattern: /\bwipefs\b/ },
  { reason: 'shred', pattern: /\bshred\b/ },
];

/** 扫描引号外的输出重定向；跳过文件描述符复制（>&）与 /dev/null。 */
function hasFileRedirect(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote) {
      if (quote === '"' && char === '\\') { index++; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '\\') { index++; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    // `&>` / `&>>`（bash 同时重定向 stdout 与 stderr）
    if (char === '&' && command[index + 1] === '>') {
      let next = index + 2;
      if (command[next] === '>') next++;
      while (command[next] === ' ' || command[next] === '\t') next++;
      if (!command.slice(next).startsWith('/dev/null')) return true;
      index = next + '/dev/null'.length - 1;
      continue;
    }
    if (char !== '>') continue;
    let next = index + 1;
    // `>&` 复制文件描述符或关闭（2>&1、>&2、>&-）
    if (command[next] === '&') { index = next; continue; }
    if (command[next] === '>') next++;
    while (command[next] === ' ' || command[next] === '\t') next++;
    const target = command.slice(next);
    if (target.startsWith('/dev/null')) {
      index = next + '/dev/null'.length - 1;
      continue;
    }
    return true;
  }
  return false;
}

/** 返回命中原因列表（去重，空数组表示未命中危险命令）。 */
export function detectDangerousCommand(command: string): string[] {
  if (typeof command !== 'string' || !command) return [];
  const reasons: string[] = [];
  for (const { reason, pattern } of DANGEROUS_PATTERNS) {
    if (pattern.test(command) && !reasons.includes(reason)) reasons.push(reason);
  }
  if (hasFileRedirect(command) && !reasons.includes('output redirection')) reasons.push('output redirection');
  return reasons;
}

export function isDangerousCommand(command: string): boolean {
  return detectDangerousCommand(command).length > 0;
}
