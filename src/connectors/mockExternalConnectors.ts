export interface ExternalExecutionResult {
  externalReferenceId: string;
  appliedPrice?: number | null;
  appliedAdBudget?: number | null;
}

export interface ExternalConnectors {
  updateShopPrice(params: {
    productId: string;
    targetPrice: number;
    idempotencyKey: string;
  }): Promise<ExternalExecutionResult>;

  updateAdsBudget(params: {
    productId: string;
    actionType: string;
    targetAdBudget: number | null;
    idempotencyKey: string;
  }): Promise<ExternalExecutionResult>;

  rollbackExecution(params: {
    channel: 'tiktok_shop_api' | 'ads_api' | 'manual_ack';
    productId: string;
    previousPrice: number | null;
    previousAdBudget: number | null;
  }): Promise<{ rolledBackRef: string }>;
}

export interface MockConnectorOptions {
  failAdsOnceForKey?: string;
  latencyMs?: number;
}

export class MockExternalConnectors implements ExternalConnectors {
  private readonly appliedByKey = new Map<string, ExternalExecutionResult>();
  private readonly failedOnceKeys = new Set<string>();
  private readonly latencyMs: number;

  constructor(options: MockConnectorOptions = {}) {
    this.latencyMs = options.latencyMs ?? 20;
    if (options.failAdsOnceForKey) {
      this.failedOnceKeys.add(options.failAdsOnceForKey);
    }
  }

  private async delay(): Promise<void> {
    if (this.latencyMs > 0) {
      await new Promise((r) => setTimeout(r, this.latencyMs));
    }
  }

  async updateShopPrice(params: {
    productId: string;
    targetPrice: number;
    idempotencyKey: string;
  }): Promise<ExternalExecutionResult> {
    await this.delay();
    const cached = this.appliedByKey.get(params.idempotencyKey);
    if (cached) return cached;

    const result: ExternalExecutionResult = {
      externalReferenceId: `tts_price_${params.productId}_${params.idempotencyKey.slice(-8)}`,
      appliedPrice: params.targetPrice,
    };
    this.appliedByKey.set(params.idempotencyKey, result);
    return result;
  }

  async updateAdsBudget(params: {
    productId: string;
    actionType: string;
    targetAdBudget: number | null;
    idempotencyKey: string;
  }): Promise<ExternalExecutionResult> {
    await this.delay();

    if (this.failedOnceKeys.has(params.idempotencyKey)) {
      this.failedOnceKeys.delete(params.idempotencyKey);
      throw new Error('503_mock_ads_partial_failure');
    }

    const cached = this.appliedByKey.get(params.idempotencyKey);
    if (cached) return cached;

    const result: ExternalExecutionResult = {
      externalReferenceId: `tts_ads_${params.productId}_${params.idempotencyKey.slice(-8)}`,
      appliedAdBudget: params.actionType === 'pause_ads_guardrail' ? 0 : params.targetAdBudget,
    };
    this.appliedByKey.set(params.idempotencyKey, result);
    return result;
  }

  async rollbackExecution(params: {
    channel: 'tiktok_shop_api' | 'ads_api' | 'manual_ack';
    productId: string;
    previousPrice: number | null;
    previousAdBudget: number | null;
  }): Promise<{ rolledBackRef: string }> {
    await this.delay();
    return {
      rolledBackRef: `rollback_${params.channel}_${params.productId}_p${params.previousPrice ?? 'na'}_b${params.previousAdBudget ?? 'na'}`,
    };
  }
}
