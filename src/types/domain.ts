export type RolloutPhase =
  | 'phase_1_simulation'
  | 'phase_2_shadow'
  | 'phase_3_semi_auto';

export type LifecyclePhase =
  | 'discovery'
  | 'organic_validation'
  | 'price_testing'
  | 'profitable'
  | 'scale';

export type AutonomyMode = 'recommend_only' | 'semi_auto' | 'auto_capped';

export type ActionType =
  | 'hold_price'
  | 'test_price_increase'
  | 'cap_price'
  | 'block_incomplete_data'
  | 'recommend_ads_test'
  | 'activate_affiliates'
  | 'pause_ads_guardrail';

export type ExecutionStatus =
  | 'pending_approval'
  | 'approved'
  | 'executed'
  | 'rejected'
  | 'failed';

export type ExecutionChannel = 'tiktok_shop_api' | 'ads_api' | 'manual_ack';

export type ExecutionState =
  | 'queued'
  | 'in_flight'
  | 'succeeded'
  | 'failed'
  | 'rolled_back';

export type AuditEventType =
  | 'decision_created'
  | 'approved'
  | 'rejected'
  | 'revalidation_blocked'
  | 'execution_started'
  | 'execution_succeeded'
  | 'execution_failed'
  | 'rollback_requested'
  | 'rollback_completed';

export interface UserProfile {
  ownerId: string;
  email: string;
  displayName: string;
  tenantId: string;
  shopId: string;
  currency: string;
  timezone: string;
  rolloutPhase: RolloutPhase;
  killSwitchActive: boolean;
  dailyFixedOverhead: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface Product {
  id: string;
  ownerId: string;
  externalSkuId: string;
  title: string;
  lifecyclePhase: LifecyclePhase;
  autonomyMode: AutonomyMode;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CostProfile {
  id: string;
  ownerId: string;
  productId: string;
  validFrom: string; // YYYY-MM-DD
  validTo: string | null; // YYYY-MM-DD or null
  unitCogs: number;
  packagingCost: number;
  fixedOverheadPerUnit: number;
  taxRate: number; // 0..1
  returnProvisionRate: number; // 0..1
  createdAt: string;
  updatedAt: string;
}

export interface DailyMetric {
  id: string;
  ownerId: string;
  productId: string;
  metricDate: string; // YYYY-MM-DD
  sourceType: 'extension' | 'official_api' | 'csv_import';
  schemaVersion: string;
  collectedAt: string;
  ordersCount: number;
  unitsSold: number;
  grossRevenue: number;
  observedPrice: number | null;
  cancellationsCount: number;
  refundsAmount: number;
  platformFeesAmount: number;
  affiliateCommAmount: number;
  visits: number | null;
  views: number | null;
  conversionRate: number | null;
  organicRevenue: number | null;
  paidRevenue: number | null;
  adSpend: number;
  stockOnHand: number | null;
  isComplete: boolean;
  missingFields: string[];
  rawPayloadHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface MathSnapshot {
  window_days: number;
  observed_price: number;
  units_sold_total: number;
  units_sold_avg_day: number;
  gross_revenue_total: number;
  ad_spend_total: number;
  effective_fee_per_unit: number;
  net_revenue_per_unit: number;
  unit_profit_before_ads: number;
  real_margin_pct: number;
  daily_net_profit_est: number;
  break_even_price: number;
  break_even_daily_units: number | null;
  max_cpa: number;
  min_roas_breakeven: number;
  target_roas_ads: number;
  price_elasticity: number | null;
  stock_days_cover: number | null;
  refund_rate_pct: number;
}

export interface GuardrailResult {
  passed: boolean;
  reasons: string[];
  forcedAction: ActionType | null;
}

export interface DecisionRun {
  id: string;
  ownerId: string;
  runDate: string;
  engineVersion: string;
  modelVersion: string | null;
  status: 'running' | 'completed' | 'failed' | 'partial';
  productsEvaluated: number;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface ProductDecision {
  id: string;
  ownerId: string;
  runId: string;
  productId: string;
  referenceDate: string;
  phaseAtDecision: LifecyclePhase;
  actionType: ActionType;
  proposedPrice: number | null;
  proposedAdBudget: number | null;
  mathSnapshot: MathSnapshot;
  guardrailsPassed: boolean;
  guardrailReasons: string[];
  rationaleText: string;
  confidenceScore: number;
  executionStatus: ExecutionStatus;
  decidedBy: string;
  approvalVersion: number;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectionReason: string | null;
  executedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionExecution {
  id: string;
  ownerId: string;
  decisionId: string;
  idempotencyKey: string;
  executionChannel: ExecutionChannel;
  actionType: ActionType;
  targetPrice: number | null;
  targetAdBudget: number | null;
  previousPrice: number | null;
  previousAdBudget: number | null;
  revalidationPassed: boolean;
  revalidationReasons: string[];
  status: ExecutionState;
  externalReferenceId: string | null;
  errorCode: string | null;
  executedBy: string;
  startedAt: string;
  finishedAt: string | null;
  rolledBackAt: string | null;
  rollbackReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionAuditLog {
  id: string;
  ownerId: string;
  decisionId: string;
  executionId: string | null;
  eventType: AuditEventType;
  actorId: string;
  actorRole: 'system_worker' | 'operator' | 'admin';
  payloadSnapshot: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
}

export interface DecisionOutcome {
  id: string;
  ownerId: string;
  decisionId: string;
  evaluationWindowDays: number;
  evaluatedAt: string;
  netProfitBefore: number;
  netProfitAfter: number;
  unitsBefore: number;
  unitsAfter: number;
  effectiveRoas: number | null;
  wasSuccessful: boolean;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutcomeDiagnostic {
  actionType: ActionType;
  totalEvaluated: number;
  wins: number;
  winRatePct: number;
  cumulativeProfitDelta: number;
  avgEffectiveRoas: number | null;
}

export interface ExtensionToken {
  id: string;
  ownerId: string;
  tenantId: string;
  shopId: string;
  label: string;
  tokenHash: string;
  tokenPrefix: string;
  scope?: string;
  graceUntil?: string | null;
  expiresAt?: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IdempotencyReceipt {
  tenantId: string;
  idempotencyKey: string;
  requestHash: string;
  responseJson: Record<string, unknown>;
  createdAt: string;
}

export interface AdPlan {
  id: string;
  ownerId: string;
  productId: string;
  title: string;
  dailyBudget: number;
  targetCpa: number;
  minRoas: number;
  targetRoas: number;
  planMarkdown: string;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  ownerId: string;
  role: 'user' | 'assistant';
  content: string;
  productId: string | null;
  createdAt: string;
}

export interface TenantStateBundle {
  profile: UserProfile;
  products: Product[];
  costProfiles: CostProfile[];
  dailyMetrics: DailyMetric[];
  decisionRuns: DecisionRun[];
  decisions: ProductDecision[];
  executions: DecisionExecution[];
  auditLogs: DecisionAuditLog[];
  outcomes: DecisionOutcome[];
  extensionTokens: ExtensionToken[];
  idempotencyReceipts: IdempotencyReceipt[];
  adPlans: AdPlan[];
  chatMessages: ChatMessage[];
}
