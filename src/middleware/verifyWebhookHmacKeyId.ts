import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface KeyedWebhookHmacConfig {
  /** Mapa de key_id -> segredo HMAC (chaves ativas e em transição). */
  keysById: Record<string, string>;
  /** Janela anti-replay máxima em segundos (padrão: 300s / 5 min). */
  maxSkewSeconds?: number;
  /** Conjunto opcional de event_ids já processados para bloqueio de duplicatas (HTTP 409). */
  seenEventIds?: Set<string>;
  /** Relógio injetável em segundos Unix para testes determinísticos. */
  nowSeconds?: () => number;
}

export type KeyedWebhookRequest = Request & {
  rawBody?: Buffer | string;
  verifiedWebhookKeyId?: string;
};

const KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function computeKeyedWebhookSignature(
  secret: string,
  keyId: string,
  timestamp: string,
  rawBody: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${keyId}.${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

function safeCompareHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createKeyedWebhookHmacVerifier(config: KeyedWebhookHmacConfig) {
  const maxSkewSeconds = config.maxSkewSeconds ?? 300;
  const nowSeconds = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  return function verifyWebhookHmacKeyId(
    req: KeyedWebhookRequest,
    res: Response,
    next: NextFunction,
  ): void {
    const keyId = req.headers['x-webhook-key-id'];
    const eventId = req.headers['x-webhook-event-id'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const sigHeader = req.headers['x-webhook-signature'];

    if (
      typeof keyId !== 'string' ||
      typeof eventId !== 'string' ||
      typeof timestamp !== 'string' ||
      typeof sigHeader !== 'string' ||
      !keyId.trim() ||
      !eventId.trim()
    ) {
      res.status(401).json({ error: 'missing_webhook_keyed_headers' });
      return;
    }

    const normalizedKeyId = keyId.trim();
    if (
      !KEY_ID_PATTERN.test(normalizedKeyId) ||
      !Object.prototype.hasOwnProperty.call(config.keysById, normalizedKeyId)
    ) {
      res.status(401).json({ error: 'unknown_webhook_key_id', key_id: normalizedKeyId });
      return;
    }

    const secret = config.keysById[normalizedKeyId];
    if (typeof secret !== 'string' || secret.length === 0) {
      res.status(401).json({ error: 'unknown_webhook_key_id', key_id: normalizedKeyId });
      return;
    }

    const tsSec = Number(timestamp);
    if (!Number.isFinite(tsSec)) {
      res.status(401).json({ error: 'invalid_webhook_timestamp' });
      return;
    }

    if (Math.abs(nowSeconds() - tsSec) > maxSkewSeconds) {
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

    const expected = computeKeyedWebhookSignature(secret, normalizedKeyId, timestamp, rawBody);
    if (!safeCompareHex(match[1], expected)) {
      res.status(401).json({ error: 'webhook_signature_mismatch', key_id: normalizedKeyId });
      return;
    }

    if (config.seenEventIds) {
      if (config.seenEventIds.has(eventId)) {
        res.status(409).json({ error: 'webhook_duplicate_event', event_id: eventId });
        return;
      }
      config.seenEventIds.add(eventId);
    }

    req.verifiedWebhookKeyId = normalizedKeyId;
    next();
  };
}
