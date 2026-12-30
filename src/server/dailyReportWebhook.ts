import crypto from 'node:crypto';
import type { DecisionRun, ProductDecision } from '../types/domain.ts';

export interface DailyWebhookConfig {
  webhookUrl: string;
  keyId?: string;
  signingSecret: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface WebhookDeliveryRecord {
  eventId: string;
  runId: string;
  keyId?: string;
  webhookUrl: string;
  delivered: boolean;
  status: number;
  attempts: number;
  sentAt: string;
  signaturePreview: string;
  error?: string;
}

export function signHmacSha256(
  secret: string,
  timestamp: string,
  body: string,
  keyId?: string,
): string {
  const payload = keyId ? `${keyId}.${timestamp}.${body}` : `${timestamp}.${body}`;
  return crypto
    .createHmac('sha256', secret)
    .update(payload, 'utf8')
    .digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata'
  ) {
    return true;
  }

  // IPv4 private, loopback, link-local (AWS/GCP metadata 169.254.169.254), CGNAT
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  // IPv6 private / link-local
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
    return true;
  }

  return false;
}

export function assertSafeWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('URL de webhook inválida.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Por segurança, o webhook diário exige protocolo HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('A URL do webhook não pode conter credenciais embutidas.');
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('Endereços locais, privados ou de metadados de nuvem não são permitidos.');
  }
  return parsed;
}

export function buildDailyWebhookPayload(params: {
  run: DecisionRun;
  decisions: ProductDecision[];
  dashboardUrl?: string | null;
}) {
  const runDecisions = params.decisions.filter((d) => d.runId === params.run.id);
  const eventId = `evt_daily_${params.run.id}`;

  return {
    eventId,
    payload: {
      event_type: 'daily_report.completed',
      event_id: eventId,
      sent_at: new Date().toISOString(),
      report_date: params.run.runDate,
      run_id: params.run.id,
      engine_version: params.run.engineVersion,
      summary: {
        products_monitored: runDecisions.length,
        pending_approvals: runDecisions.filter((d) => d.executionStatus === 'pending_approval')
          .length,
        blocked_by_guardrails: runDecisions.filter((d) => !d.guardrailsPassed).length,
        potential_scale: runDecisions.filter((d) => d.actionType === 'recommend_ads_test').length,
        pause_alerts: runDecisions.filter((d) => d.actionType === 'pause_ads_guardrail').length,
      },
      dashboard_url: params.dashboardUrl ?? null,
    },
  };
}

export async function dispatchDailyReportWebhook(
  config: DailyWebhookConfig,
  params: {
    run: DecisionRun;
    decisions: ProductDecision[];
    dashboardUrl?: string | null;
  },
): Promise<WebhookDeliveryRecord> {
  const safeUrl = assertSafeWebhookUrl(config.webhookUrl);
  const { eventId, payload } = buildDailyWebhookPayload(params);
  const rawBody = JSON.stringify(payload);
  const timeoutMs = config.timeoutMs ?? 8000;
  const maxRetries = config.maxRetries ?? 3;

  let lastStatus = 0;
  let lastError: string | undefined;
  let lastSignature = '';
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signHmacSha256(config.signingSecret, timestamp, rawBody, config.keyId);
    lastSignature = `sha256=${signature.slice(0, 16)}...`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Webhook-Event-Id': eventId,
        'X-Webhook-Timestamp': timestamp,
        'X-Webhook-Signature': `sha256=${signature}`,
      };
      if (config.keyId) {
        headers['X-Webhook-Key-Id'] = config.keyId;
      }

      const response = await fetch(safeUrl.toString(), {
        method: 'POST',
        headers,
        body: rawBody,
        signal: controller.signal,
        redirect: 'error',
      });

      lastStatus = response.status;
      if (response.ok) {
        return {
          eventId,
          runId: params.run.id,
          keyId: config.keyId,
          webhookUrl: `${safeUrl.origin}${safeUrl.pathname}`,
          delivered: true,
          status: response.status,
          attempts,
          sentAt: payload.sent_at,
          signaturePreview: lastSignature,
        };
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        lastError = `HTTP ${response.status} (não retentável)`;
        break;
      }
      lastError = `HTTP ${response.status}`;
    } catch (err) {
      lastStatus = 0;
      lastError = err instanceof Error ? err.message : 'network_error';
    } finally {
      clearTimeout(timer);
    }

    if (attempt < maxRetries) {
      await sleep(1000 * 2 ** attempt);
    }
  }

  return {
    eventId,
    runId: params.run.id,
    keyId: config.keyId,
    webhookUrl: `${safeUrl.origin}${safeUrl.pathname}`,
    delivered: false,
    status: lastStatus,
    attempts,
    sentAt: payload.sent_at,
    signaturePreview: lastSignature,
    error: lastError,
  };
}
