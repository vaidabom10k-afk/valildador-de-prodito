import type { Express, Request, Response } from 'express';
import type { SqlPoolLike } from '../db/migrate.ts';

export type ConnectorSourceType = 'extension' | 'official_api' | 'csv_import';

interface SourceRow {
  source_type: ConnectorSourceType;
  last_metric_date: string | null;
  rows_last_7d: number;
  incomplete_rate_pct: string | number;
}

interface WebhookRow {
  delivered: boolean;
  http_status: number;
  run_date: string;
}

interface FeeDriftRow {
  external_sku_id: string;
  title: string;
  fee_delta_brl: string | number;
  effective_fee_pct: string | number;
  reconciliation_status: 'OK' | 'DRIFT_REVIEW_REQUIRED' | 'NO_OFFICIAL_BASELINE';
}

export interface SqlConnectorHealthPayload {
  tenant_id: string;
  sources: Array<{
    source_type: ConnectorSourceType;
    last_metric_date: string | null;
    rows_last_7d: number;
    incomplete_rate_pct: number;
  }>;
  webhook: {
    consecutive_failures: number;
    latest_run_date: string | null;
    last_http_status: number | null;
  };
  fee_drift_alerts: Array<{
    external_sku_id: string;
    title: string;
    fee_delta_brl: number;
    effective_fee_pct: number;
    reconciliation_status: 'OK' | 'DRIFT_REVIEW_REQUIRED' | 'NO_OFFICIAL_BASELINE';
  }>;
}

export async function queryConnectorHealthFromSql(
  db: SqlPoolLike,
  tenantId: string,
): Promise<SqlConnectorHealthPayload> {
  const sourcesRes = await db.query<SourceRow>(
    `SELECT
       m.source_type,
       MAX(m.metric_date)::text AS last_metric_date,
       COUNT(*) FILTER (WHERE m.metric_date >= CURRENT_DATE - INTERVAL '7 days')::int AS rows_last_7d,
       COALESCE(
         ROUND(
           (AVG(CASE WHEN NOT m.is_complete THEN 1.0 ELSE 0.0 END)
             FILTER (WHERE m.metric_date >= CURRENT_DATE - INTERVAL '7 days')) * 100,
           1
         ),
         0
       )::text AS incomplete_rate_pct
     FROM product_daily_metrics m
     JOIN products p ON p.id = m.product_id
     WHERE p.tenant_id = $1
     GROUP BY m.source_type
     ORDER BY m.source_type`,
    [tenantId],
  );

  const webhookRes = await db.query<WebhookRow>(
    `SELECT d.delivered, d.http_status, r.run_date::text
       FROM webhook_deliveries d
       JOIN decision_runs r ON r.id = d.run_id
      WHERE d.tenant_id = $1
        AND d.event_type = 'daily_report.completed'
      ORDER BY r.run_date DESC, d.attempted_at DESC
      LIMIT 10`,
    [tenantId],
  );

  let consecutiveFailures = 0;
  for (const row of webhookRes.rows) {
    if (!row.delivered) consecutiveFailures += 1;
    else break;
  }

  const driftRes = await db.query<FeeDriftRow>(
    `WITH window_metrics AS (
       SELECT
         p.id AS product_id,
         p.external_sku_id,
         p.title,
         m.source_type,
         m.gross_revenue,
         m.platform_fees_amount
       FROM product_daily_metrics m
       JOIN products p ON p.id = m.product_id
       WHERE p.tenant_id = $1
         AND m.metric_date >= CURRENT_DATE - INTERVAL '30 days'
     ),
     agg AS (
       SELECT
         external_sku_id,
         title,
         COALESCE(SUM(gross_revenue), 0) AS gross_revenue_30d,
         COALESCE(SUM(platform_fees_amount), 0) AS fees_30d,
         COALESCE(SUM(platform_fees_amount) FILTER (WHERE source_type <> 'official_api'), 0) AS est_fees,
         COALESCE(SUM(platform_fees_amount) FILTER (WHERE source_type = 'official_api'), 0) AS off_fees,
         COUNT(*) FILTER (WHERE source_type = 'official_api')::int AS official_days
       FROM window_metrics
       GROUP BY product_id, external_sku_id, title
     )
     SELECT
       external_sku_id,
       title,
       ROUND(est_fees - off_fees, 2)::text AS fee_delta_brl,
       ROUND(COALESCE(fees_30d / NULLIF(gross_revenue_30d, 0) * 100, 0), 2)::text AS effective_fee_pct,
       CASE
         WHEN official_days = 0 THEN 'NO_OFFICIAL_BASELINE'
         WHEN ABS(est_fees - off_fees) > GREATEST(gross_revenue_30d * 0.015, 25) THEN 'DRIFT_REVIEW_REQUIRED'
         ELSE 'OK'
       END AS reconciliation_status
     FROM agg
     WHERE official_days > 0
       AND ABS(est_fees - off_fees) > GREATEST(gross_revenue_30d * 0.015, 25)
     ORDER BY ABS(est_fees - off_fees) DESC
     LIMIT 25`,
    [tenantId],
  );

  const allSources: ConnectorSourceType[] = ['extension', 'official_api', 'csv_import'];
  const byType = new Map(sourcesRes.rows.map((r) => [r.source_type, r]));

  return {
    tenant_id: tenantId,
    sources: allSources.map((source_type) => {
      const hit = byType.get(source_type);
      return {
        source_type,
        last_metric_date: hit?.last_metric_date ?? null,
        rows_last_7d: hit?.rows_last_7d ?? 0,
        incomplete_rate_pct: hit ? Number(hit.incomplete_rate_pct) : 0,
      };
    }),
    webhook: {
      consecutive_failures: consecutiveFailures,
      latest_run_date: webhookRes.rows[0]?.run_date ?? null,
      last_http_status: webhookRes.rows[0]?.http_status ?? null,
    },
    fee_drift_alerts: driftRes.rows.map((r) => ({
      external_sku_id: r.external_sku_id,
      title: r.title,
      fee_delta_brl: Number(r.fee_delta_brl),
      effective_fee_pct: Number(r.effective_fee_pct),
      reconciliation_status: r.reconciliation_status,
    })),
  };
}

export function registerConnectorHealthRoute(
  app: Express,
  deps: {
    db: SqlPoolLike;
    resolveTenantId: (req: Request) => Promise<string | null>;
  },
): void {
  app.get('/v1/health/connectors', async (req: Request, res: Response) => {
    const tenantId = await deps.resolveTenantId(req);
    if (!tenantId) {
      res.status(401).json({ error: 'unauthorized_tenant' });
      return;
    }
    const payload = await queryConnectorHealthFromSql(deps.db, tenantId);
    res.status(200).json(payload);
  });
}
