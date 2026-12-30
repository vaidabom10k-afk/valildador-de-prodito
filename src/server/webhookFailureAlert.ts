import type { WebhookDeliveryRecord } from './dailyReportWebhook.ts';

export type WebhookAlertSeverity = 'ok' | 'degraded' | 'critical';

export interface WebhookFailureAlert {
  severity: WebhookAlertSeverity;
  code: 'webhook_healthy' | 'webhook_delivery_degraded' | 'webhook_delivery_critical';
  consecutiveFailures: number;
  failureRateLast10: number;
  lastError: string | null;
  lastStatus: number | null;
  lastAttemptAt: string | null;
  summary: string;
  recommendedAction: string;
}

export function evaluateWebhookFailureAlert(
  deliveries: WebhookDeliveryRecord[],
  options: {
    degradedThreshold?: number;
    criticalThreshold?: number;
  } = {},
): WebhookFailureAlert {
  const degradedThreshold = options.degradedThreshold ?? 1;
  const criticalThreshold = options.criticalThreshold ?? 3;

  if (deliveries.length === 0) {
    return {
      severity: 'ok',
      code: 'webhook_healthy',
      consecutiveFailures: 0,
      failureRateLast10: 0,
      lastError: null,
      lastStatus: null,
      lastAttemptAt: null,
      summary: 'Nenhuma entrega de webhook registrada até o momento.',
      recommendedAction: 'Configure uma URL HTTPS e execute o envio de teste assinado.',
    };
  }

  let consecutiveFailures = 0;
  for (const item of deliveries) {
    if (item.delivered) break;
    consecutiveFailures += 1;
  }

  const recent = deliveries.slice(0, 10);
  const failedRecent = recent.filter((d) => !d.delivered).length;
  const failureRateLast10 = Number((failedRecent / recent.length).toFixed(3));
  const latest = deliveries[0];

  if (consecutiveFailures >= criticalThreshold) {
    return {
      severity: 'critical',
      code: 'webhook_delivery_critical',
      consecutiveFailures,
      failureRateLast10,
      lastError: latest.error ?? null,
      lastStatus: latest.status,
      lastAttemptAt: latest.sentAt,
      summary: `${consecutiveFailures} falhas consecutivas no alerta diário de webhook (último status: ${latest.status ?? 'rede'}).`,
      recommendedAction:
        'Verificar disponibilidade do endpoint receptor, checar se o segredo HMAC foi rotacionado sem janela dual-secret e inspecionar logs de firewall/TLS.',
    };
  }

  if (consecutiveFailures >= degradedThreshold || failureRateLast10 >= 0.3) {
    return {
      severity: 'degraded',
      code: 'webhook_delivery_degraded',
      consecutiveFailures,
      failureRateLast10,
      lastError: latest.error ?? null,
      lastStatus: latest.status,
      lastAttemptAt: latest.sentAt,
      summary: `Entrega de webhook degradada (${consecutiveFailures} falha(s) consecutiva(s); ${Math.round(failureRateLast10 * 100)}% de falhas nas últimas ${recent.length} tentativas).`,
      recommendedAction:
        'Validar assinatura X-Webhook-Signature no receptor e disparar reenvio de teste pelo console operacional.',
    };
  }

  return {
    severity: 'ok',
    code: 'webhook_healthy',
    consecutiveFailures: 0,
    failureRateLast10,
    lastError: null,
    lastStatus: latest.status,
    lastAttemptAt: latest.sentAt,
    summary: `Webhook operacional (última entrega HTTP ${latest.status ?? 200}).`,
    recommendedAction: 'Nenhuma ação necessária.',
  };
}
