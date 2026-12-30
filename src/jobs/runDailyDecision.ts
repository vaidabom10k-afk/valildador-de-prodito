import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  evaluateProductDecisionWithLlm,
  inferSuggestedPhase,
  type LlmClient,
} from '../server/decisionEngine.ts';
import {
  dispatchDailyReportWebhook,
  type WebhookDeliveryRecord,
} from '../server/dailyReportWebhook.ts';
import { GEMINI_MODEL, geminiDecisionClient } from '../server/geminiService.ts';
import {
  computeOutcomeDiagnostics,
  evaluatePendingOutcomes,
  findCostForDate,
} from '../server/outcomeEvaluator.ts';
import { makeSafeId, store } from '../server/store.ts';
import type { DecisionRun, ProductDecision } from '../types/domain.ts';

dotenv.config();

export function yesterdayInTimezone(timeZone = 'America/Sao_Paulo', baseDate = new Date()): string {
  const yesterday = new Date(baseDate.getTime() - 24 * 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(yesterday);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export interface DailyJobSummary {
  job: 'runDailyDecision';
  ownerId: string;
  runDate: string;
  runId: string;
  productsEvaluated: number;
  outcomesEvaluated: number;
  webhook: WebhookDeliveryRecord | null;
}

export async function runDailyDecisionJob(params: {
  ownerId: string;
  runDate: string;
  windowDays?: number;
  evaluationWindowDays?: number;
  engineVersion?: string;
  webhookUrl?: string;
  signingSecret?: string;
  dashboardUrl?: string | null;
  llm?: LlmClient;
}): Promise<DailyJobSummary> {
  const bundle = store.getBundle(params.ownerId);
  if (!bundle) {
    throw new Error(`tenant_not_found:${params.ownerId}`);
  }

  const windowDays = params.windowDays ?? 14;
  const evaluationWindowDays = params.evaluationWindowDays ?? 7;
  const engineVersion = params.engineVersion ?? 'engine-1.0.0';
  const llm = params.llm ?? geminiDecisionClient;

  const startedAt = new Date().toISOString();
  const run: DecisionRun = {
    id: makeSafeId('run'),
    ownerId: params.ownerId,
    runDate: params.runDate,
    engineVersion,
    modelVersion: GEMINI_MODEL,
    status: 'running',
    productsEvaluated: 0,
    startedAt,
    finishedAt: null,
    createdAt: startedAt,
  };
  bundle.decisionRuns.unshift(run);

  const diagnostics = computeOutcomeDiagnostics(bundle.decisions, bundle.outcomes);
  const cutoffDate = new Date(`${params.runDate}T00:00:00.000Z`);
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - windowDays);
  const minDateStr = cutoffDate.toISOString().slice(0, 10);

  const createdDecisions: ProductDecision[] = [];

  for (const product of bundle.products.filter((p) => p.isActive)) {
    const productMetrics = bundle.dailyMetrics
      .filter(
        (m) =>
          m.productId === product.id &&
          m.metricDate <= params.runDate &&
          m.metricDate > minDateStr,
      )
      .sort((a, b) => a.metricDate.localeCompare(b.metricDate));

    const cost = findCostForDate(bundle.costProfiles, product.id, params.runDate);
    const evaluated = await evaluateProductDecisionWithLlm({
      product,
      metrics: productMetrics,
      cost,
      dailyFixedOverhead: bundle.profile.dailyFixedOverhead,
      diagnostics,
      llm,
    });

    const suggestedPhase = inferSuggestedPhase(product, evaluated.snapshot);
    const now = new Date().toISOString();
    const decision: ProductDecision = {
      id: makeSafeId('dec'),
      ownerId: params.ownerId,
      runId: run.id,
      productId: product.id,
      referenceDate: params.runDate,
      phaseAtDecision: suggestedPhase,
      actionType: evaluated.actionType,
      proposedPrice: evaluated.proposedPrice,
      proposedAdBudget: evaluated.proposedAdBudget,
      mathSnapshot: evaluated.snapshot,
      guardrailsPassed: evaluated.guardrails.passed,
      guardrailReasons: evaluated.guardrails.reasons,
      rationaleText: evaluated.rationaleText,
      confidenceScore: evaluated.confidenceScore,
      executionStatus: 'pending_approval',
      decidedBy: evaluated.llmCalled ? `job:${GEMINI_MODEL}` : 'job:deterministic_guardrail',
      approvalVersion: 1,
      approvedBy: null,
      approvedAt: null,
      rejectionReason: null,
      executedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    bundle.decisions.unshift(decision);
    createdDecisions.push(decision);
    run.productsEvaluated += 1;
  }

  run.status = 'completed';
  run.finishedAt = new Date().toISOString();

  const createdOutcomes = evaluatePendingOutcomes({
    ownerId: params.ownerId,
    decisions: bundle.decisions,
    executions: bundle.executions,
    outcomes: bundle.outcomes,
    metrics: bundle.dailyMetrics,
    costProfiles: bundle.costProfiles,
    evaluationWindowDays,
  });
  for (const out of createdOutcomes) {
    store.recordOutcome(params.ownerId, out);
  }

  let webhookDelivery: WebhookDeliveryRecord | null = null;
  if (params.webhookUrl && params.signingSecret) {
    webhookDelivery = await dispatchDailyReportWebhook(
      {
        webhookUrl: params.webhookUrl,
        signingSecret: params.signingSecret,
      },
      {
        run,
        decisions: createdDecisions,
        dashboardUrl: params.dashboardUrl ?? null,
      },
    );
  }

  return {
    job: 'runDailyDecision',
    ownerId: params.ownerId,
    runDate: params.runDate,
    runId: run.id,
    productsEvaluated: run.productsEvaluated,
    outcomesEvaluated: createdOutcomes.length,
    webhook: webhookDelivery,
  };
}

async function main() {
  const ownerId = process.env.JOB_OWNER_UID ?? 'cli_default_tenant';
  const runDate =
    process.env.RUN_DATE ?? yesterdayInTimezone(process.env.SHOP_TZ ?? 'America/Sao_Paulo');
  const windowDays = Number(process.env.ENGINE_WINDOW_DAYS ?? 14);
  const evaluationWindowDays = Number(process.env.OUTCOME_WINDOW_DAYS ?? 7);

  store.getOrCreateTenant(ownerId, process.env.JOB_OWNER_EMAIL ?? 'job@tiktokshop.local', 'Daily Job');

  const summary = await runDailyDecisionJob({
    ownerId,
    runDate,
    windowDays: Number.isFinite(windowDays) ? windowDays : 14,
    evaluationWindowDays: Number.isFinite(evaluationWindowDays) ? evaluationWindowDays : 7,
    engineVersion: process.env.ENGINE_VERSION ?? 'engine-1.0.0',
    webhookUrl: process.env.DAILY_WEBHOOK_URL,
    signingSecret: process.env.WEBHOOK_SIGNING_SECRET,
    dashboardUrl: process.env.DASHBOARD_URL ?? process.env.APP_URL ?? null,
  });

  console.log(JSON.stringify(summary));
}

const isDirectEntry =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectEntry) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        job: 'runDailyDecision',
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(1);
  });
}
