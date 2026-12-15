/* global URL, process, fetch, AbortSignal, console */
import assert from 'node:assert/strict';

const origin = new URL(process.argv[2]);
async function check(path, options) {
  const res = await fetch(new URL(path, origin), { ...options, signal: AbortSignal.timeout(60000), redirect: 'error' });
  console.log(path, res.status);
  assert.equal(res.status, 200, path);
  return res.json();
}

assert.equal((await check('/health')).status, 'ok');
assert.equal((await check('/ready')).status, 'ready');
await check('/v1/checkout/policy');
const quote = await check('/v1/checkout/quote', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ fulfillment: 'pickup' }),
});
assert.match(quote.quoteVersion, /^[a-f0-9]{64}$/);
assert.ok(quote.khrRate > 0);
assert.equal(quote.cart.lines.length, 0);
console.log('Checkout API ready. Checking sign-up configuration separately.');
assert.equal((await check('/health/signup')).status, 'configured');
