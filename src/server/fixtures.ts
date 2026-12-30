import type {
  CostProfile,
  DailyMetric,
  DecisionAuditLog,
  DecisionExecution,
  Product,
  ProductDecision,
} from '../types/domain.ts';
import { computeMathSnapshot } from './decisionEngine.ts';
import { makeSafeId, sha256Hex } from './store.ts';

function dateDaysAgo(daysAgo: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

export function buildPhase1ValidationFixtures(ownerId: string): {
  products: Product[];
  costProfiles: CostProfile[];
  dailyMetrics: DailyMetric[];
  historicalDecision: ProductDecision;
  historicalExecution: DecisionExecution;
  historicalAuditLog: DecisionAuditLog;
} {
  const now = new Date().toISOString();

  const p1: Product = {
    id: makeSafeId('prod'),
    ownerId,
    externalSkuId: 'TT-BLENDER-01',
    title: 'Mini Liquidificador Portátil USB-C 6 Lâminas',
    lifecyclePhase: 'profitable',
    autonomyMode: 'recommend_only',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  const p2: Product = {
    id: makeSafeId('prod'),
    ownerId,
    externalSkuId: 'TT-BRUSH-02',
    title: 'Escova Alisadora Cerâmica Compacta Bivolt',
    lifecyclePhase: 'price_testing',
    autonomyMode: 'recommend_only',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  const p3: Product = {
    id: makeSafeId('prod'),
    ownerId,
    externalSkuId: 'TT-LAMP-03',
    title: 'Luminária LED Magnética com Sensor de Presença',
    lifecyclePhase: 'scale',
    autonomyMode: 'recommend_only',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  const p4: Product = {
    id: makeSafeId('prod'),
    ownerId,
    externalSkuId: 'TT-ORG-04',
    title: 'Organizador Acrílico Giratório 360°',
    lifecyclePhase: 'discovery',
    autonomyMode: 'recommend_only',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  const cost1: CostProfile = {
    id: makeSafeId('cost'),
    ownerId,
    productId: p1.id,
    validFrom: dateDaysAgo(30),
    validTo: null,
    unitCogs: 29.5,
    packagingCost: 3.2,
    fixedOverheadPerUnit: 1.8,
    taxRate: 0.06,
    returnProvisionRate: 0.02,
    createdAt: now,
    updatedAt: now,
  };

  const cost2: CostProfile = {
    id: makeSafeId('cost'),
    ownerId,
    productId: p2.id,
    validFrom: dateDaysAgo(30),
    validTo: null,
    unitCogs: 42.0,
    packagingCost: 4.0,
    fixedOverheadPerUnit: 2.0,
    taxRate: 0.06,
    returnProvisionRate: 0.03,
    createdAt: now,
    updatedAt: now,
  };

  const cost3: CostProfile = {
    id: makeSafeId('cost'),
    ownerId,
    productId: p3.id,
    validFrom: dateDaysAgo(30),
    validTo: null,
    unitCogs: 24.0,
    packagingCost: 2.5,
    fixedOverheadPerUnit: 1.5,
    taxRate: 0.06,
    returnProvisionRate: 0.02,
    createdAt: now,
    updatedAt: now,
  };

  const dailyMetrics: DailyMetric[] = [];

  // SKU 1: 18 dias completos (permite testar elasticidade + avaliador de 7 dias antes/depois)
  for (let d = 18; d >= 1; d--) {
    const metricDate = dateDaysAgo(d);
    const afterIncrease = d <= 8;
    const price = afterIncrease ? 84.9 : 79.9;
    const units = afterIncrease ? 11 + (d % 3) : 10 + (d % 3);
    const revenue = Number((price * units).toFixed(2));
    const platformFees = Number((revenue * 0.08).toFixed(2));
    const affComm = Number((revenue * 0.05).toFixed(2));
    const adSpend = afterIncrease ? 65 : 55;
    dailyMetrics.push({
      id: `dm_${p1.id.slice(-10)}_${metricDate.replace(/-/g, '')}_extension`,
      ownerId,
      productId: p1.id,
      metricDate,
      sourceType: 'extension',
      schemaVersion: '1.0.0',
      collectedAt: `${metricDate}T23:40:00-03:00`,
      ordersCount: Math.max(1, units - 1),
      unitsSold: units,
      grossRevenue: revenue,
      observedPrice: price,
      cancellationsCount: d % 4 === 0 ? 1 : 0,
      refundsAmount: d % 7 === 0 ? price : 0,
      platformFeesAmount: platformFees,
      affiliateCommAmount: affComm,
      visits: units * 28,
      views: units * 75,
      conversionRate: 0.036,
      organicRevenue: Number((revenue * 0.72).toFixed(2)),
      paidRevenue: Number((revenue * 0.28).toFixed(2)),
      adSpend,
      stockOnHand: 280 - (18 - d) * 6,
      isComplete: true,
      missingFields: [],
      rawPayloadHash: sha256Hex(`${p1.externalSkuId}:${metricDate}:${units}:${price}`),
      createdAt: now,
      updatedAt: now,
    });
  }

  // SKU 2: 9 dias completos, mas ruptura iminente de estoque (14 unidades -> < 10 dias cobertura)
  for (let d = 9; d >= 1; d--) {
    const metricDate = dateDaysAgo(d);
    const price = 119.9;
    const units = 6 + (d % 2);
    const revenue = Number((price * units).toFixed(2));
    dailyMetrics.push({
      id: `dm_${p2.id.slice(-10)}_${metricDate.replace(/-/g, '')}_extension`,
      ownerId,
      productId: p2.id,
      metricDate,
      sourceType: 'extension',
      schemaVersion: '1.0.0',
      collectedAt: `${metricDate}T23:40:00-03:00`,
      ordersCount: units,
      unitsSold: units,
      grossRevenue: revenue,
      observedPrice: price,
      cancellationsCount: 0,
      refundsAmount: 0,
      platformFeesAmount: Number((revenue * 0.08).toFixed(2)),
      affiliateCommAmount: Number((revenue * 0.04).toFixed(2)),
      visits: units * 32,
      views: units * 90,
      conversionRate: 0.031,
      organicRevenue: revenue,
      paidRevenue: 0,
      adSpend: 0,
      stockOnHand: d === 1 ? 14 : 14 + d * 6,
      isComplete: true,
      missingFields: [],
      rawPayloadHash: sha256Hex(`${p2.externalSkuId}:${metricDate}:${units}`),
      createdAt: now,
      updatedAt: now,
    });
  }

  // SKU 3: 8 dias completos com pico de reembolso (> 12%) + ad_spend ativo -> dispara pause_ads_guardrail
  for (let d = 8; d >= 1; d--) {
    const metricDate = dateDaysAgo(d);
    const price = 64.9;
    const units = 8;
    const revenue = Number((price * units).toFixed(2));
    dailyMetrics.push({
      id: `dm_${p3.id.slice(-10)}_${metricDate.replace(/-/g, '')}_extension`,
      ownerId,
      productId: p3.id,
      metricDate,
      sourceType: 'extension',
      schemaVersion: '1.0.0',
      collectedAt: `${metricDate}T23:40:00-03:00`,
      ordersCount: 7,
      unitsSold: units,
      grossRevenue: revenue,
      observedPrice: price,
      cancellationsCount: 2,
      refundsAmount: Number((revenue * 0.16).toFixed(2)),
      platformFeesAmount: Number((revenue * 0.08).toFixed(2)),
      affiliateCommAmount: Number((revenue * 0.06).toFixed(2)),
      visits: 290,
      views: 840,
      conversionRate: 0.027,
      organicRevenue: Number((revenue * 0.4).toFixed(2)),
      paidRevenue: Number((revenue * 0.6).toFixed(2)),
      adSpend: 110,
      stockOnHand: 180,
      isComplete: true,
      missingFields: [],
      rawPayloadHash: sha256Hex(`${p3.externalSkuId}:${metricDate}:${units}`),
      createdAt: now,
      updatedAt: now,
    });
  }

  // SKU 4: 6 dias sem perfil de custo cadastrado (e 1 dia parcial) -> bloqueio block_incomplete_data
  for (let d = 6; d >= 1; d--) {
    const metricDate = dateDaysAgo(d);
    const price = 54.9;
    const units = 5;
    const revenue = Number((price * units).toFixed(2));
    const missing = d === 1 ? ['platform_fees_amount', 'stock_on_hand'] : [];
    dailyMetrics.push({
      id: `dm_${p4.id.slice(-10)}_${metricDate.replace(/-/g, '')}_extension`,
      ownerId,
      productId: p4.id,
      metricDate,
      sourceType: 'extension',
      schemaVersion: '1.0.0',
      collectedAt: `${metricDate}T23:40:00-03:00`,
      ordersCount: 5,
      unitsSold: units,
      grossRevenue: revenue,
      observedPrice: price,
      cancellationsCount: 0,
      refundsAmount: 0,
      platformFeesAmount: d === 1 ? 0 : Number((revenue * 0.08).toFixed(2)),
      affiliateCommAmount: 0,
      visits: 160,
      views: 490,
      conversionRate: 0.031,
      organicRevenue: revenue,
      paidRevenue: 0,
      adSpend: 0,
      stockOnHand: d === 1 ? null : 95,
      isComplete: missing.length === 0,
      missingFields: missing,
      rawPayloadHash: sha256Hex(`${p4.externalSkuId}:${metricDate}:${units}`),
      createdAt: now,
      updatedAt: now,
    });
  }

  // Decisão histórica executada há 9 dias no SKU 1 (para o usuário testar o avaliador de 7 dias!)
  const p1EarlyMetrics = dailyMetrics.filter(
    (m) => m.productId === p1.id && m.metricDate <= dateDaysAgo(10),
  );
  const historicalSnap = computeMathSnapshot(p1EarlyMetrics, cost1, 0);
  const executedDate = dateDaysAgo(9);
  const executedIso = `${executedDate}T11:30:00.000Z`;
  const decisionId = makeSafeId('dec');
  const executionId = makeSafeId('exec');

  const historicalDecision: ProductDecision = {
    id: decisionId,
    ownerId,
    runId: makeSafeId('run'),
    productId: p1.id,
    referenceDate: dateDaysAgo(9),
    phaseAtDecision: 'price_testing',
    actionType: 'test_price_increase',
    proposedPrice: 84.9,
    proposedAdBudget: null,
    mathSnapshot: historicalSnap,
    guardrailsPassed: true,
    guardrailReasons: [],
    rationaleText:
      'Demanda orgânica estável e margem real positiva em R$ 79,90. Teste de aumento controlado de +R$ 5,00 (+6,3%) dentro do teto de +8% por ciclo.',
    confidenceScore: 0.84,
    executionStatus: 'executed',
    decidedBy: 'ai_engine',
    approvalVersion: 2,
    approvedBy: ownerId,
    approvedAt: executedIso,
    rejectionReason: null,
    executedAt: executedIso,
    createdAt: executedIso,
    updatedAt: executedIso,
  };

  const historicalExecution: DecisionExecution = {
    id: executionId,
    ownerId,
    decisionId,
    idempotencyKey: `exec:${decisionId}:v1`,
    executionChannel: 'manual_ack',
    actionType: 'test_price_increase',
    targetPrice: 84.9,
    targetAdBudget: null,
    previousPrice: 79.9,
    previousAdBudget: 0,
    revalidationPassed: true,
    revalidationReasons: [],
    status: 'succeeded',
    externalReferenceId: `MANUAL-${decisionId.slice(-6).toUpperCase()}`,
    errorCode: null,
    executedBy: ownerId,
    startedAt: executedIso,
    finishedAt: executedIso,
    rolledBackAt: null,
    rollbackReason: null,
    createdAt: executedIso,
    updatedAt: executedIso,
  };

  const historicalAuditLog: DecisionAuditLog = {
    id: makeSafeId('aud'),
    ownerId,
    decisionId,
    executionId,
    eventType: 'execution_succeeded',
    actorId: ownerId,
    actorRole: 'operator',
    payloadSnapshot: {
      previous_price: 79.9,
      target_price: 84.9,
      channel: 'manual_ack',
    },
    occurredAt: executedIso,
    createdAt: executedIso,
  };

  return {
    products: [p1, p2, p3, p4],
    costProfiles: [cost1, cost2, cost3],
    dailyMetrics,
    historicalDecision,
    historicalExecution,
    historicalAuditLog,
  };
}
