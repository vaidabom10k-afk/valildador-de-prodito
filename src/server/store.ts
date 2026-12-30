import crypto from 'node:crypto';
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
  IdempotencyReceipt,
  Product,
  ProductDecision,
  TenantStateBundle,
  UserProfile,
} from '../types/domain.ts';

type SseListener = (event: { type: string; payload: unknown }) => void;

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function makeSafeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export interface TokenAuditEvent {
  id: string;
  tenantId: string;
  shopId: string;
  tokenId: string;
  tokenPrefix: string;
  eventType:
    | 'token_issued'
    | 'token_rotated'
    | 'grace_updated'
    | 'token_revoked'
    | 'token_expired_rejected';
  actorId: string;
  actorRole: 'system_worker' | 'operator' | 'admin';
  metadata: Record<string, unknown>;
  occurredAt: string;
}

export class OperationalStore {
  private tenants = new Map<string, TenantStateBundle>();
  private tokenHashIndex = new Map<string, { ownerId: string; tokenId: string }>();
  private tokenAuditLogs = new Map<string, TokenAuditEvent[]>();
  private listeners = new Map<string, Set<SseListener>>();

  getOrCreateTenant(uid: string, email: string, displayName = ''): TenantStateBundle {
    let bundle = this.tenants.get(uid);
    if (!bundle) {
      const now = new Date().toISOString();
      const safeTenant = `tnt_${uid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18) || 'default'}`;
      bundle = {
        profile: {
          ownerId: uid,
          email: email || 'operador@tiktokshop.local',
          displayName: displayName || email.split('@')[0] || 'Operador',
          tenantId: safeTenant,
          shopId: 'shop_br_principal',
          currency: 'BRL',
          timezone: 'America/Sao_Paulo',
          rolloutPhase: 'phase_1_simulation',
          killSwitchActive: false,
          dailyFixedOverhead: 0,
          createdAt: now,
          updatedAt: now,
        },
        products: [],
        costProfiles: [],
        dailyMetrics: [],
        decisionRuns: [],
        decisions: [],
        executions: [],
        auditLogs: [],
        outcomes: [],
        extensionTokens: [],
        idempotencyReceipts: [],
        adPlans: [],
        chatMessages: [],
      };
      this.tenants.set(uid, bundle);
    }
    return bundle;
  }

  hydrateTenant(uid: string, incoming: Partial<TenantStateBundle> & { profile: UserProfile }): TenantStateBundle {
    const existing = this.tenants.get(uid);
    const merged: TenantStateBundle = {
      profile: incoming.profile,
      products: incoming.products ?? existing?.products ?? [],
      costProfiles: incoming.costProfiles ?? existing?.costProfiles ?? [],
      dailyMetrics: incoming.dailyMetrics ?? existing?.dailyMetrics ?? [],
      decisionRuns: incoming.decisionRuns ?? existing?.decisionRuns ?? [],
      decisions: incoming.decisions ?? existing?.decisions ?? [],
      executions: incoming.executions ?? existing?.executions ?? [],
      auditLogs: incoming.auditLogs ?? existing?.auditLogs ?? [],
      outcomes: incoming.outcomes ?? existing?.outcomes ?? [],
      extensionTokens: incoming.extensionTokens ?? existing?.extensionTokens ?? [],
      idempotencyReceipts: existing?.idempotencyReceipts ?? incoming.idempotencyReceipts ?? [],
      adPlans: incoming.adPlans ?? existing?.adPlans ?? [],
      chatMessages: incoming.chatMessages ?? existing?.chatMessages ?? [],
    };
    this.tenants.set(uid, merged);
    this.rebuildTokenIndexForTenant(uid, merged.extensionTokens);
    return merged;
  }

  private rebuildTokenIndexForTenant(uid: string, tokens: ExtensionToken[]) {
    for (const [hash, meta] of this.tokenHashIndex.entries()) {
      if (meta.ownerId === uid) {
        this.tokenHashIndex.delete(hash);
      }
    }
    for (const tok of tokens) {
      if (!tok.revokedAt) {
        this.tokenHashIndex.set(tok.tokenHash, { ownerId: uid, tokenId: tok.id });
      }
    }
  }

  registerToken(uid: string, token: ExtensionToken) {
    const bundle = this.tenants.get(uid);
    if (!bundle) return;
    bundle.extensionTokens.unshift(token);
    if (!token.revokedAt) {
      this.tokenHashIndex.set(token.tokenHash, { ownerId: uid, tokenId: token.id });
    }
  }

  revokeToken(uid: string, tokenId: string): ExtensionToken | null {
    const bundle = this.tenants.get(uid);
    if (!bundle) return null;
    const tok = bundle.extensionTokens.find((t) => t.id === tokenId);
    if (!tok) return null;
    const now = new Date().toISOString();
    tok.revokedAt = tok.revokedAt ?? now;
    tok.updatedAt = now;
    this.tokenHashIndex.delete(tok.tokenHash);
    return tok;
  }

  recordTokenAuditEvent(
    uid: string,
    event: Omit<TokenAuditEvent, 'id' | 'occurredAt'> & { occurredAt?: string },
  ): TokenAuditEvent {
    const entry: TokenAuditEvent = {
      ...event,
      id: makeSafeId('taud'),
      occurredAt: event.occurredAt ?? new Date().toISOString(),
    };
    const list = this.tokenAuditLogs.get(uid) ?? [];
    list.unshift(entry);
    if (list.length > 200) {
      list.length = 200;
    }
    this.tokenAuditLogs.set(uid, list);
    return entry;
  }

  getTokenAuditLogs(uid: string, shopId?: string): TokenAuditEvent[] {
    const list = this.tokenAuditLogs.get(uid) ?? [];
    if (!shopId) return list;
    return list.filter((e) => e.shopId === shopId);
  }

  rotateShopTokens(
    uid: string,
    shopId: string,
    options: {
      graceHours: number;
      expiresInDays: number;
      revokePreviousImmediately: boolean;
      label?: string;
      nowMs?: number;
    },
  ): {
    newToken: ExtensionToken;
    updatedPreviousTokens: ExtensionToken[];
    rawSecret: string;
    graceUntil: string | null;
    expiresAt: string;
  } | null {
    const bundle = this.tenants.get(uid);
    if (!bundle) return null;

    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + options.expiresInDays * 86_400_000).toISOString();
    const graceUntilIso = new Date(nowMs + options.graceHours * 3_600_000).toISOString();

    const updatedPreviousTokens: ExtensionToken[] = [];
    for (const prev of bundle.extensionTokens) {
      if (prev.tenantId !== bundle.profile.tenantId || prev.shopId !== shopId || prev.revokedAt) {
        continue;
      }
      if (options.revokePreviousImmediately) {
        prev.revokedAt = nowIso;
        prev.updatedAt = nowIso;
        this.tokenHashIndex.delete(prev.tokenHash);
      } else {
        const existingGraceMs = prev.graceUntil ? Date.parse(prev.graceUntil) : Number.POSITIVE_INFINITY;
        const candidateGraceMs = Date.parse(graceUntilIso);
        const effectiveGraceIso =
          existingGraceMs < candidateGraceMs ? prev.graceUntil! : graceUntilIso;
        prev.graceUntil = effectiveGraceIso;
        prev.updatedAt = nowIso;
      }
      updatedPreviousTokens.push(prev);
    }

    const rawSecret = `tts_ext_${crypto.randomBytes(24).toString('hex')}`;
    const tokenPrefix = rawSecret.slice(0, 16);
    const tokenHash = sha256Hex(rawSecret);

    const newToken: ExtensionToken = {
      id: makeSafeId('tok'),
      ownerId: uid,
      tenantId: bundle.profile.tenantId,
      shopId,
      label: (options.label && options.label.trim().slice(0, 120)) || `Rotação (${shopId})`,
      tokenHash,
      tokenPrefix,
      scope: 'ingest:write',
      graceUntil: null,
      expiresAt,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.registerToken(uid, newToken);

    return {
      newToken,
      updatedPreviousTokens,
      rawSecret,
      graceUntil: options.revokePreviousImmediately ? null : graceUntilIso,
      expiresAt,
    };
  }

  verifyExtensionBearer(
    rawToken: string,
    nowMs = Date.now(),
  ): {
    ownerId: string;
    tenantId: string;
    shopId: string;
    tokenId: string;
    scope: string;
  } | null {
    const candidateHash = sha256Hex(rawToken);
    for (const [storedHash, meta] of this.tokenHashIndex.entries()) {
      if (timingSafeEqualHex(storedHash, candidateHash)) {
        const bundle = this.tenants.get(meta.ownerId);
        if (!bundle) return null;
        const tok = bundle.extensionTokens.find((t) => t.id === meta.tokenId && !t.revokedAt);
        if (!tok) return null;
        if (tok.expiresAt && Date.parse(tok.expiresAt) <= nowMs) {
          return null;
        }
        if (tok.graceUntil && Date.parse(tok.graceUntil) <= nowMs) {
          return null;
        }
        tok.lastUsedAt = new Date(nowMs).toISOString();
        tok.updatedAt = tok.lastUsedAt;
        return {
          ownerId: meta.ownerId,
          tenantId: tok.tenantId,
          shopId: tok.shopId,
          tokenId: tok.id,
          scope: tok.scope ?? 'ingest:write',
        };
      }
    }
    return null;
  }

  findIdempotencyReceipt(ownerId: string, tenantId: string, key: string): IdempotencyReceipt | null {
    const bundle = this.tenants.get(ownerId);
    if (!bundle) return null;
    return (
      bundle.idempotencyReceipts.find(
        (r) => r.tenantId === tenantId && r.idempotencyKey === key,
      ) ?? null
    );
  }

  saveIdempotencyReceipt(ownerId: string, receipt: IdempotencyReceipt) {
    const bundle = this.tenants.get(ownerId);
    if (!bundle) return;
    bundle.idempotencyReceipts.unshift(receipt);
    if (bundle.idempotencyReceipts.length > 200) {
      bundle.idempotencyReceipts = bundle.idempotencyReceipts.slice(0, 200);
    }
  }

  upsertProductBySku(
    ownerId: string,
    externalSkuId: string,
    title?: string,
  ): { product: Product; created: boolean } {
    const bundle = this.tenants.get(ownerId)!;
    const now = new Date().toISOString();
    const existing = bundle.products.find((p) => p.externalSkuId === externalSkuId);
    if (existing) {
      if (title && title.trim()) {
        existing.title = title.trim();
        existing.updatedAt = now;
      }
      return { product: existing, created: false };
    }
    const created: Product = {
      id: makeSafeId('prod'),
      ownerId,
      externalSkuId,
      title: (title && title.trim()) || externalSkuId,
      lifecyclePhase: 'discovery',
      autonomyMode: 'recommend_only',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    bundle.products.unshift(created);
    return { product: created, created: true };
  }

  upsertDailyMetricCoalesce(ownerId: string, incoming: Omit<DailyMetric, 'id' | 'createdAt' | 'updatedAt'>): DailyMetric {
    const bundle = this.tenants.get(ownerId)!;
    const now = new Date().toISOString();
    const existing = bundle.dailyMetrics.find(
      (m) =>
        m.productId === incoming.productId &&
        m.metricDate === incoming.metricDate &&
        m.sourceType === incoming.sourceType,
    );

    if (existing) {
      if (existing.rawPayloadHash === incoming.rawPayloadHash) {
        return existing;
      }
      existing.schemaVersion = incoming.schemaVersion;
      existing.collectedAt = incoming.collectedAt;
      existing.ordersCount = incoming.ordersCount;
      existing.unitsSold = incoming.unitsSold;
      existing.grossRevenue = incoming.grossRevenue;
      // COALESCE: não sobrescrever dados completos anteriores com null em reenvio parcial
      existing.observedPrice = incoming.observedPrice ?? existing.observedPrice;
      existing.cancellationsCount = incoming.cancellationsCount;
      existing.refundsAmount = incoming.refundsAmount;
      existing.platformFeesAmount =
        incoming.missingFields.includes('platform_fees_amount') && existing.platformFeesAmount > 0
          ? existing.platformFeesAmount
          : incoming.platformFeesAmount;
      existing.affiliateCommAmount =
        incoming.missingFields.includes('affiliate_comm_amount') && existing.affiliateCommAmount > 0
          ? existing.affiliateCommAmount
          : incoming.affiliateCommAmount;
      existing.visits = incoming.visits ?? existing.visits;
      existing.views = incoming.views ?? existing.views;
      existing.conversionRate = incoming.conversionRate ?? existing.conversionRate;
      existing.organicRevenue = incoming.organicRevenue ?? existing.organicRevenue;
      existing.paidRevenue = incoming.paidRevenue ?? existing.paidRevenue;
      existing.adSpend = incoming.adSpend;
      existing.stockOnHand = incoming.stockOnHand ?? existing.stockOnHand;
      existing.isComplete = incoming.isComplete;
      existing.missingFields = incoming.missingFields;
      existing.rawPayloadHash = incoming.rawPayloadHash;
      existing.updatedAt = now;
      return existing;
    }

    const metricId = `dm_${incoming.productId.slice(-10)}_${incoming.metricDate.replace(/-/g, '')}_${incoming.sourceType}`;
    const created: DailyMetric = {
      ...incoming,
      id: metricId,
      createdAt: now,
      updatedAt: now,
    };
    bundle.dailyMetrics.push(created);
    return created;
  }

  addAuditLog(ownerId: string, log: Omit<DecisionAuditLog, 'id' | 'ownerId' | 'createdAt'>): DecisionAuditLog {
    const bundle = this.tenants.get(ownerId)!;
    const now = new Date().toISOString();
    const record: DecisionAuditLog = {
      ...log,
      id: makeSafeId('aud'),
      ownerId,
      createdAt: now,
    };
    bundle.auditLogs.unshift(record);
    return record;
  }

  subscribe(uid: string, listener: SseListener): () => void {
    let set = this.listeners.get(uid);
    if (!set) {
      set = new Set();
      this.listeners.set(uid, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  emit(uid: string, type: string, payload: unknown) {
    const set = this.listeners.get(uid);
    if (!set) return;
    for (const listener of set) {
      listener({ type, payload });
    }
  }

  getBundle(uid: string): TenantStateBundle | null {
    return this.tenants.get(uid) ?? null;
  }

  saveCostProfileTransactional(
    uid: string,
    input: {
      productId: string;
      validFrom: string;
      unitCogs: number;
      packagingCost: number;
      fixedOverheadPerUnit: number;
      taxRate: number;
      returnProvisionRate: number;
    },
  ): { created: CostProfile; closed: CostProfile[] } {
    const bundle = this.tenants.get(uid)!;
    const now = new Date().toISOString();
    const closed: CostProfile[] = [];

    // Fecha automaticamente vigência aberta anterior sem sobrepor histórico
    const prevDay = new Date(`${input.validFrom}T00:00:00.000Z`);
    prevDay.setUTCDate(prevDay.getUTCDate() - 1);
    const prevDayStr = prevDay.toISOString().slice(0, 10);

    for (const cp of bundle.costProfiles) {
      if (cp.productId === input.productId && cp.validTo === null && cp.validFrom <= input.validFrom) {
        cp.validTo = prevDayStr >= cp.validFrom ? prevDayStr : cp.validFrom;
        cp.updatedAt = now;
        closed.push(cp);
      }
    }

    const created: CostProfile = {
      id: makeSafeId('cost'),
      ownerId: uid,
      productId: input.productId,
      validFrom: input.validFrom,
      validTo: null,
      unitCogs: input.unitCogs,
      packagingCost: input.packagingCost,
      fixedOverheadPerUnit: input.fixedOverheadPerUnit,
      taxRate: input.taxRate,
      returnProvisionRate: input.returnProvisionRate,
      createdAt: now,
      updatedAt: now,
    };
    bundle.costProfiles.unshift(created);
    return { created, closed };
  }

  recordRun(uid: string, run: DecisionRun) {
    const bundle = this.tenants.get(uid)!;
    bundle.decisionRuns.unshift(run);
  }

  recordDecision(uid: string, decision: ProductDecision) {
    const bundle = this.tenants.get(uid)!;
    bundle.decisions.unshift(decision);
  }

  recordExecution(uid: string, execution: DecisionExecution) {
    const bundle = this.tenants.get(uid)!;
    bundle.executions.unshift(execution);
  }

  recordOutcome(uid: string, outcome: DecisionOutcome) {
    const bundle = this.tenants.get(uid)!;
    if (bundle.outcomes.some((o) => o.decisionId === outcome.decisionId)) {
      return;
    }
    bundle.outcomes.unshift(outcome);
  }

  recordAdPlan(uid: string, plan: AdPlan) {
    const bundle = this.tenants.get(uid)!;
    bundle.adPlans.unshift(plan);
  }

  recordChatMessage(uid: string, msg: ChatMessage) {
    const bundle = this.tenants.get(uid)!;
    bundle.chatMessages.push(msg);
  }
}

export const store = new OperationalStore();
