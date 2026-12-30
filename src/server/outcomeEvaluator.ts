import type {
  ActionType,
  CostProfile,
  DailyMetric,
  DecisionExecution,
  DecisionOutcome,
  OutcomeDiagnostic,
  ProductDecision,
} from '../types/domain.ts';
import { roundNum } from './decisionEngine.ts';

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function findCostForDate(
  costProfiles: CostProfile[],
  productId: string,
  targetDate: string,
): CostProfile | null {
  const matching = costProfiles
    .filter(
      (c) =>
        c.productId === productId &&
        c.validFrom <= targetDate &&
        (c.validTo === null || c.validTo >= targetDate),
    )
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom));
  return matching[0] ?? null;
}

export function computeWindowNetProfit(params: {
  metrics: DailyMetric[];
  productId: string;
  startDate: string;
  endDate: string;
  cost: CostProfile | null;
}): {
  netProfit: number;
  avgUnits: number;
  effectiveRoas: number | null;
  daysCount: number;
} | null {
  const rows = params.metrics.filter(
    (m) =>
      m.productId === params.productId &&
      m.metricDate >= params.startDate &&
      m.metricDate <= params.endDate,
  );

  // Evita avaliar janela incompleta por buracos de coleta
  if (rows.length < 5) {
    return null;
  }

  const units = rows.reduce((a, r) => a + r.unitsSold, 0);
  const revenue = rows.reduce((a, r) => a + Number(r.grossRevenue), 0);
  const refunds = rows.reduce((a, r) => a + Number(r.refundsAmount), 0);
  const fees = rows.reduce(
    (a, r) => a + Number(r.platformFeesAmount) + Number(r.affiliateCommAmount),
    0,
  );
  const adSpend = rows.reduce((a, r) => a + Number(r.adSpend), 0);

  const cogs = params.cost ? Number(params.cost.unitCogs) : 0;
  const pkg = params.cost ? Number(params.cost.packagingCost) : 0;
  const ovh = params.cost ? Number(params.cost.fixedOverheadPerUnit) : 0;
  const taxRate = params.cost ? Number(params.cost.taxRate) : 0;
  const retRate = params.cost ? Number(params.cost.returnProvisionRate) : 0;

  const netRevenue = revenue * (1 - taxRate) * (1 - retRate);
  const directCosts = units * (cogs + pkg + ovh) + fees + refunds + adSpend;
  const netProfit = netRevenue - directCosts;
  const effectiveRoas = adSpend > 0 ? revenue / adSpend : null;

  return {
    netProfit: roundNum(netProfit, 2),
    avgUnits: roundNum(units / rows.length, 2),
    effectiveRoas: effectiveRoas != null ? roundNum(effectiveRoas, 4) : null,
    daysCount: rows.length,
  };
}

export function evaluatePendingOutcomes(params: {
  ownerId: string;
  decisions: ProductDecision[];
  executions: DecisionExecution[];
  outcomes: DecisionOutcome[];
  metrics: DailyMetric[];
  costProfiles: CostProfile[];
  evaluationWindowDays?: number;
  nowIso?: string;
}): DecisionOutcome[] {
  const windowDays = params.evaluationWindowDays ?? 7;
  const now = params.nowIso ? new Date(params.nowIso) : new Date();
  const cutoffMs = now.getTime() - windowDays * 24 * 60 * 60 * 1000;

  const evaluatedDecisionIds = new Set(params.outcomes.map((o) => o.decisionId));
  const created: DecisionOutcome[] = [];

  const eligible = params.decisions
    .filter((d) => d.executionStatus === 'executed' && !evaluatedDecisionIds.has(d.id))
    .sort((a, b) => a.referenceDate.localeCompare(b.referenceDate));

  for (const dec of eligible) {
    const succeededExec = params.executions
      .filter((e) => e.decisionId === dec.id && e.status === 'succeeded')
      .sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))[0];

    const executedTs = succeededExec?.finishedAt ?? dec.executedAt ?? dec.createdAt;
    if (new Date(executedTs).getTime() > cutoffMs) {
      continue;
    }

    const executedDate = executedTs.slice(0, 10);
    const cost = findCostForDate(params.costProfiles, dec.productId, executedDate);

    // Janela ANTES: [reference_date - 7d, reference_date - 1d]
    const beforeStart = addDaysIso(dec.referenceDate, -windowDays);
    const beforeEnd = addDaysIso(dec.referenceDate, -1);

    // Janela DEPOIS: [executed_date + 1d, executed_date + 7d] (pula D+0)
    const afterStart = addDaysIso(executedDate, 1);
    const afterEnd = addDaysIso(executedDate, windowDays);

    const beforeAgg = computeWindowNetProfit({
      metrics: params.metrics,
      productId: dec.productId,
      startDate: beforeStart,
      endDate: beforeEnd,
      cost,
    });

    const afterAgg = computeWindowNetProfit({
      metrics: params.metrics,
      productId: dec.productId,
      startDate: afterStart,
      endDate: afterEnd,
      cost,
    });

    if (!beforeAgg || !afterAgg) continue;

    const profitDelta = roundNum(afterAgg.netProfit - beforeAgg.netProfit, 2);
    const wasSuccessful =
      profitDelta > 0 && (afterAgg.effectiveRoas == null || afterAgg.effectiveRoas >= 1.0);

    const notes =
      `Antes (${beforeStart}..${beforeEnd}, ${beforeAgg.daysCount}d): ` +
      `R$ ${beforeAgg.netProfit.toFixed(2)} | ` +
      `Depois (${afterStart}..${afterEnd}, ${afterAgg.daysCount}d): ` +
      `R$ ${afterAgg.netProfit.toFixed(2)} | Delta: R$ ${profitDelta.toFixed(2)}`;

    const isoNow = now.toISOString();
    created.push({
      id: `out_${dec.id}`,
      ownerId: params.ownerId,
      decisionId: dec.id,
      evaluationWindowDays: windowDays,
      evaluatedAt: isoNow,
      netProfitBefore: beforeAgg.netProfit,
      netProfitAfter: afterAgg.netProfit,
      unitsBefore: beforeAgg.avgUnits,
      unitsAfter: afterAgg.avgUnits,
      effectiveRoas: afterAgg.effectiveRoas,
      wasSuccessful,
      notes,
      createdAt: isoNow,
      updatedAt: isoNow,
    });
  }

  return created;
}

export function computeOutcomeDiagnostics(
  decisions: ProductDecision[],
  outcomes: DecisionOutcome[],
): OutcomeDiagnostic[] {
  const decisionById = new Map(decisions.map((d) => [d.id, d]));
  const buckets = new Map<
    ActionType,
    {
      total: number;
      wins: number;
      deltaSum: number;
      roasValues: number[];
    }
  >();

  for (const outcome of outcomes) {
    const dec = decisionById.get(outcome.decisionId);
    if (!dec) continue;
    const current = buckets.get(dec.actionType) ?? {
      total: 0,
      wins: 0,
      deltaSum: 0,
      roasValues: [],
    };
    current.total += 1;
    if (outcome.wasSuccessful) current.wins += 1;
    current.deltaSum += outcome.netProfitAfter - outcome.netProfitBefore;
    if (outcome.effectiveRoas != null) current.roasValues.push(outcome.effectiveRoas);
    buckets.set(dec.actionType, current);
  }

  const rows: OutcomeDiagnostic[] = [];
  for (const [actionType, stat] of buckets.entries()) {
    const avgRoas =
      stat.roasValues.length > 0
        ? roundNum(stat.roasValues.reduce((a, b) => a + b, 0) / stat.roasValues.length, 2)
        : null;
    rows.push({
      actionType,
      totalEvaluated: stat.total,
      wins: stat.wins,
      winRatePct: roundNum((stat.wins / Math.max(stat.total, 1)) * 100, 1),
      cumulativeProfitDelta: roundNum(stat.deltaSum, 2),
      avgEffectiveRoas: avgRoas,
    });
  }

  return rows.sort((a, b) => b.cumulativeProfitDelta - a.cumulativeProfitDelta);
}
