/** CLI 连接阶段计时（S19）：仅输出到 stderr，默认关闭，不影响 stdout JSON。 */

export function timingEnabled(options = {}, env = process.env) {
  if (options?.timings === true) return true;
  const value = env?.EDGESSH_TIMING;
  return typeof value === 'string' && /^(1|true|yes|on)$/i.test(value.trim());
}

function formatMs(value) {
  return `${Math.max(0, value).toFixed(1)}ms`;
}

export class CliTiming {
  constructor() {
    this.startedAt = performance.now();
    this.starts = new Map();
    this.phases = [];
  }

  begin(label) {
    this.starts.set(label, performance.now());
  }

  end(label) {
    const startedAt = this.starts.get(label);
    if (startedAt === undefined) return;
    this.starts.delete(label);
    this.phases.push({ label, ms: Math.max(0, performance.now() - startedAt) });
  }

  lines() {
    const parts = this.phases.map(({ label, ms }) => `${label}=${formatMs(ms)}`);
    parts.push(`total=${formatMs(performance.now() - this.startedAt)}`);
    return parts;
  }

  format() {
    return `edgessh timing: ${this.lines().join(', ')}`;
  }

  flush(stream = process.stderr) {
    stream.write(`${this.format()}\n`);
  }
}
