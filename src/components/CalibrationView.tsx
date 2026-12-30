import { useMemo, useState } from 'react';
import { Check, RefreshCw, Save } from 'lucide-react';
import type {
  DecisionOutcome,
  OutcomeDiagnostic,
  Product,
  ProductDecision,
  TenantStateBundle,
} from '../types/domain.ts';
import {
  ACTION_LABELS,
  actionToneClass,
  AUDIT_EVENT_LABELS,
  formatCurrency,
  formatDateTime,
  formatNumber,
  formatPercent,
  PHASE_LABELS,
} from '../lib/format.ts';
import { computeHistoricalPriorsFromRecords } from '../analytics/historicalPriors.ts';
import { computeFeeReconciliationReport } from '../analytics/feeReconciliation.ts';

const MONTHLY_REVIEW_PLAN = [
  {
    layer: 'unit_cogs e packaging_cost',
    check: 'Fatura do fornecedor + frete de entrada + insumos',
    adjust: 'Fechar valid_to do perfil anterior e inserir novo product_cost_profiles',
    guardrail: 'Nunca sobrescrever histórico; recalcular apenas snapshots futuros',
  },
  {
    layer: 'return_provision_rate',
    check: 'Reembolsos e devoluções reais dos últimos 30–60 dias',
    adjust: 'Subir provisão se devolução real exceder o cadastro em >= 2 p.p.',
    guardrail: 'Se estourar o teto da fase, bloquear escala até saneamento',
  },
  {
    layer: 'Taxas da plataforma / afiliados',
    check: 'Conciliação entre platform_fees_amount e extratos',
    adjust: 'Ajustar premissas de margem quando houver mudança de comissão',
    guardrail: 'Marcar estimated_fields se o extrato ainda não fechou',
  },
  {
    layer: 'ROAS alvo e maxPriceStepPct',
    check: 'product_decision_outcomes e priors históricos',
    adjust: 'Subir teto gradualmente só se win_rate >= 65% e lucro líquido subir',
    guardrail: 'Em queda de margem ou sazonalidade, reduzir passo para <= 4%',
  },
  {
    layer: 'Limiares das 5 fases',
    check: 'Cobertura de estoque, units_sold_avg_day e rollback',
    adjust: 'Adaptar lead time de reposição por categoria',
    guardrail: 'Manter rollback assimétrico (desce rápido em ruptura/prejuízo)',
  },
];

interface CalibrationViewProps {
  bundle: TenantStateBundle;
  diagnostics: OutcomeDiagnostic[];
  busyAction: string | null;
  onEvaluateOutcomes: () => Promise<void>;
  onUpdateOutcomeNotes: (outcomeId: string, notes: string) => Promise<void>;
}

export function CalibrationView({
  bundle,
  diagnostics,
  busyAction,
  onEvaluateOutcomes,
  onUpdateOutcomeNotes,
}: CalibrationViewProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState('');
  const [auditFilter, setAuditFilter] = useState<string>('all');
  const [minPriorSamples, setMinPriorSamples] = useState<1 | 5>(1);

  const productMap = useMemo(
    () => new Map<string, Product>(bundle.products.map((p) => [p.id, p])),
    [bundle.products],
  );

  const decisionMap = useMemo(
    () => new Map<string, ProductDecision>(bundle.decisions.map((d) => [d.id, d])),
    [bundle.decisions],
  );

  const historicalPriors = useMemo(
    () =>
      computeHistoricalPriorsFromRecords({
        decisions: bundle.decisions,
        outcomes: bundle.outcomes,
        minSamples: minPriorSamples,
        lookbackDays: 90,
      }),
    [bundle.decisions, bundle.outcomes, minPriorSamples],
  );

  const feeReport = useMemo(
    () =>
      computeFeeReconciliationReport({
        products: bundle.products,
        metrics: bundle.dailyMetrics,
        costProfiles: bundle.costProfiles,
        lookbackDays: 30,
        expectedPlatformFeeRate: 0.06,
      }),
    [bundle.products, bundle.dailyMetrics, bundle.costProfiles],
  );

  const summary = useMemo(() => {
    const total = bundle.outcomes.length;
    const wins = bundle.outcomes.filter((o) => o.wasSuccessful).length;
    const cumulativeDelta = bundle.outcomes.reduce(
      (acc, o) => acc + (o.netProfitAfter - o.netProfitBefore),
      0,
    );
    const evaluatedDecisionIds = new Set(bundle.outcomes.map((o) => o.decisionId));
    const pendingExecuted = bundle.decisions.filter(
      (d) => d.executionStatus === 'executed' && !evaluatedDecisionIds.has(d.id),
    ).length;

    return {
      total,
      wins,
      winRate: total > 0 ? wins / total : null,
      cumulativeDelta,
      pendingExecuted,
    };
  }, [bundle.decisions, bundle.outcomes]);

  const filteredAuditLogs = useMemo(() => {
    if (auditFilter === 'all') return bundle.auditLogs.slice(0, 60);
    return bundle.auditLogs.filter((l) => l.eventType === auditFilter).slice(0, 60);
  }, [bundle.auditLogs, auditFilter]);

  const startEdit = (outcome: DecisionOutcome) => {
    setEditingId(outcome.id);
    setDraftNote(outcome.notes);
  };

  const handleSaveNote = async (outcomeId: string) => {
    await onUpdateOutcomeNotes(outcomeId, draftNote);
    setEditingId(null);
  };

  const isEvaluating = busyAction === 'evaluate_outcomes';

  return (
    <div className="space-y-8">
      {/* Cabeçalho e disparo manual do avaliador */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E2E8F0] pb-6">
        <div className="max-w-2xl">
          <p className="text-xs font-medium uppercase tracking-wider text-[#64748B]">
            Calibração pós-decisão · Janelas isoladas de 7 dias
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#0F172A]">
            Auditoria de Lucro Real e Taxa de Acerto
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-[#475569]">
            Compara lucro líquido e giro de unidades antes (D-7 a D-1) versus depois (D+1 a D+7 da
            execução), isolando o dia da mudança e exigindo no mínimo 5 dias completos de métricas.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void onEvaluateOutcomes()}
          disabled={isEvaluating}
          className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#1D4ED8] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${isEvaluating ? 'animate-spin' : ''}`} />
          {isEvaluating ? 'Avaliando janelas...' : 'Executar avaliador de 7 dias'}
        </button>
      </div>

      {/* KPIs de Calibração */}
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#E2E8F0] sm:grid-cols-2 lg:grid-cols-4">
        <div className="bg-white p-5">
          <p className="text-xs font-medium text-[#64748B]">Decisões avaliadas (7d)</p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-[#0F172A]">
            {summary.total}
          </p>
          <p className="mt-1 text-xs text-[#64748B]">
            {summary.pendingExecuted} executada(s) aguardando janela completa
          </p>
        </div>

        <div className="bg-white p-5">
          <p className="text-xs font-medium text-[#64748B]">Taxa de acerto acumulada</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${
              summary.winRate == null
                ? 'text-[#0F172A]'
                : summary.winRate >= 0.6
                  ? 'text-[#16A34A]'
                  : 'text-[#D97706]'
            }`}
          >
            {summary.winRate != null ? formatPercent(summary.winRate, 1) : '—'}
          </p>
          <p className="mt-1 text-xs text-[#64748B]">
            {summary.wins} acerto(s) com delta líquido positivo
          </p>
        </div>

        <div className="bg-white p-5">
          <p className="text-xs font-medium text-[#64748B]">Delta acumulado de lucro (7d)</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${
              summary.cumulativeDelta >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
            }`}
          >
            {summary.cumulativeDelta >= 0 ? '+' : ''}
            {formatCurrency(summary.cumulativeDelta, bundle.profile.currency)}
          </p>
          <p className="mt-1 text-xs text-[#64748B]">Lucro real após custos, taxas e anúncios</p>
        </div>

        <div className="bg-white p-5">
          <p className="text-xs font-medium text-[#64748B]">Trilha de auditoria imutável</p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-[#0F172A]">
            {bundle.auditLogs.length}
          </p>
          <p className="mt-1 text-xs text-[#64748B]">Eventos append-only registrados</p>
        </div>
      </div>

      {/* Diagnóstico por Tipo de Ação */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="border-b border-[#E2E8F0] px-6 py-4">
          <h2 className="text-base font-semibold text-[#0F172A]">
            Diagnóstico de Precisão por Tipo de Ação
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Injetado automaticamente no contexto do Google AI nas rodadas seguintes para calibrar
            confiança e evitar repetir ações com baixo retorno.
          </p>
        </div>

        {diagnostics.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#64748B]">
            Nenhum resultado consolidado de 7 dias ainda. Execute decisões na Fase 3 (ou carregue os
            cenários de validação na Central IA) e clique em{' '}
            <strong className="font-medium text-[#0F172A]">Executar avaliador de 7 dias</strong>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-xs font-medium text-[#64748B]">
                  <th className="px-6 py-3">Tipo de ação</th>
                  <th className="px-4 py-3 text-right">Avaliadas</th>
                  <th className="px-4 py-3 text-right">Acertos</th>
                  <th className="px-4 py-3 text-right">Win-Rate</th>
                  <th className="px-4 py-3 text-right">Delta Lucro 7d</th>
                  <th className="px-6 py-3 text-right">ROAS Efetivo Médio</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {diagnostics.map((row) => (
                  <tr key={row.actionType} className="hover:bg-[#F8FAFC]">
                    <td className="px-6 py-3.5 font-medium text-[#0F172A]">
                      <span className={actionToneClass(row.actionType)}>
                        {ACTION_LABELS[row.actionType]}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono tabular-nums text-[#0F172A]">
                      {row.totalEvaluated}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono tabular-nums text-[#0F172A]">
                      {row.wins}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono font-medium tabular-nums text-[#0F172A]">
                      {formatNumber(row.winRatePct, 1)}%
                    </td>
                    <td
                      className={`px-4 py-3.5 text-right font-mono font-medium tabular-nums ${
                        row.cumulativeProfitDelta >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                      }`}
                    >
                      {row.cumulativeProfitDelta >= 0 ? '+' : ''}
                      {formatCurrency(row.cumulativeProfitDelta, bundle.profile.currency)}
                    </td>
                    <td className="px-6 py-3.5 text-right font-mono tabular-nums text-[#475569]">
                      {row.avgEffectiveRoas != null
                        ? `${formatNumber(row.avgEffectiveRoas, 2)}x`
                        : 'Orgânico'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Motor de Priors Históricos (Passo Conservador de Preço) */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">
              Priors Históricos &amp; Passo Recomendado de Preço (90 dias)
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Calculado a partir de <span className="font-mono">product_decision_outcomes</span>:
              só expande teto de teste acima de 4% se taxa de acerto &ge; 65% e delta médio positivo.
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="text-[#64748B]">Amostra mínima:</span>
            <button
              type="button"
              onClick={() => setMinPriorSamples(1)}
              className={`rounded-md border px-2.5 py-1 font-mono text-xs ${
                minPriorSamples === 1
                  ? 'border-[#1D4ED8] bg-[#EFF6FF] font-medium text-[#1D4ED8]'
                  : 'border-[#E2E8F0] text-[#475569]'
              }`}
            >
              &ge; 1
            </button>
            <button
              type="button"
              onClick={() => setMinPriorSamples(5)}
              className={`rounded-md border px-2.5 py-1 font-mono text-xs ${
                minPriorSamples === 5
                  ? 'border-[#1D4ED8] bg-[#EFF6FF] font-medium text-[#1D4ED8]'
                  : 'border-[#E2E8F0] text-[#475569]'
              }`}
            >
              &ge; 5 (rigor)
            </button>
          </div>
        </div>

        {historicalPriors.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-[#64748B]">
            Sem grupos com amostra suficiente (&ge; {minPriorSamples}) nos últimos 90 dias.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                  <th className="px-6 py-3">Ação</th>
                  <th className="px-4 py-3">Fase na decisão</th>
                  <th className="px-4 py-3 text-right">Amostras</th>
                  <th className="px-4 py-3 text-right">Win rate</th>
                  <th className="px-4 py-3 text-right">Delta médio</th>
                  <th className="px-4 py-3 text-right">Elasticidade ref.</th>
                  <th className="px-6 py-3 text-right">Passo preço rec.</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {historicalPriors.map((prior) => (
                  <tr
                    key={`${prior.action_type}_${prior.phase_at_decision}`}
                    className="hover:bg-[#F8FAFC]"
                  >
                    <td className="px-6 py-3 font-medium text-[#0F172A]">
                      {ACTION_LABELS[prior.action_type as keyof typeof ACTION_LABELS] ??
                        prior.action_type}
                    </td>
                    <td className="px-4 py-3 text-[#475569]">
                      {PHASE_LABELS[prior.phase_at_decision as keyof typeof PHASE_LABELS] ??
                        prior.phase_at_decision}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#0F172A]">
                      {prior.sample_size}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#0F172A]">
                      {formatPercent(prior.win_rate, 1)}
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono font-medium tabular-nums ${
                        prior.avg_profit_delta >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                      }`}
                    >
                      {prior.avg_profit_delta >= 0 ? '+' : ''}
                      {formatCurrency(prior.avg_profit_delta, bundle.profile.currency)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#475569]">
                      {prior.reference_elasticity != null
                        ? formatNumber(prior.reference_elasticity, 2)
                        : '—'}
                    </td>
                    <td className="px-6 py-3 text-right font-mono font-semibold tabular-nums text-[#1D4ED8]">
                      +{formatNumber(prior.recommended_price_step_pct * 100, 0)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Relatório de Reconciliação de Taxas e Devoluções */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">
              Reconciliação de Taxas da Plataforma, Afiliados e Devoluções (30 dias)
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Detecta desvios &ge; 2 p.p. em taxas ou provisão de reembolso e quantifica o impacto
              líquido na margem real por SKU.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-4 font-mono text-xs tabular-nums text-[#475569]">
            <span>
              Take rate médio:{' '}
              <strong className="text-[#0F172A]">
                {formatPercent(feeReport.avgCombinedTakeRate, 1)}
              </strong>
            </span>
            <span>
              SKUs com drift:{' '}
              <strong className={feeReport.skusWithDrift > 0 ? 'text-[#DC2626]' : 'text-[#16A34A]'}>
                {feeReport.skusWithDrift}
              </strong>
            </span>
          </div>
        </div>

        {feeReport.rows.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-[#64748B]">
            Sem métricas nos últimos 30 dias para conciliar taxas e reembolsos.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                  <th className="px-6 py-3">SKU</th>
                  <th className="px-4 py-3 text-right">Taxa plat.</th>
                  <th className="px-4 py-3 text-right">Afiliados</th>
                  <th className="px-4 py-3 text-right">Devolução real</th>
                  <th className="px-4 py-3 text-right">Provisão cad.</th>
                  <th className="px-4 py-3 text-right">Impacto margem</th>
                  <th className="px-6 py-3">Diagnóstico</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {feeReport.rows.map((row) => (
                  <tr key={row.productId} className="hover:bg-[#F8FAFC]">
                    <td className="px-6 py-3">
                      <div className="font-medium text-[#0F172A]">{row.productTitle}</div>
                      <div className="font-mono text-[11px] text-[#64748B]">
                        {row.externalSkuId} · {row.daysAnalyzed}d
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#0F172A]">
                      {formatPercent(row.effectivePlatformFeeRate, 1)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#475569]">
                      {formatPercent(row.effectiveAffiliateRate, 1)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#0F172A]">
                      {formatPercent(row.observedRefundRate, 1)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#475569]">
                      {row.configuredRefundProvisionRate != null
                        ? formatPercent(row.configuredRefundProvisionRate, 1)
                        : '—'}
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono font-medium tabular-nums ${
                        row.marginImpactBrl >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                      }`}
                    >
                      {row.marginImpactBrl >= 0 ? '+' : ''}
                      {formatCurrency(row.marginImpactBrl, bundle.profile.currency)}
                    </td>
                    <td className="px-6 py-3 text-[11px]">
                      {row.flags.length === 0 ? (
                        <span className="font-medium text-[#16A34A]">Conciliado</span>
                      ) : (
                        <span
                          className={`font-mono ${
                            row.status === 'drift_alert' ? 'text-[#DC2626]' : 'text-[#D97706]'
                          }`}
                        >
                          {row.flags.join(' · ')}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Plano de Revisão Mensal de Custos e Limiares */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="border-b border-[#E2E8F0] px-6 py-4">
          <h2 className="text-base font-semibold text-[#0F172A]">
            Plano de Revisão Mensal de Custos e Limiares (1º Dia Útil)
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Rotina de recalibração mensal obrigatória antes de expandir ciclos em{' '}
            <span className="font-mono">semi_auto</span> ou{' '}
            <span className="font-mono">auto_capped</span>.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                <th className="px-6 py-3">Parâmetro / Camada</th>
                <th className="px-4 py-3">O que conferir</th>
                <th className="px-4 py-3">Como ajustar</th>
                <th className="px-6 py-3">Regra de segurança</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {MONTHLY_REVIEW_PLAN.map((item) => (
                <tr key={item.layer} className="align-top hover:bg-[#F8FAFC]">
                  <td className="whitespace-nowrap px-6 py-3 font-mono font-medium text-[#0F172A]">
                    {item.layer}
                  </td>
                  <td className="px-4 py-3 text-[#475569]">{item.check}</td>
                  <td className="px-4 py-3 text-[#475569]">{item.adjust}</td>
                  <td className="px-6 py-3 text-[#0F172A]">{item.guardrail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Tabela detalhada de Outcomes */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="border-b border-[#E2E8F0] px-6 py-4">
          <h2 className="text-base font-semibold text-[#0F172A]">
            Histórico de Avaliações (Antes × Depois)
          </h2>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Registre observações operacionais sobre promoções, rupturas ou criativos que explicam o
            desvio de cada janela.
          </p>
        </div>

        {bundle.outcomes.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#64748B]">
            Nenhuma janela de 7 dias fechada até o momento.
          </div>
        ) : (
          <div className="divide-y divide-[#E2E8F0]">
            {bundle.outcomes.map((outcome) => {
              const dec = decisionMap.get(outcome.decisionId);
              const product = dec ? productMap.get(dec.productId) : undefined;
              const delta = outcome.netProfitAfter - outcome.netProfitBefore;
              const isEditing = editingId === outcome.id;

              return (
                <div key={outcome.id} className="px-6 py-5">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-[#64748B]">
                        <span className="font-mono text-[#0F172A]">
                          {product?.externalSkuId ?? 'SKU'}
                        </span>
                        <span>·</span>
                        <span>
                          {dec ? ACTION_LABELS[dec.actionType] : 'Ação executada'}
                        </span>
                        <span>·</span>
                        <span className="font-mono tabular-nums">
                          Avaliado em {formatDateTime(outcome.evaluatedAt)}
                        </span>
                      </div>
                      <h3 className="mt-1 text-sm font-semibold text-[#0F172A]">
                        {product?.title ?? `Decisão ${outcome.decisionId}`}
                      </h3>
                    </div>

                    <div className="text-right">
                      <span
                        className={`text-xs font-semibold uppercase tracking-wide ${
                          outcome.wasSuccessful ? 'text-[#16A34A]' : 'text-[#DC2626]'
                        }`}
                      >
                        {outcome.wasSuccessful ? 'Acerto validado' : 'Abaixo do esperado'}
                      </span>
                      <p
                        className={`mt-0.5 font-mono text-base font-semibold tabular-nums ${
                          delta >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                        }`}
                      >
                        {delta >= 0 ? '+' : ''}
                        {formatCurrency(delta, bundle.profile.currency)} em{' '}
                        {outcome.evaluationWindowDays}d
                      </p>
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-2 gap-4 border-t border-[#F1F5F9] pt-4 text-xs sm:grid-cols-5">
                    <div>
                      <span className="text-[#64748B]">Lucro antes ({outcome.evaluationWindowDays}d)</span>
                      <p className="mt-0.5 font-mono font-medium tabular-nums text-[#0F172A]">
                        {formatCurrency(outcome.netProfitBefore, bundle.profile.currency)}
                      </p>
                    </div>
                    <div>
                      <span className="text-[#64748B]">Lucro depois ({outcome.evaluationWindowDays}d)</span>
                      <p className="mt-0.5 font-mono font-medium tabular-nums text-[#0F172A]">
                        {formatCurrency(outcome.netProfitAfter, bundle.profile.currency)}
                      </p>
                    </div>
                    <div>
                      <span className="text-[#64748B]">Média unid/dia antes</span>
                      <p className="mt-0.5 font-mono font-medium tabular-nums text-[#0F172A]">
                        {formatNumber(outcome.unitsBefore, 1)}
                      </p>
                    </div>
                    <div>
                      <span className="text-[#64748B]">Média unid/dia depois</span>
                      <p className="mt-0.5 font-mono font-medium tabular-nums text-[#0F172A]">
                        {formatNumber(outcome.unitsAfter, 1)}
                      </p>
                    </div>
                    <div>
                      <span className="text-[#64748B]">ROAS efetivo depois</span>
                      <p className="mt-0.5 font-mono font-medium tabular-nums text-[#0F172A]">
                        {outcome.effectiveRoas != null
                          ? `${formatNumber(outcome.effectiveRoas, 2)}x`
                          : 'Sem tráfego pago'}
                      </p>
                    </div>
                  </div>

                  <div className="mt-4 border-t border-[#F1F5F9] pt-3">
                    {isEditing ? (
                      <div className="space-y-2">
                        <textarea
                          value={draftNote}
                          onChange={(e) => setDraftNote(e.target.value)}
                          rows={2}
                          className="w-full rounded-md border border-[#CBD5E1] px-3 py-2 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                          placeholder="Adicione contexto operacional para a calibração..."
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleSaveNote(outcome.id)}
                            disabled={busyAction === `outcome_note_${outcome.id}`}
                            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[#0F172A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E293B] disabled:opacity-50"
                          >
                            <Save className="h-3.5 w-3.5" />
                            Salvar anotação
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="shrink-0 whitespace-nowrap rounded-md border border-[#E2E8F0] px-3 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F8FAFC]"
                          >
                            Cancelar
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-4">
                        <p className="text-xs leading-relaxed text-[#475569]">
                          <span className="font-medium text-[#0F172A]">Notas da avaliação: </span>
                          {outcome.notes || 'Sem observações registradas.'}
                        </p>
                        <button
                          type="button"
                          onClick={() => startEdit(outcome)}
                          className="shrink-0 whitespace-nowrap text-xs font-medium text-[#1D4ED8] hover:underline"
                        >
                          Editar nota
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Log Imutável Global */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">
              Trilha de Auditoria Imutável (decision_audit_log)
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Registro append-only de todas as criações, aprovações, bloqueios de revalidação,
              execuções e rollbacks.
            </p>
          </div>
          <select
            value={auditFilter}
            onChange={(e) => setAuditFilter(e.target.value)}
            className="rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
          >
            <option value="all">Todos os eventos</option>
            <option value="decision_created">Decisão criada</option>
            <option value="approved">Aprovada</option>
            <option value="rejected">Rejeitada</option>
            <option value="revalidation_blocked">Bloqueada na revalidação</option>
            <option value="execution_succeeded">Execução concluída</option>
            <option value="rollback_completed">Rollback concluído</option>
          </select>
        </div>

        {filteredAuditLogs.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-[#64748B]">
            Nenhum evento encontrado para este filtro.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#64748B]">
                  <th className="px-6 py-3">Data / Hora</th>
                  <th className="px-4 py-3">Evento</th>
                  <th className="px-4 py-3">SKU / Decisão</th>
                  <th className="px-4 py-3">Responsável</th>
                  <th className="px-6 py-3">Snapshot do Evento</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {filteredAuditLogs.map((log) => {
                  const dec = decisionMap.get(log.decisionId);
                  const product = dec ? productMap.get(dec.productId) : undefined;
                  const isNegative =
                    log.eventType === 'revalidation_blocked' ||
                    log.eventType === 'execution_failed' ||
                    log.eventType === 'rejected';
                  const isSuccess =
                    log.eventType === 'execution_succeeded' || log.eventType === 'approved';
                  return (
                    <tr key={log.id} className="hover:bg-[#F8FAFC]">
                      <td className="whitespace-nowrap px-6 py-3 font-mono tabular-nums text-[#475569]">
                        {formatDateTime(log.occurredAt)}
                      </td>
                      <td className="px-4 py-3 font-medium">
                        <span
                          className={
                            isNegative
                              ? 'text-[#DC2626]'
                              : isSuccess
                                ? 'text-[#16A34A]'
                                : 'text-[#0F172A]'
                          }
                        >
                          {AUDIT_EVENT_LABELS[log.eventType]}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[#0F172A]">
                        <span className="font-mono text-[11px] text-[#64748B]">
                          {product?.externalSkuId ?? log.decisionId.slice(0, 12)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[#475569]">
                        {log.actorId} · <span className="text-[#64748B]">{log.actorRole}</span>
                      </td>
                      <td className="max-w-md truncate px-6 py-3 font-mono text-[11px] text-[#64748B]">
                        {JSON.stringify(log.payloadSnapshot)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
