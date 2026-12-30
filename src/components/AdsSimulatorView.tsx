import { useMemo, useState } from 'react';
import { AlertTriangle, Check, Sparkles, X } from 'lucide-react';
import type { AdPlan, Product, TenantStateBundle } from '../types/domain.ts';
import { formatCurrency, formatDateTime, formatNumber, formatPercent } from '../lib/format.ts';

interface AdsSimulatorViewProps {
  bundle: TenantStateBundle;
  busyAction: string | null;
  onGenerateAdPlan: (input: {
    productId: string;
    simulatedDailyBudget: number;
    simulatedCpa: number;
    safetyMarginPct: number;
  }) => Promise<AdPlan | null>;
}

function findActiveCost(bundle: TenantStateBundle, productId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = bundle.costProfiles
    .filter(
      (c) =>
        c.productId === productId &&
        c.validFrom <= today &&
        (c.validTo === null || c.validTo >= today),
    )
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom));
  return rows[0] ?? null;
}

export function AdsSimulatorView({
  bundle,
  busyAction,
  onGenerateAdPlan,
}: AdsSimulatorViewProps) {
  const [selectedProductId, setSelectedProductId] = useState<string>(
    bundle.products[0]?.id ?? '',
  );
  const [dailyBudget, setDailyBudget] = useState<number>(120);
  const [targetCpa, setTargetCpa] = useState<number>(18);
  const [safetyMarginPct, setSafetyMarginPct] = useState<number>(20);
  const [activePlanId, setActivePlanId] = useState<string | null>(
    bundle.adPlans[0]?.id ?? null,
  );

  const selectedProduct: Product | null = useMemo(() => {
    if (selectedProductId) {
      const found = bundle.products.find((p) => p.id === selectedProductId);
      if (found) return found;
    }
    return bundle.products[0] ?? null;
  }, [bundle.products, selectedProductId]);

  const metricsWindow = useMemo(() => {
    if (!selectedProduct) return [];
    return bundle.dailyMetrics
      .filter((m) => m.productId === selectedProduct.id)
      .sort((a, b) => a.metricDate.localeCompare(b.metricDate))
      .slice(-14);
  }, [bundle.dailyMetrics, selectedProduct]);

  const activeCost = useMemo(() => {
    if (!selectedProduct) return null;
    return findActiveCost(bundle, selectedProduct.id);
  }, [bundle, selectedProduct]);

  const latestDecision = useMemo(() => {
    if (!selectedProduct) return null;
    return bundle.decisions.find((d) => d.productId === selectedProduct.id) ?? null;
  }, [bundle.decisions, selectedProduct]);

  const analysis = useMemo(() => {
    if (!selectedProduct || metricsWindow.length === 0) return null;

    const unitsTotal = metricsWindow.reduce((s, m) => s + m.unitsSold, 0);
    const grossTotal = metricsWindow.reduce((s, m) => s + m.grossRevenue, 0);
    const feesTotal = metricsWindow.reduce(
      (s, m) => s + m.platformFeesAmount + m.affiliateCommAmount,
      0,
    );
    const refundsTotal = metricsWindow.reduce((s, m) => s + m.refundsAmount, 0);
    const visitsTotal = metricsWindow.reduce((s, m) => s + (m.visits ?? 0), 0);
    const ordersTotal = metricsWindow.reduce((s, m) => s + m.ordersCount, 0);
    const latest = metricsWindow[metricsWindow.length - 1];

    const observedPrice =
      unitsTotal > 0 ? grossTotal / unitsTotal : (latest.observedPrice ?? 0);
    const unitsAvgDay = unitsTotal / metricsWindow.length;
    const feePerUnit = unitsTotal > 0 ? feesTotal / unitsTotal : 0;
    const refundRate = grossTotal > 0 ? refundsTotal / grossTotal : 0;
    const convRate =
      visitsTotal > 0 ? ordersTotal / visitsTotal : (latest.conversionRate ?? null);
    const stockDaysCover =
      latest.stockOnHand != null && unitsAvgDay > 0
        ? latest.stockOnHand / unitsAvgDay
        : null;

    let unitProfitBeforeAds = 0;
    let realMarginPct = 0;
    let maxCpa = 0;
    let minRoas = 999;

    if (activeCost && observedPrice > 0) {
      const netRevUnit =
        observedPrice * (1 - activeCost.taxRate - activeCost.returnProvisionRate) - feePerUnit;
      unitProfitBeforeAds =
        netRevUnit -
        activeCost.unitCogs -
        activeCost.packagingCost -
        activeCost.fixedOverheadPerUnit;
      realMarginPct = unitProfitBeforeAds / observedPrice;
      maxCpa = Math.max(unitProfitBeforeAds, 0);
      minRoas = unitProfitBeforeAds > 0 ? observedPrice / unitProfitBeforeAds : 999;
    }

    const sRatio = safetyMarginPct / 100;
    const targetRoas =
      unitProfitBeforeAds > 0
        ? observedPrice / Math.max(unitProfitBeforeAds * (1 - sRatio), 0.01)
        : 999;

    const estOrdersDay = targetCpa > 0 ? dailyBudget / targetCpa : 0;
    const projectedDailyProfit = estOrdersDay * (unitProfitBeforeAds - targetCpa);
    const projectedMonthlyProfit = projectedDailyProfit * 30;
    const isCpaViable = targetCpa <= maxCpa && maxCpa > 0;
    const allComplete = metricsWindow.every((m) => m.isComplete);

    const checks = [
      {
        label: 'Demanda orgânica validada (>= 3 unid/dia)',
        passed: unitsAvgDay >= 3,
        detail: `${formatNumber(unitsAvgDay, 1)} unid/dia`,
      },
      {
        label: 'Margem real antes de anúncios (>= 12%)',
        passed: activeCost != null && realMarginPct >= 0.12,
        detail: activeCost ? formatPercent(realMarginPct, 1) : 'Sem custo vigente',
      },
      {
        label: 'CPA simulado dentro do CPA máximo',
        passed: isCpaViable,
        detail: `${formatCurrency(targetCpa, bundle.profile.currency)} vs máx ${formatCurrency(maxCpa, bundle.profile.currency)}`,
      },
      {
        label: 'Cobertura de estoque segura (>= 10 dias)',
        passed: stockDaysCover != null && stockDaysCover >= 10,
        detail:
          stockDaysCover != null ? `${formatNumber(stockDaysCover, 1)} dias` : 'Sem estoque lido',
        criticalBlock: stockDaysCover != null && stockDaysCover < 10,
      },
      {
        label: 'Taxa de reembolso controlada (<= 12%)',
        passed: refundRate <= 0.12,
        detail: formatPercent(refundRate, 1),
      },
      {
        label: 'Taxa de conversão registrada (>= 1,5%)',
        passed: convRate != null && convRate >= 0.015,
        detail: convRate != null ? formatPercent(convRate, 2) : 'Não informada',
      },
      {
        label: 'Integridade completa dos dados (sem quarentena)',
        passed: allComplete && activeCost != null,
        detail: allComplete && activeCost ? '100% íntegro' : 'Dados ou custos pendentes',
      },
    ];

    const passedCount = checks.filter((c) => c.passed).length;
    const stockBlocked = stockDaysCover != null && stockDaysCover < 10;

    return {
      observedPrice,
      unitsAvgDay,
      unitProfitBeforeAds,
      realMarginPct,
      maxCpa,
      minRoas,
      targetRoas,
      estOrdersDay,
      projectedDailyProfit,
      projectedMonthlyProfit,
      stockDaysCover,
      stockBlocked,
      checks,
      passedCount,
      isScaleReady: passedCount >= 6 && !stockBlocked && isCpaViable,
    };
  }, [
    activeCost,
    bundle.profile.currency,
    dailyBudget,
    metricsWindow,
    safetyMarginPct,
    selectedProduct,
    targetCpa,
  ]);

  const productPlans = useMemo(() => {
    if (!selectedProduct) return bundle.adPlans;
    return bundle.adPlans.filter((p) => p.productId === selectedProduct.id);
  }, [bundle.adPlans, selectedProduct]);

  const activePlan = useMemo(() => {
    if (activePlanId) {
      const found = bundle.adPlans.find((p) => p.id === activePlanId);
      if (found) return found;
    }
    return productPlans[0] ?? bundle.adPlans[0] ?? null;
  }, [activePlanId, bundle.adPlans, productPlans]);

  const handleGenerate = async () => {
    if (!selectedProduct) return;
    const created = await onGenerateAdPlan({
      productId: selectedProduct.id,
      simulatedDailyBudget: dailyBudget,
      simulatedCpa: targetCpa,
      safetyMarginPct: safetyMarginPct / 100,
    });
    if (created) {
      setActivePlanId(created.id);
    }
  };

  const isGenerating = busyAction === 'generate_ad_plan';

  return (
    <div className="space-y-8">
      {/* Cabeçalho e seletor de SKU */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E2E8F0] pb-6">
        <div className="max-w-2xl">
          <p className="text-xs font-medium uppercase tracking-wider text-[#64748B]">
            Escala e Anúncios · TikTok Ads & GMV Max
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#0F172A]">
            Viabilidade Financeira, Simulador de ROAS e Plano Pronto
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-[#475569]">
            Valide se o produto suporta tráfego pago com margem positiva antes de alocar orçamento
            e gere um plano acionável com Google AI baseado no snapshot matemático real.
          </p>
        </div>

        <div className="min-w-[260px]">
          <label className="block text-xs font-medium text-[#64748B]">Produto em análise</label>
          <select
            value={selectedProduct?.id ?? ''}
            onChange={(e) => {
              setSelectedProductId(e.target.value);
              const target = bundle.products.find((p) => p.id === e.target.value);
              if (target) {
                const dec = bundle.decisions.find((d) => d.productId === target.id);
                if (dec && dec.mathSnapshot.max_cpa > 0) {
                  setTargetCpa(Number((dec.mathSnapshot.max_cpa * 0.7).toFixed(2)));
                }
              }
            }}
            className="mt-1 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
          >
            {bundle.products.length === 0 && <option value="">Nenhum produto cadastrado</option>}
            {bundle.products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.externalSkuId} — {p.title}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!selectedProduct || !analysis ? (
        <div className="rounded-lg border border-[#E2E8F0] bg-white px-6 py-12 text-center text-sm text-[#64748B]">
          Cadastre um produto com histórico diário (via Extensão Chrome ou cenários de validação na
          Central IA) para liberar o simulador de escala e ROAS.
        </div>
      ) : (
        <>
          {/* Alerta de bloqueio de estoque */}
          {analysis.stockBlocked && (
            <div className="flex items-start gap-3 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-5 py-4 text-sm text-[#991B1B]">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#DC2626]" />
              <div>
                <p className="font-semibold">
                  Escala paga bloqueada por cobertura de estoque crítica (
                  {formatNumber(analysis.stockDaysCover, 1)} dias)
                </p>
                <p className="mt-0.5 text-xs text-[#7F1D1D]">
                  Os guardrails exigem pelo menos 10 dias de cobertura antes de testar anúncios para
                  evitar ruptura imediata e penalização de ranqueamento na TikTok Shop.
                </p>
              </div>
            </div>
          )}

          {/* Grade Principal: Checklist 7 critérios + Simulador Interativo */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Checklist de Viabilidade (7 critérios) */}
            <section className="rounded-lg border border-[#E2E8F0] bg-white lg:col-span-5">
              <div className="flex items-center justify-between border-b border-[#E2E8F0] px-6 py-4">
                <div>
                  <h2 className="text-base font-semibold text-[#0F172A]">
                    Auditoria de Viabilidade (7 Critérios)
                  </h2>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    Verificação determinística antes de investir em mídia paga
                  </p>
                </div>
                <span
                  className={`font-mono text-sm font-semibold tabular-nums ${
                    analysis.isScaleReady ? 'text-[#16A34A]' : 'text-[#D97706]'
                  }`}
                >
                  {analysis.passedCount}/7
                </span>
              </div>

              <div className="divide-y divide-[#F1F5F9] px-6 py-2">
                {analysis.checks.map((item) => (
                  <div key={item.label} className="flex items-start justify-between gap-3 py-3">
                    <div className="flex items-start gap-2.5">
                      {item.passed ? (
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#16A34A]" />
                      ) : (
                        <X className="mt-0.5 h-4 w-4 shrink-0 text-[#DC2626]" />
                      )}
                      <span className="text-xs font-medium text-[#0F172A]">{item.label}</span>
                    </div>
                    <span
                      className={`shrink-0 font-mono text-xs tabular-nums ${
                        item.passed ? 'text-[#475569]' : 'text-[#DC2626]'
                      }`}
                    >
                      {item.detail}
                    </span>
                  </div>
                ))}
              </div>

              {latestDecision && (
                <div className="border-t border-[#E2E8F0] bg-[#F8FAFC] px-6 py-3.5 text-xs text-[#475569]">
                  <span className="font-medium text-[#0F172A]">Última leitura do motor: </span>
                  Preço observado{' '}
                  <span className="font-mono tabular-nums text-[#0F172A]">
                    {formatCurrency(latestDecision.mathSnapshot.observed_price, bundle.profile.currency)}
                  </span>{' '}
                  · Lucro unit. pré-ads{' '}
                  <span className="font-mono tabular-nums text-[#0F172A]">
                    {formatCurrency(
                      latestDecision.mathSnapshot.unit_profit_before_ads,
                      bundle.profile.currency,
                    )}
                  </span>
                </div>
              )}
            </section>

            {/* Simulador de Orçamento, CPA e Margem de Segurança */}
            <section className="rounded-lg border border-[#E2E8F0] bg-white lg:col-span-7">
              <div className="border-b border-[#E2E8F0] px-6 py-4">
                <h2 className="text-base font-semibold text-[#0F172A]">
                  Simulador de ROAS, CPA e Lucro Líquido Pós-Anúncios
                </h2>
                <p className="mt-0.5 text-xs text-[#64748B]">
                  Ajuste orçamento diário, CPA alvo e folga de segurança (s) para projetar o
                  retorno real da campanha.
                </p>
              </div>

              <div className="space-y-6 p-6">
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
                  <div>
                    <label className="flex items-center justify-between text-xs font-medium text-[#475569]">
                      <span>Orçamento diário</span>
                      <span className="font-mono text-[#0F172A] tabular-nums">
                        {formatCurrency(dailyBudget, bundle.profile.currency)}
                      </span>
                    </label>
                    <input
                      type="number"
                      min={20}
                      max={10000}
                      step={10}
                      value={dailyBudget}
                      onChange={(e) => setDailyBudget(Math.max(10, Number(e.target.value) || 0))}
                      className="mt-1.5 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-sm tabular-nums text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="flex items-center justify-between text-xs font-medium text-[#475569]">
                      <span>CPA alvo simulado</span>
                      <span className="font-mono text-[#0F172A] tabular-nums">
                        Máx {formatCurrency(analysis.maxCpa, bundle.profile.currency)}
                      </span>
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      step={0.5}
                      value={targetCpa}
                      onChange={(e) => setTargetCpa(Math.max(1, Number(e.target.value) || 1))}
                      className="mt-1.5 w-full rounded-md border border-[#CBD5E1] px-3 py-2 font-mono text-sm tabular-nums text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="flex items-center justify-between text-xs font-medium text-[#475569]">
                      <span>Margem segurança (s)</span>
                      <span className="font-mono text-[#0F172A] tabular-nums">
                        {safetyMarginPct}%
                      </span>
                    </label>
                    <input
                      type="range"
                      min={5}
                      max={45}
                      step={5}
                      value={safetyMarginPct}
                      onChange={(e) => setSafetyMarginPct(Number(e.target.value))}
                      className="mt-3 w-full accent-[#1D4ED8]"
                    />
                  </div>
                </div>

                {/* Métricas Calculadas */}
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-[#E2E8F0] bg-[#E2E8F0] sm:grid-cols-4">
                  <div className="bg-[#F8FAFC] p-4">
                    <p className="text-[11px] font-medium text-[#64748B]">ROAS mínimo (Break-even)</p>
                    <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-[#0F172A]">
                      {analysis.minRoas < 900 ? `${formatNumber(analysis.minRoas, 2)}x` : 'Inviável'}
                    </p>
                  </div>
                  <div className="bg-[#F8FAFC] p-4">
                    <p className="text-[11px] font-medium text-[#64748B]">
                      ROAS alvo (s={safetyMarginPct}%)
                    </p>
                    <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-[#1D4ED8]">
                      {analysis.targetRoas < 900
                        ? `${formatNumber(analysis.targetRoas, 2)}x`
                        : 'Inviável'}
                    </p>
                  </div>
                  <div className="bg-[#F8FAFC] p-4">
                    <p className="text-[11px] font-medium text-[#64748B]">Pedidos/dia via Ads</p>
                    <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-[#0F172A]">
                      {formatNumber(analysis.estOrdersDay, 1)}
                    </p>
                  </div>
                  <div className="bg-[#F8FAFC] p-4">
                    <p className="text-[11px] font-medium text-[#64748B]">Lucro líquido/dia (Ads)</p>
                    <p
                      className={`mt-1 font-mono text-lg font-semibold tabular-nums ${
                        analysis.projectedDailyProfit >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                      }`}
                    >
                      {analysis.projectedDailyProfit >= 0 ? '+' : ''}
                      {formatCurrency(analysis.projectedDailyProfit, bundle.profile.currency)}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[#E2E8F0] pt-4">
                  <div className="text-xs text-[#475569]">
                    Projeção 30 dias:{' '}
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        analysis.projectedMonthlyProfit >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                      }`}
                    >
                      {analysis.projectedMonthlyProfit >= 0 ? '+' : ''}
                      {formatCurrency(analysis.projectedMonthlyProfit, bundle.profile.currency)}
                    </span>{' '}
                    · Lucro unit. pré-ads:{' '}
                    <span className="font-mono font-medium tabular-nums text-[#0F172A]">
                      {formatCurrency(analysis.unitProfitBeforeAds, bundle.profile.currency)}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleGenerate()}
                    disabled={isGenerating || !activeCost}
                    className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-[#1D4ED8] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-50"
                  >
                    <Sparkles className="h-4 w-4" />
                    {isGenerating ? 'Gerando plano com Google AI...' : 'Gerar plano pronto com Google AI'}
                  </button>
                </div>
              </div>
            </section>
          </div>

          {/* Planos Gerados pelo Google AI */}
          <section className="rounded-lg border border-[#E2E8F0] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
              <div>
                <h2 className="text-base font-semibold text-[#0F172A]">
                  Planos de Campanha Gerados pelo Google AI
                </h2>
                <p className="mt-0.5 text-xs text-[#64748B]">
                  Estrutura pronta com teto de CPA, regra de stop-loss automático, ângulos de
                  criativos e metas de ROAS.
                </p>
              </div>
              {bundle.adPlans.length > 0 && (
                <select
                  value={activePlan?.id ?? ''}
                  onChange={(e) => setActivePlanId(e.target.value)}
                  className="rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#0F172A] focus:border-[#1D4ED8] focus:outline-none"
                >
                  {bundle.adPlans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title} ({formatDateTime(p.createdAt)})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {!activePlan ? (
              <div className="px-6 py-10 text-center text-sm text-[#64748B]">
                Nenhum plano de campanha gerado ainda. Configure o simulador acima e clique em{' '}
                <strong className="font-medium text-[#0F172A]">Gerar plano pronto com Google AI</strong>.
              </div>
            ) : (
              <div className="p-6">
                <div className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[#F1F5F9] pb-4 text-xs text-[#475569]">
                  <span className="font-semibold text-[#0F172A]">{activePlan.title}</span>
                  <span>·</span>
                  <span className="font-mono tabular-nums">
                    Orçamento: {formatCurrency(activePlan.dailyBudget, bundle.profile.currency)}/dia
                  </span>
                  <span>·</span>
                  <span className="font-mono tabular-nums">
                    CPA alvo: {formatCurrency(activePlan.targetCpa, bundle.profile.currency)}
                  </span>
                  <span>·</span>
                  <span className="font-mono tabular-nums">
                    ROAS mín {formatNumber(activePlan.minRoas, 2)}x / alvo{' '}
                    {formatNumber(activePlan.targetRoas, 2)}x
                  </span>
                </div>
                <div className="whitespace-pre-wrap text-sm leading-relaxed text-[#1E293B]">
                  {activePlan.planMarkdown}
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
