import type { SqlPoolLike } from '../db/migrate.ts';
import type { DecisionOutcome, ProductDecision } from '../types/domain.ts';

export interface HistoricalPrior {
  action_type: string;
  phase_at_decision: string;
  sample_size: number;
  win_rate: number;
  avg_profit_delta: number;
  avg_effective_roas: number | null;
  reference_elasticity: number | null;
  recommended_price_step_pct: number;
}

export function deriveConservativePriceStepPct(winRate: number, avgProfitDelta: number): number {
  if (winRate >= 0.65 && avgProfitDelta > 0) return 0.06;
  if (winRate >= 0.5) return 0.04;
  return 0.02;
}

export function computeHistoricalPriorsFromRecords(params: {
  decisions: ProductDecision[];
  outcomes: DecisionOutcome[];
  minSamples?: number;
  lookbackDays?: number;
  nowMs?: number;
}): HistoricalPrior[] {
  const minSamples = Math.max(1, params.minSamples ?? 5);
  const lookbackDays = Math.max(1, params.lookbackDays ?? 90);
  const cutoffMs = (params.nowMs ?? Date.now()) - lookbackDays * 86_400_000;

  const decisionMap = new Map(params.decisions.map((d) => [d.id, d]));

  interface GroupBucket {
    actionType: string;
    phase: string;
    total: number;
    wins: number;
    deltaSum: number;
    roasSum: number;
    roasCount: number;
    elasticitySum: number;
    elasticityCount: number;
  }

  const groups = new Map<string, GroupBucket>();

  for (const out of params.outcomes) {
    const evalMs = Date.parse(out.evaluatedAt);
    if (!Number.isFinite(evalMs) || evalMs < cutoffMs) continue;

    const dec = decisionMap.get(out.decisionId);
    if (!dec) continue;

    const key = `${dec.actionType}::${dec.phaseAtDecision}`;
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = {
        actionType: dec.actionType,
        phase: dec.phaseAtDecision,
        total: 0,
        wins: 0,
        deltaSum: 0,
        roasSum: 0,
        roasCount: 0,
        elasticitySum: 0,
        elasticityCount: 0,
      };
      groups.set(key, bucket);
    }

    bucket.total += 1;
    if (out.wasSuccessful) bucket.wins += 1;
    bucket.deltaSum += out.netProfitAfter - out.netProfitBefore;

    if (out.effectiveRoas != null && Number.isFinite(out.effectiveRoas)) {
      bucket.roasSum += out.effectiveRoas;
      bucket.roasCount += 1;
    }

    const elasticity = dec.mathSnapshot?.price_elasticity;
    if (elasticity != null && Number.isFinite(elasticity)) {
      bucket.elasticitySum += elasticity;
      bucket.elasticityCount += 1;
    }
  }

  const priors: HistoricalPrior[] = [];
  for (const b of groups.values()) {
    if (b.total < minSamples) continue;

    const winRate = b.wins / b.total;
    const avgDelta = b.deltaSum / b.total;

    priors.push({
      action_type: b.actionType,
      phase_at_decision: b.phase,
      sample_size: b.total,
      win_rate: Number(winRate.toFixed(3)),
      avg_profit_delta: Number(avgDelta.toFixed(2)),
      avg_effective_roas: b.roasCount > 0 ? Number((b.roasSum / b.roasCount).toFixed(2)) : null,
      reference_elasticity:
        b.elasticityCount > 0 ? Number((b.elasticitySum / b.elasticityCount).toFixed(3)) : null,
      recommended_price_step_pct: deriveConservativePriceStepPct(winRate, avgDelta),
    });
  }

  return priors.sort(
    (a, b) => b.win_rate - a.win_rate || b.avg_profit_delta - a.avg_profit_delta,
  );
}

export async function computeHistoricalPriors(
  db: SqlPoolLike,
  params: { tenantId: string; minSamples?: number; lookbackDays?: number },
): Promise<HistoricalPrior[]> {
  const minSamples = params.minSamples ?? 5;
  const lookbackDays = params.lookbackDays ?? 90;

  const res = await db.query<{
    action_type: string;
    phase_at_decision: string;
    sample_size: number;
    win_rate: string;
    avg_profit_delta: string;
    avg_effective_roas: string | null;
    reference_elasticity: string | null;
  }>(
    `SELECT
       d.action_type,
       d.phase_at_decision,
       COUNT(*)::int AS sample_size,
       COALESCE(AVG(CASE WHEN o.was_successful THEN 1.0 ELSE 0.0 END), 0)::text AS win_rate,
       COALESCE(AVG(o.net_profit_after - o.net_profit_before), 0)::text AS avg_profit_delta,
       AVG(o.effective_roas)::text AS avg_effective_roas,
       AVG((d.math_snapshot->>'price_elasticity')::numeric)::text AS reference_elasticity
     FROM product_decision_outcomes o
     JOIN product_decisions d ON d.id = o.decision_id
     JOIN products p ON p.id = d.product_id
     WHERE p.tenant_id = $1
       AND o.evaluated_at >= NOW() - ($2::int || ' days')::interval
     GROUP BY d.action_type, d.phase_at_decision
     HAVING COUNT(*) >= $3
     ORDER BY win_rate DESC, avg_profit_delta DESC`,
    [params.tenantId, lookbackDays, minSamples],
  );

  return res.rows.map((r) => {
    const winRate = Number(r.win_rate);
    const avgDelta = Number(r.avg_profit_delta);
    return {
      action_type: r.action_type,
      phase_at_decision: r.phase_at_decision,
      sample_size: r.sample_size,
      win_rate: Number(winRate.toFixed(3)),
      avg_profit_delta: Number(avgDelta.toFixed(2)),
      avg_effective_roas:
        r.avg_effective_roas != null ? Number(Number(r.avg_effective_roas).toFixed(2)) : null,
      reference_elasticity:
        r.reference_elasticity != null ? Number(Number(r.reference_elasticity).toFixed(3)) : null,
      recommended_price_step_pct: deriveConservativePriceStepPct(winRate, avgDelta),
    };
  });
}
