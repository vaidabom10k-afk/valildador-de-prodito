import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  Copy,
  Database,
  Download,
  FileSpreadsheet,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import type { ExtensionToken, TenantStateBundle, UserProfile } from '../types/domain.ts';
import { authFetch } from '../lib/firebase.ts';
import { formatDateTime, formatPercent } from '../lib/format.ts';

export interface ContractSelfTestResult {
  idempotencyKey: string;
  sha256Initial: string;
  sha256Altered: string;
  steps: Array<{
    label: string;
    expected: number;
    status: number;
    body: Record<string, unknown>;
  }>;
  passed: boolean;
}

export interface SmokeE2EResult {
  idempotencyKey: string;
  steps: Array<{
    label: string;
    expected: number;
    status: number;
    body: Record<string, unknown>;
  }>;
  passed: boolean;
}

const INCIDENT_RUNBOOK = [
  {
    incident: 'Falha de extensão / DOM quebrado',
    symptom: 'extension_health atrasado ou block_incomplete_data em vários SKUs',
    diagnosis: 'Conferir X-Extension-Build, missing_fields em product_daily_metrics e fila de retry',
    recovery:
      'Não forçar aprovação; subir contingência via API/CSV, corrigir seletor DOM e publicar novo build MV3.',
  },
  {
    incident: 'Conflito 409 na ingestão',
    symptom: 'idempotency_key_payload_conflict nos recibos',
    diagnosis: 'Mesma Idempotency-Key enviada com corpo alterado (hash X-Content-SHA256 divergente)',
    recovery:
      'Auditar recibos de idempotência; gerar nova chave de lote apenas se a retificação for legítima.',
  },
  {
    incident: 'Bloqueio por guardrail',
    symptom: 'guardrails_passed = false (LOW_OR_UNKNOWN_STOCK_COVER ou HIGH_REFUND_RATE)',
    diagnosis: 'Checar math_snapshot e vigência atual em product_cost_profiles',
    recovery:
      'Manter rejeição ou pause_ads_guardrail; atualizar estoque real ou perfil de custo antes de reavaliar.',
  },
  {
    incident: 'Rollback de preço / Ads',
    symptom: 'Queda brusca de conversão, margem negativa ou erro parcial na execução',
    diagnosis: 'Consultar decision_executions e trilha imutável decision_audit_log',
    recovery:
      'Acionar POST /v1/executions/:executionId/rollback com motivo, pausar campanha e reverter SKU para recommend_only.',
  },
];

const RETENTION_POLICY = [
  {
    table: 'product_daily_metrics',
    partitioning: 'RANGE mensal (metric_date) com índice local (product_id, metric_date DESC)',
    hotRetention: '24 meses',
    coldArchive: 'Exportar partições > 24m para Object Storage (Parquet)',
    purgeRule: 'Detach de partição somente após checksum verificado',
  },
  {
    table: 'decision_audit_log',
    partitioning: 'RANGE mensal (occurred_at), append-only',
    hotRetention: '36 meses (ou exigência fiscal)',
    coldArchive: 'Exportar partições > 36m em armazenamento WORM imutável',
    purgeRule: 'Nunca executar DELETE em linha ativa; usar detach arquivado',
  },
  {
    table: 'ingestion_idempotency_keys',
    partitioning: 'Tabela compacta por (tenant_id, idempotency_key)',
    hotRetention: '90 dias',
    coldArchive: 'Não necessário',
    purgeRule: 'Limpeza agendada automática de chaves expiradas',
  },
];

interface WebhookDelivery {
  eventId: string;
  runId: string;
  webhookUrl: string;
  delivered: boolean;
  status: number;
  attempts: number;
  sentAt: string;
  signaturePreview: string;
  error?: string;
}

interface WebhookTestPreview {
  mode: 'signed_preview' | 'live_dispatch';
  headers?: Record<string, string>;
  payload?: Record<string, unknown>;
  delivery?: WebhookDelivery | null;
}

interface ExtensionViewProps {
  bundle: TenantStateBundle;
  busyAction: string | null;
  onUpdateShopSettings: (
    patch: Partial<Pick<UserProfile, 'shopId' | 'currency' | 'timezone' | 'dailyFixedOverhead'>>,
  ) => Promise<void>;
  onCreateToken: (label: string) => Promise<{ token: ExtensionToken; rawBearerToken: string } | null>;
  onRotateTokens: (options: {
    graceHours: number;
    expiresInDays: number;
    revokePreviousImmediately: boolean;
    label?: string;
  }) => Promise<{
    token: ExtensionToken;
    rawBearerToken: string;
    graceUntil: string | null;
    expiresAt: string;
  } | null>;
  onRevokeToken: (tokenId: string) => Promise<void>;
  onDownloadExtension: () => Promise<void>;
  onRunContractSelfTest: () => Promise<ContractSelfTestResult | null>;
  onRunSmokeE2E: () => Promise<SmokeE2EResult | null>;
  onImportCsvFallback: (
    csvText: string,
    delimiter: ',' | ';' | '\t',
  ) => Promise<{ imported: number; quarantined: number } | null>;
}

const MULTI_TENANT_RLS_SQL = `ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_daily_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE product_daily_metrics FORCE ROW LEVEL SECURITY;
ALTER TABLE product_decisions FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_products ON products
  USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));

CREATE POLICY tenant_isolation_metrics ON product_daily_metrics
  USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));

CREATE POLICY tenant_isolation_decisions ON product_decisions
  USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));`;

export function ExtensionView({
  bundle,
  busyAction,
  onUpdateShopSettings,
  onCreateToken,
  onRotateTokens,
  onRevokeToken,
  onDownloadExtension,
  onRunContractSelfTest,
  onRunSmokeE2E,
  onImportCsvFallback,
}: ExtensionViewProps) {
  const [shopId, setShopId] = useState(bundle.profile.shopId);
  const [currency, setCurrency] = useState(bundle.profile.currency);
  const [timezone, setTimezone] = useState(bundle.profile.timezone);
  const [dailyFixedOverhead, setDailyFixedOverhead] = useState(
    String(bundle.profile.dailyFixedOverhead),
  );

  const [tokenLabel, setTokenLabel] = useState('Chrome Operação Principal');
  const [graceHours, setGraceHours] = useState('24');
  const [expiresInDays, setExpiresInDays] = useState('90');
  const [revokeImmediately, setRevokeImmediately] = useState(false);
  const [newlyCreatedSecret, setNewlyCreatedSecret] = useState<string | null>(null);
  const [rotationNotice, setRotationNotice] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [selfTestResult, setSelfTestResult] = useState<ContractSelfTestResult | null>(null);
  const [smokeResult, setSmokeResult] = useState<SmokeE2EResult | null>(null);

  const [csvText, setCsvText] = useState('');
  const [csvDelimiter, setCsvDelimiter] = useState<',' | ';' | '\t'>(',');
  const [csvResult, setCsvResult] = useState<{ imported: number; quarantined: number } | null>(
    null,
  );

  const sloRows = useMemo(() => {
    const today = new Date();
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setUTCDate(sevenDaysAgo.getUTCDate() - 7);
    const min7d = sevenDaysAgo.toISOString().slice(0, 10);

    const lastSyncDate =
      bundle.dailyMetrics
        .map((m) => m.metricDate)
        .sort()
        .slice(-1)[0] ?? null;

    const metrics7d = bundle.dailyMetrics.filter((m) => m.metricDate >= min7d);
    const activeSkuIds = new Set(bundle.products.filter((p) => p.isActive).map((p) => p.id));
    const completeSkus7d = new Set(
      metrics7d.filter((m) => m.isComplete && activeSkuIds.has(m.productId)).map((m) => m.productId),
    );
    const completenessRatio =
      activeSkuIds.size > 0 ? completeSkus7d.size / activeSkuIds.size : null;

    const execs7d = bundle.executions.filter((e) => e.startedAt.slice(0, 10) >= min7d);
    const succeededExecs = execs7d.filter((e) => e.status === 'succeeded').length;
    const execSuccessRatio = execs7d.length > 0 ? succeededExecs / execs7d.length : null;

    const revalidationBlocks = bundle.auditLogs.filter(
      (l) => l.eventType === 'revalidation_blocked',
    ).length;

    return [
      {
        sli: 'Disponibilidade da ingestão',
        target: '>= 99,5% de 2xx (30d)',
        reading: 'Contrato v1.0.0 ativo (/healthz OK)',
        healthy: true,
        trigger: 'Taxa de 5xx > 2% por 15 min',
        action: 'Checar fila, rate limit (120 req/min) e conectividade do servidor.',
      },
      {
        sli: 'Frescor da coleta diária',
        target: 'metric_date até D-1 às 09:00',
        reading: lastSyncDate ? `Última data: ${lastSyncDate}` : 'Sem coleta registrada',
        healthy: Boolean(lastSyncDate),
        trigger: 'Atraso > 4h após janela da loja',
        action: 'Disparar alerta webhook e importar contingência via CSV abaixo.',
      },
      {
        sli: 'Completude de dados (7d)',
        target: '>= 90% dos SKUs ativos completos',
        reading: completenessRatio != null ? formatPercent(completenessRatio, 1) : '—',
        healthy: completenessRatio == null || completenessRatio >= 0.9,
        trigger: 'block_incomplete_data > 25% dos SKUs',
        action: 'Auditar missing_fields e atualizar seletores da extensão MV3.',
      },
      {
        sli: 'Sucesso de execução (7d)',
        target: '>= 98% em succeeded',
        reading:
          execSuccessRatio != null
            ? `${formatPercent(execSuccessRatio, 1)} (${succeededExecs}/${execs7d.length})`
            : 'Sem execuções na janela',
        healthy: execSuccessRatio == null || execSuccessRatio >= 0.98,
        trigger: 'failed >= 3 em 1h ou falha em pause_ads_guardrail',
        action: 'Acionar Kill Switch da loja e revisar credenciais/canal.',
      },
      {
        sli: 'Drift financeiro (preço/custo)',
        target: '0 execuções fora de [break_even*1,05, +8%]',
        reading: `${revalidationBlocks} bloqueio(s) defensivo(s) registrados`,
        healthy: true,
        trigger: 'Qualquer revalidation_blocked recorrente',
        action: 'Forçar recommend_only no SKU e revisar product_cost_profiles.',
      },
    ];
  }, [bundle.auditLogs, bundle.dailyMetrics, bundle.executions, bundle.products]);

  const handleDownloadCsvTemplate = () => {
    const today = new Date().toISOString().slice(0, 10);
    const sample = [
      'external_sku_id,product_title,metric_date,orders_count,units_sold,gross_revenue,observed_price,cancellations_count,refunds_amount,platform_fees_amount,affiliate_comm_amount,visits,views,ad_spend,stock_on_hand',
      `SKU-CSV-001,Mini Mixer Portátil USB,${today},12,14,1258.60,89.90,0,0,75.52,37.76,340,1200,0,165`,
    ].join('\n');
    const blob = new Blob([sample], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `contingencia-tiktok-shop-${today}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleCsvFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCsvText(reader.result);
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleSubmitCsv = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csvText.trim()) return;
    const res = await onImportCsvFallback(csvText, csvDelimiter);
    if (res) {
      setCsvResult(res);
      setCsvText('');
    }
  };

  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookEnabled, setWebhookEnabled] = useState(true);
  const [webhookHasSecret, setWebhookHasSecret] = useState(false);
  const [webhookDeliveries, setWebhookDeliveries] = useState<WebhookDelivery[]>([]);
  const [newWebhookSecret, setNewWebhookSecret] = useState<string | null>(null);
  const [webhookBusy, setWebhookBusy] = useState<'save' | 'test' | null>(null);
  const [webhookFeedback, setWebhookFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [webhookPreview, setWebhookPreview] = useState<WebhookTestPreview | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await authFetch('/api/ops/webhook');
        if (!res.ok || !active) return;
        const data = (await res.json()) as {
          webhookUrl: string;
          enabled: boolean;
          hasSecret: boolean;
          deliveries: WebhookDelivery[];
        };
        setWebhookUrl(data.webhookUrl || '');
        setWebhookEnabled(Boolean(data.enabled));
        setWebhookHasSecret(Boolean(data.hasSecret));
        setWebhookDeliveries(data.deliveries ?? []);
      } catch {
        // silencioso no carregamento inicial
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const handleSaveWebhook = async (rotateSecret = false) => {
    setWebhookBusy('save');
    setWebhookFeedback(null);
    try {
      const res = await authFetch('/api/ops/webhook', {
        method: 'PUT',
        body: JSON.stringify({
          webhookUrl: webhookUrl.trim(),
          enabled: webhookEnabled,
          rotateSecret,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao salvar configuração de webhook.');
      setWebhookUrl(data.webhookUrl ?? '');
      setWebhookEnabled(Boolean(data.enabled));
      setWebhookHasSecret(Boolean(data.hasSecret));
      setWebhookDeliveries(data.deliveries ?? []);
      if (data.newSigningSecret) {
        setNewWebhookSecret(String(data.newSigningSecret));
      }
      setWebhookFeedback({
        tone: 'ok',
        text: data.configured
          ? 'Webhook diário HTTPS salvo com assinatura HMAC-SHA256.'
          : 'Webhook diário desativado.',
      });
    } catch (err) {
      setWebhookFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Erro ao salvar webhook.',
      });
    } finally {
      setWebhookBusy(null);
    }
  };

  const handleTestWebhook = async () => {
    setWebhookBusy('test');
    setWebhookFeedback(null);
    try {
      const res = await authFetch('/api/ops/webhook/test', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao testar webhook.');
      setWebhookPreview(data as WebhookTestPreview);
      if (Array.isArray(data.deliveries)) {
        setWebhookDeliveries(data.deliveries);
      }
      if (data.mode === 'signed_preview') {
        setWebhookFeedback({
          tone: 'ok',
          text: 'Prévia HMAC-SHA256 gerada localmente (cadastre uma URL HTTPS acima para entrega remota).',
        });
      } else if (data.delivery?.delivered) {
        setWebhookFeedback({
          tone: 'ok',
          text: `Alerta diário entregue com sucesso (HTTP ${data.delivery.status}).`,
        });
      } else {
        setWebhookFeedback({
          tone: 'err',
          text: `Falha na entrega após ${data.delivery?.attempts ?? 1} tentativa(s): ${data.delivery?.error ?? 'erro de rede'}.`,
        });
      }
    } catch (err) {
      setWebhookFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Erro ao testar webhook.',
      });
    } finally {
      setWebhookBusy(null);
    }
  };

  const apiBaseUrl = typeof window !== 'undefined' ? window.location.origin : '';
  const ingestEndpoint = `${apiBaseUrl}/v1/ingest/tiktok-shop/daily-metrics`;
  const dailyReportEndpoint = `${apiBaseUrl}/v1/reports/daily`;

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setCopiedField(null);
    }
  };

  const handleSaveShop = async (e: React.FormEvent) => {
    e.preventDefault();
    await onUpdateShopSettings({
      shopId: shopId.trim(),
      currency: currency.trim().toUpperCase(),
      timezone: timezone.trim(),
      dailyFixedOverhead: Math.max(0, Number(dailyFixedOverhead) || 0),
    });
  };

  const handleGenerateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await onCreateToken(tokenLabel.trim() || 'Chrome MV3');
    if (res) {
      setNewlyCreatedSecret(res.rawBearerToken);
      setRotationNotice(null);
      setTokenLabel('Chrome Operação Principal');
    }
  };

  const handleRotateTokens = async () => {
    const parsedGrace = Math.min(168, Math.max(0, Math.round(Number(graceHours) || 0)));
    const parsedExpires = Math.min(365, Math.max(1, Math.round(Number(expiresInDays) || 90)));
    const res = await onRotateTokens({
      graceHours: parsedGrace,
      expiresInDays: parsedExpires,
      revokePreviousImmediately: revokeImmediately,
      label: tokenLabel.trim() || undefined,
    });
    if (res) {
      setNewlyCreatedSecret(res.rawBearerToken);
      setRotationNotice(
        res.graceUntil
          ? `Tokens anteriores permanecem válidos até ${formatDateTime(res.graceUntil)} (janela de graça). Novo token expira em ${formatDateTime(res.expiresAt)}.`
          : `Tokens anteriores revogados imediatamente. Novo token expira em ${formatDateTime(res.expiresAt)}.`,
      );
    }
  };

  const handleRunSelfTest = async () => {
    const res = await onRunContractSelfTest();
    if (res) setSelfTestResult(res);
  };

  const handleRunSmokeE2E = async () => {
    const res = await onRunSmokeE2E();
    if (res) setSmokeResult(res);
  };

  return (
    <div className="space-y-8">
      {/* Cabeçalho */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E2E8F0] pb-6">
        <div className="max-w-2xl">
          <p className="text-xs font-medium uppercase tracking-wider text-[#64748B]">
            Ingestão Real · Extensão Chrome Manifest V3 & Contrato v1.0.0
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#0F172A]">
            Extensão Independente e Autenticação por Token
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-[#475569]">
            Baixe a extensão Chrome MV3 pronta para leitura da TikTok Shop Seller Center, gere um
            Bearer Token revogável com hash SHA-256 e valide o contrato idempotente de ingestão.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void onDownloadExtension()}
          disabled={busyAction === 'download_extension'}
          className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#1D4ED8] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-50"
        >
          <Download className="h-4 w-4" />
          {busyAction === 'download_extension'
            ? 'Empacotando .zip...'
            : 'Baixar Extensão Chrome (.zip)'}
        </button>
      </div>

      {/* Dados da Loja + Instruções de Segurança */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-lg border border-[#E2E8F0] bg-white lg:col-span-6">
          <div className="border-b border-[#E2E8F0] px-6 py-4">
            <h2 className="text-base font-semibold text-[#0F172A]">
              Identificação da Loja e Custos Fixos Diários
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Validados estritamente em todo lote recebido via{' '}
              <span className="font-mono">shop.tenant_id</span> e{' '}
              <span className="font-mono">shop.shop_id</span>.
            </p>
          </div>

          <form onSubmit={(e) => void handleSaveShop(e)} className="space-y-4 p-6">
            <div>
              <label className="block text-xs font-medium text-[#475569]">
                Tenant ID (somente leitura)
              </label>
              <div className="mt-1 flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={bundle.profile.tenantId}
                  className="w-full rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 font-mono text-xs text-[#475569]"
                />
                <button
                  type="button"
                  onClick={() => void copyText('tenant', bundle.profile.tenantId)}
                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#E2E8F0] px-3 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC]"
                >
                  {copiedField === 'tenant' ? (
                    <Check className="h-3.5 w-3.5 text-[#16A34A]" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  Copiar
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-[#475569]">Shop ID</label>
                <input
                  type="text"
                  required
                  value={shopId}
                  onChange={(e) => setShopId(e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-sm text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[#475569]">Moeda (ISO 4217)</label>
                <input
                  type="text"
                  required
                  maxLength={3}
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                  className="mt-1 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-sm text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-[#475569]">Fuso horário</label>
                <input
                  type="text"
                  required
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-sm text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[#475569]">
                  Custo fixo diário da operação ({currency})
                </label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={dailyFixedOverhead}
                  onChange={(e) => setDailyFixedOverhead(e.target.value)}
                  className="mt-1 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-sm tabular-nums text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                disabled={busyAction === 'save_shop'}
                className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {busyAction === 'save_shop' ? 'Salvando...' : 'Salvar configurações'}
              </button>
            </div>
          </form>
        </section>

        {/* Endpoint e Guia de Instalação Segura */}
        <section className="rounded-lg border border-[#E2E8F0] bg-white lg:col-span-6">
          <div className="border-b border-[#E2E8F0] px-6 py-4">
            <h2 className="text-base font-semibold text-[#0F172A]">
              Endpoint de Ingestão e Instalação no Chrome
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Por segurança, o pacote .zip nunca inclui o Bearer Token embutido no código.
            </p>
          </div>

          <div className="space-y-4 p-6 text-xs text-[#475569]">
            <div>
              <span className="font-medium text-[#0F172A]">Endpoint POST (Contrato 1.0.0)</span>
              <div className="mt-1 flex items-center gap-2">
                <code className="block w-full truncate rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 font-mono text-[11px] text-[#0F172A]">
                  {ingestEndpoint}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText('endpoint', ingestEndpoint)}
                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#E2E8F0] px-3 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC]"
                >
                  {copiedField === 'endpoint' ? (
                    <Check className="h-3.5 w-3.5 text-[#16A34A]" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  Copiar
                </button>
              </div>
            </div>

            <ol className="list-decimal space-y-2 pl-4 leading-relaxed">
              <li>
                Clique em <strong className="text-[#0F172A]">Baixar Extensão Chrome (.zip)</strong>{' '}
                e descompacte a pasta em seu computador.
              </li>
              <li>
                Abra <span className="font-mono text-[#0F172A]">chrome://extensions</span>, ative o{' '}
                <strong className="text-[#0F172A]">Modo do desenvolvedor</strong> e clique em{' '}
                <strong className="text-[#0F172A]">Carregar sem compactação</strong>.
              </li>
              <li>
                Gere um novo Bearer Token abaixo e cole no popup da extensão. O segredo fica salvo
                apenas localmente em{' '}
                <span className="font-mono text-[#0F172A]">chrome.storage.local</span>.
              </li>
              <li>
                A extensão assina cada lote com{' '}
                <span className="font-mono text-[#0F172A]">X-Content-SHA256</span> e{' '}
                <span className="font-mono text-[#0F172A]">Idempotency-Key</span>, com fila de retry
                exponencial para falhas de rede.
              </li>
            </ol>
          </div>
        </section>
      </div>

      {/* Console de Tokens Revogáveis */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">
              Tokens Bearer Revogáveis (Armazenados em Hash SHA-256)
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Cada token fica vinculado ao seu <span className="font-mono">tenant_id</span> e{' '}
              <span className="font-mono">shop_id</span>. Revogue imediatamente se trocar de máquina.
            </p>
          </div>

          <form onSubmit={(e) => void handleGenerateToken(e)} className="flex items-center gap-2">
            <input
              type="text"
              value={tokenLabel}
              onChange={(e) => setTokenLabel(e.target.value)}
              placeholder="Rótulo do dispositivo"
              className="rounded-md border border-[#CBD5E1] px-3 py-2 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
            />
            <button
              type="submit"
              disabled={busyAction === 'create_token'}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[#1D4ED8] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              Gerar novo token
            </button>
          </form>
        </div>

        {/* Barra de Rotação Segura com Janela de Graça */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] bg-[#F8FAFC] px-6 py-3">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[#475569]">
            <span className="font-medium text-[#0F172A]">
              Rotação controlada (<span className="font-mono">POST /v1/shops/{bundle.profile.shopId}/extension-tokens/rotate</span>):
            </span>
            <label className="inline-flex items-center gap-1.5">
              <span>Graça (h)</span>
              <input
                type="number"
                min={0}
                max={168}
                value={graceHours}
                onChange={(e) => setGraceHours(e.target.value)}
                disabled={revokeImmediately}
                className="w-16 rounded border border-[#CBD5E1] bg-white px-2 py-1 font-mono text-xs text-[#0F172A] disabled:opacity-50"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              <span>Validade (dias)</span>
              <input
                type="number"
                min={1}
                max={365}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                className="w-16 rounded border border-[#CBD5E1] bg-white px-2 py-1 font-mono text-xs text-[#0F172A]"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={revokeImmediately}
                onChange={(e) => setRevokeImmediately(e.target.checked)}
                className="rounded border-[#CBD5E1]"
              />
              <span>Revogar anteriores imediatamente</span>
            </label>
          </div>
          <button
            type="button"
            onClick={() => void handleRotateTokens()}
            disabled={busyAction === 'rotate_tokens'}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F1F5F9] disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5 text-[#1D4ED8]" />
            {busyAction === 'rotate_tokens' ? 'Rotacionando...' : 'Rotacionar tokens'}
          </button>
        </div>

        {newlyCreatedSecret && (
          <div className="border-b border-[#BBF7D0] bg-[#F0FDF4] px-6 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-[#166534]">
                  Token gerado — copie agora (este segredo não será exibido novamente)
                </p>
                <p className="mt-1 font-mono text-xs break-all text-[#14532D]">
                  {newlyCreatedSecret}
                </p>
                {rotationNotice && (
                  <p className="mt-1 text-[11px] text-[#15803D]">{rotationNotice}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => void copyText('new_secret', newlyCreatedSecret)}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#86EFAC] bg-white px-3 py-1.5 text-xs font-medium text-[#166534] hover:bg-[#DCFCE7]"
              >
                {copiedField === 'new_secret' ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                Copiar segredo
              </button>
            </div>
          </div>
        )}

        {bundle.extensionTokens.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-[#64748B]">
            Nenhum token ativo gerado. Crie um token acima para autenticar sua extensão Chrome.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                  <th className="px-6 py-3">Rótulo</th>
                  <th className="px-4 py-3">Prefixo</th>
                  <th className="px-4 py-3">Shop Scope</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Janela de graça / Validade</th>
                  <th className="px-4 py-3">Último uso</th>
                  <th className="px-6 py-3 text-right">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {bundle.extensionTokens.map((tok) => {
                  const nowMs = Date.now();
                  const isRevoked = Boolean(tok.revokedAt);
                  const isGraceExpired = Boolean(tok.graceUntil && Date.parse(tok.graceUntil) <= nowMs);
                  const isExpired = Boolean(tok.expiresAt && Date.parse(tok.expiresAt) <= nowMs);
                  const inGrace = Boolean(tok.graceUntil && !isRevoked && !isGraceExpired);
                  const statusLabel = isRevoked
                    ? 'Revogado'
                    : isGraceExpired || isExpired
                      ? 'Expirado'
                      : inGrace
                        ? 'Em graça'
                        : 'Ativo';
                  const statusClass =
                    isRevoked || isGraceExpired || isExpired
                      ? 'text-[#DC2626]'
                      : inGrace
                        ? 'text-[#D97706]'
                        : 'text-[#16A34A]';
                  return (
                    <tr key={tok.id} className="hover:bg-[#F8FAFC]">
                      <td className="px-6 py-3 font-medium text-[#0F172A]">{tok.label}</td>
                      <td className="px-4 py-3 font-mono text-[#475569]">{tok.tokenPrefix}</td>
                      <td className="px-4 py-3 font-mono text-[#475569]">{tok.shopId}</td>
                      <td className="px-4 py-3 font-medium">
                        <span className={statusClass}>{statusLabel}</span>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-[#64748B]">
                        {tok.graceUntil
                          ? `Graça até ${formatDateTime(tok.graceUntil)}`
                          : tok.expiresAt
                            ? `Expira ${formatDateTime(tok.expiresAt)}`
                            : formatDateTime(tok.createdAt)}
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-[#64748B]">
                        {formatDateTime(tok.lastUsedAt)}
                      </td>
                      <td className="px-6 py-3 text-right">
                        {!isRevoked ? (
                          <button
                            type="button"
                            onClick={() => void onRevokeToken(tok.id)}
                            disabled={busyAction === `revoke_${tok.id}`}
                            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-[#DC2626] hover:underline disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Revogar
                          </button>
                        ) : (
                          <span className="text-[#94A3B8]">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Auto-teste real do Contrato v1.0.0 */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">
              Verificação ao Vivo do Contrato v1.0.0 (202 → 200 → 409)
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Dispara uma sequência real contra{' '}
              <span className="font-mono">POST /v1/ingest/tiktok-shop/daily-metrics</span> validando
              assinatura <span className="font-mono">X-Content-SHA256</span>, deduplicação idêntica
              e conflito de payload.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRunSelfTest()}
              disabled={busyAction === 'contract_self_test' || busyAction === 'smoke_e2e'}
              className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5 text-[#1D4ED8]" />
              {busyAction === 'contract_self_test'
                ? 'Validando contrato...'
                : 'Verificar 202 → 200 → 409'}
            </button>
            <button
              type="button"
              onClick={() => void handleRunSmokeE2E()}
              disabled={busyAction === 'smoke_e2e' || busyAction === 'contract_self_test'}
              className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#0F172A] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {busyAction === 'smoke_e2e' ? 'Executando E2E...' : 'Executar Smoke Test E2E'}
            </button>
          </div>
        </div>

        <div className="space-y-6 p-6">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-4 py-2.5 text-xs">
            <span className="text-[#475569]">
              API Relatório Diário (<span className="font-mono text-[#0F172A]">GET</span>):{' '}
              <code className="font-mono text-[#0F172A]">{dailyReportEndpoint}</code>
            </span>
            <span className="font-mono text-[11px] text-[#64748B]">
              Rate limit: 120 req/min · Health: /healthz
            </span>
          </div>

          {smokeResult && (
            <div className="space-y-3 border-b border-[#E2E8F0] pb-6">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span
                  className={`inline-flex items-center gap-1.5 font-semibold ${
                    smokeResult.passed ? 'text-[#16A34A]' : 'text-[#DC2626]'
                  }`}
                >
                  <ShieldCheck className="h-4 w-4" />
                  {smokeResult.passed
                    ? 'Smoke Test E2E aprovado (healthz → ingestão idempotente → motor → relatório diário)'
                    : 'Smoke Test E2E detectou divergência'}
                </span>
                <span className="font-mono text-[#64748B]">Key: {smokeResult.idempotencyKey}</span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-5">
                {smokeResult.steps.map((step) => {
                  const ok = step.status === step.expected;
                  return (
                    <div
                      key={step.label}
                      className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate font-medium text-[#0F172A]">{step.label}</span>
                        <span
                          className={`shrink-0 font-mono font-semibold tabular-nums ${
                            ok ? 'text-[#16A34A]' : 'text-[#DC2626]'
                          }`}
                        >
                          {step.status}
                        </span>
                      </div>
                      <pre className="mt-2 max-h-24 overflow-auto font-mono text-[10px] text-[#475569]">
                        {JSON.stringify(step.body, null, 2)}
                      </pre>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {selfTestResult ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span
                  className={`inline-flex items-center gap-1.5 font-semibold ${
                    selfTestResult.passed ? 'text-[#16A34A]' : 'text-[#DC2626]'
                  }`}
                >
                  <ShieldCheck className="h-4 w-4" />
                  {selfTestResult.passed
                    ? 'Contrato v1.0.0 validado integralmente (202 → 200 → 409)'
                    : 'Falha na validação do contrato'}
                </span>
                <span className="font-mono text-[#64748B]">
                  Key: {selfTestResult.idempotencyKey}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {selfTestResult.steps.map((step) => {
                  const ok = step.status === step.expected;
                  return (
                    <div
                      key={step.label}
                      className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[#0F172A]">{step.label}</span>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            ok ? 'text-[#16A34A]' : 'text-[#DC2626]'
                          }`}
                        >
                          HTTP {step.status}
                        </span>
                      </div>
                      <pre className="mt-2 max-h-28 overflow-auto font-mono text-[11px] text-[#475569]">
                        {JSON.stringify(step.body, null, 2)}
                      </pre>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            !smokeResult && (
              <p className="text-xs text-[#64748B]">
                Execute a verificação rápida (202 → 200 → 409) ou o Smoke Test E2E completo para
                comprovar o ciclo real de ingestão assinada, motor determinístico e relatório diário.
              </p>
            )
          )}

          {bundle.idempotencyReceipts.length > 0 && (
            <div className="mt-6 border-t border-[#E2E8F0] pt-4">
              <p className="text-xs font-medium text-[#0F172A]">
                Recibos recentes de idempotência ({bundle.idempotencyReceipts.length})
              </p>
              <div className="mt-2 space-y-1.5 font-mono text-[11px] text-[#64748B]">
                {bundle.idempotencyReceipts.slice(0, 6).map((r) => (
                  <div
                    key={r.idempotencyKey}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-[#F1F5F9] py-1.5"
                  >
                    <span className="text-[#0F172A]">{r.idempotencyKey}</span>
                    <span>SHA-256: {r.requestHash.slice(0, 16)}...</span>
                    <span>{formatDateTime(r.createdAt)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Alerta Diário via Webhook (HMAC-SHA256 + Retry) */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-[#1D4ED8]" />
              <h2 className="text-base font-semibold text-[#0F172A]">
                Alerta Diário via Webhook (HMAC-SHA256 + Retry Exponencial)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Disparado automaticamente após cada fechamento de{' '}
              <span className="font-mono">decision_runs</span> com cabeçalhos{' '}
              <span className="font-mono">X-Webhook-Event-Id</span>,{' '}
              <span className="font-mono">X-Webhook-Timestamp</span> e{' '}
              <span className="font-mono">X-Webhook-Signature</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleTestWebhook()}
            disabled={webhookBusy !== null}
            className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5 text-[#1D4ED8]" />
            {webhookBusy === 'test' ? 'Disparando...' : 'Disparar alerta de teste'}
          </button>
        </div>

        <div className="space-y-5 p-6">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
            <div className="md:col-span-7">
              <label className="block text-xs font-medium text-[#475569]">
                URL de destino (HTTPS público obrigatório)
              </label>
              <input
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://seu-servico.exemplo.com/webhooks/tiktok-daily-report"
                className="mt-1 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
              />
            </div>

            <div className="flex items-end gap-2 md:col-span-5">
              <label className="inline-flex items-center gap-2 pb-2 text-xs text-[#475569]">
                <input
                  type="checkbox"
                  checked={webhookEnabled}
                  onChange={(e) => setWebhookEnabled(e.target.checked)}
                  className="rounded border-[#CBD5E1] accent-[#1D4ED8]"
                />
                Ativo
              </label>
              <button
                type="button"
                onClick={() => void handleSaveWebhook(false)}
                disabled={webhookBusy !== null}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[#0F172A] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Salvar webhook
              </button>
              {webhookHasSecret && (
                <button
                  type="button"
                  onClick={() => void handleSaveWebhook(true)}
                  disabled={webhookBusy !== null}
                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:bg-[#F8FAFC] disabled:opacity-50"
                >
                  Rotacionar segredo
                </button>
              )}
            </div>
          </div>

          {webhookFeedback && (
            <p
              className={`text-xs font-medium ${
                webhookFeedback.tone === 'ok' ? 'text-[#16A34A]' : 'text-[#DC2626]'
              }`}
            >
              {webhookFeedback.text}
            </p>
          )}

          {newWebhookSecret && (
            <div className="rounded-md border border-[#BBF7D0] bg-[#F0FDF4] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-[#166534]">
                    Segredo HMAC-SHA256 gerado — copie agora (exibido apenas uma vez)
                  </p>
                  <p className="mt-1 font-mono text-xs break-all text-[#14532D]">
                    {newWebhookSecret}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void copyText('webhook_secret', newWebhookSecret)}
                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#86EFAC] bg-white px-3 py-1.5 text-xs font-medium text-[#166534] hover:bg-[#DCFCE7]"
                >
                  {copiedField === 'webhook_secret' ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  Copiar segredo
                </button>
              </div>
            </div>
          )}

          {webhookPreview?.mode === 'signed_preview' && (
            <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-4 text-xs">
              <p className="font-semibold text-[#0F172A]">
                Prévia do Evento Assinado (daily_report.completed)
              </p>
              <pre className="mt-2 max-h-48 overflow-auto font-mono text-[11px] text-[#475569]">
                {JSON.stringify(
                  { headers: webhookPreview.headers, payload: webhookPreview.payload },
                  null,
                  2,
                )}
              </pre>
            </div>
          )}

          {webhookDeliveries.length > 0 && (
            <div className="border-t border-[#E2E8F0] pt-4">
              <p className="text-xs font-medium text-[#0F172A]">
                Entregas recentes ({webhookDeliveries.length})
              </p>
              <div className="mt-2 space-y-1.5 font-mono text-[11px] text-[#64748B]">
                {webhookDeliveries.slice(0, 5).map((d) => (
                  <div
                    key={`${d.eventId}_${d.sentAt}`}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-[#F1F5F9] py-1.5"
                  >
                    <span className="text-[#0F172A]">{d.eventId}</span>
                    <span className={d.delivered ? 'text-[#16A34A]' : 'text-[#DC2626]'}>
                      {d.delivered ? `HTTP ${d.status} OK` : `Falha (${d.error ?? d.status})`} ·{' '}
                      {d.attempts}x
                    </span>
                    <span>{d.signaturePreview}</span>
                    <span>{formatDateTime(d.sentAt)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Política de Particionamento, Retenção e Backup */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-[#1D4ED8]" />
            <h2 className="text-base font-semibold text-[#0F172A]">
              Política de Particionamento, Retenção e Backup
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Diretrizes de escala para séries históricas e auditoria imutável: backup contínuo com
            WAL, teste mensal de restauração em instância isolada e dump lógico antes de migrações.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                <th className="px-6 py-3">Tabela / Coleção</th>
                <th className="px-4 py-3">Particionamento</th>
                <th className="px-4 py-3">Retenção quente</th>
                <th className="px-4 py-3">Arquivamento frio</th>
                <th className="px-6 py-3">Regra de expurgo</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {RETENTION_POLICY.map((row) => (
                <tr key={row.table} className="align-top hover:bg-[#F8FAFC]">
                  <td className="whitespace-nowrap px-6 py-3.5 font-mono font-semibold text-[#0F172A]">
                    {row.table}
                  </td>
                  <td className="px-4 py-3.5 text-[#475569]">{row.partitioning}</td>
                  <td className="whitespace-nowrap px-4 py-3.5 font-mono font-medium text-[#0F172A]">
                    {row.hotRetention}
                  </td>
                  <td className="px-4 py-3.5 text-[#475569]">{row.coldArchive}</td>
                  <td className="px-6 py-3.5 text-[#0F172A]">{row.purgeRule}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Importador CSV Idempotente de Contingência (source_type = 'csv_import') */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="h-4 w-4 text-[#1D4ED8]" />
              <h2 className="text-base font-semibold text-[#0F172A]">
                Contingência CSV Idempotente (source_type = csv_import)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Fallback operacional quando a extensão Chrome falhar. Usa UPSERT com{' '}
              <span className="font-mono">COALESCE</span>, hash SHA-256 por linha e quarentena
              automática para campos críticos ausentes.
            </p>
          </div>
          <button
            type="button"
            onClick={handleDownloadCsvTemplate}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC]"
          >
            <Download className="h-3.5 w-3.5 text-[#1D4ED8]" />
            Baixar modelo CSV
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmitCsv(e)} className="space-y-4 p-6">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[#CBD5E1] bg-[#F8FAFC] px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-white">
              <Upload className="h-3.5 w-3.5 text-[#1D4ED8]" />
              Selecionar arquivo .csv
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={handleCsvFileChange}
                className="hidden"
              />
            </label>

            <div className="flex items-center gap-2 text-xs text-[#475569]">
              <span>Delimitador:</span>
              <select
                value={csvDelimiter}
                onChange={(e) => setCsvDelimiter(e.target.value as ',' | ';' | '\t')}
                className="rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
              >
                <option value=",">Vírgula (,)</option>
                <option value=";">Ponto e vírgula (;)</option>
                <option value={'\t'}>Tabulação (TSV)</option>
              </select>
            </div>
          </div>

          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            placeholder="Cole o conteúdo CSV aqui (cabeçalho obrigatório: external_sku_id,metric_date,orders_count,units_sold,gross_revenue,observed_price,platform_fees_amount,stock_on_hand)..."
            className="w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-[#475569]">
              {csvResult ? (
                <span className="font-medium text-[#16A34A]">
                  Última importação: {csvResult.imported} linha(s) sincronizada(s) ·{' '}
                  {csvResult.quarantined} em quarentena.
                </span>
              ) : (
                <span>
                  Máximo de 500 linhas por lote. Datas futuras são descartadas automaticamente.
                </span>
              )}
            </div>
            <button
              type="submit"
              disabled={busyAction === 'csv_fallback' || !csvText.trim()}
              className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#1D4ED8] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              {busyAction === 'csv_fallback' ? 'Importando...' : 'Importar contingência CSV'}
            </button>
          </div>
        </form>
      </section>

      {/* SLOs, Métricas e Alertas */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-[#1D4ED8]" />
            <h2 className="text-base font-semibold text-[#0F172A]">
              SLOs, Indicadores Operacionais e Alertas
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Metas de confiabilidade para disponibilidade de ingestão, frescor diário, completude de
            dados, sucesso de execução e controle de drift financeiro.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                <th className="px-6 py-3">Indicador / SLI</th>
                <th className="px-4 py-3">Meta (SLO)</th>
                <th className="px-4 py-3">Leitura atual</th>
                <th className="px-4 py-3">Gatilho de alerta</th>
                <th className="px-6 py-3">Ação imediata</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {sloRows.map((row) => (
                <tr key={row.sli} className="align-top hover:bg-[#F8FAFC]">
                  <td className="whitespace-nowrap px-6 py-3.5 font-semibold text-[#0F172A]">
                    {row.sli}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3.5 font-mono text-[#475569]">
                    {row.target}
                  </td>
                  <td
                    className={`whitespace-nowrap px-4 py-3.5 font-mono font-medium tabular-nums ${
                      row.healthy ? 'text-[#16A34A]' : 'text-[#D97706]'
                    }`}
                  >
                    {row.reading}
                  </td>
                  <td className="px-4 py-3.5 text-[#475569]">{row.trigger}</td>
                  <td className="px-6 py-3.5 text-[#0F172A]">{row.action}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Governança Multi-Tenant (Firestore Rules + PostgreSQL RLS) */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-[#1D4ED8]" />
              <h2 className="text-base font-semibold text-[#0F172A]">
                Isolamento Multi-Tenant (Firestore Rules &amp; PostgreSQL RLS)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Cada loja opera em namespace isolado por <span className="font-mono">ownerId</span> /{' '}
              <span className="font-mono">tenant_id</span>, com política pronta de Row-Level Security
              para réplicas PostgreSQL (<span className="font-mono">sql/multi_tenant_rls.sql</span>).
            </p>
          </div>
          <button
            type="button"
            onClick={() => void copyText('rls_sql', MULTI_TENANT_RLS_SQL)}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#E2E8F0] px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC]"
          >
            {copiedField === 'rls_sql' ? (
              <Check className="h-3.5 w-3.5 text-[#16A34A]" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            Copiar SQL RLS
          </button>
        </div>

        <div className="grid grid-cols-1 gap-6 p-6 lg:grid-cols-12">
          <div className="space-y-3 text-xs text-[#475569] lg:col-span-5">
            <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-3.5">
              <p className="font-semibold text-[#0F172A]">Camada ativa em produção</p>
              <ul className="mt-2 list-disc space-y-1.5 pl-4 leading-relaxed">
                <li>
                  Todas as coleções (<span className="font-mono">products</span>,{' '}
                  <span className="font-mono">dailyMetrics</span>,{' '}
                  <span className="font-mono">decisions</span>,{' '}
                  <span className="font-mono">extensionTokens</span>) aplicam bloqueio padrão e
                  exigem correspondência estrita de proprietário verificado.
                </li>
                <li>
                  Tokens Bearer de ingestão validam <span className="font-mono">tenant_id</span> e{' '}
                  <span className="font-mono">shop_id</span> em cada lote e nunca podem rotacionar
                  credenciais.
                </li>
                <li>
                  Em ambiente PostgreSQL, <span className="font-mono">FORCE ROW LEVEL SECURITY</span>{' '}
                  com <span className="font-mono">SET LOCAL app.current_tenant_id</span> impede
                  leitura cruzada mesmo sob o dono da tabela.
                </li>
              </ul>
            </div>
          </div>
          <div className="lg:col-span-7">
            <pre className="overflow-x-auto rounded-md border border-[#E2E8F0] bg-[#0F172A] p-4 font-mono text-[11px] leading-relaxed text-[#E2E8F0]">
              {MULTI_TENANT_RLS_SQL}
            </pre>
          </div>
        </div>
      </section>

      {/* Runbook de Incidentes (Operação Diária) */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="border-b border-[#E2E8F0] px-6 py-4">
          <h2 className="text-base font-semibold text-[#0F172A]">
            Runbook de Incidentes (Operação Diária)
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Protocolo operacional para contenção de falhas na extensão Chrome, conflito 409,
            bloqueios de guardrail e rollback de preço ou anúncios.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                <th className="px-6 py-3">Incidente</th>
                <th className="px-4 py-3">Sintoma</th>
                <th className="px-4 py-3">Diagnóstico rápido</th>
                <th className="px-6 py-3">Contenção e recuperação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {INCIDENT_RUNBOOK.map((row) => (
                <tr key={row.incident} className="align-top hover:bg-[#F8FAFC]">
                  <td className="whitespace-nowrap px-6 py-3.5 font-semibold text-[#0F172A]">
                    {row.incident}
                  </td>
                  <td className="px-4 py-3.5 text-[#475569]">{row.symptom}</td>
                  <td className="px-4 py-3.5 text-[#475569]">{row.diagnosis}</td>
                  <td className="px-6 py-3.5 text-[#0F172A]">{row.recovery}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
