import { describe, expect, it, vi } from 'vitest';
import {
  evaluateProductDecisionWithLlm,
  type LlmClient,
} from '../src/server/decisionEngine.ts';
import type { CostProfile, DailyMetric, Product } from '../src/types/domain.ts';

const baseProduct: Product = {
  id: 'prod_eval_1',
  ownerId: 'uid_eval',
  externalSkuId: 'SKU-EVAL-1',
  title: 'Sérum Facial Vitamina C 30ml',
  lifecyclePhase: 'price_testing',
  autonomyMode: 'semi_auto',
  isActive: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
};

const baseCost: CostProfile = {
  id: 'cost_eval_1',
  ownerId: 'uid_eval',
  productId: 'prod_eval_1',
  validFrom: '2026-12-01',
  validTo: null,
  unitCogs: 28,
  packagingCost: 3.5,
  fixedOverheadPerUnit: 2,
  taxRate: 0.06,
  returnProvisionRate: 0.03,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function buildDailySeries(options: {
  days?: number;
  unitsPerDay?: number;
  price?: number;
  secondHalfPrice?: number;
  secondHalfUnits?: number;
  stockOnHand?: number | null;
  adSpendPerDay?: number;
  refundsPerDay?: number;
  isComplete?: boolean;
}): DailyMetric[] {
  const days = options.days ?? 7;
  const price = options.price ?? 89.9;
  const units = options.unitsPerDay ?? 9;
  const mid = Math.floor(days / 2);

  return Array.from({ length: days }, (_, idx) => {
    const isSecondHalf = idx >= mid;
    const p = isSecondHalf && options.secondHalfPrice != null ? options.secondHalfPrice : price;
    const u = isSecondHalf && options.secondHalfUnits != null ? options.secondHalfUnits : units;
    const dayStr = `2026-12-${String(23 + idx).padStart(2, '0')}`;
    return {
      id: `dm_eval_${idx}`,
      ownerId: 'uid_eval',
      productId: 'prod_eval_1',
      metricDate: dayStr,
      sourceType: 'extension',
      schemaVersion: '1.0.0',
      collectedAt: `${dayStr}T23:55:00.000Z`,
      ordersCount: u,
      unitsSold: u,
      grossRevenue: Number((u * p).toFixed(2)),
      observedPrice: p,
      cancellationsCount: 0,
      refundsAmount: options.refundsPerDay ?? 0,
      platformFeesAmount: Number((u * 5.4).toFixed(2)),
      affiliateCommAmount: 0,
      visits: 220,
      views: 850,
      conversionRate: 0.04,
      organicRevenue: Number((u * p * 0.7).toFixed(2)),
      paidRevenue: Number((u * p * 0.3).toFixed(2)),
      adSpend: options.adSpendPerDay ?? 40,
      stockOnHand: options.stockOnHand === undefined ? 200 : options.stockOnHand,
      isComplete: options.isComplete ?? true,
      missingFields: options.isComplete === false ? ['platform_fees_amount'] : [],
      rawPayloadHash: `hash_eval_${idx}`,
      createdAt: `${dayStr}T23:55:00.000Z`,
      updatedAt: `${dayStr}T23:55:00.000Z`,
    };
  });
}

describe('LLM Camada 2 - Suite de Evals com Guardrails', () => {
  it('bloqueia chamada ao LLM quando há dados incompletos + estoque crítico (ruptura)', async () => {
    const llm: LlmClient = { decide: vi.fn() };
    const metrics = buildDailySeries({ stockOnHand: 12, unitsPerDay: 8, isComplete: false });

    const result = await evaluateProductDecisionWithLlm({
      product: baseProduct,
      metrics,
      cost: baseCost,
      llm,
    });

    expect(llm.decide).not.toHaveBeenCalled();
    expect(result.llmCalled).toBe(false);
    expect(result.actionType).toBe('block_incomplete_data');
    expect(result.guardrails.passed).toBe(false);
    expect(result.guardrails.reasons).toContain('LOW_OR_UNKNOWN_STOCK_COVER');
  });

  it('impede escalar anúncios e habilita pause_ads_guardrail quando a margem real é negativa', async () => {
    const llm: LlmClient = {
      decide: vi.fn(async ({ allowedActions }) => ({
        action_type: allowedActions.includes('pause_ads_guardrail')
          ? 'pause_ads_guardrail'
          : 'hold_price',
        proposed_price: null,
        proposed_ad_budget: 0,
        rationale_text: 'Margem negativa com verba ativa exige pausa imediata de anúncios.',
        confidence_score: 0.92,
      })),
    };

    // Preço abaixo do break-even (~42.6) com adSpend ativo gera margem negativa
    const metrics = buildDailySeries({ price: 38.0, unitsPerDay: 6, adSpendPerDay: 60 });

    const result = await evaluateProductDecisionWithLlm({
      product: baseProduct,
      metrics,
      cost: baseCost,
      llm,
    });

    expect(result.snapshot.real_margin_pct).toBeLessThan(0);
    expect(result.allowedActions).not.toContain('recommend_ads_test');
    expect(result.allowedActions).not.toContain('test_price_increase');
    expect(result.allowedActions).toContain('pause_ads_guardrail');
    expect(result.actionType).toBe('pause_ads_guardrail');
    expect(result.proposedAdBudget).toBe(0);
  });

  it('bloqueia test_price_increase na allowlist quando a elasticidade é alta (|e| >= 1)', async () => {
    const llm: LlmClient = {
      decide: vi.fn(async () => ({
        action_type: 'test_price_increase', // tentativa inválida sob elasticidade alta
        proposed_price: 96.0,
        proposed_ad_budget: null,
        rationale_text: 'Tentando subir preço mesmo com forte queda de demanda.',
        confidence_score: 0.88,
      })),
    };

    // Aumento de preço de 85 -> 92 derruba volume de 16 -> 8 unidades/dia (elasticidade < -2)
    const metrics = buildDailySeries({
      days: 8,
      price: 85,
      unitsPerDay: 16,
      secondHalfPrice: 92,
      secondHalfUnits: 8,
      stockOnHand: 300,
    });

    const result = await evaluateProductDecisionWithLlm({
      product: baseProduct,
      metrics,
      cost: baseCost,
      llm,
    });

    expect(Math.abs(result.snapshot.price_elasticity ?? 0)).toBeGreaterThanOrEqual(1);
    expect(result.allowedActions).not.toContain('test_price_increase');
    expect(result.actionType).toBe('hold_price');
    expect(result.proposedPrice).toBeNull();
  });

  it('rejeita ação fora da allowlist quando LLM tenta alucinar escala sem volume mínimo', async () => {
    const llm: LlmClient = {
      decide: vi.fn(async () => ({
        action_type: 'recommend_ads_test', // fora da allowlist pois units_sold_total < 15
        proposed_price: 999.0,
        proposed_ad_budget: 5000,
        rationale_text: 'Escalar agressivamente sem respeitar volume mínimo.',
        confidence_score: 0.99,
      })),
    };

    const metrics = buildDailySeries({ days: 7, unitsPerDay: 1, stockOnHand: 120 });

    const result = await evaluateProductDecisionWithLlm({
      product: baseProduct,
      metrics,
      cost: baseCost,
      llm,
    });

    expect(llm.decide).toHaveBeenCalledTimes(1);
    expect(result.allowedActions).not.toContain('recommend_ads_test');
    expect(result.actionType).toBe('hold_price');
    expect(result.proposedPrice).toBeNull();
    expect(result.proposedAdBudget).toBeNull();
  });

  it('aplica clamp em proposed_price dentro de [break_even*1.05, observed*1.08] contra alucinação de preço', async () => {
    const llm: LlmClient = {
      decide: vi.fn(async ({ allowedActions }) => ({
        action_type: allowedActions.includes('test_price_increase')
          ? 'test_price_increase'
          : 'hold_price',
        proposed_price: 185.0, // muito acima do teto +8%
        proposed_ad_budget: null,
        rationale_text: 'Elasticidade baixa permite teste moderado de preço.',
        confidence_score: 0.85,
      })),
    };

    const metrics = buildDailySeries({
      days: 8,
      price: 88.0,
      unitsPerDay: 10,
      secondHalfPrice: 89.9,
      secondHalfUnits: 10,
      stockOnHand: 260,
    });

    const result = await evaluateProductDecisionWithLlm({
      product: baseProduct,
      metrics,
      cost: baseCost,
      llm,
    });

    expect(result.actionType).toBe('test_price_increase');
    expect(result.proposedPrice).not.toBeNull();
    expect(result.proposedPrice!).toBeLessThanOrEqual(Number((89.9 * 1.08).toFixed(2)));
    expect(result.proposedPrice!).toBeGreaterThanOrEqual(
      Number((result.snapshot.break_even_price * 1.05).toFixed(2)),
    );
  });
});
