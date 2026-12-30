import crypto from 'node:crypto';
import type { DailyMetric, Product } from '../types/domain.ts';
import { store } from './store.ts';

export interface CsvImportRow {
  external_sku_id: string;
  product_title?: string;
  metric_date: string; // YYYY-MM-DD
  orders_count: number;
  units_sold: number;
  gross_revenue: number;
  observed_price?: number | null;
  cancellations_count?: number;
  refunds_amount?: number;
  platform_fees_amount?: number | null;
  affiliate_comm_amount?: number | null;
  visits?: number | null;
  views?: number | null;
  ad_spend?: number;
  stock_on_hand?: number | null;
}

const MAX_CSV_ROWS = 500;

function parseCsvLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function toNumOrNull(val: string | undefined): number | null {
  if (!val) return null;
  const normalized = val.replace(/\s+/g, '').replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

export function parseMetricsCsv(csvText: string, delimiter = ','): CsvImportRow[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0], delimiter).map((h) => h.toLowerCase());
  const idx = (name: string) => headers.indexOf(name);
  const todayStr = new Date().toISOString().slice(0, 10);

  const rows: CsvImportRow[] = [];
  const limit = Math.min(lines.length, MAX_CSV_ROWS + 1);

  for (let i = 1; i < limit; i++) {
    const cols = parseCsvLine(lines[i], delimiter);
    const sku = (cols[idx('external_sku_id')] ?? '').trim().slice(0, 128);
    const metricDate = (cols[idx('metric_date')] ?? '').trim();
    if (!sku || !/^\d{4}-\d{2}-\d{2}$/.test(metricDate) || metricDate > todayStr) continue;

    rows.push({
      external_sku_id: sku,
      product_title: cols[idx('product_title')]?.slice(0, 240) || undefined,
      metric_date: metricDate,
      orders_count: Math.max(0, Math.round(toNumOrNull(cols[idx('orders_count')]) ?? 0)),
      units_sold: Math.max(0, Math.round(toNumOrNull(cols[idx('units_sold')]) ?? 0)),
      gross_revenue: Math.max(0, toNumOrNull(cols[idx('gross_revenue')]) ?? 0),
      observed_price: toNumOrNull(cols[idx('observed_price')]),
      cancellations_count: Math.max(
        0,
        Math.round(toNumOrNull(cols[idx('cancellations_count')]) ?? 0),
      ),
      refunds_amount: Math.max(0, toNumOrNull(cols[idx('refunds_amount')]) ?? 0),
      platform_fees_amount: toNumOrNull(cols[idx('platform_fees_amount')]),
      affiliate_comm_amount: toNumOrNull(cols[idx('affiliate_comm_amount')]),
      visits: toNumOrNull(cols[idx('visits')]),
      views: toNumOrNull(cols[idx('views')]),
      ad_spend: Math.max(0, toNumOrNull(cols[idx('ad_spend')]) ?? 0),
      stock_on_hand: toNumOrNull(cols[idx('stock_on_hand')]),
    });
  }
  return rows;
}

export function importMetricsCsvFallback(
  ownerId: string,
  params: { csvText: string; delimiter?: ',' | ';' | '\t' },
): {
  imported: number;
  quarantined: number;
  products: Product[];
  metrics: DailyMetric[];
  latestDate: string | null;
} {
  const rows = parseMetricsCsv(params.csvText, params.delimiter ?? ',');
  const nowIso = new Date().toISOString();

  const touchedProducts = new Map<string, Product>();
  const upsertedMetrics: DailyMetric[] = [];
  let quarantined = 0;
  let latestDate: string | null = null;

  for (const row of rows) {
    const { product } = store.upsertProductBySku(ownerId, row.external_sku_id, row.product_title);
    touchedProducts.set(product.id, product);

    const missing: string[] = [];
    if (row.observed_price == null) missing.push('observed_price');
    if (row.platform_fees_amount == null) missing.push('platform_fees_amount');
    if (row.stock_on_hand == null) missing.push('stock_on_hand');

    const isComplete = missing.length === 0;
    if (!isComplete) quarantined += 1;

    const rawHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ source_type: 'csv_import', row }))
      .digest('hex');

    const convRate =
      row.visits && row.visits > 0 ? Number((row.units_sold / row.visits).toFixed(4)) : null;

    const metric = store.upsertDailyMetricCoalesce(ownerId, {
      ownerId,
      productId: product.id,
      metricDate: row.metric_date,
      sourceType: 'csv_import',
      schemaVersion: '1.0.0',
      collectedAt: nowIso,
      ordersCount: row.orders_count,
      unitsSold: row.units_sold,
      grossRevenue: row.gross_revenue,
      observedPrice: row.observed_price ?? null,
      cancellationsCount: row.cancellations_count ?? 0,
      refundsAmount: row.refunds_amount ?? 0,
      platformFeesAmount: row.platform_fees_amount ?? 0,
      affiliateCommAmount: row.affiliate_comm_amount ?? 0,
      visits: row.visits ?? null,
      views: row.views ?? null,
      conversionRate: convRate,
      organicRevenue: null,
      paidRevenue: null,
      adSpend: row.ad_spend ?? 0,
      stockOnHand: row.stock_on_hand ?? null,
      isComplete,
      missingFields: missing,
      rawPayloadHash: rawHash,
    });

    upsertedMetrics.push(metric);
    if (!latestDate || row.metric_date > latestDate) {
      latestDate = row.metric_date;
    }
  }

  return {
    imported: upsertedMetrics.length,
    quarantined,
    products: Array.from(touchedProducts.values()),
    metrics: upsertedMetrics,
    latestDate,
  };
}
