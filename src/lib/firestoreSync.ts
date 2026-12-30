import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import type {
  AdPlan,
  ChatMessage,
  CostProfile,
  DailyMetric,
  DecisionAuditLog,
  DecisionExecution,
  DecisionOutcome,
  DecisionRun,
  ExtensionToken,
  Product,
  ProductDecision,
  TenantStateBundle,
  UserProfile,
} from '../types/domain.ts';
import { db, handleFirestoreError, OperationType } from './firebase.ts';

function tsToIso(val: unknown): string {
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof val === 'string') return val;
  return new Date().toISOString();
}

export async function loadOrCreateUserWorkspace(
  uid: string,
  email: string,
  displayName: string,
): Promise<TenantStateBundle> {
  const userDocPath = `users/${uid}`;
  const userRef = doc(db, 'users', uid);

  let profile: UserProfile;
  try {
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      const data = snap.data();
      profile = {
        ownerId: String(data.ownerId ?? uid),
        email: String(data.email ?? email),
        displayName: String(data.displayName ?? displayName),
        tenantId: String(data.tenantId ?? `tnt_${uid.slice(0, 14)}`),
        shopId: String(data.shopId ?? 'shop_br_principal'),
        currency: String(data.currency ?? 'BRL'),
        timezone: String(data.timezone ?? 'America/Sao_Paulo'),
        rolloutPhase: data.rolloutPhase ?? 'phase_1_simulation',
        killSwitchActive: Boolean(data.killSwitchActive),
        dailyFixedOverhead: Number(data.dailyFixedOverhead ?? 0),
        createdAt: tsToIso(data.createdAt),
        updatedAt: tsToIso(data.updatedAt),
      };
    } else {
      const safeTenant = `tnt_${uid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18) || 'default'}`;
      const newProfile = {
        ownerId: uid,
        email: email || 'operador@tiktokshop.local',
        displayName: (displayName || email.split('@')[0] || 'Operador').slice(0, 120),
        tenantId: safeTenant,
        shopId: 'shop_br_principal',
        currency: 'BRL',
        timezone: 'America/Sao_Paulo',
        rolloutPhase: 'phase_1_simulation' as const,
        killSwitchActive: false,
        dailyFixedOverhead: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(userRef, newProfile);
      const nowIso = new Date().toISOString();
      profile = {
        ...newProfile,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, userDocPath);
  }

  async function fetchSub<T>(subName: string, maxRows = 150): Promise<T[]> {
    const colPath = `users/${uid}/${subName}`;
    try {
      const q = query(
        collection(db, 'users', uid, subName),
        where('ownerId', '==', uid),
        limit(maxRows),
      );
      const snap = await getDocs(q);
      return snap.docs.map((d) => {
        const raw = d.data();
        return {
          ...raw,
          id: d.id,
          createdAt: tsToIso(raw.createdAt),
          ...(raw.updatedAt !== undefined ? { updatedAt: tsToIso(raw.updatedAt) } : {}),
        } as T;
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, colPath);
    }
  }

  const [
    products,
    costProfiles,
    dailyMetrics,
    decisionRuns,
    decisions,
    executions,
    auditLogs,
    outcomes,
    extensionTokens,
    adPlans,
    chatMessages,
  ] = await Promise.all([
    fetchSub<Product>('products', 100),
    fetchSub<CostProfile>('costProfiles', 200),
    fetchSub<DailyMetric>('dailyMetrics', 300),
    fetchSub<DecisionRun>('decisionRuns', 50),
    fetchSub<ProductDecision>('decisions', 150),
    fetchSub<DecisionExecution>('executions', 150),
    fetchSub<DecisionAuditLog>('auditLogs', 200),
    fetchSub<DecisionOutcome>('outcomes', 100),
    fetchSub<ExtensionToken>('extensionTokens', 30),
    fetchSub<AdPlan>('adPlans', 40),
    fetchSub<ChatMessage>('chatMessages', 80),
  ]);

  return {
    profile,
    products: products.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    costProfiles: costProfiles.sort((a, b) => b.validFrom.localeCompare(a.validFrom)),
    dailyMetrics: dailyMetrics.sort((a, b) => a.metricDate.localeCompare(b.metricDate)),
    decisionRuns: decisionRuns.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    decisions: decisions.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    executions: executions.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    auditLogs: auditLogs.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
    outcomes: outcomes.sort((a, b) => b.evaluatedAt.localeCompare(a.evaluatedAt)),
    extensionTokens: extensionTokens.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    idempotencyReceipts: [],
    adPlans: adPlans.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    chatMessages: chatMessages.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
}

export async function persistProfileUpdate(
  uid: string,
  patch: Partial<
    Pick<
      UserProfile,
      | 'displayName'
      | 'shopId'
      | 'currency'
      | 'timezone'
      | 'rolloutPhase'
      | 'killSwitchActive'
      | 'dailyFixedOverhead'
    >
  >,
) {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistProductCreate(uid: string, product: Product) {
  const path = `users/${uid}/products/${product.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'products', product.id), {
      ownerId: uid,
      externalSkuId: product.externalSkuId.slice(0, 128),
      title: product.title.slice(0, 240),
      lifecyclePhase: product.lifecyclePhase,
      autonomyMode: product.autonomyMode,
      isActive: product.isActive,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistProductUpdate(
  uid: string,
  productId: string,
  patch: Partial<Pick<Product, 'title' | 'lifecyclePhase' | 'autonomyMode' | 'isActive'>>,
) {
  const path = `users/${uid}/products/${productId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'products', productId), {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistCostProfileCreate(uid: string, cost: CostProfile) {
  const path = `users/${uid}/costProfiles/${cost.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'costProfiles', cost.id), {
      ownerId: uid,
      productId: cost.productId,
      validFrom: cost.validFrom,
      validTo: cost.validTo,
      unitCogs: cost.unitCogs,
      packagingCost: cost.packagingCost,
      fixedOverheadPerUnit: cost.fixedOverheadPerUnit,
      taxRate: cost.taxRate,
      returnProvisionRate: cost.returnProvisionRate,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistCostProfileClose(uid: string, costId: string, validTo: string) {
  const path = `users/${uid}/costProfiles/${costId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'costProfiles', costId), {
      validTo,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistDailyMetric(uid: string, m: DailyMetric) {
  const path = `users/${uid}/dailyMetrics/${m.id}`;
  const ref = doc(db, 'users', uid, 'dailyMetrics', m.id);
  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      await updateDoc(ref, {
        schemaVersion: m.schemaVersion.slice(0, 32),
        collectedAt: m.collectedAt.slice(0, 64),
        ordersCount: Math.round(m.ordersCount),
        unitsSold: Math.round(m.unitsSold),
        grossRevenue: m.grossRevenue,
        observedPrice: m.observedPrice,
        cancellationsCount: Math.round(m.cancellationsCount),
        refundsAmount: m.refundsAmount,
        platformFeesAmount: m.platformFeesAmount,
        affiliateCommAmount: m.affiliateCommAmount,
        visits: m.visits,
        views: m.views,
        conversionRate: m.conversionRate,
        organicRevenue: m.organicRevenue,
        paidRevenue: m.paidRevenue,
        adSpend: m.adSpend,
        stockOnHand: m.stockOnHand,
        isComplete: m.isComplete,
        missingFields: m.missingFields.slice(0, 30),
        rawPayloadHash: m.rawPayloadHash.slice(0, 128),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        productId: m.productId,
        metricDate: m.metricDate,
        sourceType: m.sourceType,
        schemaVersion: m.schemaVersion.slice(0, 32),
        collectedAt: m.collectedAt.slice(0, 64),
        ordersCount: Math.round(m.ordersCount),
        unitsSold: Math.round(m.unitsSold),
        grossRevenue: m.grossRevenue,
        observedPrice: m.observedPrice,
        cancellationsCount: Math.round(m.cancellationsCount),
        refundsAmount: m.refundsAmount,
        platformFeesAmount: m.platformFeesAmount,
        affiliateCommAmount: m.affiliateCommAmount,
        visits: m.visits,
        views: m.views,
        conversionRate: m.conversionRate,
        organicRevenue: m.organicRevenue,
        paidRevenue: m.paidRevenue,
        adSpend: m.adSpend,
        stockOnHand: m.stockOnHand,
        isComplete: m.isComplete,
        missingFields: m.missingFields.slice(0, 30),
        rawPayloadHash: m.rawPayloadHash.slice(0, 128),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function persistDecisionRun(uid: string, run: DecisionRun) {
  const path = `users/${uid}/decisionRuns/${run.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'decisionRuns', run.id), {
      ownerId: uid,
      runDate: run.runDate,
      engineVersion: run.engineVersion.slice(0, 64),
      modelVersion: run.modelVersion ? run.modelVersion.slice(0, 64) : null,
      status: run.status,
      productsEvaluated: Math.round(run.productsEvaluated),
      startedAt: run.startedAt.slice(0, 64),
      finishedAt: run.finishedAt ? run.finishedAt.slice(0, 64) : null,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistDecisionCreate(uid: string, d: ProductDecision) {
  const path = `users/${uid}/decisions/${d.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'decisions', d.id), {
      ownerId: uid,
      runId: d.runId,
      productId: d.productId,
      referenceDate: d.referenceDate,
      phaseAtDecision: d.phaseAtDecision,
      actionType: d.actionType,
      proposedPrice: d.proposedPrice,
      proposedAdBudget: d.proposedAdBudget,
      mathSnapshot: d.mathSnapshot,
      guardrailsPassed: d.guardrailsPassed,
      guardrailReasons: d.guardrailReasons.slice(0, 30),
      rationaleText: d.rationaleText.slice(0, 2000),
      confidenceScore: d.confidenceScore,
      executionStatus: d.executionStatus,
      decidedBy: d.decidedBy.slice(0, 128),
      approvalVersion: d.approvalVersion,
      approvedBy: d.approvedBy,
      approvedAt: d.approvedAt,
      rejectionReason: d.rejectionReason,
      executedAt: d.executedAt,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistDecisionApproval(uid: string, d: ProductDecision) {
  const path = `users/${uid}/decisions/${d.id}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'decisions', d.id), {
      executionStatus: 'approved',
      approvalVersion: d.approvalVersion,
      approvedBy: d.approvedBy,
      approvedAt: d.approvedAt,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistDecisionRejection(uid: string, d: ProductDecision) {
  const path = `users/${uid}/decisions/${d.id}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'decisions', d.id), {
      executionStatus: 'rejected',
      approvalVersion: d.approvalVersion,
      rejectionReason: (d.rejectionReason ?? '').slice(0, 1000),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistDecisionExecuted(uid: string, d: ProductDecision) {
  const path = `users/${uid}/decisions/${d.id}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'decisions', d.id), {
      executionStatus: d.executionStatus,
      executedAt: d.executedAt,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistExecutionCreate(uid: string, e: DecisionExecution) {
  const path = `users/${uid}/executions/${e.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'executions', e.id), {
      ownerId: uid,
      decisionId: e.decisionId,
      idempotencyKey: e.idempotencyKey.slice(0, 180),
      executionChannel: e.executionChannel,
      actionType: e.actionType,
      targetPrice: e.targetPrice,
      targetAdBudget: e.targetAdBudget,
      previousPrice: e.previousPrice,
      previousAdBudget: e.previousAdBudget,
      revalidationPassed: e.revalidationPassed,
      revalidationReasons: e.revalidationReasons.slice(0, 30),
      status: e.status,
      externalReferenceId: e.externalReferenceId,
      errorCode: e.errorCode,
      executedBy: e.executedBy.slice(0, 128),
      startedAt: e.startedAt.slice(0, 64),
      finishedAt: e.finishedAt,
      rolledBackAt: e.rolledBackAt,
      rollbackReason: e.rollbackReason,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistExecutionUpdate(uid: string, e: DecisionExecution) {
  const path = `users/${uid}/executions/${e.id}`;
  try {
    if (e.status === 'rolled_back') {
      await updateDoc(doc(db, 'users', uid, 'executions', e.id), {
        status: 'rolled_back',
        rolledBackAt: e.rolledBackAt,
        rollbackReason: (e.rollbackReason ?? '').slice(0, 1000),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'users', uid, 'executions', e.id), {
        status: e.status,
        externalReferenceId: e.externalReferenceId,
        errorCode: e.errorCode,
        finishedAt: e.finishedAt,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistAuditLog(uid: string, log: DecisionAuditLog) {
  const path = `users/${uid}/auditLogs/${log.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'auditLogs', log.id), {
      ownerId: uid,
      decisionId: log.decisionId,
      executionId: log.executionId,
      eventType: log.eventType,
      actorId: log.actorId.slice(0, 128),
      actorRole: log.actorRole,
      payloadSnapshot: log.payloadSnapshot,
      occurredAt: log.occurredAt.slice(0, 64),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistOutcomeCreate(uid: string, o: DecisionOutcome) {
  const path = `users/${uid}/outcomes/${o.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'outcomes', o.id), {
      ownerId: uid,
      decisionId: o.decisionId,
      evaluationWindowDays: Math.round(o.evaluationWindowDays),
      evaluatedAt: o.evaluatedAt.slice(0, 64),
      netProfitBefore: o.netProfitBefore,
      netProfitAfter: o.netProfitAfter,
      unitsBefore: o.unitsBefore,
      unitsAfter: o.unitsAfter,
      effectiveRoas: o.effectiveRoas,
      wasSuccessful: o.wasSuccessful,
      notes: o.notes.slice(0, 2000),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistOutcomeNotes(uid: string, outcomeId: string, notes: string) {
  const path = `users/${uid}/outcomes/${outcomeId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'outcomes', outcomeId), {
      notes: notes.slice(0, 2000),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistExtensionTokenCreate(uid: string, t: ExtensionToken) {
  const path = `users/${uid}/extensionTokens/${t.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'extensionTokens', t.id), {
      ownerId: uid,
      tenantId: t.tenantId,
      shopId: t.shopId,
      label: t.label.slice(0, 120),
      tokenHash: t.tokenHash,
      tokenPrefix: t.tokenPrefix.slice(0, 24),
      scope: (t.scope ?? 'ingest:write').slice(0, 64),
      graceUntil: t.graceUntil ?? null,
      expiresAt: t.expiresAt ?? null,
      revokedAt: t.revokedAt,
      lastUsedAt: t.lastUsedAt,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistExtensionTokenRevoke(uid: string, tokenId: string, revokedAt: string) {
  const path = `users/${uid}/extensionTokens/${tokenId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'extensionTokens', tokenId), {
      revokedAt,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistExtensionTokenGraceUpdate(
  uid: string,
  tokenId: string,
  graceUntil: string,
) {
  const path = `users/${uid}/extensionTokens/${tokenId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'extensionTokens', tokenId), {
      graceUntil,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function persistAdPlanCreate(uid: string, p: AdPlan) {
  const path = `users/${uid}/adPlans/${p.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'adPlans', p.id), {
      ownerId: uid,
      productId: p.productId,
      title: p.title.slice(0, 240),
      dailyBudget: p.dailyBudget,
      targetCpa: p.targetCpa,
      minRoas: p.minRoas,
      targetRoas: p.targetRoas,
      planMarkdown: p.planMarkdown.slice(0, 8000),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function persistChatMessageCreate(uid: string, m: ChatMessage) {
  const path = `users/${uid}/chatMessages/${m.id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'chatMessages', m.id), {
      ownerId: uid,
      role: m.role,
      content: m.content.slice(0, 12000),
      productId: m.productId,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
