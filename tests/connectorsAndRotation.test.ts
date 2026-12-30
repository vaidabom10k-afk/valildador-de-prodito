import { describe, expect, it } from 'vitest';
import { MockExternalConnectors } from '../src/connectors/mockExternalConnectors.ts';
import { OperationalStore } from '../src/server/store.ts';

describe('MockExternalConnectors', () => {
  it('mantém idempotência em updateShopPrice pela idempotencyKey', async () => {
    const connector = new MockExternalConnectors({ latencyMs: 0 });
    const first = await connector.updateShopPrice({
      productId: 'prod_sku1',
      targetPrice: 89.9,
      idempotencyKey: 'exec:dec1:v1_abcdef01',
    });
    const second = await connector.updateShopPrice({
      productId: 'prod_sku1',
      targetPrice: 99.9, // tentativa duplicada com mesma chave deve devolver cache
      idempotencyKey: 'exec:dec1:v1_abcdef01',
    });

    expect(first.externalReferenceId).toBe('tts_price_prod_sku1_abcdef01');
    expect(second).toEqual(first);
    expect(second.appliedPrice).toBe(89.9);
  });

  it('simula falha parcial única 503 em Ads e recupera no retry sem duplicar', async () => {
    const key = 'exec:dec_ads:v1_12345678';
    const connector = new MockExternalConnectors({ latencyMs: 0, failAdsOnceForKey: key });

    await expect(
      connector.updateAdsBudget({
        productId: 'prod_ads1',
        actionType: 'recommend_ads_test',
        targetAdBudget: 120,
        idempotencyKey: key,
      }),
    ).rejects.toThrow('503_mock_ads_partial_failure');

    const retried = await connector.updateAdsBudget({
      productId: 'prod_ads1',
      actionType: 'recommend_ads_test',
      targetAdBudget: 120,
      idempotencyKey: key,
    });
    expect(retried.externalReferenceId).toBe('tts_ads_prod_ads1_12345678');
    expect(retried.appliedAdBudget).toBe(120);

    const paused = await connector.updateAdsBudget({
      productId: 'prod_ads1',
      actionType: 'pause_ads_guardrail',
      targetAdBudget: 120,
      idempotencyKey: 'exec:dec_pause:v1_87654321',
    });
    expect(paused.appliedAdBudget).toBe(0);
  });

  it('gera referência determinística no rollbackExecution', async () => {
    const connector = new MockExternalConnectors({ latencyMs: 0 });
    const rolled = await connector.rollbackExecution({
      channel: 'tiktok_shop_api',
      productId: 'prod_sku1',
      previousPrice: 79.9,
      previousAdBudget: null,
    });
    expect(rolled.rolledBackRef).toBe('rollback_tiktok_shop_api_prod_sku1_p79.9_bna');
  });
});

describe('OperationalStore.rotateShopTokens', () => {
  it('aplica janela de graça no token anterior e revoga após expiração da graça', () => {
    const localStore = new OperationalStore();
    const bundle = localStore.getOrCreateTenant('uid_1', 'op@shop.test', 'Operador');
    const shopId = bundle.profile.shopId;
    const t0 = Date.parse('2026-04-01T10:00:00.000Z');

    const first = localStore.rotateShopTokens('uid_1', shopId, {
      graceHours: 24,
      expiresInDays: 90,
      revokePreviousImmediately: false,
      nowMs: t0,
    });
    expect(first).not.toBeNull();

    // Segunda rotação 1h depois com graça de 24h
    const t1 = t0 + 3_600_000;
    const second = localStore.rotateShopTokens('uid_1', shopId, {
      graceHours: 24,
      expiresInDays: 90,
      revokePreviousImmediately: false,
      nowMs: t1,
    });
    expect(second).not.toBeNull();
    expect(second!.updatedPreviousTokens).toHaveLength(1);
    expect(second!.graceUntil).not.toBeNull();

    // Durante a janela de graça (12h após t1), ambos os tokens funcionam
    const duringGrace = t1 + 12 * 3_600_000;
    expect(localStore.verifyExtensionBearer(first!.rawSecret, duringGrace)).not.toBeNull();
    expect(localStore.verifyExtensionBearer(second!.rawSecret, duringGrace)).not.toBeNull();

    // Após a janela de graça (25h após t1), o token antigo falha e o novo continua válido
    const afterGrace = t1 + 25 * 3_600_000;
    expect(localStore.verifyExtensionBearer(first!.rawSecret, afterGrace)).toBeNull();
    expect(localStore.verifyExtensionBearer(second!.rawSecret, afterGrace)).not.toBeNull();
  });

  it('revoga tokens anteriores imediatamente quando revokePreviousImmediately=true', () => {
    const localStore = new OperationalStore();
    const bundle = localStore.getOrCreateTenant('uid_2', 'op2@shop.test', 'Operador 2');
    const shopId = bundle.profile.shopId;
    const t0 = Date.parse('2026-04-01T10:00:00.000Z');

    const first = localStore.rotateShopTokens('uid_2', shopId, {
      graceHours: 24,
      expiresInDays: 90,
      revokePreviousImmediately: false,
      nowMs: t0,
    });
    const second = localStore.rotateShopTokens('uid_2', shopId, {
      graceHours: 24,
      expiresInDays: 90,
      revokePreviousImmediately: true,
      nowMs: t0 + 60_000,
    });

    expect(second!.graceUntil).toBeNull();
    expect(localStore.verifyExtensionBearer(first!.rawSecret, t0 + 61_000)).toBeNull();
    expect(localStore.verifyExtensionBearer(second!.rawSecret, t0 + 61_000)).not.toBeNull();
  });
});
