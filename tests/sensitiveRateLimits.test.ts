import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createSensitiveRateLimitMiddleware } from '../src/server/sensitiveRateLimits.ts';
import { yesterdayInTimezone } from '../src/jobs/runDailyDecision.ts';

function mockReqRes(uid: string, ip = '10.0.0.1') {
  const req = {
    headers: {},
    ip,
    user: { uid },
  } as unknown as Request;

  const headers: Record<string, string> = {};
  let statusCode = 200;
  let jsonBody: unknown = null;

  const res = {
    setHeader: (k: string, v: string) => {
      headers[k] = v;
    },
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (body: unknown) => {
      jsonBody = body;
      return res;
    },
  } as unknown as Response;

  return {
    req,
    res,
    getState: () => ({ statusCode, jsonBody, headers }),
  };
}

describe('Sensitive route rate limits', () => {
  it('bloqueia após maxRequests com HTTP 429 + Retry-After e libera após windowMs', () => {
    let fakeNow = 1_700_000_000_000;
    const middleware = createSensitiveRateLimitMiddleware({
      routeName: 'POST /v1/shops/:shopId/extension-tokens/rotate',
      maxRequests: 5,
      windowMs: 60 * 60 * 1000,
      now: () => fakeNow,
    });

    for (let i = 0; i < 5; i += 1) {
      const { req, res, getState } = mockReqRes('uid_admin_1');
      const next = vi.fn();
      middleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(getState().statusCode).toBe(200);
    }

    // 6ª tentativa dentro da janela deve retornar 429
    const blocked = mockReqRes('uid_admin_1');
    const nextBlocked = vi.fn();
    middleware(blocked.req, blocked.res, nextBlocked);
    expect(nextBlocked).not.toHaveBeenCalled();
    expect(blocked.getState().statusCode).toBe(429);
    expect(Number(blocked.getState().headers['Retry-After'])).toBeGreaterThan(0);
    expect(blocked.getState().jsonBody).toMatchObject({
      error: 'sensitive_rate_limit_exceeded',
      route: 'POST /v1/shops/:shopId/extension-tokens/rotate',
    });

    // Outro ator continua liberado
    const otherActor = mockReqRes('uid_admin_2');
    const nextOther = vi.fn();
    middleware(otherActor.req, otherActor.res, nextOther);
    expect(nextOther).toHaveBeenCalledTimes(1);

    // Após expirar a janela (1h), ator original volta a ser aceito
    fakeNow += 60 * 60 * 1000 + 1;
    const afterWindow = mockReqRes('uid_admin_1');
    const nextAfter = vi.fn();
    middleware(afterWindow.req, afterWindow.res, nextAfter);
    expect(nextAfter).toHaveBeenCalledTimes(1);
  });
});

describe('runDailyDecision helpers', () => {
  it('calcula yesterdayInTimezone corretamente em America/Sao_Paulo', () => {
    const ref = new Date('2026-12-30T15:00:00.000Z'); // 12:00 BRT
    expect(yesterdayInTimezone('America/Sao_Paulo', ref)).toBe('2026-12-29');
  });
});
