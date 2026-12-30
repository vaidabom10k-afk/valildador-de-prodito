import { z } from 'zod';
import type {
  ActionType,
  CostProfile,
  DailyMetric,
  GuardrailResult,
  LifecyclePhase,
  MathSnapshot,
  OutcomeDiagnostic,
  Product,
} from '../types/domain.ts';

export const GUARDRAIL_CONFIG = {
  minHistoryDays: 5,
  minStockDaysForGrowth: 10,
  maxRefundRatePct: 0.12,
  minProfitMarginForScale: 0.12,
  safetyBreakEvenMultiplier: 1.05,
  targetAdsMarginHaircut: 0.2,
  maxPriceStepPct: 0.08,
  minOrdersForAdsTest: 15,
} as const;

export const LlmDecisionSchema = z.object({
  action_type: z.enum([
    'hold_price',
    'test_price_increase',
    'cap_price',
    'recommend_ads_test',
    'activate_affiliates',
    'pause_ads_guardrail',
  ]),
  proposed_price: z.number().positive().nullable(),
  proposed_ad_budget: z.number().nonnegative().nullable(),
  rationale_text: z.string().min(10).max(1000),
  confidence_score: z.number().min(0).max(1),
});

export type LlmDecisionOutput = z.infer<typeof LlmDecisionSchema>;

export interface LlmClient {
  decide(input: {
    productId: string;
    externalSkuId: string;
    productTitle: string;
    phase: LifecyclePhase;
    autonomyMode: string;
    allowedActions: ActionType[];
    snapshot: MathSnapshot;
    guardrailReasons: string[];
    diagnostics: OutcomeDiagnostic[];
  }): Promise<unknown>;
}

export function roundNum(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function computeMathSnapshot(
  metrics: DailyMetric[],
  cost: CostProfile | null,
  dailyFixedOverhead = 0,
): MathSnapshot {
  const sorted = [...metrics].sort((a, b) => a.metricDate.localeCompare(b.metricDate));
  const windowDays = sorted.length;

  const unitsTotal = sorted.reduce((acc, r) => acc + r.unitsSold, 0);
  const revenueTotal = sorted.reduce((acc, r) => acc + Number(r.grossRevenue), 0);
  const refundsTotal = sorted.reduce((acc, r) => acc + Number(r.refundsAmount), 0);
  const feesTotal = sorted.reduce(
    (acc, r) => acc + Number(r.platformFeesAmount) + Number(r.affiliateCommAmount),
    0,
  );
  const adSpendTotal = sorted.reduce((acc, r) => acc + Number(r.adSpend), 0);

  const latestMetric = sorted[sorted.length - 1];
  const observedPrice =
    latestMetric?.observedPrice != null && Number(latestMetric.observedPrice) > 0
      ? Number(latestMetric.observedPrice)
      : unitsTotal > 0
        ? revenueTotal / unitsTotal
        : 0;

  const cogs = cost ? Number(cost.unitCogs) : 0;
  const packaging = cost ? Number(cost.packagingCost) : 0;
  const overhead = cost ? Number(cost.fixedOverheadPerUnit) : 0;
  const taxRate = cost ? Number(cost.taxRate) : 0;
  const returnRate = cost ? Number(cost.returnProvisionRate) : 0;

  const feePerUnit = feesTotal / Math.max(unitsTotal, 1);
  const netFactor = (1 - taxRate) * (1 - returnRate);
  const netRevenuePerUnit = observedPrice * netFactor;

  const unitCostTotal = cogs + packaging + overhead + feePerUnit;
  const unitProfitBeforeAds = netRevenuePerUnit - unitCostTotal;
  const realMarginPct = observedPrice > 0 ? unitProfitBeforeAds / observedPrice : 0;

  const unitsAvgDay = windowDays > 0 ? unitsTotal / windowDays : 0;
  const dailyNetProfitEst =
    unitProfitBeforeAds * unitsAvgDay - adSpendTotal / Math.max(windowDays, 1);

  const breakEvenPrice = netFactor > 0 ? unitCostTotal / netFactor : 0;
  const breakEvenDailyUnits =
    dailyFixedOverhead > 0 && unitProfitBeforeAds > 0
      ? dailyFixedOverhead / Math.max(unitProfitBeforeAds, 0.01)
      : null;

  const maxCpa = Math.max(unitProfitBeforeAds, 0);
  const minRoasBreakeven =
    unitProfitBeforeAds > 0 ? observedPrice / unitProfitBeforeAds : Number.POSITIVE_INFINITY;

  const targetRoasAds =
    unitProfitBeforeAds > 0
      ? observedPrice /
        Math.max(unitProfitBeforeAds * (1 - GUARDRAIL_CONFIG.targetAdsMarginHaircut), 0.01)
      : Number.POSITIVE_INFINITY;

  let priceElasticity: number | null = null;
  if (windowDays >= 4) {
    const mid = Math.floor(windowDays / 2);
    const first = sorted.slice(0, mid);
    const second = sorted.slice(mid);

    const q1 = first.reduce((a, r) => a + r.unitsSold, 0) / first.length;
    const q2 = second.reduce((a, r) => a + r.unitsSold, 0) / second.length;
    const p1 =
      first.reduce((a, r) => a + (Number(r.observedPrice) || observedPrice), 0) / first.length;
    const p2 =
      second.reduce((a, r) => a + (Number(r.observedPrice) || observedPrice), 0) / second.length;

    const avgQ = (q1 + q2) / 2;
    const avgP = (p1 + p2) / 2;
    if (avgQ > 0 && avgP > 0 && p2 !== p1) {
      priceElasticity = (q2 - q1) / avgQ / ((p2 - p1) / avgP);
    }
  }

  const latestStock = latestMetric?.stockOnHand ?? null;
  const stockDaysCover = latestStock != null ? latestStock / Math.max(unitsAvgDay, 0.1) : null;
  const refundRatePct = revenueTotal > 0 ? refundsTotal / revenueTotal : 0;

  return {
    window_days: windowDays,
    observed_price: roundNum(observedPrice, 2),
    units_sold_total: unitsTotal,
    units_sold_avg_day: roundNum(unitsAvgDay, 2),
    gross_revenue_total: roundNum(revenueTotal, 2),
    ad_spend_total: roundNum(adSpendTotal, 2),
    effective_fee_per_unit: roundNum(feePerUnit, 4),
    net_revenue_per_unit: roundNum(netRevenuePerUnit, 4),
    unit_profit_before_ads: roundNum(unitProfitBeforeAds, 4),
    real_margin_pct: roundNum(realMarginPct, 4),
    daily_net_profit_est: roundNum(dailyNetProfitEst, 2),
    break_even_price: roundNum(breakEvenPrice, 2),
    break_even_daily_units: breakEvenDailyUnits != null ? roundNum(breakEvenDailyUnits, 1) : null,
    max_cpa: roundNum(maxCpa, 2),
    min_roas_breakeven: Number.isFinite(minRoasBreakeven) ? roundNum(minRoasBreakeven, 2) : 999,
    target_roas_ads: Number.isFinite(targetRoasAds) ? roundNum(targetRoasAds, 2) : 999,
    price_elasticity: priceElasticity != null ? roundNum(priceElasticity, 3) : null,
    stock_days_cover: stockDaysCover != null ? roundNum(stockDaysCover, 1) : null,
    refund_rate_pct: roundNum(refundRatePct, 4),
  };
}

export function evaluateGuardrails(
  metrics: DailyMetric[],
  cost: CostProfile | null,
  snapshot: MathSnapshot,
): GuardrailResult {
  const reasons: string[] = [];

  if (!cost) {
    reasons.push('MISSING_COST_PROFILE');
    return { passed: false, reasons, forcedAction: 'block_incomplete_data' };
  }

  const incompleteDays = metrics.filter((m) => !m.isComplete);
  if (incompleteDays.length > 0) {
    reasons.push(`INCOMPLETE_METRICS_DAYS:${incompleteDays.length}`);
  }

  if (metrics.length < GUARDRAIL_CONFIG.minHistoryDays) {
    reasons.push(`INSUFFICIENT_HISTORY:${metrics.length}<${GUARDRAIL_CONFIG.minHistoryDays}`);
  }

  if (snapshot.unit_profit_before_ads <= 0) {
    reasons.push('NEGATIVE_OR_ZERO_UNIT_PROFIT');
  }

  if (snapshot.refund_rate_pct > GUARDRAIL_CONFIG.maxRefundRatePct) {
    reasons.push(`HIGH_REFUND_RATE:${roundNum(snapshot.refund_rate_pct * 100, 1)}%`);
    if (snapshot.ad_spend_total > 0) {
      return { passed: false, reasons, forcedAction: 'pause_ads_guardrail' };
    }
  }

  if (
    snapshot.stock_days_cover == null ||
    snapshot.stock_days_cover < GUARDRAIL_CONFIG.minStockDaysForGrowth
  ) {
    reasons.push('LOW_OR_UNKNOWN_STOCK_COVER');
  }

  const hardBlock = reasons.some(
    (r) =>
      r.startsWith('INCOMPLETE_METRICS_DAYS') ||
      r.startsWith('INSUFFICIENT_HISTORY') ||
      r === 'MISSING_COST_PROFILE',
  );

  if (hardBlock) {
    return { passed: false, reasons, forcedAction: 'block_incomplete_data' };
  }

  return { passed: reasons.length === 0, reasons, forcedAction: null };
}

export function buildAllowedActions(snapshot: MathSnapshot): ActionType[] {
  const allowed: ActionType[] = ['hold_price', 'cap_price'];
  const hasStockForGrowth =
    snapshot.stock_days_cover != null &&
    snapshot.stock_days_cover >= GUARDRAIL_CONFIG.minStockDaysForGrowth;

  if (
    hasStockForGrowth &&
    snapshot.real_margin_pct > 0 &&
    (snapshot.price_elasticity == null || Math.abs(snapshot.price_elasticity) < 1)
  ) {
    allowed.push('test_price_increase');
  }

  if (
    hasStockForGrowth &&
    snapshot.real_margin_pct >= GUARDRAIL_CONFIG.minProfitMarginForScale &&
    snapshot.units_sold_total >= GUARDRAIL_CONFIG.minOrdersForAdsTest
  ) {
    allowed.push('recommend_ads_test', 'activate_affiliates');
  }

  if (snapshot.ad_spend_total > 0 && snapshot.real_margin_pct < 0) {
    allowed.push('pause_ads_guardrail');
  }

  return allowed;
}

export function inferSuggestedPhase(product: Product, snapshot: MathSnapshot): LifecyclePhase {
  if (snapshot.window_days < GUARDRAIL_CONFIG.minHistoryDays) {
    return 'discovery';
  }
  if (
    snapshot.real_margin_pct >= GUARDRAIL_CONFIG.minProfitMarginForScale &&
    snapshot.units_sold_total >= GUARDRAIL_CONFIG.minOrdersForAdsTest &&
    snapshot.stock_days_cover != null &&
    snapshot.stock_days_cover >= GUARDRAIL_CONFIG.minStockDaysForGrowth
  ) {
    return 'scale';
  }
  if (snapshot.real_margin_pct >= 0.1 && snapshot.unit_profit_before_ads > 0) {
    return 'profitable';
  }
  if (snapshot.price_elasticity != null) {
    return 'price_testing';
  }
  if (snapshot.units_sold_total >= 5) {
    return 'organic_validation';
  }
  return product.lifecyclePhase;
}

export function clampPriceCandidate(
  candidate: number | null | undefined,
  snapshot: MathSnapshot,
): number {
  const maxAllowedPrice = snapshot.observed_price * (1 + GUARDRAIL_CONFIG.maxPriceStepPct);
  const minSafePrice = snapshot.break_even_price * GUARDRAIL_CONFIG.safetyBreakEvenMultiplier;
  const base = candidate ?? snapshot.observed_price * 1.04;
  return roundNum(Math.max(minSafePrice, Math.min(base, maxAllowedPrice)), 2);
}

export function clampBudgetCandidate(
  candidate: number | null | undefined,
  snapshot: MathSnapshot,
): number {
  const safeCap = Math.max(snapshot.max_cpa * 5, 30);
  return roundNum(Math.min(candidate ?? safeCap, safeCap), 2);
}

export interface EvaluatedDecisionOutcome {
  snapshot: MathSnapshot;
  guardrails: GuardrailResult;
  allowedActions: ActionType[];
  actionType: ActionType;
  proposedPrice: number | null;
  proposedAdBudget: number | null;
  rationaleText: string;
  confidenceScore: number;
  llmCalled: boolean;
}

export async function evaluateProductDecisionWithLlm(params: {
  product: Product;
  metrics: DailyMetric[];
  cost: CostProfile | null;
  dailyFixedOverhead?: number;
  diagnostics?: OutcomeDiagnostic[];
  llm: LlmClient;
}): Promise<EvaluatedDecisionOutcome> {
  const snapshot = computeMathSnapshot(
    params.metrics,
    params.cost,
    params.dailyFixedOverhead ?? 0,
  );
  const guardrails = evaluateGuardrails(params.metrics, params.cost, snapshot);
  const allowedActions = buildAllowedActions(snapshot);

  if (guardrails.forcedAction) {
    return {
      snapshot,
      guardrails,
      allowedActions,
      actionType: guardrails.forcedAction,
      proposedPrice: null,
      proposedAdBudget: guardrails.forcedAction === 'pause_ads_guardrail' ? 0 : null,
      rationaleText:
        guardrails.forcedAction === 'pause_ads_guardrail'
          ? `Guardrail acionado: pausa recomendada de anúncios (${guardrails.reasons.join(', ')}).`
          : `Decisão bloqueada por dados incompletos ou falta de histórico/custo (${guardrails.reasons.join(', ')}).`,
      confidenceScore: 1,
      llmCalled: false,
    };
  }

  let rawOut: unknown;
  try {
    rawOut = await params.llm.decide({
      productId: params.product.id,
      externalSkuId: params.product.externalSkuId,
      productTitle: params.product.title,
      phase: params.product.lifecyclePhase,
      autonomyMode: params.product.autonomyMode,
      allowedActions,
      snapshot,
      guardrailReasons: guardrails.reasons,
      diagnostics: params.diagnostics ?? [],
    });
  } catch {
    return {
      snapshot,
      guardrails,
      allowedActions,
      actionType: 'hold_price',
      proposedPrice: null,
      proposedAdBudget: null,
      rationaleText: 'Fallback determinístico: falha na camada estratégica, preço mantido por segurança.',
      confidenceScore: 0.5,
      llmCalled: true,
    };
  }

  const parsed = LlmDecisionSchema.safeParse(rawOut);
  if (!parsed.success) {
    return {
      snapshot,
      guardrails,
      allowedActions,
      actionType: 'hold_price',
      proposedPrice: null,
      proposedAdBudget: null,
      rationaleText: 'Fallback determinístico: resposta fora do contrato JSON, ação revertida para hold_price.',
      confidenceScore: 0.5,
      llmCalled: true,
    };
  }

  const candidate = parsed.data;
  if (!allowedActions.includes(candidate.action_type)) {
    return {
      snapshot,
      guardrails,
      allowedActions,
      actionType: 'hold_price',
      proposedPrice: null,
      proposedAdBudget: null,
      rationaleText: `Ação ${candidate.action_type} fora da allowlist determinística; revertida para hold_price.`,
      confidenceScore: Math.min(candidate.confidence_score, 0.6),
      llmCalled: true,
    };
  }

  const proposedPrice =
    candidate.action_type === 'test_price_increase' || candidate.action_type === 'cap_price'
      ? clampPriceCandidate(candidate.proposed_price, snapshot)
      : null;

  const proposedAdBudget =
    candidate.action_type === 'recommend_ads_test'
      ? clampBudgetCandidate(candidate.proposed_ad_budget, snapshot)
      : candidate.action_type === 'pause_ads_guardrail'
        ? 0
        : null;

  return {
    snapshot,
    guardrails,
    allowedActions,
    actionType: candidate.action_type,
    proposedPrice,
    proposedAdBudget,
    rationaleText: candidate.rationale_text,
    confidenceScore: candidate.confidence_score,
    llmCalled: true,
  };
}
