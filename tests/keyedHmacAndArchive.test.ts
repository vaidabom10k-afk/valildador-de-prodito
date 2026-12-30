import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { exportPartitionArchive } from '../scripts/exportPartitionArchive.ts';
import { computeConnectorHealthSnapshot } from '../src/analytics/connectorHealth.ts';
import type { SqlClientLike, SqlPoolLike } from '../src/db/migrate.ts';
import {
  computeKeyedWebhookSignature,
  createKeyedWebhookHmacVerifier,
  type KeyedWebhookRequest,
} from '../src/middleware/verifyWebhookHmacKeyId.ts';
import type { CostProfile, DailyMetric, DecisionRun, Product } from '../src/types/domain.ts';

describe('createKeyedWebhookHmacVerifier (X-Webhook-Key-Id multi-chaves)', () => {
  const keysById = {
    key_2027_01: 'secret_new_active_key_123456',
    key_2026_12: 'secret_prev_grace_key_654321',
  };
  const rawBody = JSON.stringify({ event_type: 'daily_report.completed', run_id: 'run_42' });
  const nowSec = 1_767_200_000;

  function invoke(
    verifier: ReturnType<typeof createKeyedWebhookHmacVerifier>,
    headers: Record<string, string>,
  ) {
    const req = {
      headers,
      rawBody: Buffer.from(rawBody, 'utf8'),
    } as unknown as KeyedWebhookRequest;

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
    return {
      statusCode,
      body,
      calledNext: next.mock.calls.length === 1,
      verifiedKeyId: req.verifiedWebhookKeyId,
    };
  }

  it('valida chaves ativa e em transição retornando verifiedWebhookKeyId e bloqueia duplicata (409)', () => {
    const seen = new Set<string>();
    const verifier = createKeyedWebhookHmacVerifier({
      keysById,
      maxSkewSeconds: 300,
      seenEventIds: seen,
      nowSeconds: () => nowSec,
    });

    const ts = String(nowSec - 15);
    const sigNew = `sha256=${computeKeyedWebhookSignature(keysById.key_2027_01, 'key_2027_01', ts, rawBody)}`;
    const okNew = invoke(verifier, {
      'x-webhook-key-id': 'key_2027_01',
      'x-webhook-event-id': 'evt_key_new',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sigNew,
    });
    expect(okNew.calledNext).toBe(true);
    expect(okNew.verifiedKeyId).toBe('key_2027_01');

    const sigPrev = `sha256=${computeKeyedWebhookSignature(keysById.key_2026_12, 'key_2026_12', ts, rawBody)}`;
    const okPrev = invoke(verifier, {
      'x-webhook-key-id': 'key_2026_12',
      'x-webhook-event-id': 'evt_key_prev',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sigPrev,
    });
    expect(okPrev.calledNext).toBe(true);
    expect(okPrev.verifiedKeyId).toBe('key_2026_12');

    const dup = invoke(verifier, {
      'x-webhook-key-id': 'key_2026_12',
      'x-webhook-event-id': 'evt_key_prev',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sigPrev,
    });
    expect(dup.calledNext).toBe(false);
    expect(dup.statusCode).toBe(409);
    expect(dup.body).toMatchObject({ error: 'webhook_duplicate_event' });
  });

  it('rejeita key_id desconhecido, tentativa de prototype pollution (__proto__) e replay expirado', () => {
    const verifier = createKeyedWebhookHmacVerifier({
      keysById,
      maxSkewSeconds: 300,
      nowSeconds: () => nowSec,
    });

    const ts = String(nowSec - 10);
    const sig = `sha256=${'0'.repeat(64)}`;

    const unknown = invoke(verifier, {
      'x-webhook-key-id': 'key_2025_01',
      'x-webhook-event-id': 'evt_1',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sig,
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.body).toMatchObject({ error: 'unknown_webhook_key_id' });

    const protoAttack = invoke(verifier, {
      'x-webhook-key-id': '__proto__',
      'x-webhook-event-id': 'evt_2',
      'x-webhook-timestamp': ts,
      'x-webhook-signature': sig,
    });
    expect(protoAttack.statusCode).toBe(401);
    expect(protoAttack.body).toMatchObject({ error: 'unknown_webhook_key_id' });

    const staleTs = String(nowSec - 600);
    const staleSig = `sha256=${computeKeyedWebhookSignature(keysById.key_2027_01, 'key_2027_01', staleTs, rawBody)}`;
    const stale = invoke(verifier, {
      'x-webhook-key-id': 'key_2027_01',
      'x-webhook-event-id': 'evt_3',
      'x-webhook-timestamp': staleTs,
      'x-webhook-signature': staleSig,
    });
    expect(stale.statusCode).toBe(401);
    expect(stale.body).toMatchObject({ error: 'webhook_replay_window_exceeded' });
  });
});

describe('exportPartitionArchive (arquivamento CSV + manifesto SHA-256)', () => {
  it('exporta CSV canônico com escape RFC 4180, checksum SHA-256 válido e bloqueia path traversal', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'partition-archive-'));
    try {
      const mockQuery = vi.fn(async () => ({
        rows: [
          {
            id: 'm1',
            tenant_id: 'ten_1',
            product_id: 'prod_1',
            metric_date: '2024-10-01',
            source_type: 'extension',
            gross_revenue: 1250.5,
            raw_payload_hash: 'hash,"quoted"',
          },
        ],
        rowCount: 1,
      })) as unknown as SqlClientLike['query'];

      const db: SqlPoolLike = {
        query: mockQuery,
        connect: async () => ({ query: mockQuery, release: () => undefined }),
      };

      const res = await exportPartitionArchive(db, {
        partitionName: 'product_daily_metrics_2024_10',
        startDate: '2024-10-01',
        endDate: '2024-11-01',
        outDir: tmpDir,
      });

      const csvDisk = await fs.readFile(res.csvPath, 'utf8');
      const manifestDisk = JSON.parse(await fs.readFile(res.manifestPath, 'utf8'));
      const actualHash = crypto.createHash('sha256').update(csvDisk, 'utf8').digest('hex');

      expect(res.rowCount).toBe(1);
      expect(res.sha256).toBe(actualHash);
      expect(manifestDisk.sha256).toBe(actualHash);
      expect(manifestDisk.parquet_conversion_hint).toContain('product_daily_metrics_2024_10.parquet');
      expect(csvDisk).toContain('"hash,""quoted"""');

      await expect(
        exportPartitionArchive(db, {
          partitionName: '../evil_partition',
          startDate: '2024-10-01',
          endDate: '2024-11-01',
          outDir: tmpDir,
        }),
      ).rejects.toThrow('invalid_partition_name');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('computeConnectorHealthSnapshot (GET /v1/health/connectors)', () => {
  it('consolida ingestão por source_type, falhas consecutivas de webhook e alertas de drift de taxas', () => {
    const products: Product[] = [
      {
        id: 'p1',
        ownerId: 'u1',
        externalSkuId: 'SKU-HEALTH-1',
        title: 'Escova Secadora',
        lifecyclePhase: 'profitable',
        autonomyMode: 'semi_auto',
        isActive: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    ];
    const costProfiles: CostProfile[] = [
      {
        id: 'c1',
        ownerId: 'u1',
        productId: 'p1',
        validFrom: '2026-11-01',
        validTo: null,
        unitCogs: 30,
        packagingCost: 2,
        fixedOverheadPerUnit: 1,
        taxRate: 0.06,
        returnProvisionRate: 0.02,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ];
    const dailyMetrics: DailyMetric[] = [
      {
        id: 'dm1',
        ownerId: 'u1',
        productId: 'p1',
        metricDate: '2026-12-29',
        sourceType: 'extension',
        schemaVersion: '1.0.0',
        collectedAt: '2026-12-29T23:50:00.000Z',
        ordersCount: 10,
        unitsSold: 10,
        grossRevenue: 1000,
        observedPrice: 100,
        cancellationsCount: 0,
        refundsAmount: 20,
        platformFeesAmount: 95,
        affiliateCommAmount: 40,
        visits: 250,
        views: 1100,
        conversionRate: 0.04,
        organicRevenue: 700,
        paidRevenue: 300,
        adSpend: 50,
        stockOnHand: 90,
        isComplete: true,
        missingFields: [],
        rawPayloadHash: 'h1',
        createdAt: '2026-12-29T23:50:00.000Z',
        updatedAt: '2026-12-29T23:50:00.000Z',
      },
      {
        id: 'dm2',
        ownerId: 'u1',
        productId: 'p1',
        metricDate: '2026-12-28',
        sourceType: 'csv_import',
        schemaVersion: '1.0.0',
        collectedAt: '2026-12-28T23:50:00.000Z',
        ordersCount: 5,
        unitsSold: 5,
        grossRevenue: 500,
        observedPrice: 100,
        cancellationsCount: 0,
        refundsAmount: 10,
        platformFeesAmount: 48,
        affiliateCommAmount: 20,
        visits: null,
        views: null,
        conversionRate: null,
        organicRevenue: null,
        paidRevenue: null,
        adSpend: 0,
        stockOnHand: null,
        isComplete: false,
        missingFields: ['stock_on_hand'],
        rawPayloadHash: 'h2',
        createdAt: '2026-12-28T23:50:00.000Z',
        updatedAt: '2026-12-28T23:50:00.000Z',
      },
    ];
    const decisionRuns: DecisionRun[] = [
      {
        id: 'run1',
        ownerId: 'u1',
        runDate: '2026-12-29',
        engineVersion: 'engine-1.0.0',
        modelVersion: 'gemini-3-flash-preview',
        status: 'completed',
        productsEvaluated: 1,
        startedAt: '2026-12-30T08:00:00.000Z',
        finishedAt: '2026-12-30T08:01:00.000Z',
        createdAt: '2026-12-30T08:00:00.000Z',
      },
    ];

    const snapshot = computeConnectorHealthSnapshot({
      products,
      dailyMetrics,
      costProfiles,
      decisionRuns,
      webhookDeliveries: [
        {
          eventId: 'evt_fail',
          runId: 'run1',
          webhookUrl: 'https://hooks.example.com/daily',
          delivered: false,
          status: 503,
          attempts: 3,
          sentAt: '2026-12-30T08:02:00.000Z',
          signaturePreview: 'sha256=abc...',
          error: 'HTTP 503',
        },
      ],
      referenceDate: '2026-12-30',
    });

    const ext = snapshot.sources.find((s) => s.source_type === 'extension');
    const csv = snapshot.sources.find((s) => s.source_type === 'csv_import');
    expect(ext).toMatchObject({ last_metric_date: '2026-12-29', rows_last_7d: 1, incomplete_rate_pct: 0 });
    expect(csv).toMatchObject({ last_metric_date: '2026-12-28', rows_last_7d: 1, incomplete_rate_pct: 100 });
    expect(snapshot.webhook).toMatchObject({
      consecutive_failures: 1,
      latest_run_date: '2026-12-29',
      last_http_status: 503,
      severity: 'degraded',
    });
    expect(snapshot.fee_drift_alerts).toHaveLength(1);
    expect(snapshot.fee_drift_alerts[0].reconciliation_status).toBe('DRIFT_REVIEW_REQUIRED');
  });
});
