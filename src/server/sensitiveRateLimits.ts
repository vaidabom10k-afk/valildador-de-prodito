import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface SensitiveRateLimitConfig {
  routeName: string;
  maxRequests: number;
  windowMs: number;
  now?: () => number;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

export function deriveRateLimitSubject(req: Request & { user?: { uid?: string }; operatorUid?: string }): string {
  if (req.user?.uid) return `uid:${req.user.uid}`;
  if (req.operatorUid) return `uid:${req.operatorUid}`;

  const actor = req.headers['x-actor-id'];
  if (typeof actor === 'string' && actor.trim().length > 0) {
    return `actor:${actor.trim().slice(0, 64)}`;
  }

  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const tokenDigest = crypto
      .createHash('sha256')
      .update(auth.slice(7).trim(), 'utf8')
      .digest('hex')
      .slice(0, 16);
    return `tok:${tokenDigest}`;
  }

  return `ip:${req.ip || 'unknown'}`;
}

export function createSensitiveRateLimitMiddleware(config: SensitiveRateLimitConfig) {
  const buckets = new Map<string, BucketEntry>();
  const getNow = config.now ?? (() => Date.now());

  return function sensitiveRateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    const subject = deriveRateLimitSubject(req as Request & { user?: { uid?: string }; operatorUid?: string });
    const bucketKey = `${config.routeName}:${subject}`;
    const now = getNow();

    // Limpeza oportunista para evitar crescimento ilimitado de memória
    if (buckets.size > 5_000) {
      for (const [k, v] of buckets.entries()) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }

    const current = buckets.get(bucketKey);
    if (!current || now >= current.resetAt) {
      buckets.set(bucketKey, { count: 1, resetAt: now + config.windowMs });
      next();
      return;
    }

    if (current.count >= config.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: 'sensitive_rate_limit_exceeded',
        route: config.routeName,
        retry_after_seconds: retryAfterSeconds,
      });
      return;
    }

    current.count += 1;
    next();
  };
}

export const rotateTokenRateLimit = createSensitiveRateLimitMiddleware({
  routeName: 'POST /v1/shops/:shopId/extension-tokens/rotate',
  maxRequests: 5,
  windowMs: 60 * 60 * 1000, // 5 rotações por hora por ator/token
});

export const approveDecisionRateLimit = createSensitiveRateLimitMiddleware({
  routeName: 'POST /v1/decisions/:id/approve',
  maxRequests: 30,
  windowMs: 60 * 1000, // 30 aprovações por minuto por ator/token
});
