import type { Env } from '../types.ts';
import {
  GENESIS_HASH, computeAuditChainFields, computeAuditChainFieldsBatch, insertChainedAudit, insertChainedAuditBatch,
  type AuditChainHead, type AuditChainRecordInput,
} from '../accounts/audit-chain.ts';

interface StoredHead extends AuditChainHead {
  accountId: string;
}

const HEAD_KEY = 'head';
const AUDIT_CHAIN_BATCH_MAX = 100;

function parseAuditRecord(value: unknown): AuditChainRecordInput | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.accountId !== 'string'
    || typeof record.action !== 'string' || typeof record.targetType !== 'string'
    || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
    return null;
  }
  if (record.targetId !== undefined && record.targetId !== null && typeof record.targetId !== 'string') return null;
  if (record.source !== undefined && record.source !== null && typeof record.source !== 'string') return null;
  if (record.details !== undefined && record.details !== null && typeof record.details !== 'string') return null;
  return {
    id: record.id,
    accountId: record.accountId,
    action: record.action,
    targetType: record.targetType,
    targetId: typeof record.targetId === 'string' ? record.targetId : null,
    createdAt: record.createdAt,
    source: typeof record.source === 'string' ? record.source : null,
    details: typeof record.details === 'string' ? record.details : null,
  };
}

/**
 * 每账户单写者审计链 DO（N-4）：串行化同一账户的链追加，避免并发请求算出相同 seq/prev_hash，
 * 也避免每请求在 D1 重算整链。D1 单条 INSERT 成功后提交 DO 链头；DO 存储丢失时从
 * audit_chain_heads（迁移 0020 触发器维护）恢复。
 */
export class AuditChainDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private queue: Promise<void> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async loadHead(accountId: string): Promise<AuditChainHead> {
    const stored = await this.state.storage.get<StoredHead>(HEAD_KEY);
    if (stored && stored.accountId === accountId) {
      return { seq: stored.seq, hash: stored.hash, keyId: stored.keyId ?? null };
    }
    const row = await this.env.DB.prepare(
      'SELECT seq, hash, key_id FROM audit_chain_heads WHERE account_id = ?',
    ).bind(accountId).first<{ seq: number; hash: string; key_id: string | null }>();
    if (!row) return { seq: 0, hash: GENESIS_HASH, keyId: null };
    return { seq: Number(row.seq), hash: row.hash, keyId: row.key_id ?? null };
  }

  /** 只读链头（D4）：经串行队列读取，保证看到的是某个已提交状态；不写存储、不推进链头。 */
  private async readHead(accountId: string): Promise<Response> {
    try {
      return await this.enqueue(async () => {
        const stored = await this.state.storage.get<StoredHead>(HEAD_KEY);
        if (stored && stored.accountId === accountId) {
          return Response.json({
            accountId, seq: stored.seq, hash: stored.hash, keyId: stored.keyId ?? null, source: 'storage',
          });
        }
        const row = await this.env.DB.prepare(
          'SELECT seq, hash, key_id FROM audit_chain_heads WHERE account_id = ?',
        ).bind(accountId).first<{ seq: number; hash: string; key_id: string | null }>();
        if (row) {
          return Response.json({
            accountId, seq: Number(row.seq), hash: row.hash, keyId: row.key_id ?? null, source: 'd1',
          });
        }
        return Response.json({ accountId, seq: 0, hash: GENESIS_HASH, keyId: null, source: 'genesis' });
      });
    } catch {
      return Response.json({ error: 'Audit chain head read failed' }, { status: 500 });
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/head') {
      if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
      const accountId = url.searchParams.get('accountId');
      if (typeof accountId !== 'string' || accountId.length === 0) {
        return Response.json({ error: 'Invalid account id' }, { status: 400 });
      }
      return this.readHead(accountId);
    }
    if (request.method !== 'POST' || (url.pathname !== '/append' && url.pathname !== '/append-batch')) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    if (url.pathname === '/append-batch') return this.appendBatch(request);
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid audit record' }, { status: 400 });
    }
    const record = parseAuditRecord(payload);
    if (!record) {
      return Response.json({ error: 'Invalid audit record' }, { status: 400 });
    }
    try {
      return await this.enqueue(async () => {
        const head = await this.loadHead(record.accountId);
        const fields = await computeAuditChainFields(this.env, record, head);
        await insertChainedAudit(this.env, record, fields);
        await this.state.storage.put(HEAD_KEY, {
          accountId: record.accountId, seq: fields.seq, hash: fields.hash, keyId: fields.keyId,
        } satisfies StoredHead);
        return Response.json(fields);
      });
    } catch {
      return Response.json({ error: 'Audit chain append failed' }, { status: 500 });
    }
  }

  /** 原子批量追加：同一账号链内一次分配连续 seq 并串联 hash，D1 batch 写入全部成功后才推进链头。 */
  private async appendBatch(request: Request): Promise<Response> {
    let body: { accountId?: unknown; records?: unknown };
    try {
      body = await request.json() as { accountId?: unknown; records?: unknown };
    } catch {
      return Response.json({ error: 'Invalid audit record batch' }, { status: 400 });
    }
    if (!body || typeof body.accountId !== 'string' || body.accountId.length === 0
      || !Array.isArray(body.records) || body.records.length === 0
      || body.records.length > AUDIT_CHAIN_BATCH_MAX) {
      return Response.json({ error: 'Invalid audit record batch' }, { status: 400 });
    }
    const accountId = body.accountId;
    const records: AuditChainRecordInput[] = [];
    for (const item of body.records) {
      const record = parseAuditRecord(item);
      if (!record || record.accountId !== accountId) {
        return Response.json({ error: 'Invalid audit record batch' }, { status: 400 });
      }
      records.push(record);
    }
    try {
      return await this.enqueue(async () => {
        const head = await this.loadHead(accountId);
        const result = await computeAuditChainFieldsBatch(this.env, records, head);
        await insertChainedAuditBatch(this.env, records, result.fields);
        await this.state.storage.put(HEAD_KEY, {
          accountId, seq: result.head.seq, hash: result.head.hash, keyId: result.head.keyId,
        } satisfies StoredHead);
        return Response.json({
          appended: records.length,
          fields: result.fields,
          head: { seq: result.head.seq, hash: result.head.hash, keyId: result.head.keyId },
        });
      });
    } catch {
      return Response.json({ error: 'Audit chain batch append failed' }, { status: 500 });
    }
  }
}
