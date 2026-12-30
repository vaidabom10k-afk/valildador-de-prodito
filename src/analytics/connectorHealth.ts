import type {
  CostProfile,
  DailyMetric,
  DecisionRun,
  Product,
} from '../types/domain.ts';
import type { WebhookDeliveryRecord } from '../server/dailyReportWebhook.ts';
import { evaluateWebhookFailureAlert } from '../server/webhookFailureAlert.ts';
import { computeFeeReconciliationReport } from './feeReconciliation.ts';

export type ConnectorSourceType = 'extension' | 'official_api' | 'csv_import';

export interface SourceHealth {
  source_type: ConnectorSourceType;
  last_metric_date: string | null;
  rows_last_7d: number;
  incomplete_rate_pct: number;
}

export interface FeeDriftAlert {
  external_sku_id: string;
  title: string;
  fee_delta_brl: number;
  effective_fee_pct: number;
  reconciliation_status: 'OK' | 'DRIFT_REVIEW_REQUIRED' | 'NO_OFFICIAL_BASELINE';
}

export interface ConnectorHealthResponse {
  sources: SourceHealth[];
  webhook: {
    consecutive_failures: number;
    latest_run_date: string | null;
    last_http_status: number | null;
    severity: 'ok' | 'degraded' | 'critical';
  };
  fee_drift_alerts: FeeDriftAlert[];
  generated_at: string;
}

const SOURCE_TYPES: ConnectorSourceType[] = ['extension', 'official_api', 'csv_import'];

export function computeConnectorHealthSnapshot(params: {
  products: Product[];
  dailyMetrics: DailyMetric[];
  costProfiles: CostProfile[];
  decisionRuns: DecisionRun[];
  webhookDeliveries: WebhookDeliveryRecord[];
  referenceDate?: string;
}): ConnectorHealthResponse {
  const refDate = params.referenceDate ?? new Date().toISOString().slice(0, 10);
  const cutoff7dDate = new Date(`${refDate}T00:00:00.000Z`);
  cutoff7dDate.setUTCDate(cutoff7dDate.getUTCDate() - 7);
  const cutoff7d = cutoff7dDate.toISOString().slice(0, 10);

  const sources: SourceHealth[] = SOURCE_TYPES.map((sourceType) => {
    const allForSource = params.dailyMetrics.filter((m) => m.sourceType === sourceType);
    const lastMetricDate =
      allForSource
        .map((m) => m.metricDate)
        .sort()
        .slice(-1)[0] ?? null;

    const recent7d = allForSource.filter((m) => m.metricDate >= cutoff7d);
    const incomplete7d = recent7d.filter((m) => !m.isComplete).length;
    const incompleteRatePct =
      recent7d.length > 0 ? Number(((incomplete7d / recent7d.length) * 100).toFixed(1)) : 0;

    return {
      source_type: sourceType,
      last_metric_date: lastMetricDate,
      rows_last_7d: recent7d.length,
      incomplete_rate_pct: incompleteRatePct,
    };
  });

  const webhookAlert = evaluateWebhookFailureAlert(params.webhookDeliveries);
  const latestRunDate =
    params.decisionRuns
      .map((r) => r.runDate)
      .sort()
      .slice(-1)[0] ?? null;

  const reconciliation = computeFeeReconciliationReport({
    products: params.products,
    metrics: params.dailyMetrics,
    costProfiles: params.costProfiles,
    lookbackDays: 30,
    expectedPlatformFeeRate: 0.06,
    referenceDate: refDate,
  });

  const feeDriftAlerts: FeeDriftAlert[] = reconciliation.rows
    .map((row) => {
      const hasOfficialBaseline = row.estimatedFeeDays === 0 && row.grossRevenueTotal > 0;
      const reconciliationStatus: FeeDriftAlert['reconciliation_status'] =
        !hasOfficialBaseline
          ? 'NO_OFFICIAL_BASELINE'
          : row.status === 'drift_alert'
            ? 'DRIFT_REVIEW_REQUIRED'
            : 'OK';

      return {
        external_sku_id: row.externalSkuId,
        title: row.productTitle,
        fee_delta_brl: Number((-row.marginImpactBrl).toFixed(2)),
        effective_fee_pct: Number((row.effectivePlatformFeeRate * 100).toFixed(2)),
        reconciliation_status: reconciliationStatus,
      };
    })
    .filter((item) => item.reconciliation_status !== 'OK' || Math.abs(item.fee_delta_brl) > 0);

  return {
    sources,
    webhook: {
      consecutive_failures: webhookAlert.consecutiveFailures,
      latest_run_date: latestRunDate,
      last_http_status: webhookAlert.lastStatus,
      severity: webhookAlert.severity,
    },
    fee_drift_alerts: feeDriftAlerts,
    generated_at: new Date().toISOString(),
  };
}
