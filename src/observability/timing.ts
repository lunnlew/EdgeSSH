/**
 * Worker API 请求计时（S19）：仅使用 performance.now() 记点，不写 D1/KV。
 * Server-Timing 仅输出固定阶段名与毫秒数，不包含路由、主机名、账号或任何凭据。
 */

export interface ServerTimingMetrics {
  authMs: number;
  d1Ms: number;
  handlerMs: number;
  totalMs: number;
}

function safeDuration(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(Math.min(value, 2_147_483_647) * 10) / 10;
}

/** 生成合法的 Server-Timing 值：`name;dur=<number>`（逗号分隔）。 */
export function formatServerTiming(metrics: ServerTimingMetrics): string {
  return [
    `auth;dur=${safeDuration(metrics.authMs)}`,
    `d1;dur=${safeDuration(metrics.d1Ms)}`,
    `handler;dur=${safeDuration(metrics.handlerMs)}`,
    `total;dur=${safeDuration(metrics.totalMs)}`,
  ].join(', ');
}

/**
 * 附加 Server-Timing 响应头。WebSocket 101 升级响应必须原样透传，
 * 重新包装 Response 会破坏升级握手（与 corsResponse 相同的限制），因此跳过。
 */
export function attachServerTiming(response: Response, metrics: ServerTimingMetrics): Response {
  if (response.status === 101 || response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set('Server-Timing', formatServerTiming(metrics));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class ApiTiming {
  readonly startedAt = performance.now();
  private authDoneAt: number | undefined;
  private d1TotalMs = 0;

  markAuthDone(): void {
    if (this.authDoneAt === undefined) this.authDoneAt = performance.now();
  }

  addD1(durationMs: number): void {
    if (Number.isFinite(durationMs) && durationMs > 0) this.d1TotalMs += durationMs;
  }

  snapshot(now = performance.now()): ServerTimingMetrics {
    const authMs = this.authDoneAt === undefined ? now - this.startedAt : this.authDoneAt - this.startedAt;
    const handlerMs = this.authDoneAt === undefined ? 0 : now - this.authDoneAt;
    return { authMs, d1Ms: this.d1TotalMs, handlerMs, totalMs: now - this.startedAt };
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/** 包裹 D1 绑定以累计当前请求等待 D1 的时间；不执行任何额外查询或写入。 */
export function withD1Timing<T extends object>(env: T, timing: ApiTiming): T {
  const db = (env as { DB?: D1Database }).DB;
  if (!db || typeof db.prepare !== 'function') return env;
  const rawStatements = new WeakMap<object, object>();
  const measure = (invoke: () => unknown): unknown => {
    const startedAt = performance.now();
    let result: unknown;
    try {
      result = invoke();
    } catch (error) {
      timing.addD1(performance.now() - startedAt);
      throw error;
    }
    if (!isThenable(result)) return result;
    return new Promise<unknown>((resolve, reject) => {
      result.then(
        (value) => { timing.addD1(performance.now() - startedAt); resolve(value); },
        (error) => { timing.addD1(performance.now() - startedAt); reject(error); },
      );
    });
  };
  const wrapStatement = (statement: unknown): unknown => {
    if (!statement || typeof statement !== 'object') return statement;
    const proxy = new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (property === 'bind') return (...args: unknown[]) => wrapStatement(value.apply(target, args));
        if (property === 'first' || property === 'all' || property === 'run' || property === 'raw') {
          return (...args: unknown[]) => measure(() => value.apply(target, args));
        }
        return (...args: unknown[]) => value.apply(target, args);
      },
    });
    rawStatements.set(proxy, statement);
    return proxy;
  };
  const unwrap = (value: unknown): unknown => (
    value && typeof value === 'object' && rawStatements.has(value) ? rawStatements.get(value) : value
  );
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'prepare') return (...args: unknown[]) => wrapStatement(value.apply(target, args));
      if (property === 'batch' || property === 'exec') {
        return (...args: unknown[]) => measure(() => value.apply(
          target,
          args.map((arg) => (Array.isArray(arg) ? arg.map(unwrap) : unwrap(arg))),
        ));
      }
      return value.bind(target);
    },
  });
  return new Proxy(env, {
    get(target, property) {
      if (property === 'DB') return wrappedDb;
      return Reflect.get(target, property, target);
    },
  });
}
