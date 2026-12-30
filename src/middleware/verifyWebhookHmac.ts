import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface WebhookHmacConfig {
  signingSecret: string;
  previousSigningSecret?: string | null;
  previousSecretGraceUntil?: string | null; // ISO-8601
  maxSkewSeconds?: number; // padrão: 300s (5 minutos)
  seenEventIds?: Set<string>;
  nowSeconds?: () => number;
}

export const HMAC_ROTATION_POLICY = {
  rotationCadenceDays: 90,
  graceWindowHours: 24,
  maxSkewSeconds: 300,
  minEntropyBytes: 24,
  steps: [
    '1. Gerar novo segredo (whsec_...) mantendo o anterior ativo por 24h (dual-secret).',
    '2. Atualizar o receptor de webhook com o novo segredo primário + segredo anterior em grace_until.',
    '3. Validar entrega de teste assinada com HTTP 200 e verificar cabeçalho X-Webhook-Signature.',
    '4. Após 24h sem entregas usando o segredo anterior, descartar previousSigningSecret.',
  ],
} as const;

export function computeWebhookHmacSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

function safeCompareHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createWebhookHmacVerifier(config: WebhookHmacConfig) {
  const maxSkewSeconds = config.maxSkewSeconds ?? 300;
  const getNowSec = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  return function verifyWebhookHmac(
    req: Request & { rawBody?: Buffer | string; webhookKeyMatch?: 'primary' | 'previous_grace' },
    res: Response,
    next: NextFunction,
  ) {
    const eventId = req.headers['x-webhook-event-id'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const sigHeader = req.headers['x-webhook-signature'];

    if (
      typeof eventId !== 'string' ||
      eventId.trim().length === 0 ||
      typeof timestamp !== 'string' ||
      typeof sigHeader !== 'string'
    ) {
      res.status(401).json({ error: 'missing_webhook_signature_headers' });
      return;
    }

    const tsSec = Number(timestamp);
    if (!Number.isFinite(tsSec)) {
      res.status(401).json({ error: 'invalid_webhook_timestamp' });
      return;
    }

    const nowSec = getNowSec();
    if (Math.abs(nowSec - tsSec) > maxSkewSeconds) {
      res.status(401).json({
        error: 'webhook_replay_window_exceeded',
        max_skew_seconds: maxSkewSeconds,
      });
      return;
    }

    const match = /^sha256=([0-9a-f]{64})$/i.exec(sigHeader.trim());
    if (!match) {
      res.status(401).json({ error: 'invalid_webhook_signature_format' });
      return;
    }

    const rawBody =
      typeof req.rawBody === 'string'
        ? req.rawBody
        : Buffer.isBuffer(req.rawBody)
          ? req.rawBody.toString('utf8')
          : JSON.stringify(req.body ?? {});

    const expectedPrimary = computeWebhookHmacSignature(config.signingSecret, timestamp, rawBody);
    let matchedKey: 'primary' | 'previous_grace' | null = safeCompareHex(match[1], expectedPrimary)
      ? 'primary'
      : null;

    if (!matchedKey && config.previousSigningSecret) {
      const graceMs = config.previousSecretGraceUntil
        ? Date.parse(config.previousSecretGraceUntil)
        : Number.POSITIVE_INFINITY;
      if (Number.isFinite(graceMs) && nowSec * 1000 < graceMs) {
        const expectedPrev = computeWebhookHmacSignature(
          config.previousSigningSecret,
          timestamp,
          rawBody,
        );
        if (safeCompareHex(match[1], expectedPrev)) {
          matchedKey = 'previous_grace';
        }
      }
    }

    if (!matchedKey) {
      res.status(401).json({ error: 'webhook_signature_mismatch' });
      return;
    }

    if (config.seenEventIds) {
      if (config.seenEventIds.has(eventId)) {
        res.status(409).json({ error: 'webhook_duplicate_event', event_id: eventId });
        return;
      }
      if (config.seenEventIds.size > 10_000) {
        config.seenEventIds.clear();
      }
      config.seenEventIds.add(eventId);
    }

    req.webhookKeyMatch = matchedKey;
    next();
  };
}
