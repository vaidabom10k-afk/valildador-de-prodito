import type {
  ActionType,
  AuditEventType,
  AutonomyMode,
  ExecutionState,
  ExecutionStatus,
  LifecyclePhase,
  RolloutPhase,
} from '../types/domain.ts';

export function formatCurrency(value: number | null | undefined, currency = 'BRL'): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function formatPercent(ratio: number | null | undefined, decimals = 1): string {
  if (ratio == null || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(decimals)}%`;
}

export function formatNumber(value: number | null | undefined, decimals = 1): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('pt-BR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const PHASE_LABELS: Record<LifecyclePhase, string> = {
  discovery: 'Fase 1 · Descoberta',
  organic_validation: 'Fase 2 · Validação orgânica',
  price_testing: 'Fase 3 · Teste de precificação',
  profitable: 'Fase 4 · Produto lucrativo',
  scale: 'Fase 5 · Escala',
};

export const PHASE_ORDER: LifecyclePhase[] = [
  'discovery',
  'organic_validation',
  'price_testing',
  'profitable',
  'scale',
];

export const ACTION_LABELS: Record<ActionType, string> = {
  hold_price: 'Manter preço',
  test_price_increase: 'Testar aumento de preço',
  cap_price: 'Limitar preço atual',
  block_incomplete_data: 'Bloqueado por dados incompletos',
  recommend_ads_test: 'Avaliar campanha de anúncios',
  activate_affiliates: 'Ativar comissão de afiliados',
  pause_ads_guardrail: 'Pausar anúncios (trava defensiva)',
};

export const AUTONOMY_LABELS: Record<AutonomyMode, string> = {
  recommend_only: 'Somente recomendar',
  semi_auto: 'Semi-automático (aprovação)',
  auto_capped: 'Automático com teto',
};

export const ROLLOUT_LABELS: Record<RolloutPhase, string> = {
  phase_1_simulation: 'Fase 1 · Simulação e Contrato',
  phase_2_shadow: 'Fase 2 · Shadow Mode Real',
  phase_3_semi_auto: 'Fase 3 · Semi-Auto Auditado',
};

export const EXECUTION_STATUS_LABELS: Record<ExecutionStatus, string> = {
  pending_approval: 'Aguardando aprovação',
  approved: 'Aprovada (em fila)',
  executed: 'Executada',
  rejected: 'Rejeitada',
  failed: 'Falhou',
};

export const EXECUTION_STATE_LABELS: Record<ExecutionState, string> = {
  queued: 'Na fila',
  in_flight: 'Em execução',
  succeeded: 'Concluída',
  failed: 'Falhou',
  rolled_back: 'Revertida (Rollback)',
};

export const AUDIT_EVENT_LABELS: Record<AuditEventType, string> = {
  decision_created: 'Decisão criada pelo motor',
  approved: 'Aprovada pelo operador',
  rejected: 'Rejeitada pelo operador',
  revalidation_blocked: 'Bloqueada na revalidação do clique',
  execution_started: 'Execução iniciada',
  execution_succeeded: 'Execução concluída',
  execution_failed: 'Execução falhou',
  rollback_requested: 'Rollback solicitado',
  rollback_completed: 'Rollback concluído',
};

export function actionToneClass(action: ActionType): string {
  switch (action) {
    case 'test_price_increase':
    case 'recommend_ads_test':
    case 'activate_affiliates':
      return 'text-[#16A34A]';
    case 'block_incomplete_data':
    case 'pause_ads_guardrail':
      return 'text-[#DC2626]';
    default:
      return 'text-[#D97706]';
  }
}
