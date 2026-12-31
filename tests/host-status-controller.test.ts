import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { CloudHost, HostStatusResult } from '../src/shared/host-contracts.ts';

const bundle = await build({
  stdin: {
    contents: `export * from './frontend/src/features/hosts/status.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  plugins: [{
    name: 'stub-cloud-api',
    setup(builder) {
      builder.onResolve({ filter: /shared\/cloud-api$/ }, () => ({ path: 'cloud-api', namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export async function probeHostStatus(id) { throw new Error('single probe not configured'); }
          export async function probeHostStatusBatch() { throw new Error('batch probe not configured'); }
        `,
      }));
    },
  }],
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {
  HostStatusController,
  hostStatusPollDelay,
  HOST_STATUS_MAX_BACKOFF_MS,
  HOST_STATUS_POLL_MS,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as any;
import type { HostStatusDependencies, HostStatusTimer } from '../frontend/src/features/hosts/status.ts';

function makeHost(id: string, host = '8.8.8.8', port = 22): CloudHost {
  return {
    id, name: id, group: 'g', host, port, username: 'root', authMethod: 'password',
    initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
    location: null, sessionPlacement: 'auto', system: null, hasCredential: true, updatedAt: 1,
  };
}

class FakeTimers implements HostStatusTimer {
  private sequence = 0;
  private readonly callbacks = new Map<number, { at: number; run: () => void }>();
  now = 0;

  set(callback: () => void, delayMs: number): number {
    const id = ++this.sequence;
    this.callbacks.set(id, { at: this.now + delayMs, run: callback });
    return id;
  }

  clear(handle: unknown): void {
    this.callbacks.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.callbacks.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      this.callbacks.delete(due[0]);
      this.now = due[1].at;
      due[1].run();
    }
    this.now = target;
  }

  get pending(): number {
    return this.callbacks.size;
  }
}

function result(id: string, status: 'online' | 'offline' | 'unknown' = 'online'): HostStatusResult {
  return { status, scope: 'target', host: '8.8.8.8', port: 22, checkedAt: 100, latencyMs: 10 };
}

function makeRoot(): HTMLElement {
  // 测试始终提供 visibleHostIds，控制器不会查询 DOM；提供最小 HTMLElement 替身。
  return {
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
}

function mountRow(_root: HTMLElement, _id: string, _visible = true): void {
  // 行 DOM 仅用于默认视口计算；测试注入 visibleHostIds，无需真实行。
}

function createController(
  timers: FakeTimers,
  options: {
    hosts?: CloudHost[];
    visibleIds?: string[];
    hidden?: boolean;
    probeBatch?: (ids: string[]) => Promise<Record<string, HostStatusResult>>;
    probeSingle?: (id: string) => Promise<HostStatusResult>;
    onEntry?: (id: string) => void;
    onAlert?: (host: CloudHost, signature: string, state: 'online' | 'offline' | 'unknown', scope?: any, detail?: string) => void;
  } = {},
) {
  const root = makeRoot();
  const hosts = options.hosts ?? [makeHost('h1')];
  for (const host of hosts) mountRow(root, host.id);
  const entries: string[] = [];
  const alerts: Array<{ host: CloudHost; state: string }> = [];
  const deps: HostStatusDependencies = {
    root,
    hosts: () => hosts,
    authenticated: () => true,
    isHome: () => true,
    onEntry: (id) => { entries.push(id); options.onEntry?.(id); },
    onAlert: (host, signature, state) => { alerts.push({ host, state }); options.onAlert?.(host, signature, state); },
    timer: timers,
    documentHidden: () => options.hidden ?? false,
    now: () => timers.now,
    random: () => 0.5,
    ...(options.visibleIds ? { visibleHostIds: () => options.visibleIds! } : {}),
    ...(options.probeBatch ? { probeBatch: options.probeBatch } : {}),
    ...(options.probeSingle ? { probeSingle: options.probeSingle } : {}),
  };
  return { controller: new HostStatusController(deps), root, hosts, entries, alerts, timers };
}

test('批量探测：可见主机合并为一次请求，304 数据不闪屏，单台失败不影响其他主机', async () => {
  const timers = new FakeTimers();
  const hosts = [makeHost('h1'), makeHost('h2'), makeHost('h3')];
  const requested: string[][] = [];
  const { controller, entries } = createController(timers, {
    hosts,
    visibleIds: ['h1', 'h2', 'h3'],
    probeBatch: async (ids) => {
      requested.push(ids);
      return { h1: result('h1'), h3: result('h3', 'offline') };
    },
  });
  await controller.refresh();
  assert.equal(requested.length, 1);
  assert.deepEqual(requested[0], ['h1', 'h2', 'h3']);
  assert.equal(controller.entryFor(hosts[0])!.state, 'online');
  assert.equal(controller.entryFor(hosts[2])!.state, 'offline');
  // h2 未返回 → 视为未知，仍写入 entry（不闪屏）。
  assert.equal(controller.entryFor(hosts[1])!.state, 'unknown');
  assert.deepEqual(new Set(entries), new Set(['h1', 'h2', 'h3']));
});

test('可见主机超过单次批量上限时按 50 台分批探测', async () => {
  const timers = new FakeTimers();
  const hosts = Array.from({ length: 60 }, (_, index) => makeHost(`h${index}`));
  const batches: string[][] = [];
  const { controller } = createController(timers, {
    hosts,
    visibleIds: hosts.map((host) => host.id),
    probeBatch: async (ids) => {
      batches.push(ids);
      return Object.fromEntries(ids.map((id) => [id, result(id)]));
    },
  });
  await controller.refresh();
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 50);
  assert.equal(batches[1].length, 10);
  assert.ok(hosts.every((host) => controller.entryFor(host)!.state === 'online'));
});

test('可见性：隐藏时暂停并停止定时器，恢复后立即刷新一次', async () => {
  const timers = new FakeTimers();
  let hidden = false;
  let requested = 0;
  const { controller } = createController(timers, {
    visibleIds: ['h1'],
    hidden,
    probeBatch: async () => { requested++; return { h1: result('h1') }; },
  });
  await controller.refresh();
  assert.equal(requested, 1);
  assert.ok(timers.pending > 0, '刷新后安排下一次轮询');
  const timerCount = timers.pending;

  // 隐藏：暂停清除定时器，不再调度。
  hidden = true;
  controller.pause();
  assert.equal(timers.pending, 0);

  // 恢复：refresh(true) 立即探测并重新调度。
  hidden = false;
  await controller.refresh(true);
  assert.equal(requested, 2);
  assert.equal(timers.pending, timerCount);
});

test('离开首页或未认证时暂停；重新进入后恢复周期', async () => {
  const timers = new FakeTimers();
  let home = true;
  let authenticated = true;
  let requested = 0;
  const root = makeRoot();
  mountRow(root, 'h1');
  const controller = new HostStatusController({
    root,
    hosts: () => [makeHost('h1')],
    authenticated: () => authenticated,
    isHome: () => home,
    onEntry: () => undefined,
    onAlert: () => undefined,
    timer: timers,
    documentHidden: () => false,
    now: () => timers.now,
    random: () => 0.5,
    visibleHostIds: () => ['h1'],
    probeBatch: async () => { requested++; return { h1: result('h1') }; },
  });
  home = false;
  await controller.refresh();
  assert.equal(requested, 0);
  assert.equal(timers.pending, 0);
  home = true;
  await controller.refresh(true);
  assert.equal(requested, 1);
  assert.ok(timers.pending > 0);
  authenticated = false;
  controller.clear();
  assert.equal(timers.pending, 0);
});

test('单一抖动定时器：在途刷新被合并为一次，失败按指数退避', async () => {
  // 在途期间再次 refresh 不启动并发请求（合并为一次）。
  const timers = new FakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requested = 0;
  const { controller } = createController(timers, {
    visibleIds: ['h1'],
    probeBatch: async () => { requested++; await gate; return { h1: result('h1') }; },
  });
  const p1 = controller.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requested, 1, '首次刷新已开始');
  const p2 = controller.refresh(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requested, 1, '在途请求期间的第二次 refresh 被合并，未启动并发请求');
  release();
  await Promise.all([p1, p2]);
  assert.equal(requested, 1, '完成后没有重复探测');
  assert.ok(timers.pending > 0, '完成后只安排一个轮询定时器');

  // 失败退避：返回空结果不视为失败，抛错则连续失败指数退避。
  const timers2 = new FakeTimers();
  let failing = true;
  const c2 = createController(timers2, {
    visibleIds: ['h1'],
    probeBatch: async () => {
      if (failing) throw new Error('boom');
      return { h1: result('h1') };
    },
  });
  await c2.controller.refresh();
  assert.equal(timers2.pending, 1);
  const firstDelay = [...(timers2 as any).callbacks.values()][0].at - timers2.now;
  assert.ok(firstDelay > HOST_STATUS_POLL_MS, '失败后第一次退避 > 基础周期');
  timers2.advance(firstDelay);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(timers2.pending, 1, '仍失败继续退避');
  const secondDelay = [...(timers2 as any).callbacks.values()][0].at - timers2.now;
  assert.ok(secondDelay > firstDelay, '退避递增');
  failing = false;
  timers2.advance(secondDelay);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(timers2.pending, 1);
});

test('退避间隔计算：正常抖动、失败指数增长与上限', () => {
  const normal = hostStatusPollDelay(0, () => 0.5);
  assert.equal(normal, HOST_STATUS_POLL_MS);
  assert.ok(hostStatusPollDelay(1, () => 0) >= HOST_STATUS_POLL_MS * 2 * 0.8);
  assert.equal(hostStatusPollDelay(10, () => 0.5), HOST_STATUS_MAX_BACKOFF_MS);
  assert.ok(hostStatusPollDelay(1, () => 1) <= HOST_STATUS_POLL_MS * 2 * 1.2);
  assert.ok(hostStatusPollDelay(0, () => 1) > HOST_STATUS_POLL_MS);
  assert.ok(hostStatusPollDelay(0, () => 0) < HOST_STATUS_POLL_MS);
});

test('不支持批量端点时回退串行单主机探测', async () => {
  const timers = new FakeTimers();
  const hosts = [makeHost('h1'), makeHost('h2'), makeHost('h3'), makeHost('h4'), makeHost('h5')];
  let singleActive = 0;
  let singleMax = 0;
  let batchCalled = 0;
  const { controller } = createController(timers, {
    hosts,
    visibleIds: hosts.map((host) => host.id),
    probeBatch: async () => { batchCalled++; throw Object.assign(new Error('not found'), { status: 404 }); },
    probeSingle: async (id) => {
      singleActive++;
      singleMax = Math.max(singleMax, singleActive);
      await new Promise((resolve) => setTimeout(resolve, 2));
      singleActive--;
      return result(id, id === 'h3' ? 'offline' : 'online');
    },
  });
  await controller.refresh();
  assert.equal(batchCalled, 1);
  assert.ok(singleMax <= 4, `单主机回退并发应 ≤4，实际 ${singleMax}`);
  assert.equal(controller.entryFor(hosts[0])!.state, 'online');
  assert.equal(controller.entryFor(hosts[2])!.state, 'offline');
  assert.equal(controller.entryFor(hosts[4])!.state, 'online');
});
