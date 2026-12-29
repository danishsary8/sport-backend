/* global Response */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditMonitors, failureReason, probe } from './production-health.mjs';

test('rejects outages, wrong status and fallback pages', async () => {
  const reply = (body, status = 200) => async () => new Response(body, { status });
  await assert.rejects(probe('/', 'ready', reply('{"status":"ready"}', 503)));
  await assert.rejects(probe('/', 'ready', reply('{"status":"ok"}')));
  await assert.rejects(probe('/', null, reply('Maintenance')));
  assert.ok(await probe('/', 'ready', reply('{"status":"ready"}')) >= 0);
  assert.ok(await probe('/', null, reply('<div id="root"></div><script type="module"></script>')) >= 0);
});

test('checks keyword direction, contacts, active status and interval', async () => {
  const base = { status: 2, interval: 300, alert_contacts: [{}], keyword_type: 2, type: 2 };
  const monitors = [
    { ...base, type: 1, url: 'https://sport-castle.vercel.app/' },
    { ...base, url: 'https://sport-castle-api.onrender.com/ready', keyword_value: 'ready' },
    { ...base, url: 'https://sport-castle-api.onrender.com/health/signup', keyword_value: 'configured' },
  ];
  const request = async () => Response.json({ stat: 'ok', monitors });
  assert.deepEqual(await auditMonitors('test', request), []);
  monitors[0].alert_contacts = [];
  monitors[1].keyword_type = 1;
  monitors[2].status = 0;
  assert.equal((await auditMonitors('test', request)).length, 3);
  monitors[2].status = 2;
  monitors[2].interval = 600;
  assert.equal((await auditMonitors('test', request)).length, 3);
});

test('gives the signup configuration hint only for signup 503 responses', () => {
  const api = 'https://sport-castle-api.onrender.com';
  assert.match(failureReason(api + '/health/signup', 'HTTP 503'), /TURNSTILE_SECRET_KEY/);
  assert.equal(failureReason(api + '/ready', 'HTTP 503'), 'HTTP 503');
  assert.equal(failureReason(api + '/health/signup', 'HTTP 502'), 'HTTP 502');
  assert.doesNotMatch(failureReason(api, 'private message'), /private/);
});

test('catalog checks require a real product even on HTTP 200', async () => {
  const read = (body) => probe('/v1/catalog/products?pageSize=1', 'catalog', async () => Response.json(body));
  await assert.rejects(read({ status: 'ready' }));
  await assert.rejects(read({ products: [], total: 0 }));
  assert.ok(await read({ products: [{ slug: 'boots' }], total: 1 }) >= 0);
});

test('reports the catalog duration separately from total request time', async () => {
  const durations = [];
  const response = Response.json({ products: [{ slug: 'boots' }], total: 1 }, {
    headers: { 'Server-Timing': 'catalog;dur=18.2' },
  });
  await probe('/products', 'catalog', async () => response, (ms) => durations.push(ms));
  assert.deepEqual(durations, [18.2]);
});

test('captures safe throttling evidence without copying provider header values', async () => {
  const reply = async () => new Response('upstream detail', {
    status: 429,
    headers: { 'Retry-After': '45', 'cf-ray': 'sensitive-value', 'RateLimit-Limit': '300' },
  });
  await assert.rejects(probe('/ready', 'ready', reply), error => {
    assert.equal(error.message, 'HTTP 429');
    assert.deepEqual(error.throttle, { delayMs: 45000, signals: ['cf-ray', 'ratelimit-limit'] });
    assert.equal(typeof error.elapsedMs, 'number');
    return true;
  });
});
