-- =============================================================================
-- Validador de Produtos — AI (TikTok Shop)
-- Governança Multi-Tenant (Row-Level Security) + Tabela de Rotação de Tokens
-- =============================================================================

-- 1. Tabela de tokens da extensão com hash SHA-256 e janela de graça
CREATE TABLE IF NOT EXISTS extension_tokens (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       TEXT NOT NULL,
    shop_id         TEXT NOT NULL,
    token_prefix    TEXT NOT NULL,
    token_hash      TEXT NOT NULL UNIQUE,
    scope           TEXT NOT NULL DEFAULT 'ingest:write',
    grace_until     TIMESTAMPTZ,
    expires_at      TIMESTAMPTZ NOT NULL,
    revoked_at      TIMESTAMPTZ,
    last_used_at    TIMESTAMPTZ,
    created_by      TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_extension_tokens_tenant_shop
    ON extension_tokens (tenant_id, shop_id)
    WHERE revoked_at IS NULL;

-- 2. Garantir tenant_id nas tabelas de domínio principais
ALTER TABLE products ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'ten_default';
ALTER TABLE product_daily_metrics ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'ten_default';
ALTER TABLE product_decisions ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'ten_default';

-- 3. Ativar e forçar Row-Level Security (RLS)
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_daily_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE product_daily_metrics FORCE ROW LEVEL SECURITY;
ALTER TABLE product_decisions FORCE ROW LEVEL SECURITY;

-- 4. Políticas de isolamento por tenant via variável de sessão transacional
--    (definida no backend com: SELECT set_config('app.current_tenant_id', $1, true))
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
