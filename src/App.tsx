import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Activity,
  BarChart3,
  Chrome,
  LogOut,
  Menu,
  MessageSquare,
  Package,
  ShieldCheck,
  TrendingUp,
  X,
} from 'lucide-react';
import type {
  AdPlan,
  AutonomyMode,
  ChatMessage,
  CostProfile,
  DailyMetric,
  DecisionAuditLog,
  DecisionExecution,
  DecisionOutcome,
  DecisionRun,
  ExtensionToken,
  LifecyclePhase,
  OutcomeDiagnostic,
  Product,
  ProductDecision,
  RolloutPhase,
  TenantStateBundle,
  UserProfile,
} from './types/domain.ts';
import { auth, authFetch, logOut, signInWithGoogle } from './lib/firebase.ts';
import {
  loadOrCreateUserWorkspace,
  persistAdPlanCreate,
  persistAuditLog,
  persistChatMessageCreate,
  persistCostProfileClose,
  persistCostProfileCreate,
  persistDailyMetric,
  persistDecisionApproval,
  persistDecisionCreate,
  persistDecisionExecuted,
  persistDecisionRejection,
  persistDecisionRun,
  persistExecutionCreate,
  persistExecutionUpdate,
  persistExtensionTokenCreate,
  persistExtensionTokenGraceUpdate,
  persistExtensionTokenRevoke,
  persistOutcomeCreate,
  persistOutcomeNotes,
  persistProductCreate,
  persistProductUpdate,
  persistProfileUpdate,
} from './lib/firestoreSync.ts';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { OverviewView } from './components/OverviewView.tsx';
import { ProductsView } from './components/ProductsView.tsx';
import { CalibrationView } from './components/CalibrationView.tsx';
import { AdsSimulatorView } from './components/AdsSimulatorView.tsx';
import {
  type ContractSelfTestResult,
  ExtensionView,
  type SmokeE2EResult,
} from './components/ExtensionView.tsx';
import { AiChatPanel } from './components/AiChatPanel.tsx';

type NavTab = 'overview' | 'products' | 'calibration' | 'ads' | 'extension' | 'chat';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof BarChart3 }> = [
  { id: 'overview', label: 'Central IA', icon: BarChart3 },
  { id: 'products', label: 'Produtos e Custos', icon: Package },
  { id: 'calibration', label: 'Calibração 7d', icon: Activity },
  { id: 'ads', label: 'Escala e Anúncios', icon: TrendingUp },
  { id: 'extension', label: 'Extensão Chrome', icon: Chrome },
  { id: 'chat', label: 'Chat Google AI', icon: MessageSquare },
];

interface ToastState {
  tone: 'success' | 'error' | 'info';
  text: string;
}

function AppShell() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [signingIn, setSigningIn] = useState(false);

  const [bundle, setBundle] = useState<TenantStateBundle | null>(null);
  const [diagnostics, setDiagnostics] = useState<OutcomeDiagnostic[]>([]);
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const [chatDrawerOpen, setChatDrawerOpen] = useState(false);
  const [chatProductId, setChatProductId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);

  const showToast = useCallback((tone: ToastState['tone'], text: string) => {
    setToast({ tone, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5500);
    return () => clearTimeout(timer);
  }, [toast]);

  const refreshServerState = useCallback(async () => {
    const res = await authFetch('/api/state');
    if (!res.ok) return;
    const data = (await res.json()) as {
      bundle: TenantStateBundle;
      diagnostics: OutcomeDiagnostic[];
    };
    setBundle(data.bundle);
    setDiagnostics(data.diagnostics);
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);

      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }

      if (!nextUser) {
        setBundle(null);
        setDiagnostics([]);
        return;
      }

      setLoadingWorkspace(true);
      try {
        const loaded = await loadOrCreateUserWorkspace(
          nextUser.uid,
          nextUser.email ?? '',
          nextUser.displayName ?? '',
        );
        const hydrateRes = await authFetch('/api/sync/hydrate', {
          method: 'POST',
          body: JSON.stringify(loaded),
        });
        if (!hydrateRes.ok) {
          throw new Error('Não foi possível sincronizar o painel operacional.');
        }
        const hydrated = (await hydrateRes.json()) as {
          bundle: TenantStateBundle;
          diagnostics: OutcomeDiagnostic[];
        };
        setBundle(hydrated.bundle);
        setDiagnostics(hydrated.diagnostics);

        // Abre canal SSE para refletir ingestões da extensão Chrome e workers assíncronos
        const idToken = await nextUser.getIdToken();
        const es = new EventSource(`/api/events?token=${encodeURIComponent(idToken)}`);
        eventSourceRef.current = es;

        es.addEventListener('ingest_received', (ev) => {
          void (async () => {
            try {
              const payload = JSON.parse((ev as MessageEvent).data) as {
                products?: Product[];
                metrics?: DailyMetric[];
                summary?: { processed_items?: number; quarantined_items?: number };
              };
              if (payload.products) {
                for (const p of payload.products) {
                  await persistProductCreate(nextUser.uid, p);
                }
              }
              if (payload.metrics) {
                for (const m of payload.metrics) {
                  await persistDailyMetric(nextUser.uid, m);
                }
              }
              await refreshServerState();
              const count = payload.summary?.processed_items ?? 0;
              showToast('info', `Extensão Chrome sincronizou ${count} item(ns) no contrato v1.0.0.`);
            } catch (err) {
              console.error('Failed syncing ingest_received to Firestore:', err);
            }
          })();
        });

        es.addEventListener('run_completed', (ev) => {
          void (async () => {
            try {
              const payload = JSON.parse((ev as MessageEvent).data) as {
                run?: DecisionRun;
                decisions?: ProductDecision[];
                auditLogs?: DecisionAuditLog[];
              };
              if (payload.run) await persistDecisionRun(nextUser.uid, payload.run);
              if (payload.decisions) {
                for (const d of payload.decisions) {
                  await persistDecisionCreate(nextUser.uid, d);
                }
              }
              if (payload.auditLogs) {
                for (const log of payload.auditLogs) {
                  await persistAuditLog(nextUser.uid, log);
                }
              }
              await refreshServerState();
            } catch (err) {
              console.error('Failed syncing run_completed to Firestore:', err);
            }
          })();
        });

        es.addEventListener('execution_updated', (ev) => {
          void (async () => {
            try {
              const payload = JSON.parse((ev as MessageEvent).data) as {
                decision?: ProductDecision;
                execution?: DecisionExecution;
                auditLog?: DecisionAuditLog;
              };
              if (payload.execution) await persistExecutionUpdate(nextUser.uid, payload.execution);
              if (payload.decision) await persistDecisionExecuted(nextUser.uid, payload.decision);
              if (payload.auditLog) await persistAuditLog(nextUser.uid, payload.auditLog);
              await refreshServerState();
            } catch (err) {
              console.error('Failed syncing execution_updated to Firestore:', err);
            }
          })();
        });
      } catch (err) {
        console.error('Workspace load error:', err);
        showToast(
          'error',
          err instanceof Error ? err.message : 'Erro ao carregar o painel financeiro.',
        );
      } finally {
        setLoadingWorkspace(false);
      }
    });

    return () => {
      unsubscribe();
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [refreshServerState, showToast]);

  const handleSignIn = async () => {
    setSigningIn(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Não foi possível concluir o login com Google.',
      );
    } finally {
      setSigningIn(false);
    }
  };

  const handleRunEngine = async () => {
    if (!user) return;
    setBusyAction('run_engine');
    try {
      const res = await authFetch('/api/runs/execute', {
        method: 'POST',
        body: JSON.stringify({ windowDays: 14 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao rodar motor de decisão.');

      if (data.run) await persistDecisionRun(user.uid, data.run);
      if (Array.isArray(data.decisions)) {
        for (const d of data.decisions as ProductDecision[]) {
          await persistDecisionCreate(user.uid, d);
        }
      }
      if (Array.isArray(data.auditLogs)) {
        for (const log of data.auditLogs as DecisionAuditLog[]) {
          await persistAuditLog(user.uid, log);
        }
      }
      await refreshServerState();
      showToast(
        'success',
        `Rodada concluída: ${data.decisions?.length ?? 0} produto(s) avaliados com guardrails e Google AI.`,
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao executar análise.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSeedSimulation = async () => {
    if (!user) return;
    setBusyAction('seed_simulation');
    try {
      const res = await authFetch('/api/simulation/seed', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao carregar cenários de validação.');

      for (const p of (data.addedProducts ?? []) as Product[]) {
        await persistProductCreate(user.uid, p);
      }
      for (const cp of (data.addedCosts ?? []) as CostProfile[]) {
        await persistCostProfileCreate(user.uid, cp);
      }
      for (const dm of (data.addedMetrics ?? []) as DailyMetric[]) {
        await persistDailyMetric(user.uid, dm);
      }
      if (data.addedDecision) {
        await persistDecisionCreate(user.uid, data.addedDecision as ProductDecision);
      }
      if (data.addedExecution) {
        await persistExecutionCreate(user.uid, data.addedExecution as DecisionExecution);
      }
      if (data.addedAuditLog) {
        await persistAuditLog(user.uid, data.addedAuditLog as DecisionAuditLog);
      }

      await refreshServerState();
      const addedCount = (data.addedProducts ?? []).length;
      showToast(
        'success',
        addedCount > 0
          ? `${addedCount} cenários de validação Fase 1 carregados (inclui histórico de 16 dias e decisão executada para testar calibração 7d).`
          : 'Os cenários de validação Fase 1 já estão presentes na sua conta.',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao carregar cenários.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleChangeRolloutPhase = async (phase: RolloutPhase) => {
    if (!user) return;
    setBusyAction('rollout_phase');
    try {
      const res = await authFetch('/api/shop/settings', {
        method: 'PATCH',
        body: JSON.stringify({ rolloutPhase: phase }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao alterar fase operacional.');
      await persistProfileUpdate(user.uid, { rolloutPhase: phase });
      await refreshServerState();
      showToast('info', 'Fase operacional atualizada.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao alterar fase.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleKillSwitch = async (active: boolean) => {
    if (!user) return;
    setBusyAction('kill_switch');
    try {
      const res = await authFetch('/api/shop/kill-switch', {
        method: 'POST',
        body: JSON.stringify({ active }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao acionar Kill Switch.');
      await persistProfileUpdate(user.uid, { killSwitchActive: active });
      for (const p of (data.revertedProducts ?? []) as Product[]) {
        await persistProductUpdate(user.uid, p.id, { autonomyMode: p.autonomyMode });
      }
      await refreshServerState();
      showToast(
        active ? 'error' : 'success',
        active
          ? 'Kill Switch ativado: todas as execuções foram bloqueadas e os SKUs voltaram para somente recomendar.'
          : 'Kill Switch desativado. A operação segue as regras da fase selecionada.',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro no Kill Switch.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleApproveDecision = async (
    decision: ProductDecision,
    payload: {
      mode: 'execute_now' | 'approve_only';
      proposedPrice?: number;
      proposedAdBudget?: number;
      confirmationNote: string;
    },
  ) => {
    if (!user) return;
    setBusyAction(`approve_${decision.id}`);
    try {
      const idemKey = `exec:${decision.id}:v${decision.approvalVersion}`;
      const res = await authFetch(`/v1/decisions/${decision.id}/approve`, {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({
          expected_version: decision.approvalVersion,
          mode: payload.mode,
          overrides:
            payload.proposedPrice != null || payload.proposedAdBudget != null
              ? {
                  ...(payload.proposedPrice != null
                    ? { proposed_price: payload.proposedPrice }
                    : {}),
                  ...(payload.proposedAdBudget != null
                    ? { proposed_ad_budget: payload.proposedAdBudget }
                    : {}),
                }
              : undefined,
          confirmation_note: payload.confirmationNote || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.auditLog) {
          await persistAuditLog(user.uid, data.auditLog as DecisionAuditLog);
          await refreshServerState();
        }
        const reasonStr = Array.isArray(data.reasons) ? ` (${data.reasons.join(', ')})` : '';
        throw new Error(data.message || `${data.error || 'Aprovação bloqueada'}${reasonStr}`);
      }

      if (data.decision) await persistDecisionApproval(user.uid, data.decision as ProductDecision);
      if (data.execution) await persistExecutionCreate(user.uid, data.execution as DecisionExecution);
      if (data.auditLog) await persistAuditLog(user.uid, data.auditLog as DecisionAuditLog);

      await refreshServerState();
      showToast(
        'success',
        payload.mode === 'execute_now'
          ? 'Decisão revalidada, aprovada e enfileirada para execução auditada.'
          : 'Decisão aprovada e registrada na trilha de auditoria.',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao aprovar decisão.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectDecision = async (decision: ProductDecision, reason: string) => {
    if (!user) return;
    setBusyAction(`reject_${decision.id}`);
    try {
      const res = await authFetch(`/v1/decisions/${decision.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({
          expected_version: decision.approvalVersion,
          rejection_reason: reason,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao rejeitar decisão.');

      if (data.decision) await persistDecisionRejection(user.uid, data.decision as ProductDecision);
      if (data.auditLog) await persistAuditLog(user.uid, data.auditLog as DecisionAuditLog);
      await refreshServerState();
      showToast('info', 'Decisão rejeitada com motivo salvo na auditoria.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao rejeitar decisão.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollbackExecution = async (execution: DecisionExecution, reason: string) => {
    if (!user) return;
    setBusyAction(`rollback_${execution.id}`);
    try {
      const res = await authFetch(`/v1/executions/${execution.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ rollback_reason: reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao reverter execução.');

      if (data.execution) await persistExecutionUpdate(user.uid, data.execution as DecisionExecution);
      if (Array.isArray(data.auditLogs)) {
        for (const log of data.auditLogs as DecisionAuditLog[]) {
          await persistAuditLog(user.uid, log);
        }
      }
      await refreshServerState();
      showToast('info', 'Rollback registrado com restauração dos parâmetros anteriores.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao executar rollback.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateProduct = async (input: {
    externalSkuId: string;
    title: string;
    lifecyclePhase: LifecyclePhase;
    autonomyMode: AutonomyMode;
  }) => {
    if (!user) return;
    setBusyAction('create_product');
    try {
      const res = await authFetch('/api/products', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Erro ao criar produto.');
      if (data.product) await persistProductCreate(user.uid, data.product as Product);
      await refreshServerState();
      showToast('success', `SKU ${input.externalSkuId} adicionado ao monitoramento.`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao cadastrar produto.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateProduct = async (
    productId: string,
    patch: Partial<Pick<Product, 'title' | 'lifecyclePhase' | 'autonomyMode' | 'isActive'>>,
  ) => {
    if (!user) return;
    setBusyAction(`update_product_${productId}`);
    try {
      const res = await authFetch(`/api/products/${productId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Erro ao atualizar produto.');
      await persistProductUpdate(user.uid, productId, patch);
      await refreshServerState();
      showToast('success', 'Parâmetros do produto atualizados.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao atualizar produto.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateCostProfile = async (
    productId: string,
    input: {
      validFrom: string;
      unitCogs: number;
      packagingCost: number;
      fixedOverheadPerUnit: number;
      taxRate: number;
      returnProvisionRate: number;
    },
  ) => {
    if (!user) return;
    setBusyAction(`cost_${productId}`);
    try {
      const res = await authFetch(`/api/products/${productId}/cost-profiles`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao salvar vigência de custo.');

      for (const closed of (data.closed ?? []) as CostProfile[]) {
        if (closed.validTo) {
          await persistCostProfileClose(user.uid, closed.id, closed.validTo);
        }
      }
      if (data.created) {
        await persistCostProfileCreate(user.uid, data.created as CostProfile);
      }
      await refreshServerState();
      showToast('success', `Nova vigência de custo salva a partir de ${input.validFrom}.`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao salvar custo.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleEvaluateOutcomes = async () => {
    if (!user) return;
    setBusyAction('evaluate_outcomes');
    try {
      const res = await authFetch('/api/outcomes/evaluate', {
        method: 'POST',
        body: JSON.stringify({ evaluationWindowDays: 7 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao avaliar resultados de 7 dias.');

      for (const out of (data.createdOutcomes ?? []) as DecisionOutcome[]) {
        await persistOutcomeCreate(user.uid, out);
      }
      await refreshServerState();
      showToast(
        'success',
        data.evaluated > 0
          ? `${data.evaluated} decisão(ões) avaliada(s) na janela real de 7 dias.`
          : 'Nenhuma decisão executada elegível pendente para fechamento de 7 dias.',
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao rodar avaliador.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateOutcomeNotes = async (outcomeId: string, notes: string) => {
    if (!user) return;
    setBusyAction(`outcome_note_${outcomeId}`);
    try {
      const res = await authFetch(`/api/outcomes/${outcomeId}/notes`, {
        method: 'PATCH',
        body: JSON.stringify({ notes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao salvar nota.');
      await persistOutcomeNotes(user.uid, outcomeId, notes);
      await refreshServerState();
      showToast('success', 'Nota operacional salva.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao salvar nota.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateAdPlan = async (input: {
    productId: string;
    simulatedDailyBudget: number;
    simulatedCpa: number;
    safetyMarginPct: number;
  }): Promise<AdPlan | null> => {
    if (!user) return null;
    setBusyAction('generate_ad_plan');
    try {
      const res = await authFetch('/api/ads/plan', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Erro ao gerar plano de anúncios.');
      if (data.plan) {
        await persistAdPlanCreate(user.uid, data.plan as AdPlan);
      }
      await refreshServerState();
      showToast('success', 'Plano de campanha gerado pelo Google AI e salvo na sua conta.');
      return (data.plan as AdPlan) ?? null;
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao gerar plano.');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateShopSettings = async (
    patch: Partial<Pick<UserProfile, 'shopId' | 'currency' | 'timezone' | 'dailyFixedOverhead'>>,
  ) => {
    if (!user) return;
    setBusyAction('save_shop');
    try {
      const res = await authFetch('/api/shop/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao salvar configurações da loja.');
      await persistProfileUpdate(user.uid, patch);
      await refreshServerState();
      showToast('success', 'Configurações da loja atualizadas.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao salvar loja.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateToken = async (
    label: string,
  ): Promise<{ token: ExtensionToken; rawBearerToken: string } | null> => {
    if (!user) return null;
    setBusyAction('create_token');
    try {
      const res = await authFetch('/api/extension/tokens', {
        method: 'POST',
        body: JSON.stringify({ label }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao gerar token.');
      if (data.token) {
        await persistExtensionTokenCreate(user.uid, data.token as ExtensionToken);
      }
      await refreshServerState();
      showToast('success', 'Token Bearer criado com hash SHA-256. Copie o segredo agora.');
      return { token: data.token as ExtensionToken, rawBearerToken: String(data.rawBearerToken) };
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao gerar token.');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleRotateTokens = async (options: {
    graceHours: number;
    expiresInDays: number;
    revokePreviousImmediately: boolean;
    label?: string;
  }): Promise<{
    token: ExtensionToken;
    rawBearerToken: string;
    graceUntil: string | null;
    expiresAt: string;
  } | null> => {
    if (!user || !bundle) return null;
    setBusyAction('rotate_tokens');
    try {
      const shopId = encodeURIComponent(bundle.profile.shopId);
      const res = await authFetch(`/v1/shops/${shopId}/extension-tokens/rotate`, {
        method: 'POST',
        body: JSON.stringify({
          grace_hours: options.graceHours,
          expires_in_days: options.expiresInDays,
          revoke_previous_immediately: options.revokePreviousImmediately,
          ...(options.label?.trim() ? { label: options.label.trim() } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao rotacionar tokens da extensão.');

      if (data.token) {
        await persistExtensionTokenCreate(user.uid, data.token as ExtensionToken);
      }
      for (const prev of (data.updatedPreviousTokens ?? []) as ExtensionToken[]) {
        if (prev.revokedAt) {
          await persistExtensionTokenRevoke(user.uid, prev.id, prev.revokedAt);
        } else if (prev.graceUntil) {
          await persistExtensionTokenGraceUpdate(user.uid, prev.id, prev.graceUntil);
        }
      }

      await refreshServerState();
      showToast(
        'success',
        options.revokePreviousImmediately
          ? 'Rotação concluída com revogação imediata dos tokens anteriores.'
          : `Rotação concluída com janela de graça de ${options.graceHours}h para tokens anteriores.`,
      );
      return {
        token: data.token as ExtensionToken,
        rawBearerToken: String(data.bearer_token),
        graceUntil: (data.grace_until as string | null) ?? null,
        expiresAt: String(data.expires_at),
      };
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao rotacionar tokens.');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeToken = async (tokenId: string) => {
    if (!user) return;
    setBusyAction(`revoke_${tokenId}`);
    try {
      const res = await authFetch(`/api/extension/tokens/${tokenId}/revoke`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao revogar token.');
      if (data.token?.revokedAt) {
        await persistExtensionTokenRevoke(user.uid, tokenId, String(data.token.revokedAt));
      }
      await refreshServerState();
      showToast('info', 'Token revogado com efeito imediato.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao revogar token.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadExtension = async () => {
    setBusyAction('download_extension');
    try {
      const res = await authFetch('/api/extension/download');
      if (!res.ok) throw new Error('Falha ao baixar pacote da extensão.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'validador-tiktok-shop-mv3.zip';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showToast('success', 'Download de validador-tiktok-shop-mv3.zip iniciado.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao baixar extensão.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunContractSelfTest = async (): Promise<ContractSelfTestResult | null> => {
    setBusyAction('contract_self_test');
    try {
      const res = await authFetch('/api/extension/contract-self-test', { method: 'POST' });
      const data = (await res.json()) as ContractSelfTestResult & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Falha no teste do contrato v1.0.0.');
      await refreshServerState();
      showToast(
        data.passed ? 'success' : 'error',
        data.passed
          ? 'Contrato v1.0.0 verificado: 202 Accepted → 200 duplicate_ignored → 409 Conflict.'
          : 'A verificação do contrato retornou divergência.',
      );
      return data;
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro na verificação do contrato.');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunSmokeE2E = async (): Promise<SmokeE2EResult | null> => {
    setBusyAction('smoke_e2e');
    try {
      const res = await authFetch('/api/ops/smoke-e2e', { method: 'POST' });
      const data = (await res.json()) as SmokeE2EResult & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Falha ao executar Smoke Test E2E.');
      await refreshServerState();
      showToast(
        data.passed ? 'success' : 'error',
        data.passed
          ? 'Smoke Test E2E concluído com sucesso: /healthz → 202 → 200 → 409 → /v1/reports/daily.'
          : 'Smoke Test E2E encontrou divergência em uma das etapas.',
      );
      return data;
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro no Smoke Test E2E.');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportCsvFallback = async (
    csvText: string,
    delimiter: ',' | ';' | '\t',
  ): Promise<{ imported: number; quarantined: number } | null> => {
    if (!user) return null;
    setBusyAction('csv_fallback');
    try {
      const res = await authFetch('/api/ingest/csv-fallback', {
        method: 'POST',
        body: JSON.stringify({ csvText, delimiter }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao importar contingência CSV.');

      for (const p of (data.products ?? []) as Product[]) {
        await persistProductCreate(user.uid, p);
      }
      for (const m of (data.metrics ?? []) as DailyMetric[]) {
        await persistDailyMetric(user.uid, m);
      }
      await refreshServerState();
      showToast(
        'success',
        `Contingência CSV concluída: ${data.imported} linha(s) gravada(s), ${data.quarantined} em quarentena.`,
      );
      return { imported: Number(data.imported), quarantined: Number(data.quarantined) };
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro na importação CSV.');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendChat = async (
    message: string,
    productId: string | null,
    onDelta: (chunk: string) => void,
  ) => {
    if (!user) throw new Error('Faça login para conversar com o Google AI.');
    const res = await authFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ message, productId }),
    });
    if (!res.ok || !res.body) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || 'Erro ao iniciar conversa com Google AI.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const rawEvent of parts) {
        const line = rawEvent.trim();
        if (!line.startsWith('data:')) continue;
        const payload = JSON.parse(line.slice(5).trim()) as {
          type: 'delta' | 'done' | 'error';
          text?: string;
          error?: string;
          userMessage?: ChatMessage;
          assistantMessage?: ChatMessage;
        };

        if (payload.type === 'delta' && payload.text) {
          onDelta(payload.text);
        } else if (payload.type === 'error') {
          throw new Error(payload.error || 'Erro retornado pelo Google AI.');
        } else if (payload.type === 'done') {
          if (payload.userMessage) {
            await persistChatMessageCreate(user.uid, payload.userMessage);
          }
          if (payload.assistantMessage) {
            await persistChatMessageCreate(user.uid, payload.assistantMessage);
          }
          await refreshServerState();
        }
      }
    }
  };

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F8FAFC] text-sm text-[#475569]">
        Carregando autenticação...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#F8FAFC] px-6 py-12">
        <div className="w-full max-w-md rounded-xl border border-[#E2E8F0] bg-white p-8">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-6 w-6 text-[#1D4ED8]" />
            <span className="text-xs font-semibold uppercase tracking-wider text-[#64748B]">
              TikTok Shop · Gestão Financeira
            </span>
          </div>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-[#0F172A]">
            Validador de Produtos — AI
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[#475569]">
            Motor determinístico de margem líquida, elasticidade de preço, guardrails de caixa,
            extensão Chrome MV3 e recomendações auditadas com Google AI.
          </p>

          <div className="mt-6 space-y-2 border-y border-[#E2E8F0] py-4 text-xs text-[#475569]">
            <p>1. Cálculo exato de margem real, break-even, CPA máximo e ROAS mínimo.</p>
            <p>2. Aprovação humana com revalidação no clique e trilha de auditoria imutável.</p>
            <p>3. Calibração automática de lucro real 7 dias após cada execução.</p>
          </div>

          <button
            type="button"
            onClick={() => void handleSignIn()}
            disabled={signingIn}
            className="mt-6 flex w-full items-center justify-center gap-2 rounded-md bg-[#1D4ED8] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-50"
          >
            {signingIn ? 'Conectando...' : 'Entrar com Google'}
          </button>

          {toast && (
            <p className="mt-4 text-center text-xs text-[#DC2626]">{toast.text}</p>
          )}
        </div>
      </div>
    );
  }

  if (loadingWorkspace || !bundle) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F8FAFC] text-sm text-[#475569]">
        Sincronizando relatórios financeiros e histórico operacional...
      </div>
    );
  }

  const currentNav = NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0];

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A]">
      {/* Sidebar Desktop */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-[#E2E8F0] bg-white lg:flex">
        <div className="border-b border-[#E2E8F0] px-5 py-5">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#1D4ED8]">
            TikTok Shop Intelligence
          </p>
          <p className="mt-0.5 text-base font-semibold tracking-tight text-[#0F172A]">
            Validador de Produtos
          </p>
          <p className="mt-1 font-mono text-[11px] text-[#64748B]">{bundle.profile.shopId}</p>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-4">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-[#EFF6FF] text-[#1D4ED8]'
                    : 'text-[#475569] hover:bg-[#F8FAFC] hover:text-[#0F172A]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-[#E2E8F0] px-4 py-4">
          <p className="truncate text-xs font-medium text-[#0F172A]">
            {bundle.profile.displayName}
          </p>
          <p className="truncate text-[11px] text-[#64748B]">{bundle.profile.email}</p>
          <button
            type="button"
            onClick={() => void logOut()}
            className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-[#64748B] hover:text-[#0F172A]"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sair da conta
          </button>
        </div>
      </aside>

      {/* Mobile Sidebar Overlay */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-[#0F172A]/30"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-10 flex w-64 flex-col bg-white shadow-lg">
            <div className="flex items-center justify-between border-b border-[#E2E8F0] px-5 py-4">
              <span className="text-sm font-semibold text-[#0F172A]">Validador de Produtos</span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="rounded-md p-1 text-[#64748B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 px-3 py-4">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm font-medium ${
                      isActive
                        ? 'bg-[#EFF6FF] text-[#1D4ED8]'
                        : 'text-[#475569] hover:bg-[#F8FAFC]'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-4 border-b border-[#E2E8F0] bg-white px-4 sm:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="rounded-md p-1.5 text-[#475569] hover:bg-[#F8FAFC] lg:hidden"
              aria-label="Abrir menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="hidden text-[#64748B] sm:inline">Relatórios Financeiros</span>
              <span className="hidden text-[#CBD5E1] sm:inline">/</span>
              <span className="truncate font-semibold text-[#0F172A]">{currentNav.label}</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            {bundle.profile.killSwitchActive && (
              <span className="hidden whitespace-nowrap text-xs font-semibold text-[#DC2626] sm:inline">
                Kill Switch Ativo
              </span>
            )}
            {activeTab !== 'chat' && (
              <button
                type="button"
                onClick={() => setChatDrawerOpen(true)}
                className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#F8FAFC]"
              >
                <MessageSquare className="h-3.5 w-3.5 text-[#1D4ED8]" />
                Chat Google AI
              </button>
            )}
          </div>
        </header>

        {toast && (
          <div className="border-b border-[#E2E8F0] bg-white px-4 py-2.5 sm:px-8">
            <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 text-xs">
              <span
                className={
                  toast.tone === 'error'
                    ? 'font-medium text-[#DC2626]'
                    : toast.tone === 'success'
                      ? 'font-medium text-[#16A34A]'
                      : 'font-medium text-[#1D4ED8]'
                }
              >
                {toast.text}
              </span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="shrink-0 text-[#64748B] hover:text-[#0F172A]"
              >
                Fechar
              </button>
            </div>
          </div>
        )}

        <main className="mx-auto max-w-6xl px-4 py-8 sm:px-8">
          {activeTab === 'overview' && (
            <OverviewView
              bundle={bundle}
              busyAction={busyAction}
              onRunEngine={handleRunEngine}
              onSeedSimulation={handleSeedSimulation}
              onChangeRolloutPhase={handleChangeRolloutPhase}
              onToggleKillSwitch={handleToggleKillSwitch}
              onApproveDecision={handleApproveDecision}
              onRejectDecision={handleRejectDecision}
              onRollbackExecution={handleRollbackExecution}
              onNavigate={(tab) => setActiveTab(tab as NavTab)}
              onAskAiAboutProduct={(productId) => {
                setChatProductId(productId);
                setChatDrawerOpen(true);
              }}
            />
          )}

          {activeTab === 'products' && (
            <ProductsView
              bundle={bundle}
              busyAction={busyAction}
              onCreateProduct={handleCreateProduct}
              onUpdateProduct={handleUpdateProduct}
              onCreateCostProfile={handleCreateCostProfile}
            />
          )}

          {activeTab === 'calibration' && (
            <CalibrationView
              bundle={bundle}
              diagnostics={diagnostics}
              busyAction={busyAction}
              onEvaluateOutcomes={handleEvaluateOutcomes}
              onUpdateOutcomeNotes={handleUpdateOutcomeNotes}
            />
          )}

          {activeTab === 'ads' && (
            <AdsSimulatorView
              bundle={bundle}
              busyAction={busyAction}
              onGenerateAdPlan={handleGenerateAdPlan}
            />
          )}

          {activeTab === 'extension' && (
            <ExtensionView
              bundle={bundle}
              busyAction={busyAction}
              onUpdateShopSettings={handleUpdateShopSettings}
              onCreateToken={handleCreateToken}
              onRotateTokens={handleRotateTokens}
              onRevokeToken={handleRevokeToken}
              onDownloadExtension={handleDownloadExtension}
              onRunContractSelfTest={handleRunContractSelfTest}
              onRunSmokeE2E={handleRunSmokeE2E}
              onImportCsvFallback={handleImportCsvFallback}
            />
          )}

          {activeTab === 'chat' && (
            <AiChatPanel
              mode="page"
              products={bundle.products}
              messages={bundle.chatMessages}
              selectedProductId={chatProductId}
              onSelectProductId={setChatProductId}
              onSendMessage={handleSendChat}
            />
          )}
        </main>
      </div>

      {/* Drawer lateral de Chat Google AI */}
      {chatDrawerOpen && activeTab !== 'chat' && (
        <div className="fixed inset-0 z-40 flex justify-end">
          <div
            className="fixed inset-0 bg-[#0F172A]/25"
            onClick={() => setChatDrawerOpen(false)}
          />
          <div className="relative z-10 h-full w-full max-w-lg border-l border-[#E2E8F0] bg-white shadow-xl">
            <AiChatPanel
              mode="drawer"
              products={bundle.products}
              messages={bundle.chatMessages}
              selectedProductId={chatProductId}
              onSelectProductId={setChatProductId}
              onSendMessage={handleSendChat}
              onClose={() => setChatDrawerOpen(false)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppShell />
    </ErrorBoundary>
  );
}
