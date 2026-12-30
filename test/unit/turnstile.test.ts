import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../src/context.js';
import { errorHandler } from '../../src/lib/errors.js';
import { createLogger } from '../../src/lib/logger.js';
import { HumanPasses } from '../../src/modules/auth/humanPass.js';
import { authRouter } from '../../src/modules/auth/router.js';
import { SITEVERIFY_URL, verifyTurnstile } from '../../src/modules/auth/turnstile.js';

const reply = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('verifyTurnstile', () => {
  it('posts the secret, token and IP to Cloudflare and passes a successful check', async () => {
    const fetchImpl = reply({ success: true });
    expect(await verifyTurnstile({ secret: 's3cret', token: 'tok', ip: '1.2.3.4', fetchImpl })).toEqual({ ok: true, codes: [] });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(SITEVERIFY_URL);
    const sent = new URLSearchParams(String(init.body));
    expect(sent.get('secret')).toBe('s3cret');
    expect(sent.get('response')).toBe('tok');
    expect(sent.get('remoteip')).toBe('1.2.3.4');
  });

  it('fails a reused or fake token with Cloudflare\'s reason', async () => {
    expect(await verifyTurnstile({ secret: 's', token: 't', fetchImpl: reply({ success: false, 'error-codes': ['timeout-or-duplicate'] }) })).toEqual({ ok: false, codes: ['timeout-or-duplicate'] });
  });

  it('fails closed when Cloudflare is down or unreachable', async () => {
    expect((await verifyTurnstile({ secret: 's', token: 't', fetchImpl: reply({}, 500) })).ok).toBe(false);
    const broken = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await verifyTurnstile({ secret: 's', token: 't', fetchImpl: broken })).toEqual({ ok: false, codes: ['unreachable'] });
  });
});

function app(secret: string | undefined, fetchImpl?: typeof fetch) {
  const ctx = {
    config: { turnstileSecretKey: secret },
    member: [],
    routeLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    turnstileFetch: fetchImpl,
    humanPasses: secret ? new HumanPasses('pass-secret') : null,
  } as unknown as AppContext;
  const a = express();
  a.use(express.json());
  a.use('/v1', authRouter(ctx));
  a.use(errorHandler(createLogger({ logLevel: 'fatal', nodeEnv: 'test' })));
  return a;
}

describe('POST /v1/auth/human', () => {
  it('skips the check when no secret is set (local development)', async () => {
    const res = await request(app(undefined)).post('/v1/auth/human').send({ token: 'anything' }).expect(200);
    expect(res.body).toEqual({ ok: true, skipped: true });
  });

  it('passes a good token and refuses a bad one with a stable code', async () => {
    const good = await request(app('s', reply({ success: true }))).post('/v1/auth/human').send({ token: 'good' }).expect(200);
    expect(good.body).toEqual({ ok: true, pass: expect.any(String) });
    const res = await request(app('s', reply({ success: false, 'error-codes': ['invalid-input-response'] }))).post('/v1/auth/human').send({ token: 'bad' }).expect(403);
    expect(res.body.error.code).toBe('human_check_failed');
  });

  it('rejects a missing token before calling Cloudflare', async () => {
    const fetchImpl = reply({ success: true });
    await request(app('s', fetchImpl)).post('/v1/auth/human').send({}).expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('reports an invalid provider secret as unavailable without issuing a pass', async () => {
  const provider = reply({ success: false, 'error-codes': ['invalid-input-secret'] });
  const res = await request(app('invalid', provider)).post('/v1/auth/human').send({ token: 'token' }).expect(503);
  expect(res.body.error.code).toBe('human_check_unavailable');
  expect(res.body.pass).toBeUndefined();
});
