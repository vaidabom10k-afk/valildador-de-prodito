-- 004_token_audit_log.sql
-- Trilha imutável de auditoria para emissão, rotação, janela de graça e revogação de extension_tokens

CREATE TABLE IF NOT EXISTS token_audit_log (
    id              BIGSERIAL PRIMARY KEY,
    token_id        UUID NOT NULL REFERENCES extension_tokens(id) ON DELETE RESTRICT,
    tenant_id       TEXT NOT NULL,
    shop_id         TEXT NOT NULL,
    event_type      TEXT NOT NULL CHECK (
                        event_type IN (
                            'token_issued',
                            'token_rotated',
                            'grace_updated',
                            'token_revoked',
                            'token_expired_rejected'
                        )
                    ),
    actor_id        TEXT NOT NULL,
    actor_role      TEXT NOT NULL CHECK (actor_role IN ('system_worker', 'operator', 'admin')),
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_token_audit_tenant_shop_time
    ON token_audit_log (tenant_id, shop_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_token_audit_token_id
    ON token_audit_log (token_id, occurred_at DESC);

ALTER TABLE token_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE token_audit_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_token_audit ON token_audit_log;
CREATE POLICY tenant_isolation_token_audit ON token_audit_log
    USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));
