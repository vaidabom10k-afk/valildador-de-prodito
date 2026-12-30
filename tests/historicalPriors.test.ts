import { describe, expect, it } from 'vitest';
import {
  computeHistoricalPriorsFromRecords,
  deriveConservativePriceStepPct,
} from '../src/analytics/historicalPriors.ts';
import type { DecisionOutcome, ProductDecision } from '../src/types/domain.ts';

function makeDecision(
  id: string,
  actionType: ProductDecision['actionType'],
  phaseAtDecision: ProductDecision['phaseAtDecision'],
  elasticity: number | null,
): ProductDecision {
  return {
    id,
    ownerId: 'uid_1',
    runId: 'run_1',
    productId: 'prod_1',
    referenceDate: '2026-12-10',
    phaseAtDecision,
    actionType,
    proposedPrice: 92,
    proposedAdBudget: null,
    mathSnapshot: {
      window_days: 7,
      observed_price: 89.9,
      units_sold_total: 60,
      units_sold_avg_day: 8.5,
      gross_revenue_total: 5394,
      ad_spend_total: 300,
      effective_fee_per_unit: 5.4,
      net_revenue_per_unit: 81.9,
      unit_profit_before_ads: 22.4,
      real_margin_pct: 0.249,
      daily_net_profit_est: 147.4,
      break_even_price: 58.1,
      break_even_daily_units: null,
      max_cpa: 22.4,
      min_roas_breakeven: 4.01,
      target_roas_ads: 5.02,
      price_elasticity: elasticity,
      stock_days_cover: 24,
      refund_rate_pct: 0.025,
    },
    guardrailsPassed: true,
    guardrailReasons: [],
    rationaleText: 'Teste histórico.',
    confidenceScore: 0.85,
    executionStatus: 'executed',
    decidedBy: 'gemini',
    approvalVersion: 2,
    approvedBy: 'op@shop.test',
    approvedAt: '2026-12-10T12:00:00.000Z',
    rejectionReason: null,
    executedAt: '2026-12-10T12:05:00.000Z',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T12:05:00.000Z',
  };
}

function makeOutcome(
  idx: number,
  decisionId: string,
  delta: number,
  evaluatedAt: string,
  effectiveRoas: number | null = null,
): DecisionOutcome {
  return {
    id: `out_${idx}`,
    ownerId: 'uid_1',
    decisionId,
    evaluationWindowDays: 7,
    evaluatedAt,
    netProfitBefore: 500,
    netProfitAfter: 500 + delta,
    unitsBefore: 50,
    unitsAfter: delta >= 0 ? 54 : 44,
    effectiveRoas,
    wasSuccessful: delta > 0,
    notes: '',
    createdAt: evaluatedAt,
    updatedAt: evaluatedAt,
  };
}

describe('Motor de Priors Históricos', () => {
  it('calcula passo conservador de preço de acordo com win_rate e delta médio', () => {
    expect(deriveConservativePriceStepPct(0.7, 120)).toBe(0.06);
    expect(deriveConservativePriceStepPct(0.7, -10)).toBe(0.04);
    expect(deriveConservativePriceStepPct(0.55, 80)).toBe(0.04);
    expect(deriveConservativePriceStepPct(0.4, 20)).toBe(0.02);
  });

  it('agrega win_rate, avg_profit_delta, avg_effective_roas e elasticidade de referência respeitando minSamples e lookbackDays', () => {
    const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    const recent = '2026-12-20T12:00:00.000Z';
    const stale = '2026-08-01T12:00:00.000Z'; // > 90 dias atrás

    const decisions: ProductDecision[] = [
      // Grupo 1: test_price_increase / price_testing (5 amostras recentes: 4 vitórias -> win_rate = 0.80, step = 0.06)
      makeDecision('d1', 'test_price_increase', 'price_testing', -0.4),
      makeDecision('d2', 'test_price_increase', 'price_testing', -0.5),
      makeDecision('d3', 'test_price_increase', 'price_testing', -0.3),
      makeDecision('d4', 'test_price_increase', 'price_testing', -0.4),
      makeDecision('d5', 'test_price_increase', 'price_testing', -0.4),
      // Grupo 2: recommend_ads_test / scale (3 amostras -> descartado por minSamples=5)
      makeDecision('d6', 'recommend_ads_test', 'scale', -0.2),
      makeDecision('d7', 'recommend_ads_test', 'scale', -0.2),
      makeDecision('d8', 'recommend_ads_test', 'scale', -0.2),
      // Amostra antiga fora da janela de 90 dias
      makeDecision('d9', 'test_price_increase', 'price_testing', -0.9),
    ];

    const outcomes: DecisionOutcome[] = [
      makeOutcome(1, 'd1', 150, recent, 4.8),
      makeOutcome(2, 'd2', 100, recent, 5.2),
      makeOutcome(3, 'd3', 200, recent, null),
      makeOutcome(4, 'd4', 100, recent, 4.5),
      makeOutcome(5, 'd5', -50, recent, 2.3),
      makeOutcome(6, 'd6', 90, recent, 4.2),
      makeOutcome(7, 'd7', 80, recent, 4.1),
      makeOutcome(8, 'd8', 70, recent, 4.0),
      makeOutcome(9, 'd9', -500, stale, 1.0),
    ];

    const priors = computeHistoricalPriorsFromRecords({
      decisions,
      outcomes,
      minSamples: 5,
      lookbackDays: 90,
      nowMs,
    });

    expect(priors).toHaveLength(1);
    expect(priors[0]).toEqual({
      action_type: 'test_price_increase',
      phase_at_decision: 'price_testing',
      sample_size: 5,
      win_rate: 0.8,
      avg_profit_delta: 100,
      avg_effective_roas: 4.2,
      reference_elasticity: -0.4,
      recommended_price_step_pct: 0.06,
    });
  });
});
