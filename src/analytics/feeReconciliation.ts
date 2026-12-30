import type { CostProfile, DailyMetric, Product } from '../types/domain.ts';
import { findCostForDate } from '../server/outcomeEvaluator.ts';

export interface FeeReconciliationRow {
  productId: string;
  externalSkuId: string;
  productTitle: string;
  daysAnalyzed: number;
  estimatedFeeDays: number;
  grossRevenueTotal: number;
  platformFeesTotal: number;
  affiliateCommTotal: number;
  refundsTotal: number;
  effectivePlatformFeeRate: number;
  effectiveAffiliateRate: number;
  combinedTakeRate: number;
  expectedPlatformFeeRate: number;
  feeDriftPctPoints: number;
  observedRefundRate: number;
  configuredRefundProvisionRate: number | null;
  refundDriftPctPoints: number | null;
  marginImpactBrl: number;
  flags: string[];
  status: 'ok' | 'attention' | 'drift_alert';
}

export interface FeeReconciliationReport {
  lookbackDays: number;
  referenceDate: string;
  totalGrossRevenue: number;
  totalPlatformFees: number;
  totalAffiliateComm: number;
  totalRefunds: number;
  avgCombinedTakeRate: number;
  skusWithDrift: number;
  skusWithEstimatedFees: number;
  rows: FeeReconciliationRow[];
}

export function computeFeeReconciliationReport(params: {
  products: Product[];
  metrics: DailyMetric[];
  costProfiles: CostProfile[];
  lookbackDays?: number;
  expectedPlatformFeeRate?: number;
  driftThresholdPctPoints?: number;
  referenceDate?: string;
}): FeeReconciliationReport {
  const lookbackDays = Math.max(7, params.lookbackDays ?? 30);
  const expectedPlatformFeeRate = params.expectedPlatformFeeRate ?? 0.06;
  const driftThreshold = params.driftThresholdPctPoints ?? 2.0; // >= 2 p.p.
  const referenceDate = params.referenceDate ?? new Date().toISOString().slice(0, 10);

  const cutoff = new Date(`${referenceDate}T00:00:00.000Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - lookbackDays);
  const minDate = cutoff.toISOString().slice(0, 10);

  const rows: FeeReconciliationRow[] = [];

  for (const product of params.products) {
    const prodMetrics = params.metrics.filter(
      (m) =>
        m.productId === product.id && m.metricDate >= minDate && m.metricDate <= referenceDate,
    );
    if (prodMetrics.length === 0) continue;

    const grossRevenueTotal = prodMetrics.reduce((acc, m) => acc + Number(m.grossRevenue), 0);
    const platformFeesTotal = prodMetrics.reduce((acc, m) => acc + Number(m.platformFeesAmount), 0);
    const affiliateCommTotal = prodMetrics.reduce(
      (acc, m) => acc + Number(m.affiliateCommAmount),
      0,
    );
    const refundsTotal = prodMetrics.reduce((acc, m) => acc + Number(m.refundsAmount), 0);
    const estimatedFeeDays = prodMetrics.filter(
      (m) =>
        m.missingFields.includes('platform_fees_amount') ||
        m.missingFields.includes('affiliate_comm_amount'),
    ).length;

    const effectivePlatformFeeRate =
      grossRevenueTotal > 0 ? platformFeesTotal / grossRevenueTotal : 0;
    const effectiveAffiliateRate =
      grossRevenueTotal > 0 ? affiliateCommTotal / grossRevenueTotal : 0;
    const combinedTakeRate = effectivePlatformFeeRate + effectiveAffiliateRate;
    const feeDriftPctPoints = Number(
      ((effectivePlatformFeeRate - expectedPlatformFeeRate) * 100).toFixed(2),
    );

    const observedRefundRate = grossRevenueTotal > 0 ? refundsTotal / grossRevenueTotal : 0;
    const activeCost = findCostForDate(params.costProfiles, product.id, referenceDate);
    const configuredRefundProvisionRate = activeCost ? Number(activeCost.returnProvisionRate) : null;
    const refundDriftPctPoints =
      configuredRefundProvisionRate != null
        ? Number(((observedRefundRate - configuredRefundProvisionRate) * 100).toFixed(2))
        : null;

    const flags: string[] = [];
    if (estimatedFeeDays > 0) {
      flags.push(`ESTIMATED_FEES_DAYS:${estimatedFeeDays}`);
    }
    if (Math.abs(feeDriftPctPoints) >= driftThreshold) {
      flags.push(`PLATFORM_FEE_DRIFT:${feeDriftPctPoints > 0 ? '+' : ''}${feeDriftPctPoints}pp`);
    }
    if (refundDriftPctPoints != null && refundDriftPctPoints >= driftThreshold) {
      flags.push(`REFUND_PROVISION_UNDERESTIMATED:+${refundDriftPctPoints}pp`);
    }
    if (!activeCost) {
      flags.push('MISSING_COST_PROFILE');
    }

    const expectedPlatformBrl = grossRevenueTotal * expectedPlatformFeeRate;
    const expectedRefundBrl =
      configuredRefundProvisionRate != null
        ? grossRevenueTotal * configuredRefundProvisionRate
        : refundsTotal;
    const marginImpactBrl = Number(
      ((expectedPlatformBrl - platformFeesTotal) + (expectedRefundBrl - refundsTotal)).toFixed(2),
    );

    const status: FeeReconciliationRow['status'] = flags.some(
      (f) => f.startsWith('PLATFORM_FEE_DRIFT') || f.startsWith('REFUND_PROVISION_UNDERESTIMATED'),
    )
      ? 'drift_alert'
      : flags.length > 0
        ? 'attention'
        : 'ok';

    rows.push({
      productId: product.id,
      externalSkuId: product.externalSkuId,
      productTitle: product.title,
      daysAnalyzed: prodMetrics.length,
      estimatedFeeDays,
      grossRevenueTotal: Number(grossRevenueTotal.toFixed(2)),
      platformFeesTotal: Number(platformFeesTotal.toFixed(2)),
      affiliateCommTotal: Number(affiliateCommTotal.toFixed(2)),
      refundsTotal: Number(refundsTotal.toFixed(2)),
      effectivePlatformFeeRate: Number(effectivePlatformFeeRate.toFixed(4)),
      effectiveAffiliateRate: Number(effectiveAffiliateRate.toFixed(4)),
      combinedTakeRate: Number(combinedTakeRate.toFixed(4)),
      expectedPlatformFeeRate,
      feeDriftPctPoints,
      observedRefundRate: Number(observedRefundRate.toFixed(4)),
      configuredRefundProvisionRate,
      refundDriftPctPoints,
      marginImpactBrl,
      flags,
      status,
    });
  }

  rows.sort((a, b) => a.marginImpactBrl - b.marginImpactBrl);

  const totalGrossRevenue = Number(
    rows.reduce((acc, r) => acc + r.grossRevenueTotal, 0).toFixed(2),
  );
  const totalPlatformFees = Number(
    rows.reduce((acc, r) => acc + r.platformFeesTotal, 0).toFixed(2),
  );
  const totalAffiliateComm = Number(
    rows.reduce((acc, r) => acc + r.affiliateCommTotal, 0).toFixed(2),
  );
  const totalRefunds = Number(rows.reduce((acc, r) => acc + r.refundsTotal, 0).toFixed(2));
  const avgCombinedTakeRate =
    totalGrossRevenue > 0
      ? Number(((totalPlatformFees + totalAffiliateComm) / totalGrossRevenue).toFixed(4))
      : 0;

  return {
    lookbackDays,
    referenceDate,
    totalGrossRevenue,
    totalPlatformFees,
    totalAffiliateComm,
    totalRefunds,
    avgCombinedTakeRate,
    skusWithDrift: rows.filter((r) => r.status === 'drift_alert').length,
    skusWithEstimatedFees: rows.filter((r) => r.estimatedFeeDays > 0).length,
    rows,
  };
}
