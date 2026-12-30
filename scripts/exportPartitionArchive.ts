import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SqlPoolLike } from '../src/db/migrate.ts';

export interface PartitionArchiveOptions {
  partitionName: string; // ex.: product_daily_metrics_2024_10
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD (exclusivo)
  outDir?: string;
}

export interface PartitionArchiveManifest {
  partition_name: string;
  start_date: string;
  end_date_exclusive: string;
  row_count: number;
  csv_file: string;
  sha256: string;
  parquet_conversion_hint: string;
  detach_partition_sql_hint: string;
  exported_at: string;
}

export interface PartitionArchiveResult {
  csvPath: string;
  manifestPath: string;
  rowCount: number;
  sha256: string;
  manifest: PartitionArchiveManifest;
}

const PARTITION_NAME_PATTERN = /^[a-z0-9_]{3,80}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_ARCHIVE_COLUMNS = [
  'id',
  'tenant_id',
  'product_id',
  'metric_date',
  'source_type',
  'schema_version',
  'collected_at',
  'orders_count',
  'units_sold',
  'gross_revenue',
  'observed_price',
  'cancellations_count',
  'refunds_amount',
  'platform_fees_amount',
  'affiliate_comm_amount',
  'visits',
  'views',
  'conversion_rate',
  'organic_revenue',
  'paid_revenue',
  'ad_spend',
  'stock_on_hand',
  'is_complete',
  'raw_payload_hash',
] as const;

export function csvEscape(value: unknown): string {
  if (value == null) return '';
  const raw = String(value);
  return /[",\n\r]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

function assertSafeArchivePath(baseDir: string, filename: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, filename);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`unsafe_archive_path: ${filename}`);
  }
  return resolvedTarget;
}

export async function exportPartitionArchive(
  db: SqlPoolLike,
  options: PartitionArchiveOptions,
): Promise<PartitionArchiveResult> {
  const { partitionName, startDate, endDate } = options;
  const outDir = options.outDir ?? './archives';

  if (!PARTITION_NAME_PATTERN.test(partitionName)) {
    throw new Error('invalid_partition_name: must match ^[a-z0-9_]{3,80}$');
  }
  if (!ISO_DATE_PATTERN.test(startDate) || !ISO_DATE_PATTERN.test(endDate)) {
    throw new Error('invalid_date_range: expected YYYY-MM-DD');
  }
  if (startDate >= endDate) {
    throw new Error('invalid_date_range: startDate must be strictly before endDate');
  }

  const res = await db.query<Record<string, unknown>>(
    `SELECT
       id, tenant_id, product_id, metric_date::text AS metric_date, source_type, schema_version,
       collected_at::text AS collected_at, orders_count, units_sold, gross_revenue, observed_price,
       cancellations_count, refunds_amount, platform_fees_amount, affiliate_comm_amount,
       visits, views, conversion_rate, organic_revenue, paid_revenue, ad_spend,
       stock_on_hand, is_complete, raw_payload_hash
     FROM product_daily_metrics
     WHERE metric_date >= $1::date AND metric_date < $2::date
     ORDER BY metric_date ASC, product_id ASC`,
    [startDate, endDate],
  );

  const columns: string[] =
    res.rows.length > 0
      ? Object.keys(res.rows[0])
      : [...DEFAULT_ARCHIVE_COLUMNS];

  const lines = [columns.join(',')];
  for (const row of res.rows) {
    lines.push(columns.map((col) => csvEscape(row[col])).join(','));
  }

  const csvContent = `${lines.join('\n')}\n`;
  const sha256 = crypto.createHash('sha256').update(csvContent, 'utf8').digest('hex');

  const resolvedOutDir = path.resolve(outDir);
  await fs.mkdir(resolvedOutDir, { recursive: true });

  const csvFile = `${partitionName}.csv`;
  const manifestFile = `${partitionName}.manifest.json`;
  const parquetFile = `${partitionName}.parquet`;
  const csvPath = assertSafeArchivePath(resolvedOutDir, csvFile);
  const manifestPath = assertSafeArchivePath(resolvedOutDir, manifestFile);

  const rowCount = res.rowCount ?? res.rows.length;
  const manifest: PartitionArchiveManifest = {
    partition_name: partitionName,
    start_date: startDate,
    end_date_exclusive: endDate,
    row_count: rowCount,
    csv_file: csvFile,
    sha256,
    parquet_conversion_hint: `duckdb -c "COPY (SELECT * FROM read_csv_auto('${csvFile}')) TO '${parquetFile}' (FORMAT PARQUET, COMPRESSION ZSTD);"`,
    detach_partition_sql_hint: `ALTER TABLE product_daily_metrics DETACH PARTITION ${partitionName} CONCURRENTLY;`,
    exported_at: new Date().toISOString(),
  };

  await fs.writeFile(csvPath, csvContent, 'utf8');
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return { csvPath, manifestPath, rowCount, sha256, manifest };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  const partitionName = process.env.PARTITION_NAME;
  const startDate = process.env.START_DATE;
  const endDate = process.env.END_DATE;
  const outDir = process.env.OUT_DIR ?? './archives';

  if (!databaseUrl || !partitionName || !startDate || !endDate) {
    throw new Error('missing_required_env: DATABASE_URL, PARTITION_NAME, START_DATE, END_DATE');
  }

  const pgModuleName = 'pg';
  const pgMod = (await import(/* @vite-ignore */ pgModuleName)) as {
    Pool: new (opts: { connectionString: string; max: number }) => SqlPoolLike & {
      end: () => Promise<void>;
    };
  };
  const pool = new pgMod.Pool({ connectionString: databaseUrl, max: 3 });

  try {
    const result = await exportPartitionArchive(pool, {
      partitionName,
      startDate,
      endDate,
      outDir,
    });
    console.log(
      JSON.stringify({
        csvPath: result.csvPath,
        manifestPath: result.manifestPath,
        rowCount: result.rowCount,
        sha256: result.sha256,
      }),
    );
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('exportPartitionArchive.ts');

if (isDirectExecution) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
