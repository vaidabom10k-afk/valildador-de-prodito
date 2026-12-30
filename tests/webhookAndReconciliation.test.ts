import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { computeFeeReconciliationReport } from '../src/analytics/feeReconciliation.ts';
import {
  computeWebhookHmacSignature,
  createWebhookHmacVerifier,
} from '../src/middleware/verifyWebhookHmac.ts';
import { evaluateWebhookFailureAlert } from '../src/server/webhookFailureAlert.ts';
import type { CostProfile, DailyMetric, Product } from '../src/types/domain.ts';

describe('evaluateWebhookFailureAlert (alerta de falha de webhook)', () => {
  it('classifica entrega saudável, degradada e crítica por falhas consecutivas', () => {
    const ok = evaluateWebhookFailureAlert([
      {
        eventId: 'e1',
        runId: 'r1',
        webhookUrl: 'https://hooks.example.com/daily',
        delivered: true,
        status: 200,
        attempts: 1,
        sentAt: '2026-12-30T10:00:00.000Z',
        signaturePreview: 'sha256=abc...',
      },
    ]);
    expect(ok.severity).toBe('ok');
    expect(ok.consecutiveFailures).toBe(0);

    const degraded = evaluateWebhookFailureAlert([
      {
        eventId: 'e2',
        runId: 'r2',
        webhookUrl: 'https://hooks.example.com/daily',
        delivered: false,
        status: 503,
        attempts: 3,
        sentAt: '2026-12-30T11:00:00.000Z',
        signaturePreview: 'sha256=def...',
        error: 'HTTP 503',
      },
      {
        eventId: 'e1',
        runId: 'r1',
        webhookUrl: 'https://hooks.example.com/daily',
        delivered: true,
        status: 200,
        attempts: 1,
        sentAt: '2026-12-30T10:00:00.000Z',
        signaturePreview: 'sha256=abc...',
      },
    ]);
    expect(degraded.severity).toBe('degraded');
    expect(degraded.consecutiveFailures).toBe(1);

    const critical = evaluateWebhookFailureAlert([
      { eventId: 'e3', runId: 'r3', webhookUrl: 'https://hooks.example.com/daily', delivered: false, status: 502, attempts: 3, sentAt: '2026-12-30T12:00:00.000Z', signaturePreview: 'sha256=3...', error: 'HTTP 502' },
      { eventId: 'e2', runId: 'r2', webhookUrl: 'https://hooks.example.com/daily', delivered: false, status: 503, attempts: 3, sentAt: '2026-12-30T11:00:00.000Z', signaturePreview: 'sha256=2...', error: 'HTTP 503' },
      { eventId: 'e1', runId: 'r1', webhookUrl: 'https://hooks.example.com/daily', delivered: false, status: 500, attempts: 3, sentAt: '2026-12-30T10:00:00.000Z', signaturePreview: 'sha256=1...', error: 'HTTP 500' },
    ]);
    expect(critical.severity).toBe('critical');
    expect(critical.code).toBe('webhook_delivery_critical');
    expect(critical.consecutiveFailures).toBe(3);
  });
});

describe('computeFeeReconciliationReport (reconciliação de taxas e devoluções)', () => {
  it('detecta drift de taxa de plataforma >= 2 p.p., provisão de devolução subestimada e dias estimados', () => {
    const products: Product[] = [
      {
        id: 'prod_1',
        ownerId: 'uid_1',
        externalSkuId: 'SKU-DRIFT-1',
        title: 'Kit Skincare',
        lifecyclePhase: 'profitable',
        autonomyMode: 'semi_auto',
        isActive: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    ];

    const costProfiles: CostProfile[] = [
      {
        id: 'cost_1',
        ownerId: 'uid_1',
        productId: 'prod_1',
        validFrom: '2026-11-01',
        validTo: null,
        unitCogs: 25,
        packagingCost: 3,
        fixedOverheadPerUnit: 2,
        taxRate: 0.06,
        returnProvisionRate: 0.03, // cadastrado 3%
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ];

    // Receita 1000, taxa 95 (9.5% vs 6% = +3.5 p.p. drift), devolução 70 (7% vs 3% = +4 p.p. drift)
    const metrics: DailyMetric[] = [
      {
        id: 'dm_1',
        ownerId: 'uid_1',
        productId: 'prod_1',
        metricDate: '2026-12-28',
        sourceType: 'extension',
        schemaVersion: '1.0.0',
        collectedAt: '2026-12-28T23:55:00.000Z',
        ordersCount: 10,
        unitsSold: 10,
        grossRevenue: 1000,
        observedPrice: 100,
        cancellationsCount: 1,
        refundsAmount: 70,
        platformFeesAmount: 95,
        affiliateCommAmount: 50,
        visits: 200,
        views: 900,
        conversionRate: 0.05,
        organicRevenue: 700,
        paidRevenue: 300,
        adSpend: 60,
        stockOnHand: 80,
        isComplete: true,
        missingFields: [],
        rawPayloadHash: 'h1',
        createdAt: '2026-12-28T23:55:00.000Z',
        updatedAt: '2026-12-28T23:55:00.000Z',
      },
    ];

    const report = computeFeeReconciliationReport({
      products,
      metrics,
      costProfiles,
      lookbackDays: 30,
      expectedPlatformFeeRate: 0.06,
      referenceDate: '2026-12-30',
    });

    expect(report.skusWithDrift).toBe(1);
    expect(report.rows[0].status).toBe('drift_alert');
    expect(report.rows[0].feeDriftPctPoints).toBe(3.5);
    expect(report.rows[0].refundDriftPctPoints).toBe(4);
    expect(report.rows[0].marginImpactBrl).toBe(-75);
  });
});

describe('Rotação Dual-Secret HMAC-SHA256', () => {
  it('aceita segredo anterior durante grace_until e rejeita após expiração da graça', () => {
    const primary = 'whsec_new_primary_secret_123456';
    const previous = 'whsec_old_previous_secret_654321';
    const rawBody = JSON.stringify({ event: 'daily_report.completed' });
    const nowSec = Math.floor(Date.parse('2026-12-30T12:00:00.000Z') / 1000);
    const ts = String(nowSec - 10);
    const prevSig = `sha256=${computeWebhookHmacSignature(previous, ts, rawBody)}`;

    const runWithGrace = (graceUntil: string) => {
      const verifier = createWebhookHmacVerifier({
        signingSecret: primary,
        previousSigningSecret: previous,
        previousSecretGraceUntil: graceUntil,
        nowSeconds: () => nowSec,
      });

      const req = {
        headers: {
          'x-webhook-event-id': `evt_${graceUntil}`,
          'x-webhook-timestamp': ts,
          'x-webhook-signature': prevSig,
        },
        rawBody: Buffer.from(rawBody, 'utf8'),
      } as unknown as Request & {
        rawBody: Buffer;
        webhookKeyMatch?: 'primary' | 'previous_grace';
      };

      let statusCode = 200;
      const res = {
        status: (c: number) => {
          statusCode = c;
          return res;
        },
        json: () => res,
      } as unknown as Response;
      const next = vi.fn();
      verifier(req, res, next);
      return { statusCode, calledNext: next.mock.calls.length === 1, matchedKey: req.webhookKeyMatch };
    };

    const duringGrace = runWithGrace('2026-12-31T12:00:00.000Z');
    expect(duringGrace.calledNext).toBe(true);
    expect(duringGrace.matchedKey).toBe('previous_grace');

    const afterGrace = runWithGrace('2026-12-30T11:00:00.000Z');
    expect(afterGrace.calledNext).toBe(false);
    expect(afterGrace.statusCode).toBe(401);
  });
});
