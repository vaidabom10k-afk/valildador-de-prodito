import crypto from 'node:crypto';

const API_URL = (process.env.API_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const TOKEN = process.env.TOKEN ?? '';
const TENANT_ID = process.env.TENANT_ID ?? 'ten_1';
const SHOP_ID = process.env.SHOP_ID ?? 'shop_br_principal';
const ACTOR_ID = process.env.ACTOR_ID ?? 'smoke_operator';

if (!TOKEN) {
  console.error('Defina TOKEN=<seu_bearer_token_revogavel> para executar o smoke test E2E.');
  process.exit(1);
}

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

async function assertJson(res: Response, expectedStatus: number, label: string) {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // mantém texto bruto se não for JSON
  }
  if (res.status !== expectedStatus) {
    throw new Error(
      `${label} falhou: esperado ${expectedStatus}, veio ${res.status} -> ${JSON.stringify(body)}`,
    );
  }
  console.log(`[OK] ${label} (${res.status})`);
  return body;
}

async function main() {
  // 1. Healthcheck
  const health = await fetch(`${API_URL}/healthz`);
  await assertJson(health, 200, 'GET /healthz');

  // 2. Ingestão diária + idempotência (202 -> 200 -> 409)
  const metricDate = new Date().toISOString().slice(0, 10);
  const idemKey = `smoke-${metricDate}-${Date.now()}`;
  const nowIso = new Date().toISOString();

  const payload = {
    contract_version: '1.0.0',
    ingestion_id: crypto.randomUUID(),
    sent_at: nowIso,
    source: {
      source_type: 'extension',
      capture_method: 'smoke_test',
      extension_build: '1.0.0',
    },
    shop: {
      tenant_id: TENANT_ID,
      shop_id: SHOP_ID,
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    },
    window: {
      metric_date: metricDate,
      collected_at: nowIso,
      is_partial_day: false,
    },
    items: [
      {
        external_sku_id: 'SKU-LUC-001',
        product_title: 'Mini Mixer Portátil USB',
        observed_price: 89.9,
        orders_count: 10,
        units_sold: 12,
        gross_revenue: 1078.8,
        platform_fees_amount: 64.73,
        affiliate_comm_amount: 0,
        stock_on_hand: 180,
      },
    ],
  };

  const raw1 = JSON.stringify(payload);
  const headers1 = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${TOKEN}`,
    'Idempotency-Key': idemKey,
    'X-Contract-Version': '1.0.0',
    'X-Extension-Build': '1.0.0',
    'X-Content-SHA256': sha256(raw1),
  };

  const r1 = await fetch(`${API_URL}/v1/ingest/tiktok-shop/daily-metrics`, {
    method: 'POST',
    headers: headers1,
    body: raw1,
  });
  await assertJson(r1, 202, 'POST /v1/ingest (1st call)');

  const r2 = await fetch(`${API_URL}/v1/ingest/tiktok-shop/daily-metrics`, {
    method: 'POST',
    headers: headers1,
    body: raw1,
  });
  await assertJson(r2, 200, 'POST /v1/ingest (duplicate_ignored)');

  const rawConflict = JSON.stringify({
    ...payload,
    window: { ...payload.window, is_partial_day: true },
  });
  const rConflict = await fetch(`${API_URL}/v1/ingest/tiktok-shop/daily-metrics`, {
    method: 'POST',
    headers: { ...headers1, 'X-Content-SHA256': sha256(rawConflict) },
    body: rawConflict,
  });
  await assertJson(rConflict, 409, 'POST /v1/ingest (payload conflict)');

  // Aguarda worker pós-commit concluir
  await new Promise((resolve) => setTimeout(resolve, 1500));

  // 3. Relatório diário
  const reportRes = await fetch(`${API_URL}/v1/reports/daily`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const report = (await assertJson(reportRes, 200, 'GET /v1/reports/daily')) as {
    cards?: Array<{ decision_id: string; approval_version: number; allowed_ui_actions: string[] }>;
  };

  // 4. Aprovação (se houver card aprovável)
  const approvable = report.cards?.find((c) => c.allowed_ui_actions.includes('approve'));
  if (approvable) {
    const approveRes = await fetch(`${API_URL}/v1/decisions/${approvable.decision_id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TOKEN}`,
        'X-Actor-Id': ACTOR_ID,
        'Idempotency-Key': `smoke-approve-${approvable.decision_id}-v${approvable.approval_version}`,
      },
      body: JSON.stringify({
        expected_version: approvable.approval_version,
        mode: 'approve_only',
        confirmation_note: 'Smoke test E2E',
      }),
    });
    await assertJson(approveRes, 202, 'POST /v1/decisions/:id/approve');
  } else {
    console.log('[SKIP] Nenhum card elegível para aprovação no relatório atual.');
  }

  console.log('SMOKE E2E CONCLUÍDO COM SUCESSO.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
