import type { Env } from '../types.ts';
import {
  GENESIS_HASH, computeAuditChainFields, insertChainedAudit,
  type AuditChainHead, type AuditChainRecordInput,
} from '../accounts/audit-chain.ts';

interface StoredHead extends AuditChainHead {
  accountId: string;
}

const HEAD_KEY = 'head';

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

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/append' || request.method !== 'POST') {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    let record: AuditChainRecordInput;
    try {
      record = await request.json<AuditChainRecordInput>();
    } catch {
      return Response.json({ error: 'Invalid audit record' }, { status: 400 });
    }
    if (!record || typeof record.id !== 'string' || typeof record.accountId !== 'string'
      || typeof record.action !== 'string' || typeof record.targetType !== 'string'
      || typeof record.createdAt !== 'number') {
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
}
