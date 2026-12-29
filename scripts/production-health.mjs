/* global fetch, AbortSignal, console, process, URLSearchParams, performance */
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const api = 'https://sport-castle-api.onrender.com';
const shop = 'https://sport-castle.vercel.app';
const targets = [
  [api + '/health', 'ok'],
  [api + '/ready', 'ready'],
  [api + '/health/signup', 'configured'],
  [shop + '/track', null],
  // Compare the origin with the same read through the storefront rewrite.
  [api + '/v1/catalog/products?pageSize=1', 'catalog'],
  [shop + '/v1/catalog/products?pageSize=1', 'catalog'],
];

const MAX_THROTTLE_WAIT_MS = 30_000;

function throttleDetails(headers, now) {
  const raw = headers.get('retry-after')?.trim() ?? '';
  const until = /^[0-9]+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  const delayMs = Number.isNaN(until) ? null : Math.max(0, until - now);
  // Record presence only. Never copy response bodies or arbitrary header values to CI.
  const signals = ['rndr-id', 'x-vercel-id', 'cf-ray', 'ratelimit-limit'].filter(header => headers.has(header));
  return { delayMs, signals };
}

export async function probe(url, status, request = fetch, reportTiming = () => {}) {
  const start = performance.now();
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(45000) });
  if (response.status !== 200) {
    const error = new Error('HTTP ' + response.status);
    if (response.status === 429) {
      error.throttle = throttleDetails(response.headers, Date.now());
      error.elapsedMs = Math.round(performance.now() - start);
    }
    throw error;
  }
  if (status === null) {
    const html = await response.text();
    if (!html.includes('id="root"') || !html.includes('type="module"')) throw new Error('Missing storefront shell');
  } else if (status === 'catalog') {
    const duration = response.headers.get('server-timing')?.match(/\bcatalog;dur=(\d+(?:\.\d+)?)/);
    if (duration) reportTiming(Number(duration[1]));
    const { products, total } = await response.json();
    if (!Array.isArray(products) || !products[0]?.slug || !Number.isInteger(total) || total < 1) {
      throw new Error('Missing storefront products');
    }
  } else if ((await response.json()).status !== status) {
    throw new Error('Unexpected probe response');
  }
  return Math.round(performance.now() - start);
}

export async function auditMonitors(key, request = fetch) {
  const required = [[shop, null], targets[1], targets[2]];
  const monitors = [];
  for (let offset = 0; offset < 1000; offset += 50) {
    const response = await request('https://api.uptimerobot.com/v2/getMonitors', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ api_key: key, format: 'json', alert_contacts: '1', limit: '50', offset: String(offset) }),
    });
    const data = await response.json();
    if (!response.ok || data.stat !== 'ok') throw new Error('Monitor lookup failed');
    monitors.push(...data.monitors);
    if (data.monitors.length < 50 || monitors.length >= data.pagination?.total) break;
  }
  return required.filter(([url, keyword]) => !monitors.some(m =>
    (m.url === url || (url === shop && m.url === shop + '/')) &&
    Number(m.status) === 2 && Number(m.interval) > 0 && Number(m.interval) <= 300 &&
    m.alert_contacts?.length > 0 &&
    (keyword === null ? Number(m.type) === 1 :
      Number(m.type) === 2 && Number(m.keyword_type) === 2 && m.keyword_value === keyword)
  )).map(([url]) => url);
}

export function failureReason(url, message) {
  if (url === api + '/health/signup' && message === 'HTTP 503') {
    return 'HTTP 503. Check TURNSTILE_SECRET_KEY on the deployed service';
  }
  // Keep provider details and arbitrary response content out of annotations.
  return /^HTTP [0-9]{3}$/.test(message) ? message : 'Invalid response or connection failure';
}

async function main() {
  await Promise.all(targets.map(async ([url, status], index) => {
    // Avoid a burst against the same origin, including the Vercel rewrite.
    await delay(index * 1500);
    let reason;
    let attempts = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      attempts = attempt;
      let waitMs = 10_000;
      try {
        const ms = await probe(url, status, fetch, (duration) => {
          console.log(`::notice::${url} catalog handler took ${duration}ms`);
        });
        console.log(`::notice::${url} attempt ${attempt} returned valid data in ${ms}ms`);
        if (ms < 5000) return;
        reason = 'Slow response (' + ms + 'ms)';
        console.warn('::warning::Slow response from ' + url);
      } catch (error) {
        reason = failureReason(url, error.message);
        const details = error.throttle;
        if (details) {
          const signals = details.signals.join(', ') || 'none';
          const retryAfter = details.delayMs === null ? 'absent or invalid'
            : details.delayMs > MAX_THROTTLE_WAIT_MS ? 'over 30 s' : details.delayMs + ' ms';
          console.log(`::notice::${url} HTTP 429 in ${error.elapsedMs}ms. Retry-After ${retryAfter}. Headers present: ${signals}`);
          if (details.delayMs !== null && details.delayMs > MAX_THROTTLE_WAIT_MS) {
            reason += '. Retry-After exceeds the probe wait budget';
            break;
          }
          waitMs = Math.max(waitMs, details.delayMs ?? 0);
        }
        console.warn(`::warning::${url} attempt ${attempt} failed. ${reason}`);
      }
      if (attempt < 3) await delay(waitMs);
    }
    console.error('::error::' + url + ' failed after ' + attempts + ' attempt(s). Last result: ' + reason);
    process.exitCode = 1;
  }));
  if (!process.env.UPTIMEROBOT_READ_KEY) {
    console.warn('::warning::UptimeRobot account unverified. No read key configured.');
    return;
  }
  try {
    for (const url of await auditMonitors(process.env.UPTIMEROBOT_READ_KEY)) {
      console.error('::error::Check UptimeRobot status, interval, keyword and contacts for ' + url);
      process.exitCode = 1;
    }
  } catch {
    console.error('::error::Unable to verify UptimeRobot configuration');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
