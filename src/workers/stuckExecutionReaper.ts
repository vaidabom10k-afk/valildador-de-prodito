import type { SqlPoolLike } from '../db/migrate.ts';
import { store } from '../server/store.ts';

interface StuckRow {
  id: string;
  decision_id: string;
  execution_channel: string;
  action_type: string;
  started_at: string;
}

export interface StuckReapSummary {
  reaped: number;
  requeued: number;
  failed: number;
}

export const STUCK_EXECUTIONS_DIAGNOSTIC_SQL = `SELECT
  e.id AS execution_id,
  e.decision_id,
  e.execution_channel,
  e.action_type,
  e.started_at,
  EXTRACT(EPOCH FROM (NOW() - e.started_at)) / 60.0 AS minutes_in_flight
FROM decision_executions e
WHERE e.status = 'in_flight'
  AND e.started_at <= NOW() - INTERVAL '15 minutes'
ORDER BY e.started_at ASC;`;

export async function reapStuckExecutions(
  db: SqlPoolLike,
  params: { stuckMinutes?: number; maxRequeueAttempts?: number } = {},
): Promise<StuckReapSummary> {
  const stuckMinutes = params.stuckMinutes ?? 15;
  const maxRequeueAttempts = params.maxRequeueAttempts ?? 2;

  const client = await db.connect();
  let requeued = 0;
  let failed = 0;

  try {
    await client.query('BEGIN');

    const stuckRes = await client.query<StuckRow>(
      `SELECT id, decision_id, execution_channel, action_type, started_at::text
         FROM decision_executions
        WHERE status = 'in_flight'
          AND started_at <= NOW() - ($1::int || ' minutes')::interval
        FOR UPDATE SKIP LOCKED`,
      [stuckMinutes],
    );

    for (const row of stuckRes.rows) {
      const priorReaps = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
           FROM decision_audit_log
          WHERE execution_id = $1
            AND event_type = 'execution_failed'
            AND payload_snapshot->>'error_code' = 'STUCK_IN_FLIGHT_TIMEOUT'`,
        [row.id],
      );

      const attempts = priorReaps.rows[0]?.cnt ?? 0;

      if (attempts < maxRequeueAttempts) {
        await client.query(
          `UPDATE decision_executions
              SET status = 'queued',
                  error_code = 'STUCK_IN_FLIGHT_TIMEOUT'
            WHERE id = $1`,
          [row.id],
        );
        await client.query(
          `INSERT INTO decision_audit_log
             (decision_id, execution_id, event_type, actor_id, actor_role, payload_snapshot)
           VALUES ($1, $2, 'execution_failed', 'stuck_reaper', 'system_worker', $3::jsonb)`,
          [
            row.decision_id,
            row.id,
            JSON.stringify({
              error_code: 'STUCK_IN_FLIGHT_TIMEOUT',
              requeued: true,
              attempt: attempts + 1,
              previous_started_at: row.started_at,
            }),
          ],
        );
        requeued += 1;
      } else {
        await client.query(
          `UPDATE decision_executions
              SET status = 'failed',
                  finished_at = NOW(),
                  error_code = 'STUCK_IN_FLIGHT_EXHAUSTED'
            WHERE id = $1`,
          [row.id],
        );
        await client.query(
          `UPDATE product_decisions
              SET execution_status = 'failed'
            WHERE id = $1`,
          [row.decision_id],
        );
        await client.query(
          `INSERT INTO decision_audit_log
             (decision_id, execution_id, event_type, actor_id, actor_role, payload_snapshot)
           VALUES ($1, $2, 'execution_failed', 'stuck_reaper', 'system_worker', $3::jsonb)`,
          [
            row.decision_id,
            row.id,
            JSON.stringify({
              error_code: 'STUCK_IN_FLIGHT_EXHAUSTED',
              requeued: false,
              previous_started_at: row.started_at,
            }),
          ],
        );
        failed += 1;
      }
    }

    await client.query('COMMIT');
    return { reaped: stuckRes.rows.length, requeued, failed };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export function reapStuckExecutionsInStore(
  ownerId: string,
  params: { stuckMinutes?: number; maxRequeueAttempts?: number; nowMs?: number } = {},
): StuckReapSummary & { affectedExecutionIds: string[] } {
  const bundle = store.getBundle(ownerId);
  if (!bundle) {
    return { reaped: 0, requeued: 0, failed: 0, affectedExecutionIds: [] };
  }

  const stuckMinutes = params.stuckMinutes ?? 15;
  const maxRequeueAttempts = params.maxRequeueAttempts ?? 2;
  const nowMs = params.nowMs ?? Date.now();
  const cutoffMs = nowMs - stuckMinutes * 60_000;
  const nowIso = new Date(nowMs).toISOString();

  const stuckExecs = bundle.executions.filter(
    (e) => e.status === 'in_flight' && Date.parse(e.startedAt) <= cutoffMs,
  );

  let requeued = 0;
  let failed = 0;
  const affectedExecutionIds: string[] = [];

  for (const exec of stuckExecs) {
    affectedExecutionIds.push(exec.id);
    const priorTimeouts = bundle.auditLogs.filter(
      (l) =>
        l.executionId === exec.id &&
        l.eventType === 'execution_failed' &&
        l.payloadSnapshot?.error_code === 'STUCK_IN_FLIGHT_TIMEOUT',
    ).length;

    if (priorTimeouts < maxRequeueAttempts) {
      exec.status = 'queued';
      exec.errorCode = 'STUCK_IN_FLIGHT_TIMEOUT';
      exec.updatedAt = nowIso;

      store.addAuditLog(ownerId, {
        decisionId: exec.decisionId,
        executionId: exec.id,
        eventType: 'execution_failed',
        actorId: 'stuck_reaper',
        actorRole: 'system_worker',
        payloadSnapshot: {
          error_code: 'STUCK_IN_FLIGHT_TIMEOUT',
          requeued: true,
          attempt: priorTimeouts + 1,
          previous_started_at: exec.startedAt,
        },
        occurredAt: nowIso,
      });
      requeued += 1;
    } else {
      exec.status = 'failed';
      exec.finishedAt = nowIso;
      exec.errorCode = 'STUCK_IN_FLIGHT_EXHAUSTED';
      exec.updatedAt = nowIso;

      const dec = bundle.decisions.find((d) => d.id === exec.decisionId);
      if (dec) {
        dec.executionStatus = 'failed';
        dec.updatedAt = nowIso;
      }

      store.addAuditLog(ownerId, {
        decisionId: exec.decisionId,
        executionId: exec.id,
        eventType: 'execution_failed',
        actorId: 'stuck_reaper',
        actorRole: 'system_worker',
        payloadSnapshot: {
          error_code: 'STUCK_IN_FLIGHT_EXHAUSTED',
          requeued: false,
          previous_started_at: exec.startedAt,
        },
        occurredAt: nowIso,
      });
      failed += 1;
    }
  }

  return {
    reaped: stuckExecs.length,
    requeued,
    failed,
    affectedExecutionIds,
  };
}
