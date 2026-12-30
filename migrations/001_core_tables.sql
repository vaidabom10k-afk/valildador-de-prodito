-- 001_core_tables.sql
-- Tabelas base de domínio do Validador de Produtos — AI (TikTok Shop)

CREATE TABLE IF NOT EXISTS products (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       TEXT NOT NULL DEFAULT 'ten_default',
    external_sku_id TEXT NOT NULL,
    title           TEXT NOT NULL,
    lifecycle_phase TEXT NOT NULL DEFAULT 'discovery',
    autonomy_mode   TEXT NOT NULL DEFAULT 'recommend_only',
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, external_sku_id)
);

CREATE TABLE IF NOT EXISTS product_cost_profiles (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               TEXT NOT NULL DEFAULT 'ten_default',
    product_id              UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    valid_from              DATE NOT NULL,
    valid_to                DATE,
    unit_cogs               NUMERIC(12, 4) NOT NULL,
    packaging_cost          NUMERIC(12, 4) NOT NULL DEFAULT 0,
    fixed_overhead_per_unit NUMERIC(12, 4) NOT NULL DEFAULT 0,
    tax_rate                NUMERIC(6, 5) NOT NULL DEFAULT 0,
    return_provision_rate   NUMERIC(6, 5) NOT NULL DEFAULT 0,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_daily_metrics (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             TEXT NOT NULL DEFAULT 'ten_default',
    product_id            UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    metric_date           DATE NOT NULL,
    source_type           TEXT NOT NULL,
    schema_version        TEXT NOT NULL DEFAULT '1.0.0',
    collected_at          TIMESTAMPTZ NOT NULL,
    orders_count          INTEGER NOT NULL DEFAULT 0,
    units_sold            INTEGER NOT NULL DEFAULT 0,
    gross_revenue         NUMERIC(14, 2) NOT NULL DEFAULT 0,
    observed_price        NUMERIC(12, 2),
    cancellations_count   INTEGER NOT NULL DEFAULT 0,
    refunds_amount        NUMERIC(14, 2) NOT NULL DEFAULT 0,
    platform_fees_amount  NUMERIC(14, 2) NOT NULL DEFAULT 0,
    affiliate_comm_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    visits                INTEGER,
    views                 INTEGER,
    conversion_rate       NUMERIC(8, 5),
    organic_revenue       NUMERIC(14, 2),
    paid_revenue          NUMERIC(14, 2),
    ad_spend              NUMERIC(14, 2) NOT NULL DEFAULT 0,
    stock_on_hand         INTEGER,
    is_complete           BOOLEAN NOT NULL DEFAULT FALSE,
    missing_fields        TEXT[] NOT NULL DEFAULT '{}',
    raw_payload_hash      TEXT NOT NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, product_id, metric_date, source_type)
);

CREATE TABLE IF NOT EXISTS decision_runs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          TEXT NOT NULL DEFAULT 'ten_default',
    run_date           DATE NOT NULL,
    engine_version     TEXT NOT NULL,
    model_version      TEXT,
    status             TEXT NOT NULL DEFAULT 'running',
    products_evaluated INTEGER NOT NULL DEFAULT 0,
    started_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at        TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS product_decisions (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          TEXT NOT NULL DEFAULT 'ten_default',
    run_id             UUID NOT NULL REFERENCES decision_runs(id) ON DELETE RESTRICT,
    product_id         UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    reference_date     DATE NOT NULL,
    phase_at_decision  TEXT NOT NULL,
    action_type        TEXT NOT NULL,
    proposed_price     NUMERIC(12, 2),
    proposed_ad_budget NUMERIC(12, 2),
    math_snapshot      JSONB NOT NULL,
    guardrails_passed  BOOLEAN NOT NULL DEFAULT FALSE,
    guardrail_reasons  TEXT[] NOT NULL DEFAULT '{}',
    rationale_text     TEXT NOT NULL,
    confidence_score   NUMERIC(5, 4) NOT NULL,
    execution_status   TEXT NOT NULL DEFAULT 'pending_approval',
    decided_by         TEXT NOT NULL,
    executed_at        TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_decision_outcomes (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id              TEXT NOT NULL DEFAULT 'ten_default',
    decision_id            UUID NOT NULL UNIQUE REFERENCES product_decisions(id) ON DELETE RESTRICT,
    evaluation_window_days INTEGER NOT NULL DEFAULT 7,
    evaluated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    net_profit_before      NUMERIC(14, 2) NOT NULL,
    net_profit_after       NUMERIC(14, 2) NOT NULL,
    units_before           INTEGER NOT NULL,
    units_after            INTEGER NOT NULL,
    effective_roas         NUMERIC(10, 4),
    was_successful         BOOLEAN NOT NULL,
    notes                  TEXT NOT NULL DEFAULT ''
);
