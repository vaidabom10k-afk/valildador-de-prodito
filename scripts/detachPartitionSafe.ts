import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SqlPoolLike } from '../src/db/migrate.ts';

export interface PartitionManifest {
  partition_name: string;
  row_count: number;
  csv_file: string;
  sha256: string;
}

export interface SafeDetachOptions {
  manifestPath: string;
  executeDetach?: boolean;
}

export interface SafeDetachResult {
  dryRun: boolean;
  detached: boolean;
  partition: string;
  verifiedRows: number;
  sha256: string;
  sql: string;
}

// Restringe explicitamente a partições mensais válidas de product_daily_metrics
const PARTITION_IDENTIFIER_PATTERN = /^product_daily_metrics_[0-9]{4}_[0-9]{2}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export function assertSafePartitionIdentifier(name: string): string {
  if (!PARTITION_IDENTIFIER_PATTERN.test(name)) {
    throw new Error(`unsafe_sql_identifier:${name}`);
  }
  return name;
}

function assertSafeChildPath(baseDir: string, fileName: string): string {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new Error(`unsafe_archive_path:${fileName}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, fileName);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`unsafe_archive_path:${fileName}`);
  }
  return resolvedTarget;
}

function safeCompareSha256(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return crypto.timingSafeEqual(
    Buffer.from(a.toLowerCase(), 'utf8'),
    Buffer.from(b.toLowerCase(), 'utf8'),
  );
}

export async function detachPartitionSafe(
  db: SqlPoolLike,
  options: SafeDetachOptions,
): Promise<SafeDetachResult> {
  const executeDetach = Boolean(options.executeDetach);
  const resolvedManifestPath = path.resolve(options.manifestPath);
  const manifestDir = path.dirname(resolvedManifestPath);

  const rawManifest = await fs.readFile(resolvedManifestPath, 'utf8');
  const manifest = JSON.parse(rawManifest) as PartitionManifest;

  const partition = assertSafePartitionIdentifier(String(manifest.partition_name ?? ''));
  const csvPath = assertSafeChildPath(manifestDir, String(manifest.csv_file ?? ''));

  const csvContent = await fs.readFile(csvPath, 'utf8');
  const actualSha = crypto.createHash('sha256').update(csvContent, 'utf8').digest('hex');

  if (!safeCompareSha256(actualSha, String(manifest.sha256 ?? ''))) {
    throw new Error(`archive_sha256_mismatch:${partition}`);
  }

  const actualLines = csvContent.split(/\r?\n/).filter(Boolean);
  const actualRowCount = Math.max(0, actualLines.length - 1);
  if (actualRowCount !== manifest.row_count) {
    throw new Error(
      `archive_row_count_mismatch:${partition}:${actualRowCount}!=${manifest.row_count}`,
    );
  }

  // Identificador já validado por PARTITION_IDENTIFIER_PATTERN (^product_daily_metrics_YYYY_MM$)
  const dbCountRes = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM ${partition}`);
  const dbCount = Number(dbCountRes.rows[0]?.cnt ?? 0);

  if (dbCount !== manifest.row_count) {
    throw new Error(`db_partition_count_mismatch:${partition}:${dbCount}!=${manifest.row_count}`);
  }

  const sql = `ALTER TABLE product_daily_metrics DETACH PARTITION ${partition} CONCURRENTLY;`;

  if (!executeDetach) {
    return {
      dryRun: true,
      detached: false,
      partition,
      verifiedRows: dbCount,
      sha256: actualSha,
      sql,
    };
  }

  await db.query(sql);
  return {
    dryRun: false,
    detached: true,
    partition,
    verifiedRows: dbCount,
    sha256: actualSha,
    sql,
  };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  const manifestPath = process.env.MANIFEST_PATH;
  const executeDetach = process.env.EXECUTE_DETACH === 'true';

  if (!databaseUrl || !manifestPath) {
    throw new Error('missing_required_env: DATABASE_URL, MANIFEST_PATH');
  }

  const pgModuleName = 'pg';
  const pgMod = (await import(/* @vite-ignore */ pgModuleName)) as {
    Pool: new (opts: { connectionString: string; max: number }) => SqlPoolLike & {
      end: () => Promise<void>;
    };
  };
  const pool = new pgMod.Pool({ connectionString: databaseUrl, max: 2 });

  try {
    const result = await detachPartitionSafe(pool, { manifestPath, executeDetach });
    console.log(
      JSON.stringify(
        result.dryRun
          ? {
              dry_run: true,
              partition: result.partition,
              verified_rows: result.verifiedRows,
              sql: result.sql,
            }
          : {
              detached: true,
              partition: result.partition,
              verified_rows: result.verifiedRows,
            },
      ),
    );
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('detachPartitionSafe.ts');

if (isDirectExecution) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
