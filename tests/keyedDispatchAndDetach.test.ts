import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { detachPartitionSafe } from '../scripts/detachPartitionSafe.ts';
import { exportPartitionArchive } from '../scripts/exportPartitionArchive.ts';
import type { SqlClientLike, SqlPoolLike } from '../src/db/migrate.ts';
import {
  createKeyedWebhookHmacVerifier,
  type KeyedWebhookRequest,
} from '../src/middleware/verifyWebhookHmacKeyId.ts';
import { queryConnectorHealthFromSql } from '../src/routes/connectorHealth.ts';
import { dispatchKeyedDailyReportWebhook } from '../src/workers/keyedWebhookDispatcher.ts';

describe('queryConnectorHealthFromSql (src/routes/connectorHealth.ts)', () => {
  it('retorna todas as 3 origens, conta falhas consecutivas de webhook e converte alerts numéricos', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('GROUP BY m.source_type')) {
        return {
          rows: [
            {
              source_type: 'extension',
              last_metric_date: '2026-12-29',
              rows_last_7d: 14,
              incomplete_rate_pct: '7.1',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM webhook_deliveries')) {
        return {
          rows: [
            { delivered: false, http_status: 503, run_date: '2026-12-29' },
            { delivered: false, http_status: 502, run_date: '2026-12-28' },
            { delivered: true, http_status: 200, run_date: '2026-12-27' },
          ],
          rowCount: 3,
        };
      }
      return {
        rows: [
          {
            external_sku_id: 'SKU-SQL-1',
            title: 'Serum Facial',
            fee_delta_brl: '42.50',
            effective_fee_pct: '8.75',
            reconciliation_status: 'DRIFT_REVIEW_REQUIRED',
          },
        ],
        rowCount: 1,
      };
    }) as unknown as SqlClientLike['query'];

    const db: SqlPoolLike = {
      query,
      connect: async () => ({ query, release: () => undefined }),
    };

    const res = await queryConnectorHealthFromSql(db, 'ten_alpha');
    expect(res.tenant_id).toBe('ten_alpha');
    expect(res.sources).toHaveLength(3);
    expect(res.sources.find((s) => s.source_type === 'extension')).toEqual({
      source_type: 'extension',
      last_metric_date: '2026-12-29',
      rows_last_7d: 14,
      incomplete_rate_pct: 7.1,
    });
    expect(res.sources.find((s) => s.source_type === 'official_api')?.rows_last_7d).toBe(0);
    expect(res.webhook).toEqual({
      consecutive_failures: 2,
      latest_run_date: '2026-12-29',
      last_http_status: 503,
    });
    expect(res.fee_drift_alerts[0]).toMatchObject({
      external_sku_id: 'SKU-SQL-1',
      fee_delta_brl: 42.5,
      effective_fee_pct: 8.75,
      reconciliation_status: 'DRIFT_REVIEW_REQUIRED',
    });
  });
});

describe('dispatchKeyedDailyReportWebhook (X-Webhook-Key-Id + retry + SSRF)', () => {
  const secret = 'whsec_live_keyed_secret_0123456789';

  function makeRunDb() {
    const inserts: unknown[][] = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM decision_runs')) {
        return {
          rows: [
            {
              run_id: 'run_99',
              run_date: '2026-12-29',
              engine_version: 'engine-1.0.0',
              products_monitored: 12,
              pending_approvals: 3,
              blocked_by_guardrails: 1,
              potential_scale: 4,
              pause_alerts: 1,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO webhook_deliveries')) {
        inserts.push(params ?? []);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }) as unknown as SqlClientLike['query'];

    const db: SqlPoolLike = {
      query,
      connect: async () => ({ query, release: () => undefined }),
    };
    return { db, inserts };
  }

  it('envia X-Webhook-Key-Id validável pelo middleware, faz retry após 503 e registra entrega', async () => {
    const { db, inserts } = makeRunDb();
    const capturedHeaders: Record<string, string>[] = [];
    const capturedBodies: string[] = [];
    let callCount = 0;

    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      capturedHeaders.push(init?.headers as Record<string, string>);
      capturedBodies.push(String(init?.body ?? ''));
      if (callCount === 1) {
        return new Response('upstream unavailable', { status: 503 });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const result = await dispatchKeyedDailyReportWebhook(
      db,
      {
        webhookUrl: 'https://hooks.partner-shop.example/daily',
        keyId: 'key_2027_01',
        signingSecret: secret,
        maxRetries: 2,
        baseBackoffMs: 0,
        fetchImpl: fakeFetch,
      },
      { tenantId: 'ten_1', runId: 'run_99', dashboardUrl: 'https://app.example/dashboard' },
    );

    expect(result).toMatchObject({
      delivered: true,
      status: 200,
      attempts: 2,
      eventId: 'evt_daily_run_99',
      keyId: 'key_2027_01',
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0][3]).toBe(true); // delivered

    // Roundtrip: valida a assinatura enviada usando createKeyedWebhookHmacVerifier
    const lastHeaders = capturedHeaders[1];
    const verifier = createKeyedWebhookHmacVerifier({
      keysById: { key_2027_01: secret },
    });
    const req = {
      headers: {
        'x-webhook-key-id': lastHeaders['X-Webhook-Key-Id'],
        'x-webhook-event-id': lastHeaders['X-Webhook-Event-Id'],
        'x-webhook-timestamp': lastHeaders['X-Webhook-Timestamp'],
        'x-webhook-signature': lastHeaders['X-Webhook-Signature'],
      },
      rawBody: Buffer.from(capturedBodies[1], 'utf8'),
    } as unknown as KeyedWebhookRequest;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
    const next = vi.fn();
    verifier(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(req.verifiedWebhookKeyId).toBe('key_2027_01');
  });

  it('bloqueia URLs inseguras (SSRF/HTTP privado) antes de disparar rede', async () => {
    const { db } = makeRunDb();
    const fakeFetch = vi.fn() as unknown as typeof fetch;

    await expect(
      dispatchKeyedDailyReportWebhook(
        db,
        {
          webhookUrl: 'http://127.0.0.1:8080/internal',
          keyId: 'key_2027_01',
          signingSecret: secret,
          fetchImpl: fakeFetch,
        },
        { tenantId: 'ten_1', runId: 'run_99' },
      ),
    ).rejects.toThrow();
    expect(fakeFetch).not.toHaveBeenCalled();
  });
});

describe('detachPartitionSafe (validação SHA-256 + contagem + DETACH)', () => {
  it('valida manifesto exportado em dry-run, executa DETACH quando autorizado e bloqueia adulteração', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'detach-safe-'));
    try {
      const executedSql: string[] = [];
      let dbRowCount = 2;

      const query = vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('FROM product_daily_metrics') && sql.includes('WHERE metric_date')) {
          return {
            rows: [
              { id: '1', tenant_id: 't1', product_id: 'p1', metric_date: '2024-10-01', source_type: 'extension', gross_revenue: 100 },
              { id: '2', tenant_id: 't1', product_id: 'p2', metric_date: '2024-10-02', source_type: 'extension', gross_revenue: 200 },
            ],
            rowCount: 2,
          };
        }
        if (sql.startsWith('SELECT COUNT(*)::int AS cnt FROM')) {
          return { rows: [{ cnt: dbRowCount }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as unknown as SqlClientLike['query'];

      const db: SqlPoolLike = {
        query,
        connect: async () => ({ query, release: () => undefined }),
      };

      const exported = await exportPartitionArchive(db, {
        partitionName: 'product_daily_metrics_2024_10',
        startDate: '2024-10-01',
        endDate: '2024-11-01',
        outDir: tmpDir,
      });

      // 1. Dry-run não executa DETACH
      const dryRes = await detachPartitionSafe(db, {
        manifestPath: exported.manifestPath,
        executeDetach: false,
      });
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.detached).toBe(false);
      expect(dryRes.verifiedRows).toBe(2);
      expect(executedSql.some((s) => s.includes('DETACH PARTITION'))).toBe(false);

      // 2. Execução autorizada dispara ALTER TABLE ... DETACH PARTITION CONCURRENTLY
      const execRes = await detachPartitionSafe(db, {
        manifestPath: exported.manifestPath,
        executeDetach: true,
      });
      expect(execRes.detached).toBe(true);
      expect(
        executedSql.some((s) =>
          s.includes('ALTER TABLE product_daily_metrics DETACH PARTITION product_daily_metrics_2024_10 CONCURRENTLY;'),
        ),
      ).toBe(true);

      // 3. Divergência de contagem no banco aborta antes do DETACH
      dbRowCount = 99;
      await expect(
        detachPartitionSafe(db, { manifestPath: exported.manifestPath, executeDetach: true }),
      ).rejects.toThrow('db_partition_count_mismatch');
      dbRowCount = 2;

      // 4. Adulteração do CSV dispara archive_sha256_mismatch
      await fs.appendFile(exported.csvPath, 'tampered,line\n', 'utf8');
      await expect(
        detachPartitionSafe(db, { manifestPath: exported.manifestPath, executeDetach: true }),
      ).rejects.toThrow('archive_sha256_mismatch');

      // 5. Identificador inseguro ou path traversal no manifesto são rejeitados
      const badManifestPath = path.join(tmpDir, 'bad.manifest.json');
      await fs.writeFile(
        badManifestPath,
        JSON.stringify({
          partition_name: 'users; DROP TABLE products',
          row_count: 1,
          csv_file: '../etc/passwd',
          sha256: 'a'.repeat(64),
        }),
        'utf8',
      );
      await expect(
        detachPartitionSafe(db, { manifestPath: badManifestPath, executeDetach: true }),
      ).rejects.toThrow('unsafe_sql_identifier');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
