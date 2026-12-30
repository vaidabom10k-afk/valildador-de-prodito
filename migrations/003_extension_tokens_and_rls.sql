-- 003_extension_tokens_and_rls.sql
-- Tokens da extensão Chrome MV3 com janela de graça e Row-Level Security (RLS) multi-tenant

CREATE TABLE IF NOT EXISTS extension_tokens (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    TEXT NOT NULL,
    shop_id      TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    scope        TEXT NOT NULL DEFAULT 'ingest:write',
    grace_until  TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ NOT NULL,
    revoked_at   TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    created_by   TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_extension_tokens_tenant_shop
    ON extension_tokens (tenant_id, shop_id)
    WHERE revoked_at IS NULL;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_daily_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE product_daily_metrics FORCE ROW LEVEL SECURITY;
ALTER TABLE product_decisions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_products ON products;
CREATE POLICY tenant_isolation_products ON products
    USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));

DROP POLICY IF EXISTS tenant_isolation_metrics ON product_daily_metrics;
CREATE POLICY tenant_isolation_metrics ON product_daily_metrics
    USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));

DROP POLICY IF EXISTS tenant_isolation_decisions ON product_decisions;
CREATE POLICY tenant_isolation_decisions ON product_decisions
    USING (tenant_id = current_setting('app.current_tenant_id', TRUE))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', TRUE));
