import { describe, expect, it } from 'vitest';
import type {
  CostProfile,
  DailyMetric,
  DecisionExecution,
  ProductDecision,
} from '../src/types/domain.ts';
import {
  computeOutcomeDiagnostics,
  evaluatePendingOutcomes,
} from '../src/server/outcomeEvaluator.ts';

function buildMetricSeries(params: {
  productId: string;
  dates: string[];
  unitsSold: number;
  grossRevenue: number;
  refundsAmount: number;
  platformFeesAmount: number;
  adSpend: number;
}): DailyMetric[] {
  return params.dates.map((dateStr, idx) => ({
    id: `dm_${params.productId}_${dateStr}`,
    ownerId: 'user-1',
    productId: params.productId,
    metricDate: dateStr,
    sourceType: 'extension',
    schemaVersion: '1.0.0',
    collectedAt: `${dateStr}T09:00:00.000Z`,
    ordersCount: params.unitsSold,
    unitsSold: params.unitsSold,
    grossRevenue: params.grossRevenue,
    observedPrice: Number((params.grossRevenue / Math.max(params.unitsSold, 1)).toFixed(2)),
    cancellationsCount: 0,
    refundsAmount: params.refundsAmount,
    platformFeesAmount: params.platformFeesAmount,
    affiliateCommAmount: 0,
    visits: 250,
    views: 900,
    conversionRate: 0.04,
    organicRevenue: params.adSpend > 0 ? params.grossRevenue * 0.6 : params.grossRevenue,
    paidRevenue: params.adSpend > 0 ? params.grossRevenue * 0.4 : 0,
    adSpend: params.adSpend,
    stockOnHand: 180 - idx * 5,
    isComplete: true,
    missingFields: [],
    rawPayloadHash: `hash_${dateStr}`,
    createdAt: `${dateStr}T09:00:00.000Z`,
    updatedAt: `${dateStr}T09:00:00.000Z`,
  }));
}

const baseCostProfile: CostProfile = {
  id: 'cost-1',
  ownerId: 'user-1',
  productId: 'prod-1',
  validFrom: '2026-12-01',
  validTo: null,
  unitCogs: 25,
  packagingCost: 3,
  fixedOverheadPerUnit: 2,
  taxRate: 0.06,
  returnProvisionRate: 0.02,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const baseDecision: ProductDecision = {
  id: 'dec-1',
  ownerId: 'user-1',
  runId: 'run-1',
  productId: 'prod-1',
  referenceDate: '2026-12-15',
  phaseAtDecision: 'profitable',
  actionType: 'recommend_ads_test',
  proposedPrice: null,
  proposedAdBudget: 100,
  mathSnapshot: {
    window_days: 14,
    observed_price: 80,
    units_sold_total: 140,
    units_sold_avg_day: 10,
    gross_revenue_total: 11200,
    ad_spend_total: 0,
    effective_fee_per_unit: 4.8,
    net_revenue_per_unit: 68.8,
    unit_profit_before_ads: 38.8,
    real_margin_pct: 0.485,
    daily_net_profit_est: 388,
    break_even_price: 37.8,
    break_even_daily_units: null,
    max_cpa: 38.8,
    min_roas_breakeven: 2.06,
    target_roas_ads: 2.58,
    price_elasticity: -0.4,
    stock_days_cover: 18,
    refund_rate_pct: 0.015,
  },
  guardrailsPassed: true,
  guardrailReasons: [],
  rationaleText: 'Teste de mídia paga validado pelos guardrails.',
  confidenceScore: 0.88,
  executionStatus: 'executed',
  decidedBy: 'ai_engine',
  approvalVersion: 2,
  approvedBy: 'operador@shop.com',
  approvedAt: '2026-12-15T10:00:00.000Z',
  rejectionReason: null,
  executedAt: '2026-12-15T10:05:00.000Z',
  createdAt: '2026-12-15T08:00:00.000Z',
  updatedAt: '2026-12-15T10:05:00.000Z',
};

const baseExecution: DecisionExecution = {
  id: 'exec-1',
  ownerId: 'user-1',
  decisionId: 'dec-1',
  idempotencyKey: 'exec:dec-1:v1',
  executionChannel: 'manual_ack',
  actionType: 'recommend_ads_test',
  targetPrice: null,
  targetAdBudget: 100,
  previousPrice: 80,
  previousAdBudget: 0,
  revalidationPassed: true,
  revalidationReasons: [],
  status: 'succeeded',
  externalReferenceId: 'ACK-001',
  errorCode: null,
  executedBy: 'operador@shop.com',
  startedAt: '2026-12-15T10:00:00.000Z',
  finishedAt: '2026-12-15T10:05:00.000Z',
  rolledBackAt: null,
  rollbackReason: null,
  createdAt: '2026-12-15T10:00:00.000Z',
  updatedAt: '2026-12-15T10:05:00.000Z',
};

const BEFORE_7_DAYS = [
  '2026-12-08',
  '2026-12-09',
  '2026-12-10',
  '2026-12-11',
  '2026-12-12',
  '2026-12-13',
  '2026-12-14',
];

const AFTER_7_DAYS = [
  '2026-12-16',
  '2026-12-17',
  '2026-12-18',
  '2026-12-19',
  '2026-12-20',
  '2026-12-21',
  '2026-12-22',
];

describe('evaluatePendingOutcomes & computeOutcomeDiagnostics', () => {
  it('calcula lucro antes/depois, isola D+0 e calcula ROAS efetivo quando ambas as janelas têm >= 5 dias', () => {
    const beforeMetrics = buildMetricSeries({
      productId: 'prod-1',
      dates: BEFORE_7_DAYS,
      unitsSold: 10,
      grossRevenue: 800, // 7 * 800 = 5600
      refundsAmount: 14.2857, // ~100
      platformFeesAmount: 48, // 336
      adSpend: 0,
    });
    const afterMetrics = buildMetricSeries({
      productId: 'prod-1',
      dates: AFTER_7_DAYS,
      unitsSold: 16,
      grossRevenue: 1344, // 7 * 1344 = 9408
      refundsAmount: 17.1428, // ~120
      platformFeesAmount: 80.64,
      adSpend: 100, // 7 * 100 = 700
    });

    const outcomes = evaluatePendingOutcomes({
      ownerId: 'user-1',
      decisions: [baseDecision],
      executions: [baseExecution],
      outcomes: [],
      metrics: [...beforeMetrics, ...afterMetrics],
      costProfiles: [baseCostProfile],
      evaluationWindowDays: 7,
      nowIso: '2026-12-24T10:00:00.000Z',
    });

    expect(outcomes).toHaveLength(1);
    const out = outcomes[0];
    expect(out.netProfitAfter).toBeGreaterThan(out.netProfitBefore);
    expect(out.effectiveRoas).toBeCloseTo(9408 / 700, 3);
    expect(out.wasSuccessful).toBe(true);

    const diagnostics = computeOutcomeDiagnostics([baseDecision], outcomes);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].actionType).toBe('recommend_ads_test');
    expect(diagnostics[0].winRatePct).toBe(100);
    expect(diagnostics[0].avgEffectiveRoas).toBeCloseTo(13.44, 2);
  });

  it('ignora decisão quando há buraco de coleta (< 5 dias na janela)', () => {
    const incompleteBefore = buildMetricSeries({
      productId: 'prod-1',
      dates: BEFORE_7_DAYS.slice(0, 3), // apenas 3 dias (< 5)
      unitsSold: 10,
      grossRevenue: 800,
      refundsAmount: 0,
      platformFeesAmount: 48,
      adSpend: 0,
    });
    const fullAfter = buildMetricSeries({
      productId: 'prod-1',
      dates: AFTER_7_DAYS,
      unitsSold: 12,
      grossRevenue: 960,
      refundsAmount: 0,
      platformFeesAmount: 57.6,
      adSpend: 50,
    });

    const outcomes = evaluatePendingOutcomes({
      ownerId: 'user-1',
      decisions: [baseDecision],
      executions: [baseExecution],
      outcomes: [],
      metrics: [...incompleteBefore, ...fullAfter],
      costProfiles: [baseCostProfile],
      evaluationWindowDays: 7,
      nowIso: '2026-12-24T10:00:00.000Z',
    });

    expect(outcomes).toHaveLength(0);
  });

  it('é idempotente e não duplica decisão já avaliada anteriormente', () => {
    const beforeMetrics = buildMetricSeries({
      productId: 'prod-1',
      dates: BEFORE_7_DAYS,
      unitsSold: 10,
      grossRevenue: 800,
      refundsAmount: 0,
      platformFeesAmount: 48,
      adSpend: 0,
    });
    const afterMetrics = buildMetricSeries({
      productId: 'prod-1',
      dates: AFTER_7_DAYS,
      unitsSold: 12,
      grossRevenue: 1008,
      refundsAmount: 0,
      platformFeesAmount: 60.48,
      adSpend: 80,
    });

    const firstRun = evaluatePendingOutcomes({
      ownerId: 'user-1',
      decisions: [baseDecision],
      executions: [baseExecution],
      outcomes: [],
      metrics: [...beforeMetrics, ...afterMetrics],
      costProfiles: [baseCostProfile],
      evaluationWindowDays: 7,
      nowIso: '2026-12-24T10:00:00.000Z',
    });

    const secondRun = evaluatePendingOutcomes({
      ownerId: 'user-1',
      decisions: [baseDecision],
      executions: [baseExecution],
      outcomes: firstRun,
      metrics: [...beforeMetrics, ...afterMetrics],
      costProfiles: [baseCostProfile],
      evaluationWindowDays: 7,
      nowIso: '2026-12-25T10:00:00.000Z',
    });

    expect(firstRun).toHaveLength(1);
    expect(secondRun).toHaveLength(0);
  });
});
