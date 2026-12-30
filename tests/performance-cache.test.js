const test = require('node:test');
const assert = require('node:assert/strict');
const { cached, invalidatePerformanceCache } = require('../dist/services/performance-cache.service');

test('performance cache deduplicates concurrent summary calculations', async () => {
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { total: 42 };
  };
  const key = `inmobiliaria:991:caja:${Date.now()}`;
  const [first, second] = await Promise.all([cached(key, 1_000, loader), cached(key, 1_000, loader)]);

  assert.deepEqual(first, { total: 42 });
  assert.deepEqual(second, { total: 42 });
  assert.equal(calls, 1);
});

test('performance cache invalidates every summary for the changed agency', async () => {
  let calls = 0;
  const key = `inmobiliaria:992:dashboard:${Date.now()}`;
  await cached(key, 10_000, async () => ++calls);
  invalidatePerformanceCache(992);
  const value = await cached(key, 10_000, async () => ++calls);

  assert.equal(value, 2);
  assert.equal(calls, 2);
});

test('distingue cálculo inicial, espera compartida y lectura en caché', async () => {
  const outcomes = [];
  const key = 'inmobiliaria:993:preparacion:2026-03';
  const read = () => cached(key, 1000, async () => 20, outcome => outcomes.push(outcome));
  await Promise.all([read(), read()]);
  await read();
  invalidatePerformanceCache(993);
  await read();
  assert.deepEqual(outcomes, ['miss', 'shared', 'hit', 'miss']);
});

test('el informe no mezcla caché, errores ni datos ajenos con el percentil 95', () => {
  const { execFileSync } = require('node:child_process');
  const row = (durationMs, cache = 'miss', status = 200) => JSON.stringify({
    message: 'monthly_preparation', meta: { cache, durationMs, status, rows: 1000, sent: 30, concurrent: 3, users: 2, rssMiB: 120 }
  });
  const input = ['unrelated', ...Array.from({ length: 20 }, (_, index) => row(index + 1)), row(500, 'miss', 500), row(2, 'hit')].join('\n');
  const result = JSON.parse(execFileSync(process.execPath, [require.resolve('../scripts/monthly-performance.cjs')], { input }));
  assert.deepEqual(result.miss, { count: 20, p50Ms: 10, p95Ms: 19, errors: 1, maxRssMiB: 120, maxConcurrent: 3, maxUsers: 2, maxRows: 1000, maxSent: 30 });
  assert.equal(result.hit.count, 1);
  assert.equal(result.hit.p95Ms, 2);
});

test('preparación mensual distingue pestañas y operadores, incluso con desconexiones', t => {
  const { EventEmitter } = require('node:events');
  const { logger } = require('../dist/services/logger.service');
  const { observeMonthlyPreparation } = require('../dist/services/monthly-performance.service');
  const records = [];
  t.mock.method(logger, 'info', (message, data) => records.push({ message, data }));
  const open = operator => {
    const response = Object.assign(new EventEmitter(), { writableFinished: false, statusCode: 200 });
    observeMonthlyPreparation(response, operator);
    return (success = true) => { response.writableFinished = success; response.emit('close'); };
  };
  const first = open(10001);
  const second = open(10001);
  first(false);
  const third = open(10002);
  second(); third();
  open(10003)();
  assert.deepEqual(records.map(({ data: { concurrent, users, status } }) => [concurrent, users, status]),
    [[1, 1, 499], [2, 1, 200], [2, 2, 200], [1, 1, 200]]);
  assert.ok(records.every(({ message }) => message === 'monthly_preparation'));
  assert.doesNotMatch(JSON.stringify(records), /10001|10002|10003/);
});
