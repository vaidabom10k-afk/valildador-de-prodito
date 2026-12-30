import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface SqlQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
}

export interface SqlClientLike {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlQueryResult<T>>;
  release(): void;
}

export interface SqlPoolLike {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlQueryResult<T>>;
  connect(): Promise<SqlClientLike>;
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export async function runMigrations(
  db: SqlPoolLike,
  migrationsDir = path.resolve(process.cwd(), 'migrations'),
): Promise<{ applied: string[]; skipped: string[] }> {
  const resolvedDir = path.resolve(migrationsDir);

  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version         TEXT PRIMARY KEY,
      checksum_sha256 TEXT NOT NULL,
      applied_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const entries = (await fs.readdir(resolvedDir))
    .filter((f) => /^\d{3}_[a-zA-Z0-9_-]+\.sql$/.test(f))
    .sort((a, b) => a.localeCompare(b));

  const appliedRows = await db.query<{ version: string; checksum_sha256: string }>(
    `SELECT version, checksum_sha256 FROM schema_migrations`,
  );
  const appliedMap = new Map(appliedRows.rows.map((r) => [r.version, r.checksum_sha256]));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of entries) {
    const version = file.replace(/\.sql$/, '');
    const fullPath = path.resolve(resolvedDir, file);
    if (!fullPath.startsWith(resolvedDir + path.sep)) {
      throw new Error(`invalid_migration_path:${file}`);
    }

    const sql = await fs.readFile(fullPath, 'utf8');
    const checksum = sha256Hex(sql);

    const existingChecksum = appliedMap.get(version);
    if (existingChecksum) {
      if (existingChecksum !== checksum) {
        throw new Error(`migration_checksum_mismatch:${version}`);
      }
      skipped.push(version);
      continue;
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        `INSERT INTO schema_migrations (version, checksum_sha256) VALUES ($1, $2)`,
        [version, checksum],
      );
      await client.query('COMMIT');
      applied.push(version);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return { applied, skipped };
}
