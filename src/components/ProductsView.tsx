import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Plus, Search, ShieldOff, X } from 'lucide-react';
import type {
  AutonomyMode,
  LifecyclePhase,
  Product,
  TenantStateBundle,
} from '../types/domain.ts';
import {
  AUTONOMY_LABELS,
  formatCurrency,
  formatPercent,
  PHASE_LABELS,
  PHASE_ORDER,
} from '../lib/format.ts';

interface ProductsViewProps {
  bundle: TenantStateBundle;
  busyAction: string | null;
  onCreateProduct: (input: {
    externalSkuId: string;
    title: string;
    lifecyclePhase: LifecyclePhase;
    autonomyMode: AutonomyMode;
  }) => Promise<void>;
  onUpdateProduct: (
    productId: string,
    patch: Partial<Pick<Product, 'title' | 'lifecyclePhase' | 'autonomyMode' | 'isActive'>>,
  ) => Promise<void>;
  onCreateCostProfile: (
    productId: string,
    input: {
      validFrom: string;
      unitCogs: number;
      packagingCost: number;
      fixedOverheadPerUnit: number;
      taxRate: number;
      returnProvisionRate: number;
    },
  ) => Promise<void>;
}

export function ProductsView({
  bundle,
  busyAction,
  onCreateProduct,
  onUpdateProduct,
  onCreateCostProfile,
}: ProductsViewProps) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(bundle.products[0]?.id ?? null);
  const [showNewModal, setShowNewModal] = useState(false);

  const [newSku, setNewSku] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newPhase, setNewPhase] = useState<LifecyclePhase>('discovery');

  const [showCostForm, setShowCostForm] = useState(false);
  const [validFrom, setValidFrom] = useState(new Date().toISOString().slice(0, 10));
  const [unitCogs, setUnitCogs] = useState('25.00');
  const [packagingCost, setPackagingCost] = useState('3.00');
  const [fixedOverhead, setFixedOverhead] = useState('1.50');
  const [taxRatePct, setTaxRatePct] = useState('6');
  const [returnRatePct, setReturnRatePct] = useState('2');

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bundle.products;
    return bundle.products.filter(
      (p) =>
        p.title.toLowerCase().includes(q) || p.externalSkuId.toLowerCase().includes(q),
    );
  }, [bundle.products, search]);

  const activeProduct = useMemo(() => {
    if (selectedId) {
      const found = bundle.products.find((p) => p.id === selectedId);
      if (found) return found;
    }
    return bundle.products[0] ?? null;
  }, [bundle.products, selectedId]);

  const productMetrics = useMemo(() => {
    if (!activeProduct) return [];
    return bundle.dailyMetrics
      .filter((m) => m.productId === activeProduct.id)
      .sort((a, b) => a.metricDate.localeCompare(b.metricDate));
  }, [bundle.dailyMetrics, activeProduct]);

  const productCosts = useMemo(() => {
    if (!activeProduct) return [];
    return bundle.costProfiles
      .filter((c) => c.productId === activeProduct.id)
      .sort((a, b) => b.validFrom.localeCompare(a.validFrom));
  }, [bundle.costProfiles, activeProduct]);

  const latestDecisionForActive = useMemo(() => {
    if (!activeProduct) return null;
    return bundle.decisions.find((d) => d.productId === activeProduct.id) ?? null;
  }, [bundle.decisions, activeProduct]);

  const chartData = useMemo(() => {
    return productMetrics.map((m) => ({
      date: m.metricDate.slice(5),
      units: m.unitsSold,
      price: m.observedPrice ?? 0,
      revenue: m.grossRevenue,
    }));
  }, [productMetrics]);

  const handleAddProduct = async () => {
    if (!newSku.trim() || !newTitle.trim()) return;
    await onCreateProduct({
      externalSkuId: newSku.trim(),
      title: newTitle.trim(),
      lifecyclePhase: newPhase,
      autonomyMode: 'recommend_only',
    });
    setNewSku('');
    setNewTitle('');
    setShowNewModal(false);
  };

  const handleSaveCost = async () => {
    if (!activeProduct) return;
    await onCreateCostProfile(activeProduct.id, {
      validFrom,
      unitCogs: Number(unitCogs) || 0,
      packagingCost: Number(packagingCost) || 0,
      fixedOverheadPerUnit: Number(fixedOverhead) || 0,
      taxRate: Math.min(0.95, Math.max(0, (Number(taxRatePct) || 0) / 100)),
      returnProvisionRate: Math.min(0.95, Math.max(0, (Number(returnRatePct) || 0) / 100)),
    });
    setShowCostForm(false);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">
            Produtos, vigência de custos e série diária
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Custos são versionados por data de vigência para preservar a precisão contábil do histórico.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar SKU ou título..."
              className="pl-8 pr-3 py-2 text-xs bg-white border border-slate-300 rounded-md w-56"
            />
          </div>
          <button
            type="button"
            onClick={() => setShowNewModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Cadastrar produto
          </button>
        </div>
      </div>

      {/* Tabela de SKUs */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="bg-[#F1F5F9] border-b border-slate-200 text-slate-600">
              <th className="py-2.5 px-4 font-semibold">SKU / Produto</th>
              <th className="py-2.5 px-3 font-semibold">Fase de evolução</th>
              <th className="py-2.5 px-3 font-semibold">Custo vigente</th>
              <th className="py-2.5 px-3 font-semibold text-right">Margem real</th>
              <th className="py-2.5 px-3 font-semibold text-right">Cobertura</th>
              <th className="py-2.5 px-3 font-semibold">Autonomia</th>
              <th className="py-2.5 px-4 font-semibold text-right">Kill Switch SKU</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {filteredProducts.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 text-center text-slate-500">
                  Nenhum produto cadastrado ainda.
                </td>
              </tr>
            ) : (
              filteredProducts.map((p) => {
                const activeCost = bundle.costProfiles.find(
                  (c) => c.productId === p.id && c.validTo === null,
                );
                const lastDec = bundle.decisions.find((d) => d.productId === p.id);
                const isSelected = activeProduct?.id === p.id;
                return (
                  <tr
                    key={p.id}
                    onClick={() => setSelectedId(p.id)}
                    className={`cursor-pointer transition-colors ${
                      isSelected ? 'bg-blue-50/50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="py-3 px-4">
                      <p className="font-semibold text-slate-900">{p.title}</p>
                      <p className="font-mono text-[11px] text-slate-500">{p.externalSkuId}</p>
                    </td>
                    <td className="py-3 px-3 text-slate-700">{PHASE_LABELS[p.lifecyclePhase]}</td>
                    <td className="py-3 px-3 font-mono tabular-nums">
                      {activeCost ? (
                        <span className="text-slate-900">
                          {formatCurrency(activeCost.unitCogs, bundle.profile.currency)}
                        </span>
                      ) : (
                        <span className="text-[#DC2626] font-sans font-medium">Sem custo</span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums">
                      {lastDec ? (
                        <span
                          className={
                            lastDec.mathSnapshot.real_margin_pct > 0
                              ? 'text-[#16A34A] font-medium'
                              : 'text-[#DC2626] font-medium'
                          }
                        >
                          {formatPercent(lastDec.mathSnapshot.real_margin_pct)}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums">
                      {lastDec?.mathSnapshot.stock_days_cover != null ? (
                        <span
                          className={
                            lastDec.mathSnapshot.stock_days_cover < 10
                              ? 'text-[#DC2626] font-medium'
                              : 'text-slate-900'
                          }
                        >
                          {lastDec.mathSnapshot.stock_days_cover}d
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-3 px-3 text-slate-700">
                      {AUTONOMY_LABELS[p.autonomyMode]}
                    </td>
                    <td
                      className="py-3 px-4 text-right"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        disabled={p.autonomyMode === 'recommend_only' || busyAction !== null}
                        onClick={() =>
                          onUpdateProduct(p.id, { autonomyMode: 'recommend_only' })
                        }
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#DC2626] disabled:text-slate-400 hover:underline whitespace-nowrap"
                      >
                        <ShieldOff className="w-3.5 h-3.5" />
                        {p.autonomyMode === 'recommend_only' ? 'Travado' : 'Reverter'}
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Raio-X do Produto Selecionado */}
      {activeProduct && (
        <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-4">
            <div>
              <p className="font-mono text-xs text-slate-500">{activeProduct.externalSkuId}</p>
              <h2 className="text-lg font-bold text-slate-900 mt-0.5">{activeProduct.title}</h2>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="flex items-center gap-2 text-slate-600">
                Autonomia SKU:
                <select
                  value={activeProduct.autonomyMode}
                  disabled={busyAction !== null}
                  onChange={(e) =>
                    onUpdateProduct(activeProduct.id, {
                      autonomyMode: e.target.value as AutonomyMode,
                    })
                  }
                  className="border border-slate-300 rounded-md px-2.5 py-1.5 bg-white text-slate-900"
                >
                  <option value="recommend_only">Somente recomendar</option>
                  <option value="semi_auto">Semi-automático</option>
                  {bundle.profile.rolloutPhase !== 'phase_1_simulation' && (
                    <option value="auto_capped">Automático com teto</option>
                  )}
                </select>
              </label>

              <button
                type="button"
                onClick={() => setShowCostForm(!showCostForm)}
                className="px-3.5 py-1.5 font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 whitespace-nowrap"
              >
                {showCostForm ? 'Fechar formulário de custo' : 'Nova vigência de custo'}
              </button>
            </div>
          </div>

          {/* Linha de 5 Fases */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {PHASE_ORDER.map((phase, index) => {
              const currentIdx = PHASE_ORDER.indexOf(activeProduct.lifecyclePhase);
              const reached = index <= currentIdx;
              const isCurrent = phase === activeProduct.lifecyclePhase;
              return (
                <button
                  key={phase}
                  type="button"
                  onClick={() => onUpdateProduct(activeProduct.id, { lifecyclePhase: phase })}
                  className={`text-left p-3 rounded-md border transition-colors ${
                    isCurrent
                      ? 'border-[#1D4ED8] bg-blue-50/40'
                      : reached
                        ? 'border-slate-200 bg-slate-50/70'
                        : 'border-slate-200 bg-white opacity-70 hover:opacity-100'
                  }`}
                >
                  <span className="text-[11px] font-mono text-slate-500">0{index + 1}</span>
                  <p
                    className={`text-xs font-semibold mt-0.5 ${
                      isCurrent ? 'text-[#1D4ED8]' : 'text-slate-900'
                    }`}
                  >
                    {PHASE_LABELS[phase].split('· ')[1]}
                  </p>
                </button>
              );
            })}
          </div>

          {/* Formulário de Nova Vigência de Custo */}
          {showCostForm && (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-md space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Registrar vigência em product_cost_profiles
                </h3>
                <p className="text-xs text-slate-500">
                  A vigência aberta anterior será encerrada automaticamente em valid_from - 1 dia.
                </p>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 mb-1">Vigente a partir de</label>
                  <input
                    type="date"
                    value={validFrom}
                    onChange={(e) => setValidFrom(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Custo SKU (COGS)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={unitCogs}
                    onChange={(e) => setUnitCogs(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Embalagem</label>
                  <input
                    type="number"
                    step="0.01"
                    value={packagingCost}
                    onChange={(e) => setPackagingCost(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Rateio fixo/un</label>
                  <input
                    type="number"
                    step="0.01"
                    value={fixedOverhead}
                    onChange={(e) => setFixedOverhead(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Imposto (%)</label>
                  <input
                    type="number"
                    step="0.1"
                    value={taxRatePct}
                    onChange={(e) => setTaxRatePct(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Prov. devolução (%)</label>
                  <input
                    type="number"
                    step="0.1"
                    value={returnRatePct}
                    onChange={(e) => setReturnRatePct(e.target.value)}
                    className="w-full border border-slate-300 rounded px-2.5 py-1.5 bg-white font-mono"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleSaveCost}
                  className="px-4 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800"
                >
                  Salvar vigência de custo
                </button>
              </div>
            </div>
          )}

          {/* Gráfico Preço x Unidades + Vigências */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">
                  Evolução de preço observado e unidades vendidas
                </h3>
                {latestDecisionForActive?.mathSnapshot.price_elasticity != null && (
                  <span className="text-xs font-mono tabular-nums text-slate-600">
                    Elasticidade ε = {latestDecisionForActive.mathSnapshot.price_elasticity}{' '}
                    {Math.abs(latestDecisionForActive.mathSnapshot.price_elasticity) < 1
                      ? '(Inelástica)'
                      : '(Elástica — bloquear aumento)'}
                  </span>
                )}
              </div>
              {chartData.length === 0 ? (
                <div className="h-56 border border-dashed border-slate-200 rounded-md flex items-center justify-center text-xs text-slate-500">
                  Aguardando snapshots diários da extensão Chrome.
                </div>
              ) : (
                <div className="h-56 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                      <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#64748B' }} />
                      <YAxis yAxisId="left" tick={{ fontSize: 11, fill: '#64748B' }} />
                      <YAxis
                        yAxisId="right"
                        orientation="right"
                        tick={{ fontSize: 11, fill: '#1D4ED8' }}
                      />
                      <Tooltip />
                      <Line
                        yAxisId="left"
                        type="monotone"
                        dataKey="units"
                        name="Unidades/dia"
                        stroke="#0F172A"
                        strokeWidth={2}
                        dot={{ r: 2.5 }}
                      />
                      <Line
                        yAxisId="right"
                        type="monotone"
                        dataKey="price"
                        name="Preço (R$)"
                        stroke="#1D4ED8"
                        strokeWidth={2}
                        dot={{ r: 2.5 }}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900">Histórico de custos</h3>
              {productCosts.length === 0 ? (
                <p className="text-xs text-[#DC2626] py-3">
                  Nenhum perfil de custo cadastrado. Este SKU ficará bloqueado em{' '}
                  <span className="font-mono">block_incomplete_data</span> até registrar a vigência.
                </p>
              ) : (
                <div className="divide-y divide-slate-200 border border-slate-200 rounded-md text-xs">
                  {productCosts.map((c) => (
                    <div key={c.id} className="p-3 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-mono tabular-nums text-slate-900 font-medium">
                          {c.validFrom} → {c.validTo ?? 'Vigente'}
                        </span>
                        <span className="font-mono tabular-nums font-semibold text-slate-900">
                          {formatCurrency(c.unitCogs, bundle.profile.currency)}
                        </span>
                      </div>
                      <p className="text-slate-500 font-mono tabular-nums">
                        Emb. {formatCurrency(c.packagingCost, bundle.profile.currency)} · Fixo{' '}
                        {formatCurrency(c.fixedOverheadPerUnit, bundle.profile.currency)} · Imp.{' '}
                        {formatPercent(c.taxRate)} · Dev. {formatPercent(c.returnProvisionRate)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Tabela Diária de Métricas */}
          <div className="space-y-2 pt-2 border-t border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900">
              Série histórica diária (product_daily_metrics)
            </h3>
            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#F1F5F9] border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-3 font-semibold">Data</th>
                    <th className="py-2 px-3 font-semibold text-right">Preço</th>
                    <th className="py-2 px-3 font-semibold text-right">Unid.</th>
                    <th className="py-2 px-3 font-semibold text-right">Receita</th>
                    <th className="py-2 px-3 font-semibold text-right">Taxas+Afil.</th>
                    <th className="py-2 px-3 font-semibold text-right">Ads</th>
                    <th className="py-2 px-3 font-semibold text-right">Reembolso</th>
                    <th className="py-2 px-3 font-semibold text-right">Estoque</th>
                    <th className="py-2 px-3 font-semibold">Qualidade</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                  {productMetrics.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-6 text-center font-sans text-slate-500">
                        Nenhuma métrica coletada ainda para este produto.
                      </td>
                    </tr>
                  ) : (
                    [...productMetrics].reverse().map((m) => (
                      <tr key={m.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 text-slate-900">{m.metricDate}</td>
                        <td className="py-2 px-3 text-right">
                          {formatCurrency(m.observedPrice, bundle.profile.currency)}
                        </td>
                        <td className="py-2 px-3 text-right">{m.unitsSold}</td>
                        <td className="py-2 px-3 text-right">
                          {formatCurrency(m.grossRevenue, bundle.profile.currency)}
                        </td>
                        <td className="py-2 px-3 text-right">
                          {formatCurrency(
                            m.platformFeesAmount + m.affiliateCommAmount,
                            bundle.profile.currency,
                          )}
                        </td>
                        <td className="py-2 px-3 text-right">
                          {formatCurrency(m.adSpend, bundle.profile.currency)}
                        </td>
                        <td className="py-2 px-3 text-right">
                          {formatCurrency(m.refundsAmount, bundle.profile.currency)}
                        </td>
                        <td className="py-2 px-3 text-right">
                          {m.stockOnHand != null ? m.stockOnHand : '—'}
                        </td>
                        <td className="py-2 px-3 font-sans">
                          {m.isComplete ? (
                            <span className="text-[#16A34A] font-medium">Completo</span>
                          ) : (
                            <span className="text-[#DC2626] font-medium">
                              Quarentena ({m.missingFields.join(', ')})
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Novo Produto */}
      {showNewModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">Cadastrar produto TikTok Shop</h3>
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  ID / SKU no TikTok Shop (chave de vínculo com a extensão)
                </label>
                <input
                  type="text"
                  value={newSku}
                  onChange={(e) => setNewSku(e.target.value)}
                  placeholder="Ex.: TT-BLENDER-01"
                  className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Título do produto</label>
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Ex.: Mini Liquidificador Portátil USB-C"
                  className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Fase inicial</label>
                <select
                  value={newPhase}
                  onChange={(e) => setNewPhase(e.target.value as LifecyclePhase)}
                  className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm bg-white"
                >
                  {PHASE_ORDER.map((ph) => (
                    <option key={ph} value={ph}>
                      {PHASE_LABELS[ph]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="px-3.5 py-2 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-700"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={!newSku.trim() || !newTitle.trim() || busyAction !== null}
                onClick={handleAddProduct}
                className="px-4 py-2 text-xs font-semibold bg-[#0F172A] text-white rounded-md hover:bg-slate-800 disabled:opacity-40"
              >
                Cadastrar produto
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
