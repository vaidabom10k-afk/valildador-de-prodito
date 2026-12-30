import JSZip from 'jszip';

export async function buildChromeExtensionZip(params: {
  apiBaseUrl: string;
  tenantId: string;
  shopId: string;
  currency: string;
  timezone: string;
}): Promise<Buffer> {
  const cleanApiBase = params.apiBaseUrl.replace(/\/+$/, '');
  const apiOriginPattern = `${cleanApiBase}/*`;

  const manifest = {
    manifest_version: 3,
    name: 'Validador de Produtos AI — Coletor TikTok Shop',
    version: '1.0.0',
    description:
      'Coleta diária autenticada de métricas da TikTok Shop Seller Center com assinatura SHA-256, Idempotency-Key e fila offline.',
    permissions: ['storage', 'alarms'],
    host_permissions: [
      apiOriginPattern,
      'https://seller-br.tiktok.com/*',
      'https://seller.tiktokglobalshop.com/*',
      'https://seller-us.tiktok.com/*',
    ],
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
    action: {
      default_title: 'Validador AI — TikTok Shop',
      default_popup: 'popup.html',
    },
    content_scripts: [
      {
        matches: [
          'https://seller-br.tiktok.com/*',
          'https://seller.tiktokglobalshop.com/*',
          'https://seller-us.tiktok.com/*',
        ],
        js: ['content.js'],
        run_at: 'document_idle',
      },
    ],
  };

  const ingestClientJs = `// Contrato v1.0.0 — Envio assinado com SHA-256, Idempotency-Key e backoff exponencial
export async function sha256HexUtf8(rawJson) {
  const bytes = new TextEncoder().encode(rawJson);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function buildIdempotencyKey({ tenantId, shopId, metricDate, batchSeq }) {
  return \`tts:\${tenantId}:\${shopId}:\${metricDate}:b\${batchSeq}\`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendDailyMetricsBatch(config, payload, options = {}) {
  const batchSeq = options.batchSeq ?? 1;
  const maxRetries = options.maxRetries ?? 3;

  const rawBody = JSON.stringify(payload);
  const contentSha256 = await sha256HexUtf8(rawBody);
  const idempotencyKey = buildIdempotencyKey({
    tenantId: config.shop.tenant_id,
    shopId: config.shop.shop_id,
    metricDate: payload.window.metric_date,
    batchSeq,
  });

  const url = \`\${config.apiBaseUrl.replace(/\\/+$/, "")}/v1/ingest/tiktok-shop/daily-metrics\`;

  let lastStatus = 0;
  let lastBody = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: \`Bearer \${config.bearerToken}\`,
          "Idempotency-Key": idempotencyKey,
          "X-Contract-Version": payload.contract_version,
          "X-Extension-Build": config.extensionBuild || "1.0.0",
          "X-Content-SHA256": contentSha256,
        },
        body: rawBody,
      });

      lastStatus = response.status;
      const text = await response.text();
      try {
        lastBody = text ? JSON.parse(text) : null;
      } catch {
        lastBody = text;
      }

      if (response.ok || response.status === 409) {
        return {
          ok: response.ok,
          status: response.status,
          idempotencyKey,
          sha256: contentSha256,
          body: lastBody,
        };
      }

      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        break;
      }
    } catch (err) {
      lastStatus = 0;
      lastBody = { error: "network_error", message: err.message };
    }

    if (attempt < maxRetries) {
      const backoffMs = Math.min(15000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 400);
      await sleep(backoffMs);
    }
  }

  return {
    ok: false,
    status: lastStatus,
    idempotencyKey,
    sha256: contentSha256,
    body: lastBody,
  };
}
`;

  const backgroundJs = `import { sendDailyMetricsBatch } from "./ingestClient.js";

const STORAGE_KEYS = {
  config: "tts_ai_config",
  queue: "tts_ai_retry_queue",
  lastSync: "tts_ai_last_sync",
};

const SYNC_ALARM_NAME = "tts_ai_daily_sync";

async function getConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.config);
  return data[STORAGE_KEYS.config] ?? null;
}

async function enqueueBatch(batch) {
  const data = await chrome.storage.local.get(STORAGE_KEYS.queue);
  const queue = data[STORAGE_KEYS.queue] ?? [];
  queue.push(batch);
  await chrome.storage.local.set({ [STORAGE_KEYS.queue]: queue.slice(-100) });
}

async function flushQueue(config) {
  const data = await chrome.storage.local.get(STORAGE_KEYS.queue);
  const queue = data[STORAGE_KEYS.queue] ?? [];
  if (queue.length === 0) return { flushed: 0, remaining: 0 };

  const remaining = [];
  let flushed = 0;
  for (const entry of queue) {
    const res = await sendDailyMetricsBatch(config, entry.payload, {
      batchSeq: entry.batchSeq,
      maxRetries: 1,
    });
    if (res.ok) {
      flushed += 1;
    } else if (res.status !== 409) {
      remaining.push(entry);
    }
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.queue]: remaining });
  return { flushed, remaining: remaining.length };
}

function toIsoOffsetString(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const tzOffsetMin = -date.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(tzOffsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  return (
    \`\${date.getFullYear()}-\${pad(date.getMonth() + 1)}-\${pad(date.getDate())}\` +
    \`T\${pad(date.getHours())}:\${pad(date.getMinutes())}:\${pad(date.getSeconds())}\${sign}\${offH}:\${offM}\`
  );
}

function yesterdayDateString() {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return \`\${d.getFullYear()}-\${pad(d.getMonth() + 1)}-\${pad(d.getDate())}\`;
}

async function handleIngestFromContent(message) {
  const config = await getConfig();
  if (!config?.apiBaseUrl || !config.bearerToken || !config.shop?.tenant_id) {
    return { ok: false, error: "missing_extension_config" };
  }

  await flushQueue(config);

  const metricDate = message.metricDate ?? yesterdayDateString();
  const batchSeq = message.batchSeq ?? 1;
  const nowIso = toIsoOffsetString();

  const payload = {
    contract_version: "1.0.0",
    ingestion_id: crypto.randomUUID(),
    sent_at: nowIso,
    source: {
      source_type: "extension",
      capture_method: message.captureMethod ?? "seller_center_snapshot",
      extension_build: config.extensionBuild || "1.0.0",
    },
    shop: config.shop,
    window: {
      metric_date: metricDate,
      collected_at: nowIso,
      is_partial_day: Boolean(message.isPartialDay),
    },
    items: message.items,
  };

  const result = await sendDailyMetricsBatch(config, payload, { batchSeq, maxRetries: 3 });

  if (!result.ok && result.status !== 409) {
    await enqueueBatch({ payload, batchSeq, queuedAt: nowIso });
  } else {
    await chrome.storage.local.set({
      [STORAGE_KEYS.lastSync]: {
        metricDate,
        status: result.status,
        idempotencyKey: result.idempotencyKey,
        syncedAt: nowIso,
      },
    });
  }

  return result;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(SYNC_ALARM_NAME, { periodInMinutes: 60 });
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SYNC_ALARM_NAME) return;
  const config = await getConfig();
  if (config?.apiBaseUrl && config.bearerToken) {
    await flushQueue(config);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "INGEST_DAILY_METRICS") {
    handleIngestFromContent(message)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (message?.type === "FLUSH_QUEUE") {
    getConfig()
      .then((cfg) => (cfg ? flushQueue(cfg) : { flushed: 0, remaining: 0 }))
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }
  return false;
});
`;

  const contentJs = `// Coletor resiliente de tabelas/relatórios acessíveis no TikTok Seller Center
function parseNumber(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/[^0-9,.-]/g, "").replace(/\\.(?=\\d{3})/g, "").replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function collectVisibleSellerRows() {
  const rows = Array.from(document.querySelectorAll("table tbody tr"));
  const items = [];

  for (const row of rows.slice(0, 50)) {
    const cells = Array.from(row.querySelectorAll("td")).map((td) => td.textContent?.trim() || "");
    if (cells.length < 3) continue;

    const skuMatch = row.textContent?.match(/(?:SKU|ID)[:\\s#]*([A-Za-z0-9_-]{4,})/i);
    const externalSkuId = skuMatch ? skuMatch[1] : \`TTS-\${cells[0].slice(0, 16).replace(/\\s+/g, "-")}\`;
    const price = parseNumber(cells.find((c) => /R\\$|\\$|BRL/i.test(c)));
    const units = parseNumber(cells[2]) ?? 0;
    const revenue = price != null ? Number((price * units).toFixed(2)) : 0;

    const missing = [];
    if (price == null) missing.push("observed_price");
    missing.push("platform_fees_amount", "affiliate_comm_amount", "stock_on_hand");

    items.push({
      external_sku_id: externalSkuId,
      product_title: cells[0].slice(0, 120) || externalSkuId,
      observed_price: price,
      orders_count: Math.max(0, Math.round(units)),
      units_sold: Math.max(0, Math.round(units)),
      gross_revenue: Math.max(0, revenue),
      cancellations_count: 0,
      refunds_amount: 0,
      platform_fees_amount: null,
      affiliate_comm_amount: null,
      stock_on_hand: null,
      field_flags: {
        missing_fields: missing,
        estimated_fields: [],
      },
    });
  }
  return items;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "EXTRACT_SELLER_PAGE") {
    const items = collectVisibleSellerRows();
    sendResponse({ ok: true, items });
    return false;
  }
  return false;
});
`;

  const popupHtml = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>Validador AI — TikTok Shop</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; width: 340px; margin: 0; padding: 16px; background: #F8FAFC; color: #0F172A; }
    h1 { font-size: 15px; margin: 0 0 4px; }
    p.sub { font-size: 12px; color: #475569; margin: 0 0 12px; }
    label { display: block; font-size: 11px; font-weight: 600; color: #334155; margin-top: 8px; }
    input { width: 100%; box-sizing: border-box; padding: 7px 8px; margin-top: 3px; border: 1px solid #CBD5E1; border-radius: 6px; font-size: 12px; background: #FFF; }
    button { width: 100%; margin-top: 10px; padding: 8px 12px; border: 0; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .primary { background: #0F172A; color: #FFF; }
    .secondary { background: #E2E8F0; color: #0F172A; }
    .status { margin-top: 10px; padding: 8px; border-radius: 6px; background: #FFF; border: 1px solid #E2E8F0; font-family: monospace; font-size: 11px; word-break: break-all; }
  </style>
</head>
<body>
  <h1>Validador de Produtos — AI</h1>
  <p class="sub">Cole seu token revogável abaixo. Ele fica salvo apenas em chrome.storage.local.</p>

  <label>API Base URL</label>
  <input id="apiBaseUrl" type="url" />

  <label>Bearer Token (gerado no painel)</label>
  <input id="bearerToken" type="password" placeholder="tts_live_..." />

  <label>Tenant ID</label>
  <input id="tenantId" type="text" />

  <label>Shop ID</label>
  <input id="shopId" type="text" />

  <button id="saveBtn" class="primary">Salvar configuração local</button>
  <button id="sampleBtn" class="secondary">Enviar amostra de teste (v1.0.0)</button>
  <button id="flushBtn" class="secondary">Reenviar fila pendente</button>

  <div id="statusBox" class="status">Aguardando configuração...</div>
  <script type="module" src="popup.js"></script>
</body>
</html>
`;

  const popupJs = `const DEFAULTS = {
  apiBaseUrl: ${JSON.stringify(cleanApiBase)},
  extensionBuild: "1.0.0",
  shop: {
    tenant_id: ${JSON.stringify(params.tenantId)},
    shop_id: ${JSON.stringify(params.shopId)},
    currency: ${JSON.stringify(params.currency)},
    timezone: ${JSON.stringify(params.timezone)},
  },
};

const apiBaseUrlEl = document.getElementById("apiBaseUrl");
const bearerTokenEl = document.getElementById("bearerToken");
const tenantIdEl = document.getElementById("tenantId");
const shopIdEl = document.getElementById("shopId");
const statusBox = document.getElementById("statusBox");

async function loadState() {
  const data = await chrome.storage.local.get(["tts_ai_config", "tts_ai_last_sync", "tts_ai_retry_queue"]);
  const cfg = data.tts_ai_config ?? DEFAULTS;
  apiBaseUrlEl.value = cfg.apiBaseUrl || DEFAULTS.apiBaseUrl;
  bearerTokenEl.value = cfg.bearerToken || "";
  tenantIdEl.value = cfg.shop?.tenant_id || DEFAULTS.shop.tenant_id;
  shopIdEl.value = cfg.shop?.shop_id || DEFAULTS.shop.shop_id;

  const queueLen = (data.tts_ai_retry_queue ?? []).length;
  const last = data.tts_ai_last_sync;
  statusBox.textContent = last
    ? \`Último sync: \${last.metricDate} (HTTP \${last.status}) · Fila: \${queueLen}\`
    : \`Sem envios ainda · Fila pendente: \${queueLen}\`;
}

document.getElementById("saveBtn").addEventListener("click", async () => {
  const cfg = {
    apiBaseUrl: apiBaseUrlEl.value.trim(),
    bearerToken: bearerTokenEl.value.trim(),
    extensionBuild: "1.0.0",
    shop: {
      tenant_id: tenantIdEl.value.trim(),
      shop_id: shopIdEl.value.trim(),
      currency: DEFAULTS.shop.currency,
      timezone: DEFAULTS.shop.timezone,
    },
  };
  await chrome.storage.local.set({ tts_ai_config: cfg });
  statusBox.textContent = "Configuração salva localmente em chrome.storage.local.";
});

document.getElementById("sampleBtn").addEventListener("click", async () => {
  statusBox.textContent = "Enviando lote assinado SHA-256...";
  const today = new Date().toISOString().slice(0, 10);
  const res = await chrome.runtime.sendMessage({
    type: "INGEST_DAILY_METRICS",
    metricDate: today,
    captureMethod: "extension_manual_sample",
    batchSeq: Math.floor(Date.now() / 1000) % 10000,
    items: [
      {
        external_sku_id: "TT-EXT-SAMPLE-01",
        product_title: "Amostra Coletada via Extensão MV3",
        observed_price: 89.9,
        orders_count: 14,
        units_sold: 16,
        gross_revenue: 1438.4,
        cancellations_count: 1,
        refunds_amount: 0,
        platform_fees_amount: 115.07,
        affiliate_comm_amount: 86.3,
        visits: 420,
        views: 1180,
        conversion_rate: 0.038,
        traffic_split: {
          organic_revenue: 1078.8,
          paid_revenue: 359.6,
          ad_spend: 95,
          attribution_complete: true,
        },
        stock_on_hand: 240,
        field_flags: { missing_fields: [], estimated_fields: [] },
      },
    ],
  });
  statusBox.textContent = JSON.stringify(res, null, 2);
});

document.getElementById("flushBtn").addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "FLUSH_QUEUE" });
  statusBox.textContent = \`Fila processada: \${JSON.stringify(res)}\`;
});

loadState();
`;

  const readmeTxt = `Validador de Produtos — AI | Extensão Chrome Manifest V3
=======================================================
1. Descompacte este arquivo .zip em uma pasta local.
2. Abra chrome://extensions no Google Chrome.
3. Ative o "Modo do desenvolvedor" (canto superior direito).
4. Clique em "Carregar sem compactação" e selecione a pasta descompactada.
5. Abra o ícone da extensão, cole o Bearer Token gerado no painel e clique em "Salvar configuração local".
   NOTA DE SEGURANÇA: O token nunca vem gravado neste pacote; ele fica isolado em chrome.storage.local.
6. Clique em "Enviar amostra de teste (v1.0.0)" para confirmar HTTP 202 Accepted com X-Content-SHA256 e Idempotency-Key.
`;

  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('ingestClient.js', ingestClientJs);
  zip.file('background.js', backgroundJs);
  zip.file('content.js', contentJs);
  zip.file('popup.html', popupHtml);
  zip.file('popup.js', popupJs);
  zip.file('README.txt', readmeTxt);

  return zip.generateAsync({ type: 'nodebuffer' });
}
