import crypto from 'node:crypto';
import type { SqlPoolLike } from '../db/migrate.ts';

export interface VerifiedExtensionToken {
  tokenId: string;
  tenantId: string;
  shopId: string;
  scope: string;
  inGracePeriod: boolean;
}

interface TokenLookupRow {
  id: string;
  tenant_id: string;
  shop_id: string;
  scope: string;
  expires_at: string;
  revoked_at: string | null;
  grace_until: string | null;
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function createExtensionTokenVerifier(db: SqlPoolLike, nowFn = () => Date.now()) {
  return async function verifyExtensionToken(
    rawToken: string,
  ): Promise<VerifiedExtensionToken | null> {
    if (!rawToken || (!rawToken.startsWith('tts_ext_') && !rawToken.startsWith('tts_live_'))) {
      return null;
    }

    const tokenHash = sha256Hex(rawToken);
    const res = await db.query<TokenLookupRow>(
      `SELECT id, tenant_id, shop_id, scope, expires_at::text, revoked_at::text, grace_until::text
         FROM extension_tokens
        WHERE token_hash = $1
        LIMIT 1`,
      [tokenHash],
    );

    const row = res.rows[0];
    if (!row) return null;

    const nowMs = nowFn();
    const expiresMs = Date.parse(row.expires_at);
    const graceMs = row.grace_until ? Date.parse(row.grace_until) : null;
    const isRevoked = row.revoked_at != null;
    const isExpired = Number.isNaN(expiresMs) || expiresMs <= nowMs;
    const graceActive = graceMs != null && !Number.isNaN(graceMs) && graceMs > nowMs;
    const graceExpired = graceMs != null && !Number.isNaN(graceMs) && graceMs <= nowMs;
    const inGracePeriod = graceActive && !isExpired;

    const rejected =
      isExpired ||
      row.scope !== 'ingest:write' ||
      (isRevoked && !inGracePeriod) ||
      (!isRevoked && graceExpired);

    if (rejected) {
      await db
        .query(
          `INSERT INTO token_audit_log
             (token_id, tenant_id, shop_id, event_type, actor_id, actor_role, metadata)
           VALUES ($1, $2, $3, 'token_expired_rejected', 'auth_verifier', 'system_worker', $4::jsonb)`,
          [
            row.id,
            row.tenant_id,
            row.shop_id,
            JSON.stringify({
              revoked: isRevoked,
              expired: isExpired,
              grace_until: row.grace_until,
              scope: row.scope,
            }),
          ],
        )
        .catch(() => undefined);

      return null;
    }

    await db
      .query(`UPDATE extension_tokens SET last_used_at = NOW() WHERE id = $1`, [row.id])
      .catch(() => undefined);

    return {
      tokenId: row.id,
      tenantId: row.tenant_id,
      shopId: row.shop_id,
      scope: row.scope,
      inGracePeriod,
    };
  };
}
