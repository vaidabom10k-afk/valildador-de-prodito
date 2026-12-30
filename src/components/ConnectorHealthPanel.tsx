import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ConnectorHealthResponse } from '../analytics/connectorHealth.ts';
import { authFetch } from '../lib/firebase.ts';
import { formatCurrency } from '../lib/format.ts';

const SOURCE_LABELS: Record<'extension' | 'official_api' | 'csv_import', string> = {
  extension: 'Extensão Chrome MV3',
  official_api: 'API Oficial TikTok',
  csv_import: 'Contingência CSV',
};

const RECONCILIATION_LABELS: Record<
  'OK' | 'DRIFT_REVIEW_REQUIRED' | 'NO_OFFICIAL_BASELINE',
  { label: string; className: string }
> = {
  OK: { label: 'Conciliado', className: 'text-[#16A34A]' },
  DRIFT_REVIEW_REQUIRED: { label: 'Revisar drift', className: 'text-[#DC2626]' },
  NO_OFFICIAL_BASELINE: { label: 'Sem baseline oficial', className: 'text-[#D97706]' },
};

interface ConnectorHealthPanelProps {
  /** Permite forçar recarga quando métricas/webhooks mudam no container pai. */
  refreshKey?: number;
}

export function ConnectorHealthPanel({ refreshKey = 0 }: ConnectorHealthPanelProps) {
  const [data, setData] = useState<ConnectorHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadHealth = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/v1/health/connectors');
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      setData((await res.json()) as ConnectorHealthResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao consultar conectores.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth, refreshKey]);

  const webhookOk = data ? data.webhook.consecutive_failures === 0 : true;

  return (
    <section className="rounded-lg border border-[#E2E8F0] bg-white">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
        <div>
          <h2 className="text-base font-semibold text-[#0F172A]">
            Saúde de Conectores &amp; Reconciliação
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Visão consolidada da ingestão por origem (<span className="font-mono">source_type</span>
            ), status do webhook diário e alertas de drift de taxas nos últimos 30 dias.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadHealth()}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#F8FAFC] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Atualizar
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="mx-6 mt-5 rounded-md border border-[#FCA5A5] bg-[#FEF2F2] px-4 py-3 text-xs text-[#991B1B]"
        >
          Erro ao carregar conectores: {error}
        </div>
      )}

      {loading && !data ? (
        <div className="grid grid-cols-1 gap-4 p-6 md:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((slot) => (
            <div
              key={slot}
              className="h-28 animate-pulse rounded-md border border-[#E2E8F0] bg-[#F8FAFC]"
            />
          ))}
        </div>
      ) : data ? (
        <div className="space-y-6 p-6">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
            {data.sources.map((src) => {
              const hasIssues = src.incomplete_rate_pct > 15;
              return (
                <div
                  key={src.source_type}
                  className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-4"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-xs font-semibold text-[#0F172A]">
                      {SOURCE_LABELS[src.source_type]}
                    </h3>
                    <span className="font-mono text-[11px] text-[#64748B]">{src.source_type}</span>
                  </div>
                  <dl className="mt-3 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[#64748B]">Última data</dt>
                      <dd className="font-mono tabular-nums text-[#0F172A]">
                        {src.last_metric_date ?? '—'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[#64748B]">Linhas (7d)</dt>
                      <dd className="font-mono font-medium tabular-nums text-[#0F172A]">
                        {src.rows_last_7d}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[#64748B]">Incompletos</dt>
                      <dd
                        className={`font-mono font-medium tabular-nums ${
                          hasIssues ? 'text-[#D97706]' : 'text-[#16A34A]'
                        }`}
                      >
                        {src.incomplete_rate_pct.toFixed(1)}%
                      </dd>
                    </div>
                  </dl>
                </div>
              );
            })}

            <div
              className={`rounded-md border p-4 ${
                webhookOk
                  ? 'border-[#BBF7D0] bg-[#F0FDF4]'
                  : 'border-[#FCA5A5] bg-[#FEF2F2]'
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold text-[#0F172A]">Webhook diário</h3>
                <span
                  className={`text-[11px] font-semibold ${
                    webhookOk ? 'text-[#166534]' : 'text-[#991B1B]'
                  }`}
                >
                  {webhookOk
                    ? 'Operacional'
                    : data.webhook.severity === 'critical'
                      ? 'Crítico'
                      : 'Degradado'}
                </span>
              </div>
              <dl className="mt-3 space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#475569]">Falhas seguidas</dt>
                  <dd
                    className={`font-mono font-semibold tabular-nums ${
                      webhookOk ? 'text-[#166534]' : 'text-[#991B1B]'
                    }`}
                  >
                    {data.webhook.consecutive_failures}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#475569]">Última rodada</dt>
                  <dd className="font-mono tabular-nums text-[#0F172A]">
                    {data.webhook.latest_run_date ?? '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#475569]">Último HTTP</dt>
                  <dd className="font-mono tabular-nums text-[#0F172A]">
                    {data.webhook.last_http_status ?? '—'}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold text-[#0F172A]">
                Alertas de Drift de Taxas (30d)
              </h3>
              <span className="font-mono text-[11px] tabular-nums text-[#64748B]">
                {data.fee_drift_alerts.length} registro(s)
              </span>
            </div>

            <div className="overflow-x-auto rounded-md border border-[#E2E8F0]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                    <th className="px-4 py-2.5">SKU</th>
                    <th className="px-4 py-2.5">Produto</th>
                    <th className="px-4 py-2.5 text-right">Delta (R$)</th>
                    <th className="px-4 py-2.5 text-right">Taxa efetiva</th>
                    <th className="px-4 py-2.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0]">
                  {data.fee_drift_alerts.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-5 text-center text-[#64748B]">
                        Nenhum alerta de drift de taxas identificado nos últimos 30 dias.
                      </td>
                    </tr>
                  ) : (
                    data.fee_drift_alerts.map((alert) => {
                      const statusMeta = RECONCILIATION_LABELS[alert.reconciliation_status];
                      return (
                        <tr key={alert.external_sku_id} className="hover:bg-[#F8FAFC]">
                          <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[#0F172A]">
                            {alert.external_sku_id}
                          </td>
                          <td className="px-4 py-2.5 text-[#0F172A]">{alert.title}</td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums text-[#0F172A]">
                            {formatCurrency(alert.fee_delta_brl)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums text-[#0F172A]">
                            {alert.effective_fee_pct.toFixed(2)}%
                          </td>
                          <td
                            className={`whitespace-nowrap px-4 py-2.5 font-medium ${statusMeta.className}`}
                          >
                            {statusMeta.label}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
