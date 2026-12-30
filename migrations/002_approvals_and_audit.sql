-- 002_approvals_and_audit.sql
-- Lock otimista de aprovação, execuções idempotentes e trilha imutável de auditoria

ALTER TABLE product_decisions
    ADD COLUMN IF NOT EXISTS approval_version INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

CREATE TABLE IF NOT EXISTS decision_executions (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             TEXT NOT NULL DEFAULT 'ten_default',
    decision_id           UUID NOT NULL REFERENCES product_decisions(id) ON DELETE RESTRICT,
    idempotency_key       TEXT NOT NULL UNIQUE,
    execution_channel     TEXT NOT NULL,
    action_type           TEXT NOT NULL,
    target_price          NUMERIC(12, 2),
    target_ad_budget      NUMERIC(12, 2),
    previous_price        NUMERIC(12, 2),
    previous_ad_budget    NUMERIC(12, 2),
    revalidation_passed   BOOLEAN NOT NULL DEFAULT FALSE,
    revalidation_reasons  TEXT[] NOT NULL DEFAULT '{}',
    status                TEXT NOT NULL DEFAULT 'queued',
    external_reference_id TEXT,
    error_code            TEXT,
    executed_by           TEXT NOT NULL,
    started_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at           TIMESTAMPTZ,
    rolled_back_at        TIMESTAMPTZ,
    rollback_reason       TEXT
);

CREATE TABLE IF NOT EXISTS decision_audit_log (
    id               BIGSERIAL PRIMARY KEY,
    tenant_id        TEXT NOT NULL DEFAULT 'ten_default',
    decision_id      UUID NOT NULL REFERENCES product_decisions(id) ON DELETE RESTRICT,
    execution_id     UUID REFERENCES decision_executions(id) ON DELETE RESTRICT,
    event_type       TEXT NOT NULL,
    actor_id         TEXT NOT NULL,
    actor_role       TEXT NOT NULL,
    payload_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_decision_audit_log_decision_occurred
    ON decision_audit_log (decision_id, occurred_at DESC);
