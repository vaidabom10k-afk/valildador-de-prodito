import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, RotateCcw, ShieldCheck, X } from 'lucide-react';
import type { AuditEventType, ExecutionState } from '../types/domain.ts';
import { authFetch } from '../lib/firebase.ts';
import {
  AUDIT_EVENT_LABELS,
  EXECUTION_STATE_LABELS,
  formatCurrency,
  formatDateTime,
} from '../lib/format.ts';

type AuditFilter = 'all' | AuditEventType;

interface AuditLogEntry {
  id: string;
  decision_id: string;
  execution_id: string | null;
  event_type: AuditEventType;
  actor_id: string;
  actor_role: 'system_worker' | 'operator' | 'admin';
  payload_snapshot: Record<string, unknown>;
  occurred_at: string;
}

interface ExecutionEntry {
  id: string;
  idempotency_key: string;
  execution_channel: 'tiktok_shop_api' | 'ads_api' | 'manual_ack';
  action_type: string;
  status: ExecutionState;
  target_price: number | null;
  target_ad_budget: number | null;
  previous_price: number | null;
  previous_ad_budget: number | null;
  external_reference_id: string | null;
  error_code: string | null;
  started_at: string;
  finished_at: string | null;
}

interface AuditResponse {
  decision_id: string;
  executions: ExecutionEntry[];
  logs: AuditLogEntry[];
}

interface DecisionAuditDrawerProps {
  decisionId: string | null;
  currency?: string;
  onClose: () => void;
  onRollbackExecutionById: (executionId: string, reason: string) => Promise<void>;
}

const EVENT_FILTERS: AuditFilter[] = [
  'all',
  'decision_created',
  'approved',
  'rejected',
  'revalidation_blocked',
  'execution_started',
  'execution_succeeded',
  'execution_failed',
  'rollback_requested',
  'rollback_completed',
];

export function DecisionAuditDrawer({
  decisionId,
  currency = 'BRL',
  onClose,
  onRollbackExecutionById,
}: DecisionAuditDrawerProps) {
  const [eventFilter, setEventFilter] = useState<AuditFilter>('all');
  const [data, setData] = useState<AuditResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [rollbackReasonDraft, setRollbackReasonDraft] = useState('');
  const [confirmingExecId, setConfirmingExecId] = useState<string | null>(null);

  const loadAudit = useCallback(async () => {
    if (!decisionId) return;
    setLoading(true);
    setError(null);
    try {
      const qs = eventFilter !== 'all' ? `?event_type=${encodeURIComponent(eventFilter)}` : '';
      const res = await authFetch(`/v1/decisions/${encodeURIComponent(decisionId)}/audit${qs}`);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `HTTP ${res.status}`);
      }
      setData((await res.json()) as AuditResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar auditoria.');
    } finally {
      setLoading(false);
    }
  }, [decisionId, eventFilter]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  if (!decisionId) return null;

  const handleConfirmRollback = async (executionId: string) => {
    const reason =
      rollbackReasonDraft.trim().length >= 5
        ? rollbackReasonDraft.trim()
        : 'Rollback acionado na trilha de auditoria.';
    setRollingBackId(executionId);
    setError(null);
    try {
      await onRollbackExecutionById(executionId, reason);
      setConfirmingExecId(null);
      setRollbackReasonDraft('');
      await loadAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao executar rollback.');
    } finally {
      setRollingBackId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="fixed inset-0 bg-[#0F172A]/25" onClick={onClose} />
      <aside
        aria-label="Auditoria da decisão"
        className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-[#E2E8F0] bg-white shadow-xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
              Trilha Append-Only · Execuções e Eventos
            </p>
            <h2 className="mt-0.5 text-base font-semibold text-[#0F172A]">
              Auditoria da Decisão
            </h2>
            <p className="mt-0.5 truncate font-mono text-xs text-[#64748B]">{decisionId}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar auditoria"
            className="rounded-md p-1.5 text-[#64748B] hover:bg-[#F8FAFC] hover:text-[#0F172A]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] bg-[#F8FAFC] px-6 py-3">
          <div className="flex items-center gap-2">
            <label htmlFor="audit-event-filter" className="text-xs font-medium text-[#475569]">
              Evento:
            </label>
            <select
              id="audit-event-filter"
              value={eventFilter}
              onChange={(e) => setEventFilter(e.target.value as AuditFilter)}
              className="rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
            >
              {EVENT_FILTERS.map((t) => (
                <option key={t} value={t}>
                  {t === 'all' ? 'Todos os eventos' : AUDIT_EVENT_LABELS[t]}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={() => void loadAudit()}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Atualizar
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {error && (
            <div
              role="alert"
              className="rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-xs text-[#991B1B]"
            >
              {error}
            </div>
          )}

          {loading && !data && (
            <p className="text-xs text-[#64748B]">Carregando trilha de auditoria...</p>
          )}

          {data && (
            <>
              {/* Executions */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#64748B]">
                    Execuções ({data.executions.length})
                  </h3>
                </div>

                {data.executions.length === 0 ? (
                  <p className="text-xs text-[#64748B]">
                    Nenhuma execução disparada para esta decisão.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {data.executions.map((exec) => {
                      const isConfirming = confirmingExecId === exec.id;
                      const isBusy = rollingBackId === exec.id;
                      return (
                        <div
                          key={exec.id}
                          className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-4 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <ShieldCheck className="h-4 w-4 text-[#16A34A]" />
                              <span className="font-mono font-semibold text-[#0F172A]">
                                {exec.execution_channel}
                              </span>
                              <span className="text-[#94A3B8]">·</span>
                              <span
                                className={`font-medium ${
                                  exec.status === 'succeeded'
                                    ? 'text-[#16A34A]'
                                    : exec.status === 'failed' || exec.status === 'rolled_back'
                                      ? 'text-[#DC2626]'
                                      : 'text-[#D97706]'
                                }`}
                              >
                                {EXECUTION_STATE_LABELS[exec.status]}
                              </span>
                            </div>
                            <span className="font-mono text-[11px] tabular-nums text-[#64748B]">
                              {formatDateTime(exec.finished_at ?? exec.started_at)}
                            </span>
                          </div>

                          <div className="mt-2.5 grid grid-cols-2 gap-3 border-t border-[#E2E8F0] pt-2.5 font-mono tabular-nums text-[#0F172A]">
                            <div>
                              <span className="block font-sans text-[11px] text-[#64748B]">
                                Preço (antes → alvo)
                              </span>
                              {formatCurrency(exec.previous_price, currency)} →{' '}
                              {formatCurrency(exec.target_price, currency)}
                            </div>
                            <div>
                              <span className="block font-sans text-[11px] text-[#64748B]">
                                Ads (antes → alvo)
                              </span>
                              {formatCurrency(exec.previous_ad_budget, currency)} →{' '}
                              {formatCurrency(exec.target_ad_budget, currency)}
                            </div>
                          </div>

                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[#64748B]">
                            <span>Key: {exec.idempotency_key}</span>
                            {exec.external_reference_id && (
                              <span>Ref: {exec.external_reference_id}</span>
                            )}
                          </div>

                          {exec.error_code && (
                            <p className="mt-2 font-mono text-[11px] text-[#DC2626]">
                              Erro: {exec.error_code}
                            </p>
                          )}

                          {exec.status === 'succeeded' && (
                            <div className="mt-3 border-t border-[#E2E8F0] pt-3">
                              {isConfirming ? (
                                <div className="space-y-2">
                                  <input
                                    type="text"
                                    value={rollbackReasonDraft}
                                    onChange={(e) => setRollbackReasonDraft(e.target.value)}
                                    placeholder="Motivo do rollback (mín. 5 caracteres)"
                                    className="w-full rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                                  />
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleConfirmRollback(exec.id)}
                                      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[#DC2626] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#B91C1C] disabled:opacity-50"
                                    >
                                      <RotateCcw className="h-3.5 w-3.5" />
                                      {isBusy ? 'Revertendo...' : 'Confirmar rollback'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setConfirmingExecId(null);
                                        setRollbackReasonDraft('');
                                      }}
                                      className="shrink-0 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F8FAFC]"
                                    >
                                      Cancelar
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmingExecId(exec.id);
                                    setRollbackReasonDraft(
                                      'Rollback acionado na trilha de auditoria.',
                                    );
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium text-[#DC2626] hover:underline"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                  Executar rollback
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Immutable Events */}
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#64748B]">
                  Eventos Imutáveis ({data.logs.length})
                </h3>

                {data.logs.length === 0 ? (
                  <p className="text-xs text-[#64748B]">
                    Nenhum evento registrado para este filtro.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {data.logs.map((entry) => {
                      const isCritical =
                        entry.event_type === 'revalidation_blocked' ||
                        entry.event_type === 'execution_failed' ||
                        entry.event_type === 'rejected';
                      const isPositive =
                        entry.event_type === 'execution_succeeded' ||
                        entry.event_type === 'approved';

                      return (
                        <div
                          key={entry.id}
                          className="rounded-md border border-[#E2E8F0] bg-white p-3.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className={`font-semibold ${
                                isCritical
                                  ? 'text-[#DC2626]'
                                  : isPositive
                                    ? 'text-[#16A34A]'
                                    : 'text-[#0F172A]'
                              }`}
                            >
                              {AUDIT_EVENT_LABELS[entry.event_type]}
                            </span>
                            <span className="font-mono text-[11px] tabular-nums text-[#64748B]">
                              {formatDateTime(entry.occurred_at)}
                            </span>
                          </div>
                          <p className="mt-1 text-[11px] text-[#475569]">
                            Ator: <span className="font-mono text-[#0F172A]">{entry.actor_id}</span>{' '}
                            · {entry.actor_role}
                          </p>
                          <pre className="mt-2 overflow-x-auto rounded border border-[#F1F5F9] bg-[#F8FAFC] p-2.5 font-mono text-[11px] text-[#475569]">
                            {JSON.stringify(entry.payload_snapshot, null, 2)}
                          </pre>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
