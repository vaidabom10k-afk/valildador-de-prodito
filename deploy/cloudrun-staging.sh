#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Validador de Produtos — AI (TikTok Shop)
# Deploy de Staging no Google Cloud Run (API + Jobs Diários + Secret Manager)
# =============================================================================

PROJECT_ID="${PROJECT_ID:-seu-projeto-staging}"
REGION="${REGION:-southamerica-east1}"
REPO="${REPO:-tts-repo}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/validator:staging"

echo "[1/4] Build e push da imagem container multi-stage..."
gcloud builds submit --tag "${IMAGE}" --project "${PROJECT_ID}"

echo "[2/4] Deploy do serviço API (tts-validator-api)..."
gcloud run deploy tts-validator-api \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --project "${PROJECT_ID}" \
  --no-allow-unauthenticated \
  --min-instances 0 \
  --max-instances 3 \
  --concurrency 40 \
  --timeout 30 \
  --set-env-vars "NODE_ENV=staging,ENGINE_WINDOW_DAYS=14" \
  --set-secrets "DATABASE_URL=tts-db-url-staging:latest,GEMINI_API_KEY=gemini-key-staging:latest,WEBHOOK_SIGNING_SECRET=webhook-secret-staging:latest"

echo "[3/4] Deploy do Job diário do motor de decisão (tts-decision-job)..."
gcloud run jobs deploy tts-decision-job \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --project "${PROJECT_ID}" \
  --max-retries 1 \
  --task-timeout 300s \
  --command "node" \
  --args "dist/jobs/runDailyDecision.js" \
  --set-secrets "DATABASE_URL=tts-db-url-staging:latest,GEMINI_API_KEY=gemini-key-staging:latest,WEBHOOK_SIGNING_SECRET=webhook-secret-staging:latest"

echo "[4/4] Deploy do Job diário de avaliação 7d (tts-outcome-job)..."
gcloud run jobs deploy tts-outcome-job \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --project "${PROJECT_ID}" \
  --max-retries 1 \
  --task-timeout 300s \
  --command "node" \
  --args "dist/jobs/runOutcomeEvaluator.js" \
  --set-secrets "DATABASE_URL=tts-db-url-staging:latest"

echo "Staging implantado. Próximo passo: rodar scripts/smoke-e2e.ts contra a URL de staging."
