import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createExtensionTokenVerifier } from '../src/auth/verifyExtensionToken.ts';
import type { SqlClientLike, SqlPoolLike } from '../src/db/migrate.ts';
import {
  computeWebhookHmacSignature,
  createWebhookHmacVerifier,
} from '../src/middleware/verifyWebhookHmac.ts';
import { reapStuckExecutions } from '../src/workers/stuckExecutionReaper.ts';

describe('createExtensionTokenVerifier (janela de graça e auditoria)', () => {
  const rawToken = 'tts_ext_0123456789abcdef0123456789abcdef0123456789abcdef';
  const expectedHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');

  function makeTokenPool(row: Record<string, unknown> | null) {
    const auditInserts: unknown[][] = [];
    const updatedLastUsed: string[] = [];

    const query = vi.fn(async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      if (sql.includes('FROM extension_tokens')) {
        if (row && params?.[0] === expectedHash) {
          return { rows: [row as T], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO token_audit_log')) {
        auditInserts.push(params ?? []);
        return { rows: [] as T[], rowCount: 1 };
      }
      if (sql.includes('UPDATE extension_tokens SET last_used_at')) {
        updatedLastUsed.push(String(params?.[0]));
        return { rows: [] as T[], rowCount: 1 };
      }
      return { rows: [] as T[], rowCount: 0 };
    });

    const typedQuery = query as unknown as SqlClientLike['query'];
    const pool: SqlPoolLike = {
      query: typedQuery,
      connect: async () => ({ query: typedQuery, release: () => undefined }),
    };
    return { pool, auditInserts, updatedLastUsed };
  }

  it('aceita token ativo dentro da validade e atualiza last_used_at', async () => {
    const now = Date.parse('2026-12-30T10:00:00.000Z');
    const { pool, updatedLastUsed, auditInserts } = makeTokenPool({
      id: 'tok_1',
      tenant_id: 'ten_1',
      shop_id: 'shop_1',
      scope: 'ingest:write',
      expires_at: '2027-03-01T00:00:00.000Z',
      revoked_at: null,
      grace_until: null,
    });

    const verify = createExtensionTokenVerifier(pool, () => now);
    const verified = await verify(rawToken);
    expect(verified).toEqual({
      tokenId: 'tok_1',
      tenantId: 'ten_1',
      shopId: 'shop_1',
      scope: 'ingest:write',
      inGracePeriod: false,
    });
    expect(updatedLastUsed).toEqual(['tok_1']);
    expect(auditInserts).toHaveLength(0);
  });

  it('aceita token em janela de graça e rejeita + audita quando a graça expira', async () => {
    const { pool, auditInserts } = makeTokenPool({
      id: 'tok_grace',
      tenant_id: 'ten_1',
      shop_id: 'shop_1',
      scope: 'ingest:write',
      expires_at: '2027-03-01T00:00:00.000Z',
      revoked_at: '2026-12-30T09:00:00.000Z',
      grace_until: '2026-12-30T12:00:00.000Z',
    });

    const duringGrace = createExtensionTokenVerifier(
      pool,
      () => Date.parse('2026-12-30T11:00:00.000Z'),
    );
    const resOk = await duringGrace(rawToken);
    expect(resOk?.inGracePeriod).toBe(true);

    const afterGrace = createExtensionTokenVerifier(
      pool,
      () => Date.parse('2026-12-30T13:00:00.000Z'),
    );
    const resBlocked = await afterGrace(rawToken);
    expect(resBlocked).toBeNull();
    expect(auditInserts).toHaveLength(1);
    expect(auditInserts[0][0]).toBe('tok_grace');
  });
});

describe('reapStuckExecutions (recuperação de fila travada)', () => {
  it('re-enfileira execução travada até o limite e marca como failed quando esgota tentativas', async () => {
    const updates: Array<{ sql: string; params?: unknown[] }> = [];

    const makePool = (priorAttempts: number): SqlPoolLike => {
      const query = vi.fn(async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        if (sql.includes('FROM decision_executions')) {
          return {
            rows: [
              {
                id: 'exec_stuck_1',
                decision_id: 'dec_1',
                execution_channel: 'ads_api',
                action_type: 'recommend_ads_test',
                started_at: '2026-12-30T09:00:00.000Z',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM decision_audit_log')) {
          return { rows: [{ cnt: priorAttempts } as unknown as T], rowCount: 1 };
        }
        updates.push({ sql, params });
        return { rows: [] as T[], rowCount: 1 };
      });
      const typedQuery = query as unknown as SqlClientLike['query'];
      const client: SqlClientLike = { query: typedQuery, release: () => undefined };
      return { query: typedQuery, connect: async () => client };
    };

    const firstPass = await reapStuckExecutions(makePool(0), { stuckMinutes: 15, maxRequeueAttempts: 2 });
    expect(firstPass).toEqual({ reaped: 1, requeued: 1, failed: 0 });
    expect(updates.some((u) => u.sql.includes("status = 'queued'"))).toBe(true);

    updates.length = 0;
    const exhaustedPass = await reapStuckExecutions(makePool(2), { stuckMinutes: 15, maxRequeueAttempts: 2 });
    expect(exhaustedPass).toEqual({ reaped: 1, requeued: 0, failed: 1 });
    expect(updates.some((u) => u.sql.includes('STUCK_IN_FLIGHT_EXHAUSTED'))).toBe(true);
    expect(updates.some((u) => u.sql.includes('UPDATE product_decisions'))).toBe(true);
  });
});

describe('createWebhookHmacVerifier (HMAC-SHA256 + anti-replay 5 min)', () => {
  const secret = 'test_webhook_secret_1234567890';
  const rawBody = JSON.stringify({ event_type: 'daily_report.completed', run_id: 'run_1' });

  function invokeVerifier(
    verifier: ReturnType<typeof createWebhookHmacVerifier>,
    headers: Record<string, string>,
  ) {
    const req = {
      headers,
      rawBody: Buffer.from(rawBody, 'utf8'),
    } as unknown as Request & { rawBody: Buffer };

    let statusCode = 200;
    let body: unknown = null;
    const res = {
      status: (c: number) => {
        statusCode = c;
        return res;
      },
      json: (b: unknown) => {
        body = b;
        return res;
      },
    } as unknown as Response;

    const next = vi.fn();
    verifier(req, res, next);
    return { statusCode, body, calledNext: next.mock.calls.length === 1 };
  }

  it('aceita assinatura válida dentro da janela de 5 min e bloqueia replay duplicado (409)', () => {
    const nowSec = 1_767_100_000;
    const seen = new Set<string>();
    const verifier = createWebhookHmacVerifier({
      signingSecret: secret,
      maxSkewSeconds: 300,
      seenEventIds: seen,
      nowSeconds: () => nowSec,
    });

    const ts = String(nowSec - 20);
    const sig = `sha256=${computeWebhookHmacSignature(secret, ts, rawBody)}`;

    const first = invokeVerifier(verifier, {
      'x-webhook-event-id': 'evt_1',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sig,
    });
    expect(first.calledNext).toBe(true);

    const dup = invokeVerifier(verifier, {
      'x-webhook-event-id': 'evt_1',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sig,
    });
    expect(dup.calledNext).toBe(false);
    expect(dup.statusCode).toBe(409);
    expect(dup.body).toMatchObject({ error: 'webhook_duplicate_event' });
  });

  it('rejeita timestamp fora da janela de 5 min (401) e assinatura adulterada (401)', () => {
    const nowSec = 1_767_100_000;
    const verifier = createWebhookHmacVerifier({
      signingSecret: secret,
      maxSkewSeconds: 300,
      nowSeconds: () => nowSec,
    });

    const staleTs = String(nowSec - 600);
    const staleSig = `sha256=${computeWebhookHmacSignature(secret, staleTs, rawBody)}`;
    const staleRes = invokeVerifier(verifier, {
      'x-webhook-event-id': 'evt_stale',
      'x-webhook-timestamp': staleTs,
      'x-webhook-signature': staleSig,
    });
    expect(staleRes.statusCode).toBe(401);
    expect(staleRes.body).toMatchObject({ error: 'webhook_replay_window_exceeded' });

    const freshTs = String(nowSec - 5);
    const badSig = `sha256=${'a'.repeat(64)}`;
    const badRes = invokeVerifier(verifier, {
      'x-webhook-event-id': 'evt_bad',
      'x-webhook-timestamp': freshTs,
      'x-webhook-signature': badSig,
    });
    expect(badRes.statusCode).toBe(401);
    expect(badRes.body).toMatchObject({ error: 'webhook_signature_mismatch' });
  });
});
