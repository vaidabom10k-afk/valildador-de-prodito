import type { SqlPoolLike } from '../db/migrate.ts';
import { computeKeyedWebhookSignature } from '../middleware/verifyWebhookHmacKeyId.ts';
import { assertSafeWebhookUrl } from '../server/dailyReportWebhook.ts';

export interface KeyedWebhookConfig {
  webhookUrl: string;
  keyId: string;
  signingSecret: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Backoff inicial em ms (padrão: 1000ms; injetável para testes rápidos). */
  baseBackoffMs?: number;
  /** Implementação fetch injetável para testes unitários. */
  fetchImpl?: typeof fetch;
}

export interface KeyedWebhookDispatchResult {
  delivered: boolean;
  status: number;
  attempts: number;
  eventId: string;
  keyId: string;
  errorDetail: string | null;
}

const KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function signKeyedHmac(
  secret: string,
  keyId: string,
  timestamp: string,
  rawBody: string,
): string {
  return computeKeyedWebhookSignature(secret, keyId, timestamp, rawBody);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function dispatchKeyedDailyReportWebhook(
  db: SqlPoolLike,
  config: KeyedWebhookConfig,
  params: { tenantId: string; runId: string; dashboardUrl?: string },
): Promise<KeyedWebhookDispatchResult> {
  if (!KEY_ID_PATTERN.test(config.keyId)) {
    throw new Error('invalid_webhook_key_id');
  }
  if (!config.signingSecret || config.signingSecret.length < 16) {
    throw new Error('invalid_webhook_signing_secret');
  }

  // Bloqueia URLs não-HTTPS e alvos privados/loopback antes de qualquer saída de rede
  const safeUrl = assertSafeWebhookUrl(config.webhookUrl);

  const res = await db.query<{
    run_id: string;
    run_date: string;
    engine_version: string;
    products_monitored: number;
    pending_approvals: number;
    blocked_by_guardrails: number;
    potential_scale: number;
    pause_alerts: number;
  }>(
    `SELECT
       r.id AS run_id,
       r.run_date::text,
       r.engine_version,
       COUNT(d.id)::int AS products_monitored,
       COUNT(d.id) FILTER (WHERE d.execution_status = 'pending_approval')::int AS pending_approvals,
       COUNT(d.id) FILTER (WHERE NOT d.guardrails_passed)::int AS blocked_by_guardrails,
       COUNT(d.id) FILTER (WHERE d.action_type = 'recommend_ads_test')::int AS potential_scale,
       COUNT(d.id) FILTER (WHERE d.action_type = 'pause_ads_guardrail')::int AS pause_alerts
     FROM decision_runs r
     LEFT JOIN product_decisions d ON d.run_id = r.id
     WHERE r.id = $1
     GROUP BY r.id`,
    [params.runId],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error(`decision_run_not_found:${params.runId}`);
  }

  const eventId = `evt_daily_${row.run_id}`;
  const rawBody = JSON.stringify({
    event_type: 'daily_report.completed',
    event_id: eventId,
    sent_at: new Date().toISOString(),
    report_date: row.run_date,
    run_id: row.run_id,
    engine_version: row.engine_version,
    summary: {
      products_monitored: row.products_monitored,
      pending_approvals: row.pending_approvals,
      blocked_by_guardrails: row.blocked_by_guardrails,
      potential_scale: row.potential_scale,
      pause_alerts: row.pause_alerts,
    },
    dashboard_url: params.dashboardUrl ?? null,
  });

  const timeoutMs = config.timeoutMs ?? 8000;
  const maxRetries = config.maxRetries ?? 3;
  const baseBackoffMs = config.baseBackoffMs ?? 1000;
  const fetchFn = config.fetchImpl ?? fetch;

  let delivered = false;
  let lastStatus = 0;
  let lastError: string | null = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signKeyedHmac(config.signingSecret, config.keyId, timestamp, rawBody);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(safeUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Key-Id': config.keyId,
          'X-Webhook-Event-Id': eventId,
          'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Signature': `sha256=${signature}`,
        },
        body: rawBody,
        signal: controller.signal,
      });

      lastStatus = response.status;
      if (response.ok) {
        delivered = true;
        lastError = null;
        break;
      }
      lastError = `http_${response.status}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        break;
      }
    } catch (err) {
      lastStatus = 0;
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }

    if (attempt < maxRetries && baseBackoffMs > 0) {
      await sleep(baseBackoffMs * 2 ** attempt);
    }
  }

  await db.query(
    `INSERT INTO webhook_deliveries
       (tenant_id, run_id, event_type, event_id, delivered, http_status, error_detail)
     VALUES ($1, $2, 'daily_report.completed', $3, $4, $5, $6)`,
    [params.tenantId, params.runId, eventId, delivered, lastStatus, lastError],
  );

  return {
    delivered,
    status: lastStatus,
    attempts,
    eventId,
    keyId: config.keyId,
    errorDetail: lastError,
  };
}
