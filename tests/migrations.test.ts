import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMigrations, type SqlClientLike, type SqlPoolLike } from '../src/db/migrate.ts';

function createInMemoryMigrationPool() {
  const applied = new Map<string, string>();
  const executedSqls: string[] = [];

  const runQuery = async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
    const normalized = sql.trim();
    if (normalized.startsWith('SELECT version, checksum_sha256 FROM schema_migrations')) {
      const rows = Array.from(applied.entries()).map(([version, checksum_sha256]) => ({
        version,
        checksum_sha256,
      }));
      return { rows: rows as T[], rowCount: rows.length };
    }
    if (normalized.startsWith('INSERT INTO schema_migrations')) {
      applied.set(String(params?.[0]), String(params?.[1]));
      return { rows: [] as T[], rowCount: 1 };
    }
    if (
      normalized !== 'BEGIN' &&
      normalized !== 'COMMIT' &&
      normalized !== 'ROLLBACK' &&
      !normalized.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations')
    ) {
      executedSqls.push(normalized);
    }
    return { rows: [] as T[], rowCount: 0 };
  };

  const client: SqlClientLike = {
    query: runQuery,
    release: () => undefined,
  };

  const pool: SqlPoolLike = {
    query: runQuery,
    connect: async () => client,
  };

  return { pool, applied, executedSqls };
}

describe('runMigrations (runner idempotente com checksum SHA-256)', () => {
  const migrationsDir = path.resolve(process.cwd(), 'migrations');

  it('aplica 001, 002 e 003 em ordem preservando RLS e pula na segunda execução', async () => {
    const { pool, executedSqls } = createInMemoryMigrationPool();

    const first = await runMigrations(pool, migrationsDir);
    expect(first.applied).toEqual([
      '001_core_tables',
      '002_approvals_and_audit',
      '003_extension_tokens_and_rls',
      '004_token_audit_log',
    ]);
    expect(first.skipped).toEqual([]);
    expect(executedSqls[2]).toContain('FORCE ROW LEVEL SECURITY');
    expect(executedSqls[3]).toContain('token_audit_log');

    const second = await runMigrations(pool, migrationsDir);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '001_core_tables',
      '002_approvals_and_audit',
      '003_extension_tokens_and_rls',
      '004_token_audit_log',
    ]);
  });

  it('aborta com erro quando o checksum SHA-256 de uma migração já aplicada diverge', async () => {
    const { pool, applied } = createInMemoryMigrationPool();
    applied.set('001_core_tables', '0000000000000000000000000000000000000000000000000000000000000000');

    await expect(runMigrations(pool, migrationsDir)).rejects.toThrow(
      'migration_checksum_mismatch:001_core_tables',
    );
  });
});
