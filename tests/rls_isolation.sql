-- =============================================================================
-- Teste de Isolamento Multi-Tenant com Row-Level Security (RLS)
-- Execute em banco de teste com um usuário não-superuser sem BYPASSRLS (ex.: app_user)
-- =============================================================================

BEGIN;

-- Setup de dois tenants nas tabelas cobertas por RLS
SET LOCAL ROLE postgres;
INSERT INTO products (id, tenant_id, external_sku_id, title, lifecycle_phase)
VALUES
    ('aaaa1111-1111-4111-8111-111111111111', 'ten_alpha', 'SKU-A1', 'Item Alpha', 'discovery'),
    ('bbbb2222-2222-4222-8222-222222222222', 'ten_beta',  'SKU-B1', 'Item Beta',  'discovery')
ON CONFLICT (tenant_id, external_sku_id) DO NOTHING;

-- Troca para usuário de aplicação sujeito a FORCE ROW LEVEL SECURITY
SET LOCAL ROLE app_user;
SELECT set_config('app.current_tenant_id', 'ten_alpha', true);

-- 1. Leitura: deve enxergar APENAS ten_alpha
SELECT external_sku_id FROM products ORDER BY external_sku_id;
-- Esperado: SKU-A1 (nunca SKU-B1)

-- 2. Escrita cruzada via UPDATE: deve afetar 0 linhas
WITH upd AS (
    UPDATE products
       SET title = 'Invasao'
     WHERE external_sku_id = 'SKU-B1'
    RETURNING id
)
SELECT COUNT(*)::int AS cross_tenant_updates FROM upd;
-- Esperado: 0

-- 3. Escrita cruzada via INSERT: deve falhar com violação de RLS (42501)
SAVEPOINT sp_insert;
INSERT INTO products (tenant_id, external_sku_id, title, lifecycle_phase)
VALUES ('ten_beta', 'SKU-LEAK', 'Vazamento', 'discovery');
-- Esperado: ERROR: new row violates row-level security policy for table "products"
ROLLBACK TO SAVEPOINT sp_insert;

ROLLBACK;
