import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  History,
  MessageSquare,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  DecisionExecution,
  Product,
  ProductDecision,
  RolloutPhase,
  TenantStateBundle,
} from '../types/domain.ts';
import {
  ACTION_LABELS,
  actionToneClass,
  EXECUTION_STATE_LABELS,
  EXECUTION_STATUS_LABELS,
  formatCurrency,
  formatDateTime,
  formatPercent,
  PHASE_LABELS,
  ROLLOUT_LABELS,
} from '../lib/format.ts';
import { DecisionAuditDrawer } from './DecisionAuditDrawer.tsx';

interface OverviewViewProps {
  bundle: TenantStateBundle;
  busyAction: string | null;
  onRunEngine: () => Promise<void>;
  onSeedSimulation: () => Promise<void>;
  onChangeRolloutPhase: (phase: RolloutPhase) => Promise<void>;
  onToggleKillSwitch: (active: boolean) => Promise<void>;
  onApproveDecision: (
    decision: ProductDecision,
    payload: {
      mode: 'execute_now' | 'approve_only';
      proposedPrice?: number;
      proposedAdBudget?: number;
      confirmationNote: string;
    },
  ) => Promise<void>;
  onRejectDecision: (decision: ProductDecision, reason: string) => Promise<void>;
  onRollbackExecution: (execution: DecisionExecution, reason: string) => Promise<void>;
  onNavigate: (tab: string) => void;
  onAskAiAboutProduct: (productId: string) => void;
}

export function OverviewView({
  bundle,
  busyAction,
  onRunEngine,
  onSeedSimulation,
  onChangeRolloutPhase,
  onToggleKillSwitch,
  onApproveDecision,
  onRejectDecision,
  onRollbackExecution,
  onNavigate,
  onAskAiAboutProduct,
}: OverviewViewProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'blocked' | 'executed'>('all');
  const [approveModal, setApproveModal] = useState<ProductDecision | null>(null);
  const [overridePrice, setOverridePrice] = useState('');
  const [overrideBudget, setOverrideBudget] = useState('');
  const [confirmNote, setConfirmNote] = useState('');
  const [approveMode, setApproveMode] = useState<'execute_now' | 'approve_only'>('execute_now');

  const [rejectModal, setRejectModal] = useState<ProductDecision | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const [rollbackModal, setRollbackModal] = useState<DecisionExecution | null>(null);
  const [rollbackReason, setRollbackReason] = useState('');

  const [auditDecisionId, setAuditDecisionId] = useState<string | null>(null);

  const productMap = useMemo(
    () => new Map<string, Product>(bundle.products.map((p) => [p.id, p])),
    [bundle.products],
  );

  const latestDecisionsByProduct = useMemo(() => {
    const seen = new Map<string, ProductDecision>();
    for (const d of bundle.decisions) {
      if (!seen.has(d.productId)) {
        seen.set(d.productId, d);
      }
    }
    return Array.from(seen.values());
  }, [bundle.decisions]);

  const kpis = useMemo(() => {
    const monitored = bundle.products.filter((p) => p.isActive).length;
    const withPotential = latestDecisionsByProduct.filter(
      (d) =>
        d.actionType === 'test_price_increase' ||
        d.actionType === 'recommend_ads_test' ||
        d.actionType === 'activate_affiliates',
    ).length;
    const blocked = latestDecisionsByProduct.filter(
      (d) => !d.guardrailsPassed || d.actionType === 'block_incomplete_data',
    ).length;
    const estDailyProfit = latestDecisionsByProduct.reduce(
      (sum, d) => sum + (d.mathSnapshot?.daily_net_profit_est ?? 0),
      0,
    );
    const pendingCount = bundle.decisions.filter(
      (d) => d.executionStatus === 'pending_approval',
    ).length;
    return { monitored, withPotential, blocked, estDailyProfit, pendingCount };
  }, [bundle.products, bundle.decisions, latestDecisionsByProduct]);

  const filteredDecisions = useMemo(() => {
    return bundle.decisions.filter((d) => {
      if (statusFilter === 'pending') return d.executionStatus === 'pending_approval';
      if (statusFilter === 'blocked')
        return !d.guardrailsPassed || d.actionType === 'block_incomplete_data';
      if (statusFilter === 'executed')
        return d.executionStatus === 'executed' || d.executionStatus === 'approved';
      return true;
    });
  }, [bundle.decisions, statusFilter]);

  const productsWithCost = useMemo(() => {
    const ids = new Set(bundle.costProfiles.filter((c) => c.validTo === null).map((c) => c.productId));
    return ids.size;
  }, [bundle.costProfiles]);

  const handleRollbackById = async (executionId: string, reason: string) => {
    const exec = bundle.executions.find((e) => e.id === executionId);
    if (!exec) return;
    await onRollbackExecution(exec, reason);
  };

  const openApprove = (dec: ProductDecision) => {
    setApproveModal(dec);
    setOverridePrice(dec.proposedPrice != null ? String(dec.proposedPrice) : '');
    setOverrideBudget(dec.proposedAdBudget != null ? String(dec.proposedAdBudget) : '');
    setConfirmNote('');
    setApproveMode('execute_now');
  };

  const handleConfirmApprove = async () => {
    if (!approveModal) return;
    await onApproveDecision(approveModal, {
      mode: approveMode,
      proposedPrice: overridePrice.trim() ? Number(overridePrice) : undefined,
      proposedAdBudget: overrideBudget.trim() ? Number(overrideBudget) : undefined,
      confirmationNote: confirmNote.trim(),
    });
    setApproveModal(null);
  };

  const handleConfirmReject = async () => {
    if (!rejectModal || rejectReason.trim().length < 5) return;
    await onRejectDecision(rejectModal, rejectReason.trim());
    setRejectModal(null);
    setRejectReason('');
  };

  const handleConfirmRollback = async () => {
    if (!rollbackModal || rollbackReason.trim().length < 5) return;
    await onRollbackExecution(rollbackModal, rollbackReason.trim());
    setRollbackModal(null);
    setRollbackReason('');
  };

  const canApproveInPhase =
    bundle.profile.rolloutPhase === 'phase_3_semi_auto' && !bundle.profile.killSwitchActive;

  return (
    <div className="space-y-8">
      {/* Governança de Fases + Kill Switch */}
      <section className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-slate-500">
              Governança operacional · Loja {bundle.profile.shopId} · {bundle.profile.currency}
            </p>
            <h2 className="text-base font-semibold text-slate-900">
              {ROLLOUT_LABELS[bundle.profile.rolloutPhase]}
            </h2>
            <p className="text-xs text-slate-600">
              {bundle.profile.killSwitchActive
                ? 'Kill Switch ativo: todas as aprovações estão bloqueadas e todos os SKUs voltaram para somente recomendar.'
                : bundle.profile.rolloutPhase === 'phase_3_semi_auto'
                  ? 'Aprovação em 1 clique liberada com revalidação no clique, lock otimista e rollback auditável.'
                  : 'Modo seguro sem escrita comercial: valide contrato, custos vigentes e taxa de acerto antes de liberar a Fase 3.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  ['phase_1_simulation', 'Fase 1 · Simulação'],
                  ['phase_2_shadow', 'Fase 2 · Shadow'],
                  ['phase_3_semi_auto', 'Fase 3 · Semi-Auto'],
                ] as Array<[RolloutPhase, string]>
              ).map(([phase, label]) => (
                <button
                  key={phase}
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onChangeRolloutPhase(phase)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    bundle.profile.rolloutPhase === phase
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => onToggleKillSwitch(!bundle.profile.killSwitchActive)}
              className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                bundle.profile.killSwitchActive
                  ? 'bg-[#DC2626] text-white hover:bg-red-700'
                  : 'bg-white border border-red-300 text-[#DC2626] hover:bg-red-50'
              }`}
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              {bundle.profile.killSwitchActive ? 'Desativar Kill Switch' : 'Ativar Kill Switch'}
            </button>
          </div>
        </div>

        {/* Checklist operacional das 3 etapas */}
        <div className="mt-5 pt-4 border-t border-slate-200 grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-semibold text-slate-900">1. Validar contrato v1.0.0</p>
              <p className="text-slate-500 mt-0.5">
                Confirmar sequência 202 → 200 duplicata → 409 conflito na extensão.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('extension')}
              className="text-[#1D4ED8] font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Abrir teste
            </button>
          </div>
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-semibold text-slate-900">
                2. Custos vigentes ({productsWithCost}/{bundle.products.length} SKUs)
              </p>
              <p className="text-slate-500 mt-0.5">
                Cadastre vigência de custo para desbloquear o motor matemático.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('products')}
              className="text-[#1D4ED8] font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Ver custos
            </button>
          </div>
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-semibold text-slate-900">
                3. Auditoria de 7 dias ({bundle.outcomes.length} avaliadas)
              </p>
              <p className="text-slate-500 mt-0.5">
                Meça lucro antes vs. depois antes de escalar aprovações.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('calibration')}
              className="text-[#1D4ED8] font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Calibração
            </button>
          </div>
        </div>
      </section>

      {/* Cabeçalho do Relatório Matinal + 4 KPIs Tabulares */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <p className="text-xs text-slate-500">
              Relatório diário da inteligência ·{' '}
              {bundle.decisionRuns[0]
                ? `Última rodada ${formatDateTime(bundle.decisionRuns[0].finishedAt ?? bundle.decisionRuns[0].startedAt)}`
                : 'Nenhuma análise executada ainda'}
            </p>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 mt-1">
              Bom dia! Sua operação foi analisada.
            </h1>
          </div>

          <div className="flex items-center gap-3">
            {bundle.products.length === 0 && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={onSeedSimulation}
                className="px-4 py-2 text-xs font-medium bg-white border border-slate-300 text-slate-800 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                {busyAction === 'seed' ? 'Carregando cenários...' : 'Carregar cenários de validação (Fase 1)'}
              </button>
            )}
            <button
              type="button"
              disabled={busyAction !== null || bundle.products.length === 0}
              onClick={onRunEngine}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              {busyAction === 'run' ? 'Executando Camada 1 + Google AI...' : 'Analisar operação agora'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <p className="text-xs text-slate-500">Produtos monitorados</p>
            <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 mt-2">
              {kpis.monitored}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {kpis.pendingCount} decisões aguardando revisão
            </p>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <p className="text-xs text-slate-500">Produtos com potencial</p>
            <p className="text-2xl font-semibold font-mono tabular-nums text-[#16A34A] mt-2">
              {kpis.withPotential}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Elegíveis a aumento de preço ou escala
            </p>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <p className="text-xs text-slate-500">Bloqueados por guardrails</p>
            <p
              className={`text-2xl font-semibold font-mono tabular-nums mt-2 ${
                kpis.blocked > 0 ? 'text-[#DC2626]' : 'text-slate-900'
              }`}
            >
              {kpis.blocked}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Falta de custo, estoque &lt; 10d ou reembolso alto
            </p>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <p className="text-xs text-slate-500">Lucro líquido diário estimado</p>
            <p
              className={`text-2xl font-semibold font-mono tabular-nums mt-2 ${
                kpis.estDailyProfit >= 0 ? 'text-slate-900' : 'text-[#DC2626]'
              }`}
            >
              {formatCurrency(kpis.estDailyProfit, bundle.profile.currency)}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Calculado na Camada 1 após taxas e Ads
            </p>
          </div>
        </div>
      </section>

      {/* Lista de Decisões Auditáveis */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              Decisões recomendadas e fila de execução
            </h2>
            <p className="text-xs text-slate-500">
              Cada decisão grava um math_snapshot imutável, os motivos de guardrail e trilha de auditoria.
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
            {(
              [
                ['all', `Todas (${bundle.decisions.length})`],
                ['pending', `Pendentes (${kpis.pendingCount})`],
                ['blocked', 'Bloqueadas'],
                ['executed', 'Executadas'],
              ] as Array<[typeof statusFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  statusFilter === key
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {filteredDecisions.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-3">
            <h3 className="text-base font-semibold text-slate-900">
              {bundle.products.length === 0
                ? 'Nenhum produto monitorado ainda'
                : 'Nenhuma decisão encontrada para este filtro'}
            </h3>
            <p className="text-sm text-slate-600 max-w-md mx-auto">
              {bundle.products.length === 0
                ? 'Conecte sua extensão Chrome MV3 ou carregue os cenários de validação da Fase 1 para testar o motor matemático, guardrails e o Google AI.'
                : 'Clique em "Analisar operação agora" para rodar a Camada 1 determinística e o cérebro estratégico sobre seus produtos.'}
            </p>
            <div className="flex items-center justify-center gap-3 pt-2">
              {bundle.products.length === 0 ? (
                <>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={onSeedSimulation}
                    className="px-4 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 transition-colors"
                  >
                    Carregar cenários de validação (Fase 1)
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate('extension')}
                    className="px-4 py-2 text-xs font-medium bg-white border border-slate-300 text-slate-800 rounded-md hover:bg-slate-50 transition-colors"
                  >
                    Configurar Extensão Chrome
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={onRunEngine}
                  className="px-4 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 transition-colors"
                >
                  Analisar operação agora
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
            {filteredDecisions.map((dec) => {
              const product = productMap.get(dec.productId);
              const executions = bundle.executions.filter((e) => e.decisionId === dec.id);
              const latestExec = executions[0] ?? null;
              const snap = dec.mathSnapshot;
              const isDefensivePause = dec.actionType === 'pause_ads_guardrail';
              const approvalAllowed =
                dec.executionStatus === 'pending_approval' &&
                dec.actionType !== 'block_incomplete_data' &&
                (canApproveInPhase || (isDefensivePause && !bundle.profile.killSwitchActive));

              return (
                <article key={dec.id} className="p-5 space-y-4">
                  <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                    <div className="space-y-1.5 max-w-3xl">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span className="font-mono text-slate-700">
                          {product?.externalSkuId ?? dec.productId}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{PHASE_LABELS[dec.phaseAtDecision]}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">Ref. {dec.referenceDate}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">v{dec.approvalVersion}</span>
                        <span aria-hidden="true">·</span>
                        <span>{EXECUTION_STATUS_LABELS[dec.executionStatus]}</span>
                      </div>

                      <div className="flex flex-wrap items-baseline gap-3">
                        <h3 className="text-base font-semibold text-slate-900">
                          {product?.title ?? 'Produto removido'}
                        </h3>
                        <span className={`text-sm font-semibold ${actionToneClass(dec.actionType)}`}>
                          {ACTION_LABELS[dec.actionType]}
                          {dec.proposedPrice != null
                            ? ` → ${formatCurrency(dec.proposedPrice, bundle.profile.currency)}`
                            : ''}
                          {dec.proposedAdBudget != null
                            ? ` · Orçamento ${formatCurrency(dec.proposedAdBudget, bundle.profile.currency)}/dia`
                            : ''}
                        </span>
                      </div>

                      <p className="text-sm text-slate-700 leading-relaxed">{dec.rationaleText}</p>

                      {dec.guardrailReasons.length > 0 && (
                        <div className="flex items-start gap-2 text-xs text-[#DC2626] pt-1">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span className="font-mono">
                            Guardrails: {dec.guardrailReasons.join(' · ')}
                          </span>
                        </div>
                      )}

                      {dec.rejectionReason && (
                        <p className="text-xs text-slate-600">
                          Motivo da rejeição: {dec.rejectionReason}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {dec.executionStatus === 'pending_approval' && (
                        <>
                          <button
                            type="button"
                            disabled={!approvalAllowed || busyAction !== null}
                            title={
                              !approvalAllowed
                                ? bundle.profile.killSwitchActive
                                  ? 'Bloqueado pelo Kill Switch ativo'
                                  : dec.actionType === 'block_incomplete_data'
                                    ? 'Bloqueado por dados incompletos'
                                    : 'Ative a Fase 3 (Semi-Auto) para liberar aprovação'
                                : 'Aprovar com revalidação no clique'
                            }
                            onClick={() => openApprove(dec)}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
                          >
                            <Check className="w-3.5 h-3.5" />
                            Aprovar
                          </button>
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => {
                              setRejectModal(dec);
                              setRejectReason('');
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-300 text-slate-700 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                            Rejeitar
                          </button>
                        </>
                      )}

                      {latestExec && latestExec.status === 'succeeded' && (
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => {
                            setRollbackModal(latestExec);
                            setRollbackReason('');
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-red-300 text-[#DC2626] rounded-md hover:bg-red-50 transition-colors whitespace-nowrap shrink-0"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Rollback
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() =>
                          setAuditDecisionId(auditDecisionId === dec.id ? null : dec.id)
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-200 text-slate-700 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                      >
                        <History className="w-3.5 h-3.5" />
                        Auditoria
                      </button>

                      {product && (
                        <button
                          type="button"
                          onClick={() => onAskAiAboutProduct(product.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#1D4ED8] hover:bg-blue-50 rounded-md transition-colors whitespace-nowrap shrink-0"
                        >
                          <MessageSquare className="w-3.5 h-3.5" />
                          Perguntar à IA
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Barra compacta do math_snapshot determinístico */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 pt-3 border-t border-slate-100 text-xs">
                    <div>
                      <span className="text-slate-500 block">Preço atual</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {formatCurrency(snap.observed_price, bundle.profile.currency)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Break-even</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {formatCurrency(snap.break_even_price, bundle.profile.currency)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Margem real</span>
                      <span
                        className={`font-mono tabular-nums font-medium ${
                          snap.real_margin_pct > 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                        }`}
                      >
                        {formatPercent(snap.real_margin_pct)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">CPA máx.</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {formatCurrency(snap.max_cpa, bundle.profile.currency)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">ROAS alvo</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {snap.target_roas_ads >= 999 ? '—' : `${snap.target_roas_ads.toFixed(2)}x`}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Estoque</span>
                      <span
                        className={`font-mono tabular-nums font-medium ${
                          snap.stock_days_cover == null || snap.stock_days_cover < 10
                            ? 'text-[#DC2626]'
                            : 'text-slate-900'
                        }`}
                      >
                        {snap.stock_days_cover != null ? `${snap.stock_days_cover}d` : 'Indefinido'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Confiança IA</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {Math.round(dec.confidenceScore * 100)}%
                      </span>
                    </div>
                  </div>

                  {/* Execução mais recente */}
                  {latestExec && (
                    <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                      <div className="flex flex-wrap items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-[#16A34A]" />
                        <span className="font-medium text-slate-900">
                          Execução: {EXECUTION_STATE_LABELS[latestExec.status]}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">Canal: {latestExec.executionChannel}</span>
                        {latestExec.externalReferenceId && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">Ref: {latestExec.externalReferenceId}</span>
                          </>
                        )}
                        {latestExec.rollbackReason && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-[#DC2626]">
                              Rollback: {latestExec.rollbackReason}
                            </span>
                          </>
                        )}
                      </div>
                      <span className="font-mono tabular-nums text-slate-500">
                        {formatDateTime(latestExec.finishedAt ?? latestExec.startedAt)}
                      </span>
                    </div>
                  )}

                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Modal de Aprovação com Overrides e Revalidação */}
      {approveModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Aprovar decisão (v{approveModal.approvalVersion})
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Os limites de break-even (1,05×), passo (+8%) e estoque atual serão revalidados no
                  servidor no momento da confirmação.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setApproveModal(null)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Modo de aprovação
                </label>
                <select
                  value={approveMode}
                  onChange={(e) => setApproveMode(e.target.value as 'execute_now' | 'approve_only')}
                  className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm bg-white"
                >
                  <option value="execute_now">Aprovar e enfileirar execução agora</option>
                  <option value="approve_only">Somente aprovar (aguardar execução manual)</option>
                </select>
              </div>

              {(approveModal.actionType === 'test_price_increase' ||
                approveModal.proposedPrice != null) && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Override de preço alvo ({bundle.profile.currency}) — Piso seguro{' '}
                    <span className="font-mono">
                      {formatCurrency(
                        approveModal.mathSnapshot.break_even_price * 1.05,
                        bundle.profile.currency,
                      )}
                    </span>
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={overridePrice}
                    onChange={(e) => setOverridePrice(e.target.value)}
                    className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums"
                  />
                </div>
              )}

              {(approveModal.actionType === 'recommend_ads_test' ||
                approveModal.proposedAdBudget != null) && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Override de orçamento diário Ads ({bundle.profile.currency})
                  </label>
                  <input
                    type="number"
                    step="1"
                    value={overrideBudget}
                    onChange={(e) => setOverrideBudget(e.target.value)}
                    className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums"
                  />
                </div>
              )}

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Nota de confirmação (registrada na auditoria)
                </label>
                <textarea
                  rows={2}
                  value={confirmNote}
                  onChange={(e) => setConfirmNote(e.target.value)}
                  placeholder="Ex.: Estoque conferido no Seller Center e margem validada."
                  className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setApproveModal(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleConfirmApprove}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#0F172A] rounded-md hover:bg-slate-800 disabled:opacity-50"
              >
                {busyAction === 'approve' ? 'Revalidando...' : 'Confirmar aprovação'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Rejeição */}
      {rejectModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-base font-semibold text-slate-900">Rejeitar decisão</h3>
            <p className="text-xs text-slate-600">
              Informe o motivo da rejeição (mínimo 5 caracteres) para preservar a trilha de auditoria.
            </p>
            <textarea
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Ex.: Concorrente principal iniciou promoção relâmpago hoje."
              className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm"
            />
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setRejectModal(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={rejectReason.trim().length < 5 || busyAction !== null}
                onClick={handleConfirmReject}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#DC2626] rounded-md hover:bg-red-700 disabled:opacity-40"
              >
                Registrar rejeição
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Rollback */}
      {rollbackModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-base font-semibold text-slate-900">
              Reverter execução (Rollback)
            </h3>
            <p className="text-xs text-slate-600">
              Reverte para o preço anterior{' '}
              <span className="font-mono font-medium text-slate-900">
                {formatCurrency(rollbackModal.previousPrice, bundle.profile.currency)}
              </span>{' '}
              e grava eventos <span className="font-mono">rollback_requested</span> e{' '}
              <span className="font-mono">rollback_completed</span> no log imutável.
            </p>
            <textarea
              rows={3}
              value={rollbackReason}
              onChange={(e) => setRollbackReason(e.target.value)}
              placeholder="Ex.: Conversão caiu 40% nas primeiras 24h após o ajuste."
              className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm"
            />
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setRollbackModal(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={rollbackReason.trim().length < 5 || busyAction !== null}
                onClick={handleConfirmRollback}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#DC2626] rounded-md hover:bg-red-700 disabled:opacity-40"
              >
                Confirmar rollback
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Drawer lateral de Auditoria com filtro por event_type e rollback */}
      <DecisionAuditDrawer
        decisionId={auditDecisionId}
        currency={bundle.profile.currency}
        onClose={() => setAuditDecisionId(null)}
        onRollbackExecutionById={handleRollbackById}
      />
    </div>
  );
}
