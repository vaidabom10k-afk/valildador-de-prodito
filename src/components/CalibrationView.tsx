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
} from '../lib/format.ts';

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

  const productMap = useMemo(
    () => new Map<string, Product>(bundle.products.map((p) => [p.id, p])),
    [bundle.products],
  );

  const decisionMap = useMemo(
    () => new Map<string, ProductDecision>(bundle.decisions.map((d) => [d.id, d])),
    [bundle.decisions],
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
