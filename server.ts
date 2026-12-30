import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { z } from 'zod';
import { adminAuth } from './src/lib/firebase-admin.ts';
import {
  buildAllowedActions,
  clampBudgetCandidate,
  clampPriceCandidate,
  computeMathSnapshot,
  evaluateGuardrails,
  GUARDRAIL_CONFIG,
  inferSuggestedPhase,
  LlmDecisionSchema,
} from './src/server/decisionEngine.ts';
import { buildChromeExtensionZip } from './src/server/extensionPackager.ts';
import { buildPhase1ValidationFixtures } from './src/server/fixtures.ts';
import {
  buildOperationContextForChat,
  GEMINI_MODEL,
  geminiDecisionClient,
  generateAdCampaignPlan,
  streamAdvisorChat,
} from './src/server/geminiService.ts';
import {
  computeOutcomeDiagnostics,
  evaluatePendingOutcomes,
  findCostForDate,
} from './src/server/outcomeEvaluator.ts';
import {
  assertSafeWebhookUrl,
  buildDailyWebhookPayload,
  dispatchDailyReportWebhook,
  signHmacSha256,
  type WebhookDeliveryRecord,
} from './src/server/dailyReportWebhook.ts';
import { importMetricsCsvFallback } from './src/server/csvMetricsImporter.ts';
import { MockExternalConnectors } from './src/connectors/mockExternalConnectors.ts';
import { computeHistoricalPriorsFromRecords } from './src/analytics/historicalPriors.ts';
import { computeFeeReconciliationReport } from './src/analytics/feeReconciliation.ts';
import { computeConnectorHealthSnapshot } from './src/analytics/connectorHealth.ts';
import { evaluateWebhookFailureAlert } from './src/server/webhookFailureAlert.ts';
import {
  approveDecisionRateLimit,
  rotateTokenRateLimit,
} from './src/server/sensitiveRateLimits.ts';
import { HMAC_ROTATION_POLICY } from './src/middleware/verifyWebhookHmac.ts';
import { reapStuckExecutionsInStore } from './src/workers/stuckExecutionReaper.ts';
import { makeSafeId, sha256Hex, store, timingSafeEqualHex } from './src/server/store.ts';
import type {
  ActionType,
  AuditEventType,
  DecisionExecution,
  DecisionRun,
  ExtensionToken,
  ProductDecision,
} from './src/types/domain.ts';

interface TenantWebhookConfig {
  webhookUrl: string;
  keyId: string;
  signingSecret: string;
  previousKeyId?: string | null;
  previousSigningSecret?: string | null;
  previousSecretGraceUntil?: string | null;
  enabled: boolean;
}

function generateWebhookKeyId(): string {
  const ym = new Date().toISOString().slice(0, 7).replace('-', '_');
  return `key_${ym}_${crypto.randomBytes(2).toString('hex')}`;
}

const tenantWebhooks = new Map<string, TenantWebhookConfig>();
const tenantWebhookDeliveries = new Map<string, WebhookDeliveryRecord[]>();

function getEffectiveWebhookConfig(ownerId: string): TenantWebhookConfig | null {
  const custom = tenantWebhooks.get(ownerId);
  if (custom) return custom;
  if (process.env.DAILY_REPORT_WEBHOOK_URL && process.env.DAILY_REPORT_WEBHOOK_SECRET) {
    return {
      webhookUrl: process.env.DAILY_REPORT_WEBHOOK_URL,
      keyId: process.env.DAILY_REPORT_WEBHOOK_KEY_ID || 'key_env_primary',
      signingSecret: process.env.DAILY_REPORT_WEBHOOK_SECRET,
      enabled: true,
    };
  }
  return null;
}

function recordWebhookDelivery(ownerId: string, record: WebhookDeliveryRecord) {
  const list = tenantWebhookDeliveries.get(ownerId) ?? [];
  list.unshift(record);
  tenantWebhookDeliveries.set(ownerId, list.slice(0, 30));
}

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
  user?: DecodedIdToken;
  operatorUid?: string;
  operatorActorId?: string;
}

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 120;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function rateLimitMiddleware(req: RawBodyRequest, res: Response, next: NextFunction) {
  const now = Date.now();
  const auth = req.headers.authorization;
  const key = auth?.startsWith('Bearer ')
    ? `tok:${sha256Hex(auth.slice(7).trim()).slice(0, 16)}`
    : `ip:${req.ip || 'unknown'}`;

  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(key, bucket);
  } else {
    bucket.count += 1;
  }

  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }

  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({
      error: 'rate_limit_exceeded',
      retry_after_seconds: retryAfter,
    });
    return;
  }
  next();
}

const IngestItemSchema = z.object({
  external_sku_id: z.string().min(1).max(128),
  product_title: z.string().min(1).max(240).optional(),
  observed_price: z.number().nonnegative().nullable().optional(),
  orders_count: z.number().int().nonnegative().default(0),
  units_sold: z.number().int().nonnegative().default(0),
  gross_revenue: z.number().nonnegative().default(0),
  cancellations_count: z.number().int().nonnegative().default(0),
  refunds_amount: z.number().nonnegative().default(0),
  platform_fees_amount: z.number().nonnegative().nullable().optional(),
  affiliate_comm_amount: z.number().nonnegative().nullable().optional(),
  visits: z.number().int().nonnegative().nullable().optional(),
  views: z.number().int().nonnegative().nullable().optional(),
  conversion_rate: z.number().nullable().optional(),
  traffic_split: z
    .object({
      organic_revenue: z.number().nonnegative().nullable().optional(),
      paid_revenue: z.number().nonnegative().nullable().optional(),
      ad_spend: z.number().nonnegative().default(0),
      attribution_complete: z.boolean().default(false),
    })
    .optional(),
  stock_on_hand: z.number().int().nonnegative().nullable().optional(),
  field_flags: z
    .object({
      missing_fields: z.array(z.string().max(64)).max(30).default([]),
      estimated_fields: z.array(z.string().max(64)).max(30).default([]),
    })
    .default({ missing_fields: [], estimated_fields: [] }),
});

const IngestPayloadSchema = z.object({
  contract_version: z.string().regex(/^1\.\d+\.\d+$/, 'Unsupported major contract version'),
  ingestion_id: z.string().uuid(),
  sent_at: z.string().datetime({ offset: true }),
  source: z.object({
    source_type: z.enum(['extension', 'official_api', 'csv_import']),
    capture_method: z.string().min(1).max(80),
    extension_build: z.string().min(1).max(32).optional(),
    page_url_hash: z.string().max(128).optional(),
  }),
  shop: z.object({
    tenant_id: z.string().min(1).max(128),
    shop_id: z.string().min(1).max(128),
    currency: z.string().length(3),
    timezone: z.string().min(1).max(64),
  }),
  window: z.object({
    metric_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    collected_at: z.string().datetime({ offset: true }),
    is_partial_day: z.boolean().default(false),
  }),
  items: z.array(IngestItemSchema).min(1).max(100),
});

const ApproveBodySchema = z.object({
  expected_version: z.number().int().positive(),
  mode: z.enum(['execute_now', 'approve_only']).default('execute_now'),
  overrides: z
    .object({
      proposed_price: z.number().positive().optional(),
      proposed_ad_budget: z.number().nonnegative().optional(),
    })
    .optional(),
  confirmation_note: z.string().max(500).optional(),
});

const RejectBodySchema = z
  .object({
    expected_version: z.number().int().positive(),
    reason: z.string().min(5).max(1000).optional(),
    rejection_reason: z.string().min(5).max(1000).optional(),
  })
  .refine((v) => Boolean(v.reason || v.rejection_reason), {
    message: 'reason or rejection_reason is required',
  });

const RollbackBodySchema = z
  .object({
    reason: z.string().min(5).max(1000).optional(),
    rollback_reason: z.string().min(5).max(1000).optional(),
  })
  .refine((v) => Boolean(v.reason || v.rollback_reason), {
    message: 'reason or rollback_reason is required',
  });

const DailyReportQuerySchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  phase: z
    .enum(['discovery', 'organic_validation', 'price_testing', 'profitable', 'scale'])
    .optional(),
  status: z
    .enum(['pending_approval', 'approved', 'executed', 'rejected', 'failed'])
    .optional(),
  only_blocked: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

function evaluateCompleteness(item: z.infer<typeof IngestItemSchema>) {
  const missing = new Set<string>(item.field_flags.missing_fields);
  if (item.observed_price == null) missing.add('observed_price');
  if (item.platform_fees_amount == null) missing.add('platform_fees_amount');
  if (item.affiliate_comm_amount == null) missing.add('affiliate_comm_amount');
  if (item.stock_on_hand == null) missing.add('stock_on_hand');

  const hasEstimatedCritical = item.field_flags.estimated_fields.some((f) =>
    ['platform_fees_amount', 'affiliate_comm_amount', 'gross_revenue'].includes(f),
  );

  const isComplete = missing.size === 0 && !hasEstimatedCritical;
  const engineLock = !isComplete ? 'block_incomplete_data' : null;
  return {
    isComplete,
    missingFields: Array.from(missing),
    engineLock,
  };
}

async function requireFirebaseAuth(req: RawBodyRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Missing token' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: Empty token' });
    return;
  }
  try {
    req.user = await adminAuth.verifyIdToken(token);
    req.operatorUid = req.user.uid;
    req.operatorActorId = req.user.email ?? req.user.uid;
    store.getOrCreateTenant(req.user.uid, req.user.email ?? '', req.user.name ?? '');
    next();
  } catch (err) {
    console.error('Firebase token verification error:', err);
    res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
}

async function requireOperatorOrTokenAuth(
  req: RawBodyRequest,
  res: Response,
  next: NextFunction,
) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Missing token' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: Empty token' });
    return;
  }

  // 1. Verifica token revogável de automação/extensão vinculado ao proprietário
  const extAuth = store.verifyExtensionBearer(token);
  if (extAuth) {
    req.operatorUid = extAuth.ownerId;
    const rawActor = req.headers['x-actor-id'];
    req.operatorActorId =
      typeof rawActor === 'string' && rawActor.trim().length > 0
        ? rawActor.trim().slice(0, 128)
        : `token:${extAuth.tokenId}`;
    next();
    return;
  }

  // 2. Verifica Firebase ID Token do operador autenticado
  try {
    req.user = await adminAuth.verifyIdToken(token);
    req.operatorUid = req.user.uid;
    req.operatorActorId = req.user.email ?? req.user.uid;
    store.getOrCreateTenant(req.user.uid, req.user.email ?? '', req.user.name ?? '');
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
}

async function runDecisionWorkerForOwner(
  ownerId: string,
  params: { runDate: string; windowDays?: number; productIds?: string[] },
): Promise<{
  run: DecisionRun;
  decisions: ProductDecision[];
  auditLogs: ReturnType<typeof store.addAuditLog>[];
}> {
  const bundle = store.getBundle(ownerId);
  if (!bundle) {
    throw new Error('Tenant not initialized');
  }
  const windowDays = params.windowDays ?? 14;
  const startedAt = new Date().toISOString();
  const run: DecisionRun = {
    id: makeSafeId('run'),
    ownerId,
    runDate: params.runDate,
    engineVersion: 'engine-1.0.0',
    modelVersion: GEMINI_MODEL,
    status: 'running',
    productsEvaluated: 0,
    startedAt,
    finishedAt: null,
    createdAt: startedAt,
  };
  store.recordRun(ownerId, run);

  const diagnostics = computeOutcomeDiagnostics(bundle.decisions, bundle.outcomes);
  const cutoffDate = new Date(`${params.runDate}T00:00:00.000Z`);
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - windowDays);
  const minDateStr = cutoffDate.toISOString().slice(0, 10);

  const targetProducts = bundle.products.filter(
    (p) => p.isActive && (!params.productIds || params.productIds.includes(p.id)),
  );

  const createdDecisions: ProductDecision[] = [];
  const createdLogs: ReturnType<typeof store.addAuditLog>[] = [];
  let hadPartialError = false;

  for (const product of targetProducts) {
    const productMetrics = bundle.dailyMetrics
      .filter(
        (m) =>
          m.productId === product.id &&
          m.metricDate <= params.runDate &&
          m.metricDate > minDateStr,
      )
      .sort((a, b) => a.metricDate.localeCompare(b.metricDate));

    if (productMetrics.length === 0) continue;

    const cost = findCostForDate(bundle.costProfiles, product.id, params.runDate);
    const snapshot = computeMathSnapshot(
      productMetrics,
      cost,
      bundle.profile.dailyFixedOverhead,
    );
    const guardrails = evaluateGuardrails(productMetrics, cost, snapshot);

    let actionType: ActionType;
    let proposedPrice: number | null = null;
    let proposedAdBudget: number | null = null;
    let rationaleText: string;
    let confidenceScore = 0.5;

    if (guardrails.forcedAction) {
      actionType = guardrails.forcedAction;
      rationaleText =
        actionType === 'pause_ads_guardrail'
          ? `Trava defensiva automática acionada (${guardrails.reasons.join(', ')}). Recomenda-se pausar tráfego pago imediatamente até normalizar reembolsos e margem.`
          : `Bloqueio determinístico por guardrails: ${guardrails.reasons.join(', ')}. Complete os custos vigentes e o histórico diário antes de alterar preço ou anunciar.`;
      confidenceScore = 1.0;
    } else {
      const allowedActions = buildAllowedActions(snapshot);
      try {
        const rawLlm = await geminiDecisionClient.decide({
          productId: product.id,
          externalSkuId: product.externalSkuId,
          productTitle: product.title,
          phase: product.lifecyclePhase,
          autonomyMode: product.autonomyMode,
          allowedActions,
          snapshot,
          guardrailReasons: guardrails.reasons,
          diagnostics,
        });
        const parsed = LlmDecisionSchema.safeParse(rawLlm);
        if (!parsed.success || !allowedActions.includes(parsed.data.action_type)) {
          actionType = 'hold_price';
          rationaleText =
            'Fallback determinístico: resposta do LLM fora do schema ou fora das ações permitidas pelos guardrails.';
          confidenceScore = 0.4;
        } else {
          actionType = parsed.data.action_type;
          confidenceScore = parsed.data.confidence_score;
          rationaleText = parsed.data.rationale_text;
          if (actionType === 'test_price_increase') {
            proposedPrice = clampPriceCandidate(parsed.data.proposed_price, snapshot);
          }
          if (actionType === 'recommend_ads_test') {
            proposedAdBudget = clampBudgetCandidate(parsed.data.proposed_ad_budget, snapshot);
          }
        }
      } catch (err) {
        hadPartialError = true;
        console.error(`Gemini decision failed for SKU ${product.externalSkuId}:`, err);
        actionType = 'hold_price';
        rationaleText =
          'Fallback determinístico: falha na consulta ao Google AI nesta rodada; preço mantido por segurança até próxima execução.';
        confidenceScore = 0.4;
      }
    }

    const suggestedPhase = inferSuggestedPhase(product, snapshot);
    if (suggestedPhase !== product.lifecyclePhase && guardrails.forcedAction !== 'block_incomplete_data') {
      product.lifecyclePhase = suggestedPhase;
      product.updatedAt = new Date().toISOString();
    }

    const now = new Date().toISOString();
    const decision: ProductDecision = {
      id: makeSafeId('dec'),
      ownerId,
      runId: run.id,
      productId: product.id,
      referenceDate: params.runDate,
      phaseAtDecision: product.lifecyclePhase,
      actionType,
      proposedPrice,
      proposedAdBudget,
      mathSnapshot: snapshot,
      guardrailsPassed: guardrails.passed,
      guardrailReasons: guardrails.reasons,
      rationaleText,
      confidenceScore,
      executionStatus: 'pending_approval',
      decidedBy: 'ai_engine',
      approvalVersion: 1,
      approvedBy: null,
      approvedAt: null,
      rejectionReason: null,
      executedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    store.recordDecision(ownerId, decision);
    createdDecisions.push(decision);

    const log = store.addAuditLog(ownerId, {
      decisionId: decision.id,
      executionId: null,
      eventType: 'decision_created',
      actorId: 'decision_engine_worker',
      actorRole: 'system_worker',
      payloadSnapshot: {
        action_type: decision.actionType,
        guardrails_passed: decision.guardrailsPassed,
        guardrail_reasons: decision.guardrailReasons,
        proposed_price: decision.proposedPrice,
        proposed_ad_budget: decision.proposedAdBudget,
        confidence_score: decision.confidenceScore,
      },
      occurredAt: now,
    });
    createdLogs.push(log);

    run.productsEvaluated += 1;
  }

  run.status = hadPartialError ? 'partial' : 'completed';
  run.finishedAt = new Date().toISOString();

  store.emit(ownerId, 'run_completed', {
    run,
    decisions: createdDecisions,
    auditLogs: createdLogs,
  });

  // Disparo assíncrono do alerta diário via webhook HMAC-SHA256 quando configurado
  const webhookCfg = getEffectiveWebhookConfig(ownerId);
  if (webhookCfg && webhookCfg.enabled && webhookCfg.webhookUrl && webhookCfg.signingSecret) {
    void dispatchDailyReportWebhook(
      {
        webhookUrl: webhookCfg.webhookUrl,
        signingSecret: webhookCfg.signingSecret,
      },
      {
        run,
        decisions: bundle.decisions,
        dashboardUrl: process.env.APP_URL || null,
      },
    )
      .then((delivery) => recordWebhookDelivery(ownerId, delivery))
      .catch((err) => {
        console.error('Daily report webhook dispatch error:', err);
      });
  }

  return { run, decisions: createdDecisions, auditLogs: createdLogs };
}

function enqueuePostCommitDecisionWorker(ownerId: string, metricDate: string, productIds: string[]) {
  setImmediate(() => {
    runDecisionWorkerForOwner(ownerId, { runDate: metricDate, productIds }).catch((err) => {
      console.error('Async post-commit decision worker error:', err);
    });
  });
}

const externalConnectors = new MockExternalConnectors({ latencyMs: 120 });

function enqueueAsyncExecution(ownerId: string, executionId: string) {
  setTimeout(async () => {
    const bundle = store.getBundle(ownerId);
    if (!bundle) return;
    const exec = bundle.executions.find((e) => e.id === executionId);
    if (!exec || exec.status !== 'queued') return;
    const dec = bundle.decisions.find((d) => d.id === exec.decisionId);
    if (!dec) return;

    const startIso = new Date().toISOString();
    exec.status = 'in_flight';
    exec.updatedAt = startIso;
    store.addAuditLog(ownerId, {
      decisionId: dec.id,
      executionId: exec.id,
      eventType: 'execution_started',
      actorId: 'execution_worker',
      actorRole: 'system_worker',
      payloadSnapshot: {
        channel: exec.executionChannel,
        target_price: exec.targetPrice,
        target_ad_budget: exec.targetAdBudget,
      },
      occurredAt: startIso,
    });

    try {
      let externalReferenceId = `ACK-${exec.id.slice(-8).toUpperCase()}`;
      if (exec.executionChannel === 'tiktok_shop_api' && exec.targetPrice != null) {
        const res = await externalConnectors.updateShopPrice({
          productId: dec.productId,
          targetPrice: exec.targetPrice,
          idempotencyKey: exec.idempotencyKey,
        });
        externalReferenceId = res.externalReferenceId;
      } else if (exec.executionChannel === 'ads_api') {
        const res = await externalConnectors.updateAdsBudget({
          productId: dec.productId,
          actionType: exec.actionType,
          targetAdBudget: exec.targetAdBudget,
          idempotencyKey: exec.idempotencyKey,
        });
        externalReferenceId = res.externalReferenceId;
      }

      const finishIso = new Date().toISOString();
      exec.status = 'succeeded';
      exec.finishedAt = finishIso;
      exec.updatedAt = finishIso;
      exec.externalReferenceId = externalReferenceId;

      dec.executionStatus = 'executed';
      dec.executedAt = finishIso;
      dec.updatedAt = finishIso;

      const finishedLog = store.addAuditLog(ownerId, {
        decisionId: dec.id,
        executionId: exec.id,
        eventType: 'execution_succeeded',
        actorId: 'execution_worker',
        actorRole: 'system_worker',
        payloadSnapshot: {
          external_reference_id: exec.externalReferenceId,
          channel: exec.executionChannel,
          target_price: exec.targetPrice,
          target_ad_budget: exec.targetAdBudget,
        },
        occurredAt: finishIso,
      });

      store.emit(ownerId, 'execution_updated', {
        decision: dec,
        execution: exec,
        auditLog: finishedLog,
      });
    } catch (err) {
      const failIso = new Date().toISOString();
      const errCode = err instanceof Error ? err.message.slice(0, 120) : 'external_connector_failed';
      exec.status = 'failed';
      exec.errorCode = errCode;
      exec.finishedAt = failIso;
      exec.updatedAt = failIso;

      dec.executionStatus = 'failed';
      dec.updatedAt = failIso;

      const failedLog = store.addAuditLog(ownerId, {
        decisionId: dec.id,
        executionId: exec.id,
        eventType: 'execution_failed',
        actorId: 'execution_worker',
        actorRole: 'system_worker',
        payloadSnapshot: {
          error_code: errCode,
          channel: exec.executionChannel,
        },
        occurredAt: failIso,
      });

      store.emit(ownerId, 'execution_updated', {
        decision: dec,
        execution: exec,
        auditLog: failedLog,
      });
    }
  }, 250);
}

async function bootstrap() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );

  const configuredOrigins = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const allowExtensionOrigin = process.env.ALLOW_EXTENSION_ORIGIN !== 'false';

  // CORS restrito para rotas /v1 (dashboard, origens configuradas e extensões Chrome — nunca '*')
  app.use('/v1', (req, res, next) => {
    const origin = req.headers.origin;
    const hostOrigin = `${req.protocol}://${req.get('host')}`;
    const isAllowed =
      origin &&
      (origin === hostOrigin ||
        configuredOrigins.includes(origin) ||
        (allowExtensionOrigin && origin.startsWith('chrome-extension://')));
    if (isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Idempotency-Key, X-Contract-Version, X-Extension-Build, X-Content-SHA256, X-Actor-Id',
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use('/v1', rateLimitMiddleware);
  app.use('/api', rateLimitMiddleware);

  // Healthcheck operacional
  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // =========================================================================
  // 1. INGESTÃO v1.0.0 — POST /v1/ingest/tiktok-shop/daily-metrics
  // =========================================================================
  app.post('/v1/ingest/tiktok-shop/daily-metrics', (req: RawBodyRequest, res: Response) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'missing_bearer_token' });
      return;
    }
    const rawToken = authHeader.slice('Bearer '.length).trim();
    const auth = store.verifyExtensionBearer(rawToken);
    if (!auth) {
      res.status(403).json({ error: 'invalid_or_expired_token' });
      return;
    }

    const idempotencyKey = req.headers['idempotency-key'];
    const contractHeader = req.headers['x-contract-version'];
    const contentSha256Header = req.headers['x-content-sha256'];

    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8) {
      res.status(400).json({ error: 'missing_idempotency_key' });
      return;
    }
    if (typeof contractHeader !== 'string' || !/^1\.\d+\.\d+$/.test(contractHeader)) {
      res.status(426).json({ error: 'unsupported_contract_version' });
      return;
    }
    if (!req.rawBody || typeof contentSha256Header !== 'string') {
      res.status(400).json({ error: 'missing_content_sha256' });
      return;
    }

    const computedBodyHash = sha256Hex(req.rawBody);
    if (!timingSafeEqualHex(computedBodyHash, contentSha256Header)) {
      res.status(422).json({
        error: 'sha256_mismatch',
        expected: computedBodyHash,
      });
      return;
    }

    const parsed = IngestPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'invalid_payload',
        issues: parsed.error.issues,
      });
      return;
    }
    const payload = parsed.data;

    if (payload.contract_version !== contractHeader) {
      res.status(422).json({ error: 'contract_version_header_mismatch' });
      return;
    }
    if (payload.shop.tenant_id !== auth.tenantId || payload.shop.shop_id !== auth.shopId) {
      res.status(403).json({ error: 'shop_scope_mismatch' });
      return;
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    if (payload.window.metric_date > todayStr) {
      res.status(422).json({ error: 'metric_date_in_future' });
      return;
    }

    const existingReceipt = store.findIdempotencyReceipt(
      auth.ownerId,
      auth.tenantId,
      idempotencyKey,
    );
    if (existingReceipt) {
      if (existingReceipt.requestHash === computedBodyHash) {
        res.status(200).json({
          ...existingReceipt.responseJson,
          status: 'duplicate_ignored',
        });
        return;
      }
      res.status(409).json({
        error: 'idempotency_key_payload_conflict',
        idempotency_key: idempotencyKey,
      });
      return;
    }

    const results: Array<{
      external_sku_id: string;
      record_status: 'upserted';
      is_complete: boolean;
      missing_fields: string[];
      engine_lock: string | null;
    }> = [];

    const upsertedProducts = [];
    const upsertedMetrics = [];
    const touchedProductIds: string[] = [];
    let quarantinedCount = 0;

    for (const item of payload.items) {
      const { product } = store.upsertProductBySku(
        auth.ownerId,
        item.external_sku_id,
        item.product_title,
      );
      upsertedProducts.push(product);
      touchedProductIds.push(product.id);

      const { isComplete, missingFields, engineLock } = evaluateCompleteness(item);
      if (!isComplete) quarantinedCount += 1;

      const rawItemHash = sha256Hex(
        JSON.stringify({
          tenant_id: auth.tenantId,
          shop_id: auth.shopId,
          metric_date: payload.window.metric_date,
          source_type: payload.source.source_type,
          item,
        }),
      );

      const metric = store.upsertDailyMetricCoalesce(auth.ownerId, {
        ownerId: auth.ownerId,
        productId: product.id,
        metricDate: payload.window.metric_date,
        sourceType: payload.source.source_type,
        schemaVersion: payload.contract_version,
        collectedAt: payload.window.collected_at,
        ordersCount: item.orders_count,
        unitsSold: item.units_sold,
        grossRevenue: item.gross_revenue,
        observedPrice: item.observed_price ?? null,
        cancellationsCount: item.cancellations_count,
        refundsAmount: item.refunds_amount,
        platformFeesAmount: item.platform_fees_amount ?? 0,
        affiliateCommAmount: item.affiliate_comm_amount ?? 0,
        visits: item.visits ?? null,
        views: item.views ?? null,
        conversionRate: item.conversion_rate ?? null,
        organicRevenue: item.traffic_split?.organic_revenue ?? null,
        paidRevenue: item.traffic_split?.paid_revenue ?? null,
        adSpend: item.traffic_split?.ad_spend ?? 0,
        stockOnHand: item.stock_on_hand ?? null,
        isComplete,
        missingFields,
        rawPayloadHash: rawItemHash,
      });
      upsertedMetrics.push(metric);

      results.push({
        external_sku_id: item.external_sku_id,
        record_status: 'upserted',
        is_complete: isComplete,
        missing_fields: missingFields,
        engine_lock: engineLock,
      });
    }

    const responseBody = {
      ingestion_id: payload.ingestion_id,
      status: quarantinedCount > 0 ? 'accepted_with_warnings' : 'accepted',
      processed_items: results.length,
      quarantined_items: quarantinedCount,
      results,
    };

    store.saveIdempotencyReceipt(auth.ownerId, {
      tenantId: auth.tenantId,
      idempotencyKey,
      requestHash: computedBodyHash,
      responseJson: responseBody,
      createdAt: new Date().toISOString(),
    });

    store.emit(auth.ownerId, 'ingest_received', {
      products: upsertedProducts,
      metrics: upsertedMetrics,
      summary: responseBody,
    });

    enqueuePostCommitDecisionWorker(auth.ownerId, payload.window.metric_date, touchedProductIds);

    res.status(202).json(responseBody);
  });

  // =========================================================================
  // 1A. IMPORTAÇÃO CSV/TSV DE CONTINGÊNCIA — POST /v1/imports/csv
  // =========================================================================
  const CsvImportV1Schema = z.object({
    batch_id: z.string().uuid().optional(),
    delimiter: z.enum([',', ';', '\t']).default(','),
    csv_content: z.string().min(10).max(2_000_000), // ~2 MB
  });

  app.post('/v1/imports/csv', requireOperatorOrTokenAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.operatorUid!;
    const bundle = store.getBundle(uid);
    if (!bundle) {
      res.status(403).json({ error: 'tenant_not_initialized' });
      return;
    }

    const parsed = CsvImportV1Schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_csv_request', issues: parsed.error.issues });
      return;
    }

    const batchId = parsed.data.batch_id ?? crypto.randomUUID();

    try {
      const summary = importMetricsCsvFallback(uid, {
        csvText: parsed.data.csv_content,
        delimiter: parsed.data.delimiter,
      });

      if (summary.imported === 0) {
        res.status(422).json({
          error: 'no_valid_csv_rows',
          batch_id: batchId,
        });
        return;
      }

      store.emit(uid, 'ingest_received', {
        products: summary.products,
        metrics: summary.metrics,
        summary: {
          processed_items: summary.imported,
          quarantined_items: summary.quarantined,
        },
      });

      if (summary.latestDate && summary.products.length > 0) {
        enqueuePostCommitDecisionWorker(
          uid,
          summary.latestDate,
          summary.products.map((p) => p.id),
        );
      }

      res.status(202).json({
        batch_id: batchId,
        tenant_id: bundle.profile.tenantId,
        shop_id: bundle.profile.shopId,
        source_type: 'csv_import',
        status: summary.quarantined > 0 ? 'accepted_with_warnings' : 'accepted',
        imported: summary.imported,
        quarantined: summary.quarantined,
      });
    } catch (err) {
      console.error('csv_import_failed:', err);
      res.status(500).json({ error: 'internal_csv_import_error' });
    }
  });

  // =========================================================================
  // 1B. RELATÓRIO DIÁRIO — GET /v1/reports/daily
  // =========================================================================
  app.get('/v1/reports/daily', requireOperatorOrTokenAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.operatorUid!;
    const parsed = DailyReportQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_query_params', issues: parsed.error.issues });
      return;
    }
    const { date, phase, status, only_blocked } = parsed.data;
    const bundle = store.getBundle(uid);
    if (!bundle) {
      res.status(404).json({ error: 'report_not_found' });
      return;
    }

    const matchingRuns = date
      ? bundle.decisionRuns.filter((r) => r.runDate === date)
      : bundle.decisionRuns.filter((r) => r.status === 'completed' || r.status === 'partial');

    const run = matchingRuns.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    if (!run) {
      res.status(404).json({ error: 'report_not_found' });
      return;
    }

    const productMap = new Map(bundle.products.map((p) => [p.id, p]));
    const actionPriority: Record<ActionType, number> = {
      pause_ads_guardrail: 1,
      block_incomplete_data: 2,
      test_price_increase: 3,
      recommend_ads_test: 4,
      activate_affiliates: 5,
      cap_price: 6,
      hold_price: 7,
    };

    const filteredDecisions = bundle.decisions
      .filter((d) => {
        if (d.runId !== run.id) return false;
        const p = productMap.get(d.productId);
        if (!p) return false;
        if (phase && p.lifecyclePhase !== phase) return false;
        if (status && d.executionStatus !== status) return false;
        if (only_blocked === true && d.guardrailsPassed) return false;
        return true;
      })
      .sort((a, b) => {
        const pa = actionPriority[a.actionType] ?? 9;
        const pb = actionPriority[b.actionType] ?? 9;
        if (pa !== pb) return pa - pb;
        return (b.confidenceScore ?? 0) - (a.confidenceScore ?? 0);
      });

    const cards = filteredDecisions.map((d) => {
      const p = productMap.get(d.productId)!;
      const allowedUiActions =
        d.executionStatus === 'pending_approval' && d.guardrailsPassed
          ? ['approve', 'override_and_approve', 'reject']
          : d.executionStatus === 'pending_approval'
            ? ['reject']
            : [];

      return {
        decision_id: d.id,
        approval_version: d.approvalVersion,
        product_id: p.id,
        external_sku_id: p.externalSkuId,
        product_title: p.title,
        lifecycle_phase: p.lifecyclePhase,
        autonomy_mode: p.autonomyMode,
        action_type: d.actionType,
        execution_status: d.executionStatus,
        proposed_price: d.proposedPrice,
        proposed_ad_budget: d.proposedAdBudget,
        confidence_score: d.confidenceScore,
        guardrails_passed: d.guardrailsPassed,
        guardrail_reasons: d.guardrailReasons,
        rationale_text: d.rationaleText,
        math_snapshot: d.mathSnapshot,
        allowed_ui_actions: allowedUiActions,
      };
    });

    const lastSyncDate =
      bundle.dailyMetrics
        .map((m) => m.metricDate)
        .sort()
        .slice(-1)[0] ?? null;

    const estimatedDailyNetProfit = cards.reduce(
      (acc, c) => acc + (Number.isFinite(c.math_snapshot.daily_net_profit_est) ? c.math_snapshot.daily_net_profit_est : 0),
      0,
    );

    res.status(200).json({
      report_date: run.runDate,
      run: {
        run_id: run.id,
        engine_version: run.engineVersion,
        status: run.status,
        finished_at: run.finishedAt,
      },
      summary: {
        products_monitored: cards.length,
        pending_approvals: cards.filter((c) => c.execution_status === 'pending_approval').length,
        blocked_by_guardrails: cards.filter((c) => !c.guardrails_passed).length,
        potential_scale: cards.filter((c) => c.action_type === 'recommend_ads_test').length,
        estimated_daily_net_profit: Math.round(estimatedDailyNetProfit * 100) / 100,
        extension_health: {
          last_sync_date: lastSyncDate,
          status: lastSyncDate ? 'healthy' : 'no_data',
        },
      },
      cards,
    });
  });

  // =========================================================================
  // 2. FASE 3 — APROVAÇÃO, REJEIÇÃO E ROLLBACK COM REVALIDAÇÃO E AUDIT LOG
  // =========================================================================
  app.post(
    '/v1/decisions/:id/approve',
    requireOperatorOrTokenAuth,
    approveDecisionRateLimit,
    (req: RawBodyRequest, res: Response) => {
    const uid = req.operatorUid!;
    const actorId = req.operatorActorId!;
    const id = String(req.params.id);
    const idempotencyKey = req.headers['idempotency-key'];

    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 6) {
      res.status(400).json({ error: 'missing_idempotency_key' });
      return;
    }

    const parsed = ApproveBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_body', issues: parsed.error.issues });
      return;
    }

    const bundle = store.getBundle(uid)!;

    // Verificação de fase operacional e Kill Switch no servidor
    if (bundle.profile.killSwitchActive) {
      res.status(403).json({
        error: 'kill_switch_active',
        message: 'Kill Switch da loja ativo. Todas as aprovações de execução estão bloqueadas.',
      });
      return;
    }

    const dec = bundle.decisions.find((d) => d.id === id);
    if (!dec) {
      res.status(404).json({ error: 'decision_not_found' });
      return;
    }

    const isDefensivePause = dec.actionType === 'pause_ads_guardrail';
    if (bundle.profile.rolloutPhase !== 'phase_3_semi_auto' && !isDefensivePause) {
      res.status(403).json({
        error: 'rollout_phase_restricted',
        message:
          'A loja está em Fase 1/Fase 2 (somente leitura/shadow). Ative a Fase 3 (Semi-Auto) para liberar aprovações.',
      });
      return;
    }

    // Verifica idempotência da execução antes do conflito de versão
    const existingExec = bundle.executions.find((e) => e.idempotencyKey === idempotencyKey);
    if (existingExec) {
      res.status(202).json({
        decision_id: dec.id,
        execution_id: existingExec.id,
        execution_status: dec.executionStatus,
        execution_state: existingExec.status,
        revalidation: {
          passed: existingExec.revalidationPassed,
          clamped_price: existingExec.targetPrice,
          clamped_ad_budget: existingExec.targetAdBudget,
          reasons: existingExec.revalidationReasons,
        },
        decision: dec,
        execution: existingExec,
      });
      return;
    }

    if (dec.approvalVersion !== parsed.data.expected_version) {
      res.status(409).json({ error: 'decision_version_conflict' });
      return;
    }

    if (dec.executionStatus !== 'pending_approval') {
      res.status(409).json({
        error: 'invalid_state_transition',
        current_status: dec.executionStatus,
      });
      return;
    }

    // Revalidação no instante do clique (usa snapshot mais recente do produto!)
    const latestMetric = bundle.dailyMetrics
      .filter((m) => m.productId === dec.productId)
      .sort((a, b) => b.metricDate.localeCompare(a.metricDate))[0];

    const snap = dec.mathSnapshot;
    const reasons: string[] = [];

    if (latestMetric && !latestMetric.isComplete && !isDefensivePause) {
      reasons.push('LATEST_SNAPSHOT_INCOMPLETE');
    }
    if (
      (dec.actionType === 'test_price_increase' || dec.actionType === 'recommend_ads_test') &&
      latestMetric?.stockOnHand != null &&
      snap.units_sold_avg_day > 0
    ) {
      const liveCover = latestMetric.stockOnHand / Math.max(snap.units_sold_avg_day, 0.1);
      if (liveCover < GUARDRAIL_CONFIG.minStockDaysForGrowth) {
        reasons.push(`LIVE_STOCK_COVER_LOW:${liveCover.toFixed(1)}d`);
      }
    }

    const rawTargetPrice = parsed.data.overrides?.proposed_price ?? dec.proposedPrice;
    const rawTargetBudget = parsed.data.overrides?.proposed_ad_budget ?? dec.proposedAdBudget;

    const minSafePrice = snap.break_even_price * GUARDRAIL_CONFIG.safetyBreakEvenMultiplier;
    const maxPriceStep = snap.observed_price * (1 + GUARDRAIL_CONFIG.maxPriceStepPct);
    const maxBudgetCap = Math.max(snap.max_cpa * 5, 150);

    let clampedPrice = rawTargetPrice;
    if (rawTargetPrice != null) {
      if (rawTargetPrice < minSafePrice) {
        reasons.push('PRICE_BELOW_SAFE_BREAKEVEN');
        clampedPrice = Number(minSafePrice.toFixed(2));
      } else if (rawTargetPrice > maxPriceStep) {
        reasons.push('PRICE_EXCEEDS_STEP_CAP');
        clampedPrice = Number(maxPriceStep.toFixed(2));
      }
    }

    let clampedBudget = rawTargetBudget;
    if (rawTargetBudget != null && rawTargetBudget > maxBudgetCap) {
      reasons.push('AD_BUDGET_EXCEEDS_CAP');
      clampedBudget = Number(maxBudgetCap.toFixed(2));
    }

    if (snap.unit_profit_before_ads <= 0 && !isDefensivePause) {
      reasons.push('NEGATIVE_UNIT_PROFIT_BLOCK');
    }
    if (dec.actionType === 'block_incomplete_data') {
      reasons.push('BLOCKED_BY_INCOMPLETE_DATA');
    }

    const hardBlocked = reasons.some(
      (r) =>
        r === 'NEGATIVE_UNIT_PROFIT_BLOCK' ||
        r === 'LATEST_SNAPSHOT_INCOMPLETE' ||
        r === 'BLOCKED_BY_INCOMPLETE_DATA' ||
        r.startsWith('LIVE_STOCK_COVER_LOW'),
    );

    const now = new Date().toISOString();

    if (hardBlocked) {
      const blockedLog = store.addAuditLog(uid, {
        decisionId: dec.id,
        executionId: null,
        eventType: 'revalidation_blocked',
        actorId,
        actorRole: 'operator',
        payloadSnapshot: { reasons, overrides: parsed.data.overrides ?? null },
        occurredAt: now,
      });
      res.status(422).json({
        error: 'revalidation_blocked',
        reasons,
        auditLog: blockedLog,
      });
      return;
    }

    dec.executionStatus = 'approved';
    dec.approvedBy = actorId;
    dec.approvedAt = now;
    dec.approvalVersion += 1;
    dec.updatedAt = now;

    // Usa manual_ack quando credenciais oficiais TikTok Partner API não estão conectadas
    const hasPartnerCredentials = Boolean(process.env.TIKTOK_PARTNER_APP_KEY);
    const channel: DecisionExecution['executionChannel'] = !hasPartnerCredentials
      ? 'manual_ack'
      : dec.actionType.includes('ads') || isDefensivePause
        ? 'ads_api'
        : 'tiktok_shop_api';

    const execution: DecisionExecution = {
      id: makeSafeId('exec'),
      ownerId: uid,
      decisionId: dec.id,
      idempotencyKey,
      executionChannel: channel,
      actionType: dec.actionType,
      targetPrice: clampedPrice,
      targetAdBudget: clampedBudget,
      previousPrice: snap.observed_price,
      previousAdBudget: 0,
      revalidationPassed: true,
      revalidationReasons: reasons,
      status: 'queued',
      externalReferenceId: null,
      errorCode: null,
      executedBy: actorId,
      startedAt: now,
      finishedAt: null,
      rolledBackAt: null,
      rollbackReason: null,
      createdAt: now,
      updatedAt: now,
    };
    store.recordExecution(uid, execution);

    const approvedLog = store.addAuditLog(uid, {
      decisionId: dec.id,
      executionId: execution.id,
      eventType: 'approved',
      actorId,
      actorRole: 'operator',
      payloadSnapshot: {
        clamped_price: clampedPrice,
        clamped_ad_budget: clampedBudget,
        channel,
        note: parsed.data.confirmation_note ?? null,
      },
      occurredAt: now,
    });

    if (parsed.data.mode === 'execute_now') {
      enqueueAsyncExecution(uid, execution.id);
    }

    res.status(202).json({
      decision_id: dec.id,
      execution_id: execution.id,
      execution_status: dec.executionStatus,
      execution_state: execution.status,
      revalidation: {
        passed: true,
        clamped_price: clampedPrice,
        clamped_ad_budget: clampedBudget,
        reasons,
      },
      decision: dec,
      execution,
      auditLog: approvedLog,
    });
  });

  const AuditQuerySchema = z.object({
    event_type: z
      .enum([
        'decision_created',
        'approved',
        'rejected',
        'revalidation_blocked',
        'execution_started',
        'execution_succeeded',
        'execution_failed',
        'rollback_requested',
        'rollback_completed',
      ])
      .optional(),
  });

  app.get('/v1/decisions/:id/audit', requireOperatorOrTokenAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.operatorUid!;
    const id = String(req.params.id);
    const parsedQuery = AuditQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(422).json({ error: 'invalid_query', issues: parsedQuery.error.issues });
      return;
    }
    const eventTypeFilter: AuditEventType | null = parsedQuery.data.event_type ?? null;

    const bundle = store.getBundle(uid);
    if (!bundle) {
      res.status(404).json({ error: 'decision_not_found' });
      return;
    }

    const dec = bundle.decisions.find((d) => d.id === id);
    if (!dec) {
      res.status(404).json({ error: 'decision_not_found' });
      return;
    }

    const executions = bundle.executions
      .filter((e) => e.decisionId === dec.id)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((e) => ({
        id: e.id,
        idempotency_key: e.idempotencyKey,
        execution_channel: e.executionChannel,
        action_type: e.actionType,
        status: e.status,
        target_price: e.targetPrice,
        target_ad_budget: e.targetAdBudget,
        previous_price: e.previousPrice,
        previous_ad_budget: e.previousAdBudget,
        external_reference_id: e.externalReferenceId,
        error_code: e.errorCode,
        started_at: e.startedAt,
        finished_at: e.finishedAt,
      }));

    const logs = bundle.auditLogs
      .filter((l) => l.decisionId === dec.id && (!eventTypeFilter || l.eventType === eventTypeFilter))
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map((l) => ({
        id: l.id,
        decision_id: l.decisionId,
        execution_id: l.executionId,
        event_type: l.eventType,
        actor_id: l.actorId,
        actor_role: l.actorRole,
        payload_snapshot: l.payloadSnapshot,
        occurred_at: l.occurredAt,
      }));

    res.status(200).json({
      decision_id: dec.id,
      executions,
      logs,
    });
  });

  app.post('/v1/decisions/:id/reject', requireOperatorOrTokenAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.operatorUid!;
    const actorId = req.operatorActorId!;
    const id = String(req.params.id);
    const parsed = RejectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_body', issues: parsed.error.issues });
      return;
    }

    const reasonText = (parsed.data.reason ?? parsed.data.rejection_reason ?? '').trim();
    const bundle = store.getBundle(uid)!;
    const dec = bundle.decisions.find((d) => d.id === id);
    if (!dec) {
      res.status(404).json({ error: 'decision_not_found' });
      return;
    }
    if (dec.approvalVersion !== parsed.data.expected_version) {
      res.status(409).json({ error: 'decision_version_conflict' });
      return;
    }
    if (dec.executionStatus !== 'pending_approval') {
      res.status(409).json({ error: 'invalid_state_transition', current_status: dec.executionStatus });
      return;
    }

    const now = new Date().toISOString();
    dec.executionStatus = 'rejected';
    dec.rejectionReason = reasonText;
    dec.approvalVersion += 1;
    dec.updatedAt = now;

    const auditLog = store.addAuditLog(uid, {
      decisionId: dec.id,
      executionId: null,
      eventType: 'rejected',
      actorId,
      actorRole: 'operator',
      payloadSnapshot: { reason: reasonText, rejection_reason: reasonText },
      occurredAt: now,
    });

    res.status(200).json({
      decision_id: dec.id,
      execution_status: 'rejected',
      decision: dec,
      auditLog,
    });
  });

  app.post(
    '/v1/executions/:executionId/rollback',
    requireOperatorOrTokenAuth,
    async (req: RawBodyRequest, res: Response) => {
      const uid = req.operatorUid!;
      const actorId = req.operatorActorId!;
      const executionId = String(req.params.executionId);
      const parsed = RollbackBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json({ error: 'invalid_body', issues: parsed.error.issues });
        return;
      }

      const reasonText = (parsed.data.reason ?? parsed.data.rollback_reason ?? '').trim();
      const bundle = store.getBundle(uid)!;
      const exec = bundle.executions.find((e) => e.id === executionId);
      if (!exec) {
        res.status(404).json({ error: 'execution_not_found' });
        return;
      }
      if (exec.status !== 'succeeded') {
        res.status(409).json({
          error: 'rollback_not_allowed',
          current_status: exec.status,
        });
        return;
      }

      const now = new Date().toISOString();
      const dec = bundle.decisions.find((d) => d.id === exec.decisionId);
      const reqLog = store.addAuditLog(uid, {
        decisionId: exec.decisionId,
        executionId: exec.id,
        eventType: 'rollback_requested',
        actorId,
        actorRole: 'operator',
        payloadSnapshot: {
          reason: reasonText,
          rollback_reason: reasonText,
          previous_price: exec.previousPrice,
          previous_ad_budget: exec.previousAdBudget,
        },
        occurredAt: now,
      });

      const { rolledBackRef } = await externalConnectors.rollbackExecution({
        channel: exec.executionChannel,
        productId: dec?.productId ?? exec.decisionId,
        previousPrice: exec.previousPrice,
        previousAdBudget: exec.previousAdBudget,
      });

      exec.status = 'rolled_back';
      exec.rolledBackAt = now;
      exec.rollbackReason = reasonText;
      exec.updatedAt = now;

      const doneLog = store.addAuditLog(uid, {
        decisionId: exec.decisionId,
        executionId: exec.id,
        eventType: 'rollback_completed',
        actorId,
        actorRole: 'operator',
        payloadSnapshot: {
          rolled_back_ref: rolledBackRef,
          restored_price: exec.previousPrice,
          restored_ad_budget: exec.previousAdBudget,
          reason: reasonText,
        },
        occurredAt: now,
      });

      res.status(202).json({
        execution_id: exec.id,
        status: 'rolled_back',
        rolled_back_ref: rolledBackRef,
        execution: exec,
        auditLogs: [reqLog, doneLog],
      });
    },
  );

  // =========================================================================
  // 2E. ROTAÇÃO DE TOKENS DA EXTENSÃO — POST /v1/shops/:shopId/extension-tokens/rotate
  // =========================================================================
  const RotateTokenBodySchema = z.object({
    grace_hours: z.number().int().min(0).max(168).default(24),
    expires_in_days: z.number().int().min(1).max(365).default(90),
    revoke_previous_immediately: z.boolean().default(false),
    label: z.string().min(1).max(120).optional(),
  });

  app.post(
    '/v1/shops/:shopId/extension-tokens/rotate',
    requireFirebaseAuth,
    rotateTokenRateLimit,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.user!.uid;
      const bundle = store.getBundle(uid);
      if (!bundle) {
        res.status(403).json({ error: 'tenant_not_initialized' });
        return;
      }

      const shopId = String(req.params.shopId ?? '').trim();
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(shopId) || shopId !== bundle.profile.shopId) {
        res.status(403).json({ error: 'shop_scope_mismatch' });
        return;
      }

      const parsed = RotateTokenBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(422).json({ error: 'invalid_body', issues: parsed.error.issues });
        return;
      }

      const rotated = store.rotateShopTokens(uid, shopId, {
        graceHours: parsed.data.grace_hours,
        expiresInDays: parsed.data.expires_in_days,
        revokePreviousImmediately: parsed.data.revoke_previous_immediately,
        label: parsed.data.label,
      });

      if (!rotated) {
        res.status(500).json({ error: 'internal_token_rotation_error' });
        return;
      }

      const actorId = req.user!.email ?? uid;
      store.recordTokenAuditEvent(uid, {
        tenantId: bundle.profile.tenantId,
        shopId,
        tokenId: rotated.newToken.id,
        tokenPrefix: rotated.newToken.tokenPrefix,
        eventType: 'token_rotated',
        actorId,
        actorRole: 'admin',
        metadata: {
          grace_hours: parsed.data.grace_hours,
          expires_in_days: parsed.data.expires_in_days,
          revoke_previous_immediately: parsed.data.revoke_previous_immediately,
          affected_previous_count: rotated.updatedPreviousTokens.length,
        },
      });
      for (const prev of rotated.updatedPreviousTokens) {
        store.recordTokenAuditEvent(uid, {
          tenantId: bundle.profile.tenantId,
          shopId,
          tokenId: prev.id,
          tokenPrefix: prev.tokenPrefix,
          eventType: prev.revokedAt ? 'token_revoked' : 'grace_updated',
          actorId,
          actorRole: 'admin',
          metadata: {
            grace_until: prev.graceUntil ?? null,
            revoked_at: prev.revokedAt,
            replaced_by: rotated.newToken.id,
          },
        });
      }

      // O segredo bruto é exibido apenas uma vez na resposta de rotação
      res.status(201).json({
        token_id: rotated.newToken.id,
        tenant_id: bundle.profile.tenantId,
        shop_id: shopId,
        token_prefix: rotated.newToken.tokenPrefix,
        bearer_token: rotated.rawSecret,
        scope: rotated.newToken.scope ?? 'ingest:write',
        grace_until: rotated.graceUntil,
        expires_at: rotated.expiresAt,
        token: rotated.newToken,
        updatedPreviousTokens: rotated.updatedPreviousTokens,
      });
    },
  );

  app.get(
    '/v1/shops/:shopId/extension-tokens',
    requireFirebaseAuth,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.user!.uid;
      const bundle = store.getBundle(uid);
      if (!bundle) {
        res.status(403).json({ error: 'tenant_not_initialized' });
        return;
      }

      const shopId = String(req.params.shopId ?? '').trim();
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(shopId) || shopId !== bundle.profile.shopId) {
        res.status(403).json({ error: 'shop_scope_mismatch' });
        return;
      }

      const tokens = bundle.extensionTokens
        .filter((t) => t.shopId === shopId)
        .map((t) => ({
          id: t.id,
          shop_id: t.shopId,
          label: t.label,
          token_prefix: t.tokenPrefix,
          scope: t.scope ?? 'ingest:write',
          grace_until: t.graceUntil ?? null,
          expires_at: t.expiresAt ?? null,
          revoked_at: t.revokedAt,
          last_used_at: t.lastUsedAt,
          created_at: t.createdAt,
        }));

      res.status(200).json({
        shop_id: shopId,
        tokens,
        audit_log: store.getTokenAuditLogs(uid, shopId),
      });
    },
  );

  app.post(
    '/v1/shops/:shopId/extension-tokens/:tokenId/revoke',
    requireFirebaseAuth,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.user!.uid;
      const bundle = store.getBundle(uid);
      if (!bundle) {
        res.status(403).json({ error: 'tenant_not_initialized' });
        return;
      }

      const shopId = String(req.params.shopId ?? '').trim();
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(shopId) || shopId !== bundle.profile.shopId) {
        res.status(403).json({ error: 'shop_scope_mismatch' });
        return;
      }

      const tokenId = String(req.params.tokenId ?? '').trim();
      const target = bundle.extensionTokens.find((t) => t.id === tokenId && t.shopId === shopId);
      if (!target) {
        res.status(404).json({ error: 'token_not_found' });
        return;
      }

      const revoked = store.revokeToken(uid, tokenId);
      if (!revoked) {
        res.status(404).json({ error: 'token_not_found' });
        return;
      }

      const auditEvent = store.recordTokenAuditEvent(uid, {
        tenantId: bundle.profile.tenantId,
        shopId,
        tokenId: revoked.id,
        tokenPrefix: revoked.tokenPrefix,
        eventType: 'token_revoked',
        actorId: req.user!.email ?? uid,
        actorRole: 'admin',
        metadata: { revoked_at: revoked.revokedAt },
      });

      res.status(200).json({
        token_id: revoked.id,
        shop_id: revoked.shopId,
        status: 'revoked',
        revoked_at: revoked.revokedAt,
        token: revoked,
        audit_event: auditEvent,
      });
    },
  );

  // =========================================================================
  // 2F. ANALYTICS — PRIORS HISTÓRICOS & RECONCILIAÇÃO DE TAXAS
  // =========================================================================
  app.get(
    '/v1/analytics/historical-priors',
    requireOperatorOrTokenAuth,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.operatorUid!;
      const bundle = store.getBundle(uid);
      if (!bundle) {
        res.status(403).json({ error: 'tenant_not_initialized' });
        return;
      }
      const qSchema = z.object({
        min_samples: z.coerce.number().int().min(1).max(100).default(5),
        lookback_days: z.coerce.number().int().min(7).max(365).default(90),
      });
      const parsed = qSchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(422).json({ error: 'invalid_query_params', issues: parsed.error.issues });
        return;
      }
      const priors = computeHistoricalPriorsFromRecords({
        decisions: bundle.decisions,
        outcomes: bundle.outcomes,
        minSamples: parsed.data.min_samples,
        lookbackDays: parsed.data.lookback_days,
      });
      res.status(200).json({
        tenant_id: bundle.profile.tenantId,
        min_samples: parsed.data.min_samples,
        lookback_days: parsed.data.lookback_days,
        priors,
      });
    },
  );

  app.get(
    '/v1/analytics/fee-reconciliation',
    requireOperatorOrTokenAuth,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.operatorUid!;
      const bundle = store.getBundle(uid);
      if (!bundle) {
        res.status(403).json({ error: 'tenant_not_initialized' });
        return;
      }
      const qSchema = z.object({
        lookback_days: z.coerce.number().int().min(7).max(180).default(30),
        expected_fee_rate: z.coerce.number().min(0).max(0.5).default(0.06),
      });
      const parsed = qSchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(422).json({ error: 'invalid_query_params', issues: parsed.error.issues });
        return;
      }
      const report = computeFeeReconciliationReport({
        products: bundle.products,
        metrics: bundle.dailyMetrics,
        costProfiles: bundle.costProfiles,
        lookbackDays: parsed.data.lookback_days,
        expectedPlatformFeeRate: parsed.data.expected_fee_rate,
      });
      res.status(200).json({
        tenant_id: bundle.profile.tenantId,
        report,
      });
    },
  );

  app.get(
    '/v1/health/connectors',
    requireOperatorOrTokenAuth,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.operatorUid!;
      const bundle = store.getBundle(uid);
      if (!bundle) {
        res.status(403).json({ error: 'tenant_not_initialized' });
        return;
      }
      const snapshot = computeConnectorHealthSnapshot({
        products: bundle.products,
        dailyMetrics: bundle.dailyMetrics,
        costProfiles: bundle.costProfiles,
        decisionRuns: bundle.decisionRuns,
        webhookDeliveries: tenantWebhookDeliveries.get(uid) ?? [],
      });
      res.status(200).json({
        tenant_id: bundle.profile.tenantId,
        ...snapshot,
      });
    },
  );

  // =========================================================================
  // 3. SINCRONIZAÇÃO, ESTADO, PRODUTOS, CUSTOS, KILL SWITCH E FASES
  // =========================================================================
  app.post('/api/sync/hydrate', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const body = req.body ?? {};
    if (!body.profile || body.profile.ownerId !== uid) {
      res.status(400).json({ error: 'Invalid hydration payload' });
      return;
    }
    const bundle = store.hydrateTenant(uid, body);
    const diagnostics = computeOutcomeDiagnostics(bundle.decisions, bundle.outcomes);
    res.json({ bundle, diagnostics });
  });

  app.get('/api/state', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getOrCreateTenant(uid, req.user!.email ?? '', req.user!.name ?? '');
    const diagnostics = computeOutcomeDiagnostics(bundle.decisions, bundle.outcomes);
    res.json({ bundle, diagnostics });
  });

  app.get('/api/events', async (req: RawBodyRequest, res: Response) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!token) {
      res.status(401).end();
      return;
    }
    try {
      const decoded = await adminAuth.verifyIdToken(token);
      store.getOrCreateTenant(decoded.uid, decoded.email ?? '', decoded.name ?? '');
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const unsubscribe = store.subscribe(decoded.uid, (event) => {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`);
      });

      const keepAlive = setInterval(() => {
        res.write(': ping\n\n');
      }, 25000);

      req.on('close', () => {
        clearInterval(keepAlive);
        unsubscribe();
      });
    } catch {
      res.status(401).end();
    }
  });

  app.patch('/api/shop/settings', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const schema = z.object({
      shopId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).optional(),
      currency: z.string().length(3).optional(),
      timezone: z.string().min(1).max(64).optional(),
      rolloutPhase: z
        .enum(['phase_1_simulation', 'phase_2_shadow', 'phase_3_semi_auto'])
        .optional(),
      dailyFixedOverhead: z.number().nonnegative().optional(),
      killSwitchActive: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_settings', issues: parsed.error.issues });
      return;
    }
    const bundle = store.getBundle(uid)!;
    const now = new Date().toISOString();
    Object.assign(bundle.profile, parsed.data, { updatedAt: now });
    res.json({ profile: bundle.profile });
  });

  app.post('/api/shop/kill-switch', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const active = Boolean(req.body?.active);
    const bundle = store.getBundle(uid)!;
    const now = new Date().toISOString();
    bundle.profile.killSwitchActive = active;
    bundle.profile.updatedAt = now;

    const revertedProducts = [];
    if (active) {
      for (const p of bundle.products) {
        if (p.autonomyMode !== 'recommend_only') {
          p.autonomyMode = 'recommend_only';
          p.updatedAt = now;
          revertedProducts.push(p);
        }
      }
    }
    res.json({ profile: bundle.profile, revertedProducts });
  });

  app.post('/api/products', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const schema = z.object({
      externalSkuId: z.string().min(1).max(128),
      title: z.string().min(1).max(240),
      lifecyclePhase: z
        .enum(['discovery', 'organic_validation', 'price_testing', 'profitable', 'scale'])
        .default('discovery'),
      autonomyMode: z.enum(['recommend_only', 'semi_auto', 'auto_capped']).default('recommend_only'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_product', issues: parsed.error.issues });
      return;
    }
    const bundle = store.getBundle(uid)!;
    if (bundle.profile.rolloutPhase === 'phase_1_simulation' && parsed.data.autonomyMode === 'auto_capped') {
      res.status(422).json({
        error: 'phase_1_forbids_auto_capped',
        message: 'Na Fase 1 nenhum SKU pode ser configurado como auto_capped.',
      });
      return;
    }
    const { product } = store.upsertProductBySku(uid, parsed.data.externalSkuId, parsed.data.title);
    product.lifecyclePhase = parsed.data.lifecyclePhase;
    product.autonomyMode = parsed.data.autonomyMode;
    product.updatedAt = new Date().toISOString();
    res.status(201).json({ product });
  });

  app.patch('/api/products/:id', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const product = bundle.products.find((p) => p.id === String(req.params.id));
    if (!product) {
      res.status(404).json({ error: 'product_not_found' });
      return;
    }
    const schema = z.object({
      title: z.string().min(1).max(240).optional(),
      lifecyclePhase: z
        .enum(['discovery', 'organic_validation', 'price_testing', 'profitable', 'scale'])
        .optional(),
      autonomyMode: z.enum(['recommend_only', 'semi_auto', 'auto_capped']).optional(),
      isActive: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_update', issues: parsed.error.issues });
      return;
    }
    if (bundle.profile.rolloutPhase === 'phase_1_simulation' && parsed.data.autonomyMode === 'auto_capped') {
      res.status(422).json({ error: 'phase_1_forbids_auto_capped' });
      return;
    }
    Object.assign(product, parsed.data, { updatedAt: new Date().toISOString() });
    res.json({ product });
  });

  app.post('/api/products/:id/cost-profiles', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const product = bundle.products.find((p) => p.id === String(req.params.id));
    if (!product) {
      res.status(404).json({ error: 'product_not_found' });
      return;
    }
    const schema = z.object({
      validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      unitCogs: z.number().nonnegative(),
      packagingCost: z.number().nonnegative().default(0),
      fixedOverheadPerUnit: z.number().nonnegative().default(0),
      taxRate: z.number().min(0).lt(1),
      returnProvisionRate: z.number().min(0).lt(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_cost_profile', issues: parsed.error.issues });
      return;
    }
    const result = store.saveCostProfileTransactional(uid, {
      productId: product.id,
      ...parsed.data,
    });
    res.status(201).json(result);
  });

  // =========================================================================
  // 4. EXECUÇÃO DO MOTOR DETERMINÍSTICO + GOOGLE AI & AVALIADOR 7 DIAS
  // =========================================================================
  app.post('/api/runs/execute', requireFirebaseAuth, async (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const runDate =
      typeof req.body?.runDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.runDate)
        ? req.body.runDate
        : new Date().toISOString().slice(0, 10);
    const windowDays =
      typeof req.body?.windowDays === 'number' && req.body.windowDays >= 5 && req.body.windowDays <= 30
        ? req.body.windowDays
        : 14;
    try {
      const result = await runDecisionWorkerForOwner(uid, { runDate, windowDays });
      res.json(result);
    } catch (err) {
      console.error('Decision run failed:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Falha ao executar o motor de decisão.',
      });
    }
  });

  app.post('/api/outcomes/evaluate', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const windowDays =
      typeof req.body?.evaluationWindowDays === 'number' &&
      req.body.evaluationWindowDays >= 5 &&
      req.body.evaluationWindowDays <= 30
        ? req.body.evaluationWindowDays
        : 7;

    const created = evaluatePendingOutcomes({
      ownerId: uid,
      decisions: bundle.decisions,
      executions: bundle.executions,
      outcomes: bundle.outcomes,
      metrics: bundle.dailyMetrics,
      costProfiles: bundle.costProfiles,
      evaluationWindowDays: windowDays,
    });

    for (const out of created) {
      store.recordOutcome(uid, out);
    }

    const diagnostics = computeOutcomeDiagnostics(bundle.decisions, bundle.outcomes);
    res.json({ evaluated: created.length, createdOutcomes: created, diagnostics });
  });

  app.patch('/api/outcomes/:id/notes', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const outcome = bundle.outcomes.find((o) => o.id === String(req.params.id));
    if (!outcome) {
      res.status(404).json({ error: 'outcome_not_found' });
      return;
    }
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 2000) : '';
    outcome.notes = notes;
    outcome.updatedAt = new Date().toISOString();
    res.json({ outcome });
  });

  // =========================================================================
  // 5. EXTENSÃO CHROME MV3 (TOKENS SHA-256, .ZIP SEM SEGREDOS E SELF-TEST v1)
  // =========================================================================
  app.post('/api/extension/tokens', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const label =
      typeof req.body?.label === 'string' && req.body.label.trim().length > 0
        ? req.body.label.trim().slice(0, 120)
        : `Chrome MV3 (${bundle.profile.shopId})`;

    const rawSecret = `tts_live_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = sha256Hex(rawSecret);
    const now = new Date().toISOString();

    const tokenRecord: ExtensionToken = {
      id: makeSafeId('tok'),
      ownerId: uid,
      tenantId: bundle.profile.tenantId,
      shopId: bundle.profile.shopId,
      label,
      tokenHash,
      tokenPrefix: `${rawSecret.slice(0, 14)}...`,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    store.registerToken(uid, tokenRecord);

    // O segredo puro só é exibido uma única vez nesta resposta
    res.status(201).json({
      token: tokenRecord,
      rawBearerToken: rawSecret,
    });
  });

  app.post(
    '/api/extension/tokens/:id/revoke',
    requireFirebaseAuth,
    (req: RawBodyRequest, res: Response) => {
      const uid = req.user!.uid;
      const revoked = store.revokeToken(uid, String(req.params.id));
      if (!revoked) {
        res.status(404).json({ error: 'token_not_found' });
        return;
      }
      res.json({ token: revoked });
    },
  );

  app.get('/api/extension/download', requireFirebaseAuth, async (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const apiBaseUrl =
      process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

    try {
      const zipBuffer = await buildChromeExtensionZip({
        apiBaseUrl,
        tenantId: bundle.profile.tenantId,
        shopId: bundle.profile.shopId,
        currency: bundle.profile.currency,
        timezone: bundle.profile.timezone,
      });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="validador-tiktok-shop-mv3.zip"',
      );
      res.send(zipBuffer);
    } catch (err) {
      console.error('Failed to package extension zip:', err);
      res.status(500).json({ error: 'Falha ao gerar o pacote .zip da extensão.' });
    }
  });

  // Executa a sequência real 202 Accepted -> 200 duplicate_ignored -> 409 Conflict contra /v1/ingest
  app.post(
    '/api/extension/contract-self-test',
    requireFirebaseAuth,
    async (req: RawBodyRequest, res: Response) => {
      const uid = req.user!.uid;
      const bundle = store.getBundle(uid)!;

      // Cria token efêmero de teste e revoga ao final (mantendo trilha real SHA-256)
      const tempSecret = `tts_test_${crypto.randomBytes(18).toString('hex')}`;
      const tempToken: ExtensionToken = {
        id: makeSafeId('tok'),
        ownerId: uid,
        tenantId: bundle.profile.tenantId,
        shopId: bundle.profile.shopId,
        label: 'Verificação de Contrato v1.0.0',
        tokenHash: sha256Hex(tempSecret),
        tokenPrefix: `${tempSecret.slice(0, 14)}...`,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.registerToken(uid, tempToken);

      try {
        const today = new Date().toISOString().slice(0, 10);
        const nowIso = new Date().toISOString();
        const idemKey = `tts:${bundle.profile.tenantId}:${bundle.profile.shopId}:${today}:selftest_${Date.now()}`;
        const localUrl = `http://127.0.0.1:${process.env.PORT || 3000}/v1/ingest/tiktok-shop/daily-metrics`;

        const payload1 = {
          contract_version: '1.0.0',
          ingestion_id: crypto.randomUUID(),
          sent_at: nowIso,
          source: {
            source_type: 'extension',
            capture_method: 'contract_self_test',
            extension_build: '1.0.0',
          },
          shop: {
            tenant_id: bundle.profile.tenantId,
            shop_id: bundle.profile.shopId,
            currency: bundle.profile.currency,
            timezone: bundle.profile.timezone,
          },
          window: {
            metric_date: today,
            collected_at: nowIso,
            is_partial_day: false,
          },
          items: [
            {
              external_sku_id: 'TT-CONTRACT-VERIFY-01',
              product_title: 'SKU Verificação Contrato v1.0.0',
              observed_price: 94.9,
              orders_count: 11,
              units_sold: 12,
              gross_revenue: 1138.8,
              cancellations_count: 0,
              refunds_amount: 0,
              platform_fees_amount: 91.1,
              affiliate_comm_amount: 56.94,
              visits: 310,
              views: 920,
              conversion_rate: 0.038,
              traffic_split: {
                organic_revenue: 854.1,
                paid_revenue: 284.7,
                ad_spend: 60,
                attribution_complete: true,
              },
              stock_on_hand: 165,
              field_flags: { missing_fields: [], estimated_fields: [] },
            },
          ],
        };

        const raw1 = JSON.stringify(payload1);
        const hash1 = sha256Hex(raw1);
        const headers1 = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tempSecret}`,
          'Idempotency-Key': idemKey,
          'X-Contract-Version': '1.0.0',
          'X-Content-SHA256': hash1,
        };

        const step1Res = await fetch(localUrl, { method: 'POST', headers: headers1, body: raw1 });
        const step1Body = await step1Res.json();

        const step2Res = await fetch(localUrl, { method: 'POST', headers: headers1, body: raw1 });
        const step2Body = await step2Res.json();

        const payloadConflict = {
          ...payload1,
          items: [{ ...payload1.items[0], units_sold: 99, gross_revenue: 9395.1 }],
        };
        const rawConflict = JSON.stringify(payloadConflict);
        const hashConflict = sha256Hex(rawConflict);
        const step3Res = await fetch(localUrl, {
          method: 'POST',
          headers: {
            ...headers1,
            'X-Content-SHA256': hashConflict,
          },
          body: rawConflict,
        });
        const step3Body = await step3Res.json();

        res.json({
          idempotencyKey: idemKey,
          sha256Initial: hash1,
          sha256Altered: hashConflict,
          steps: [
            { label: '1. Envio inicial assinado', expected: 202, status: step1Res.status, body: step1Body },
            { label: '2. Reenvio idêntico (mesma chave e hash)', expected: 200, status: step2Res.status, body: step2Body },
            { label: '3. Reenvio com payload alterado', expected: 409, status: step3Res.status, body: step3Body },
          ],
          passed: step1Res.status === 202 && step2Res.status === 200 && step3Res.status === 409,
        });
      } finally {
        store.revokeToken(uid, tempToken.id);
        // Remove o token efêmero da lista visível
        const idx = bundle.extensionTokens.findIndex((t) => t.id === tempToken.id);
        if (idx >= 0) bundle.extensionTokens.splice(idx, 1);
      }
    },
  );

  // Smoke Test E2E completo: /healthz -> 202 -> 200 -> 409 -> motor -> GET /v1/reports/daily
  app.post(
    '/api/ops/smoke-e2e',
    requireFirebaseAuth,
    async (req: RawBodyRequest, res: Response) => {
      const uid = req.user!.uid;
      const bundle = store.getBundle(uid)!;

      const tempSecret = `tts_smoke_${crypto.randomBytes(18).toString('hex')}`;
      const tempToken: ExtensionToken = {
        id: makeSafeId('tok'),
        ownerId: uid,
        tenantId: bundle.profile.tenantId,
        shopId: bundle.profile.shopId,
        label: 'Smoke E2E Efêmero',
        tokenHash: sha256Hex(tempSecret),
        tokenPrefix: `${tempSecret.slice(0, 14)}...`,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.registerToken(uid, tempToken);

      try {
        const base = `http://127.0.0.1:${process.env.PORT || 3000}`;
        const today = new Date().toISOString().slice(0, 10);
        const nowIso = new Date().toISOString();
        const idemKey = `smoke:${bundle.profile.tenantId}:${today}:${Date.now()}`;

        const healthRes = await fetch(`${base}/healthz`);
        const healthBody = await healthRes.json();

        const payload = {
          contract_version: '1.0.0',
          ingestion_id: crypto.randomUUID(),
          sent_at: nowIso,
          source: {
            source_type: 'extension',
            capture_method: 'smoke_e2e',
            extension_build: '1.0.0',
          },
          shop: {
            tenant_id: bundle.profile.tenantId,
            shop_id: bundle.profile.shopId,
            currency: bundle.profile.currency,
            timezone: bundle.profile.timezone,
          },
          window: {
            metric_date: today,
            collected_at: nowIso,
            is_partial_day: false,
          },
          items: [
            {
              external_sku_id: 'TT-CONTRACT-VERIFY-01',
              product_title: 'SKU Verificação Contrato v1.0.0',
              observed_price: 94.9,
              orders_count: 11,
              units_sold: 12,
              gross_revenue: 1138.8,
              cancellations_count: 0,
              refunds_amount: 0,
              platform_fees_amount: 91.1,
              affiliate_comm_amount: 56.94,
              visits: 310,
              views: 920,
              conversion_rate: 0.038,
              traffic_split: {
                organic_revenue: 854.1,
                paid_revenue: 284.7,
                ad_spend: 60,
                attribution_complete: true,
              },
              stock_on_hand: 165,
              field_flags: { missing_fields: [], estimated_fields: [] },
            },
          ],
        };

        const raw1 = JSON.stringify(payload);
        const headers1 = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tempSecret}`,
          'Idempotency-Key': idemKey,
          'X-Contract-Version': '1.0.0',
          'X-Extension-Build': '1.0.0',
          'X-Content-SHA256': sha256Hex(raw1),
        };

        const s1 = await fetch(`${base}/v1/ingest/tiktok-shop/daily-metrics`, {
          method: 'POST',
          headers: headers1,
          body: raw1,
        });
        const s1Body = await s1.json();

        const s2 = await fetch(`${base}/v1/ingest/tiktok-shop/daily-metrics`, {
          method: 'POST',
          headers: headers1,
          body: raw1,
        });
        const s2Body = await s2.json();

        const rawConflict = JSON.stringify({
          ...payload,
          window: { ...payload.window, is_partial_day: true },
        });
        const s3 = await fetch(`${base}/v1/ingest/tiktok-shop/daily-metrics`, {
          method: 'POST',
          headers: { ...headers1, 'X-Content-SHA256': sha256Hex(rawConflict) },
          body: rawConflict,
        });
        const s3Body = await s3.json();

        // Garante execução síncrona de um run para validar GET /v1/reports/daily
        await runDecisionWorkerForOwner(uid, { runDate: today, windowDays: 14 });

        const repRes = await fetch(`${base}/v1/reports/daily`, {
          headers: { Authorization: `Bearer ${tempSecret}` },
        });
        const repBody = await repRes.json();

        const steps = [
          { label: '1. GET /healthz', expected: 200, status: healthRes.status, body: healthBody },
          { label: '2. POST /v1/ingest (inicial)', expected: 202, status: s1.status, body: s1Body },
          { label: '3. POST /v1/ingest (duplicado)', expected: 200, status: s2.status, body: s2Body },
          { label: '4. POST /v1/ingest (conflito)', expected: 409, status: s3.status, body: s3Body },
          {
            label: '5. GET /v1/reports/daily',
            expected: 200,
            status: repRes.status,
            body: {
              report_date: repBody.report_date,
              summary: repBody.summary,
              cards_count: Array.isArray(repBody.cards) ? repBody.cards.length : 0,
            },
          },
        ];

        res.json({
          idempotencyKey: idemKey,
          steps,
          passed: steps.every((st) => st.status === st.expected),
        });
      } finally {
        store.revokeToken(uid, tempToken.id);
        const idx = bundle.extensionTokens.findIndex((t) => t.id === tempToken.id);
        if (idx >= 0) bundle.extensionTokens.splice(idx, 1);
      }
    },
  );

  // Configuração e teste do Alerta Diário via Webhook (HMAC-SHA256 Dual-Secret + X-Webhook-Key-Id + SSRF)
  app.get('/api/ops/webhook', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const cfg = getEffectiveWebhookConfig(uid);
    const deliveries = tenantWebhookDeliveries.get(uid) ?? [];
    res.json({
      configured: Boolean(cfg?.webhookUrl && cfg?.signingSecret),
      webhookUrl: cfg?.webhookUrl ?? '',
      enabled: cfg?.enabled ?? false,
      keyId: cfg?.keyId ?? null,
      previousKeyId: cfg?.previousKeyId ?? null,
      hasSecret: Boolean(cfg?.signingSecret),
      previousSecretGraceUntil: cfg?.previousSecretGraceUntil ?? null,
      rotationPolicy: HMAC_ROTATION_POLICY,
      failureAlert: evaluateWebhookFailureAlert(deliveries),
      deliveries,
    });
  });

  app.put('/api/ops/webhook', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const schema = z.object({
      webhookUrl: z.string().trim().max(500),
      enabled: z.boolean().default(true),
      rotateSecret: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_webhook_config', issues: parsed.error.issues });
      return;
    }

    const deliveries = tenantWebhookDeliveries.get(uid) ?? [];

    if (!parsed.data.webhookUrl) {
      tenantWebhooks.delete(uid);
      res.json({
        configured: false,
        webhookUrl: '',
        enabled: false,
        keyId: null,
        hasSecret: false,
        previousSecretGraceUntil: null,
        newSigningSecret: null,
        failureAlert: evaluateWebhookFailureAlert(deliveries),
        deliveries,
      });
      return;
    }

    try {
      const safeUrl = assertSafeWebhookUrl(parsed.data.webhookUrl);
      const existing = tenantWebhooks.get(uid);
      const shouldGenerate = !existing?.signingSecret || Boolean(parsed.data.rotateSecret);
      const signingSecret = shouldGenerate
        ? `whsec_${crypto.randomBytes(24).toString('hex')}`
        : existing!.signingSecret;
      const keyId = shouldGenerate ? generateWebhookKeyId() : existing!.keyId;

      const previousKeyId =
        Boolean(parsed.data.rotateSecret) && existing?.keyId
          ? existing.keyId
          : existing?.previousKeyId ?? null;
      const previousSigningSecret =
        Boolean(parsed.data.rotateSecret) && existing?.signingSecret
          ? existing.signingSecret
          : existing?.previousSigningSecret ?? null;
      const previousSecretGraceUntil =
        Boolean(parsed.data.rotateSecret) && existing?.signingSecret
          ? new Date(Date.now() + HMAC_ROTATION_POLICY.graceWindowHours * 3_600_000).toISOString()
          : existing?.previousSecretGraceUntil ?? null;

      const nextCfg: TenantWebhookConfig = {
        webhookUrl: safeUrl.toString(),
        keyId,
        signingSecret,
        previousKeyId,
        previousSigningSecret,
        previousSecretGraceUntil,
        enabled: parsed.data.enabled,
      };
      tenantWebhooks.set(uid, nextCfg);

      res.json({
        configured: true,
        webhookUrl: nextCfg.webhookUrl,
        enabled: nextCfg.enabled,
        keyId: nextCfg.keyId,
        previousKeyId: nextCfg.previousKeyId ?? null,
        hasSecret: true,
        previousSecretGraceUntil: nextCfg.previousSecretGraceUntil ?? null,
        newSigningSecret: shouldGenerate ? signingSecret : null,
        failureAlert: evaluateWebhookFailureAlert(deliveries),
        deliveries,
      });
    } catch (err) {
      res.status(422).json({
        error: err instanceof Error ? err.message : 'URL de webhook recusada pela política de segurança.',
      });
    }
  });

  app.post('/api/ops/webhook/test', requireFirebaseAuth, async (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const latestRun = bundle.decisionRuns[0] ?? {
      id: makeSafeId('run'),
      ownerId: uid,
      runDate: new Date().toISOString().slice(0, 10),
      engineVersion: 'engine-1.0.0',
      modelVersion: GEMINI_MODEL,
      status: 'completed' as const,
      productsEvaluated: bundle.products.length,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };

    const cfg = getEffectiveWebhookConfig(uid);
    const dashboardUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

    if (!cfg || !cfg.webhookUrl) {
      const ephemeralKeyId = generateWebhookKeyId();
      const ephemeralSecret = `whsec_preview_${crypto.randomBytes(12).toString('hex')}`;
      const { eventId, payload } = buildDailyWebhookPayload({
        run: latestRun,
        decisions: bundle.decisions,
        dashboardUrl,
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = signHmacSha256(
        ephemeralSecret,
        timestamp,
        JSON.stringify(payload),
        ephemeralKeyId,
      );
      const deliveries = tenantWebhookDeliveries.get(uid) ?? [];
      res.json({
        mode: 'signed_preview',
        headers: {
          'X-Webhook-Key-Id': ephemeralKeyId,
          'X-Webhook-Event-Id': eventId,
          'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Signature': `sha256=${signature}`,
        },
        payload,
        delivery: null,
        failureAlert: evaluateWebhookFailureAlert(deliveries),
        deliveries,
      });
      return;
    }

    try {
      const delivery = await dispatchDailyReportWebhook(
        {
          webhookUrl: cfg.webhookUrl,
          keyId: cfg.keyId,
          signingSecret: cfg.signingSecret,
          maxRetries: 2,
          timeoutMs: 6000,
        },
        {
          run: latestRun,
          decisions: bundle.decisions,
          dashboardUrl,
        },
      );
      recordWebhookDelivery(uid, delivery);
      const deliveries = tenantWebhookDeliveries.get(uid) ?? [];
      res.json({
        mode: 'live_dispatch',
        delivery,
        failureAlert: evaluateWebhookFailureAlert(deliveries),
        deliveries,
      });
    } catch (err) {
      res.status(422).json({
        error: err instanceof Error ? err.message : 'Falha ao disparar alerta webhook.',
      });
    }
  });

  // Reaper sob demanda para execuções travadas (> 15 min em in_flight)
  app.post('/api/ops/reap-stuck', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const stuckMinutes =
      typeof req.body?.stuckMinutes === 'number' && req.body.stuckMinutes >= 1 && req.body.stuckMinutes <= 180
        ? Math.round(req.body.stuckMinutes)
        : 15;
    const summary = reapStuckExecutionsInStore(uid, { stuckMinutes });
    res.json({
      stuckMinutes,
      ...summary,
    });
  });

  // Importador CSV idempotente de contingência (source_type = 'csv_import')
  app.post('/api/ingest/csv-fallback', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const schema = z.object({
      csvText: z.string().min(10).max(2_000_000),
      delimiter: z.enum([',', ';', '\t']).default(','),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_csv_payload', issues: parsed.error.issues });
      return;
    }

    const result = importMetricsCsvFallback(uid, {
      csvText: parsed.data.csvText,
      delimiter: parsed.data.delimiter,
    });

    if (result.imported === 0) {
      res.status(422).json({
        error:
          'Nenhuma linha válida encontrada. Verifique o cabeçalho obrigatório (external_sku_id, metric_date no formato YYYY-MM-DD).',
      });
      return;
    }

    if (result.latestDate && result.products.length > 0) {
      enqueuePostCommitDecisionWorker(
        uid,
        result.latestDate,
        result.products.map((p) => p.id),
      );
    }

    res.status(202).json({
      imported: result.imported,
      quarantined: result.quarantined,
      products: result.products,
      metrics: result.metrics,
    });
  });

  // =========================================================================
  // 6. SIMULADOR DE ANÚNCIOS (GOOGLE AI), CHAT STREAMING SSE & FIXTURES FASE 1
  // =========================================================================
  app.post('/api/ads/plan', requireFirebaseAuth, async (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const schema = z.object({
      productId: z.string().min(1),
      simulatedDailyBudget: z.number().positive(),
      simulatedCpa: z.number().positive(),
      safetyMarginPct: z.number().min(0).max(0.6).default(0.2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'invalid_ad_plan_input', issues: parsed.error.issues });
      return;
    }

    const product = bundle.products.find((p) => p.id === parsed.data.productId);
    if (!product) {
      res.status(404).json({ error: 'product_not_found' });
      return;
    }

    const today = new Date().toISOString().slice(0, 10);
    const cost = findCostForDate(bundle.costProfiles, product.id, today);
    const metrics = bundle.dailyMetrics
      .filter((m) => m.productId === product.id)
      .sort((a, b) => a.metricDate.localeCompare(b.metricDate))
      .slice(-14);

    if (!cost || metrics.length === 0) {
      res.status(422).json({
        error: 'missing_cost_or_metrics',
        message: 'Cadastre o custo vigente e tenha histórico diário antes de gerar plano de anúncios.',
      });
      return;
    }

    const snapshot = computeMathSnapshot(metrics, cost, bundle.profile.dailyFixedOverhead);
    const targetRoas =
      snapshot.unit_profit_before_ads > 0
        ? Number(
            (
              snapshot.observed_price /
              Math.max(snapshot.unit_profit_before_ads * (1 - parsed.data.safetyMarginPct), 0.01)
            ).toFixed(2),
          )
        : 999;

    const estOrdersFromAds = parsed.data.simulatedDailyBudget / parsed.data.simulatedCpa;
    const projectedDailyNetProfit = Number(
      (estOrdersFromAds * (snapshot.unit_profit_before_ads - parsed.data.simulatedCpa)).toFixed(2),
    );

    try {
      const planMarkdown = await generateAdCampaignPlan({
        productTitle: product.title,
        externalSkuId: product.externalSkuId,
        snapshot,
        simulatedDailyBudget: parsed.data.simulatedDailyBudget,
        simulatedCpa: parsed.data.simulatedCpa,
        safetyMarginPct: parsed.data.safetyMarginPct,
        targetRoas,
        projectedDailyNetProfit,
      });

      const now = new Date().toISOString();
      const plan = {
        id: makeSafeId('adp'),
        ownerId: uid,
        productId: product.id,
        title: `Plano de Teste TikTok Ads — ${product.title}`,
        dailyBudget: parsed.data.simulatedDailyBudget,
        targetCpa: parsed.data.simulatedCpa,
        minRoas: snapshot.min_roas_breakeven,
        targetRoas,
        planMarkdown,
        createdAt: now,
      };
      store.recordAdPlan(uid, plan);
      res.status(201).json({ plan });
    } catch (err) {
      console.error('Gemini ad plan error:', err);
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Erro ao consultar Google AI para plano de anúncios.',
      });
    }
  });

  app.post('/api/chat', requireFirebaseAuth, async (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const productId =
      typeof req.body?.productId === 'string' && req.body.productId.length > 0
        ? req.body.productId
        : null;

    if (!message || message.length > 4000) {
      res.status(400).json({ error: 'Mensagem inválida.' });
      return;
    }

    const nowUser = new Date().toISOString();
    const userMsg = {
      id: makeSafeId('msg'),
      ownerId: uid,
      role: 'user' as const,
      content: message,
      productId,
      createdAt: nowUser,
    };

    const diagnostics = computeOutcomeDiagnostics(bundle.decisions, bundle.outcomes);
    const operationContextJson = buildOperationContextForChat(bundle, productId, diagnostics);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    try {
      const priorHistory = bundle.chatMessages.filter(
        (m) => productId === null || m.productId === productId || m.productId === null,
      );
      store.recordChatMessage(uid, userMsg);

      const assistantText = await streamAdvisorChat({
        history: priorHistory,
        userMessage: message,
        operationContextJson,
        onDelta: (chunk) => {
          res.write(`data: ${JSON.stringify({ type: 'delta', text: chunk })}\n\n`);
        },
      });

      const assistantMsg = {
        id: makeSafeId('msg'),
        ownerId: uid,
        role: 'assistant' as const,
        content: assistantText,
        productId,
        createdAt: new Date().toISOString(),
      };
      store.recordChatMessage(uid, assistantMsg);

      res.write(
        `data: ${JSON.stringify({ type: 'done', userMessage: userMsg, assistantMessage: assistantMsg })}\n\n`,
      );
      res.end();
    } catch (err) {
      console.error('Gemini streaming chat error:', err);
      res.write(
        `data: ${JSON.stringify({
          type: 'error',
          error:
            err instanceof Error
              ? err.message
              : 'Erro ao se comunicar com o Google AI. Verifique a chave GEMINI_API_KEY em Settings > Secrets.',
        })}\n\n`,
      );
      res.end();
    }
  });

  app.post('/api/simulation/seed', requireFirebaseAuth, (req: RawBodyRequest, res: Response) => {
    const uid = req.user!.uid;
    const bundle = store.getBundle(uid)!;

    const existingSkus = new Set(bundle.products.map((p) => p.externalSkuId));
    const fixtures = buildPhase1ValidationFixtures(uid);

    const addedProducts = [];
    const addedCosts = [];
    const addedMetrics = [];

    for (const p of fixtures.products) {
      if (existingSkus.has(p.externalSkuId)) continue;
      bundle.products.unshift(p);
      addedProducts.push(p);

      for (const cp of fixtures.costProfiles.filter((c) => c.productId === p.id)) {
        bundle.costProfiles.unshift(cp);
        addedCosts.push(cp);
      }
      for (const dm of fixtures.dailyMetrics.filter((m) => m.productId === p.id)) {
        bundle.dailyMetrics.push(dm);
        addedMetrics.push(dm);
      }
    }

    let addedDecision = null;
    let addedExecution = null;
    let addedAuditLog = null;
    if (addedProducts.some((p) => p.externalSkuId === 'TT-BLENDER-01')) {
      store.recordDecision(uid, fixtures.historicalDecision);
      store.recordExecution(uid, fixtures.historicalExecution);
      bundle.auditLogs.unshift(fixtures.historicalAuditLog);
      addedDecision = fixtures.historicalDecision;
      addedExecution = fixtures.historicalExecution;
      addedAuditLog = fixtures.historicalAuditLog;
    }

    res.status(201).json({
      addedProducts,
      addedCosts,
      addedMetrics,
      addedDecision,
      addedExecution,
      addedAuditLog,
    });
  });

  // =========================================================================
  // 7. VITE DEV MIDDLEWARE / STATIC PRODUCTION DIST
  // =========================================================================
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Validador de Produtos — AI server listening on http://0.0.0.0:${port}`);
  });
}

bootstrap().catch((err) => {
  console.error('Server bootstrap failed:', err);
  process.exit(1);
});
