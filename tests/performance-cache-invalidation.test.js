const test = require('node:test');
const assert = require('node:assert/strict');
const { cached, invalidatePerformanceCache } = require('../dist/services/performance-cache.service');

test('un resumen anterior a la escritura no reemplaza ni elimina la consulta actual', async () => {
    const key = 'inmobiliaria:123:caja:2026-11';
    const old = Promise.withResolvers();
    const current = Promise.withResolvers();
    const loading = cached(key, 20000, () => old.promise);
    invalidatePerformanceCache(123);
    const fresh = cached(key, 20000, () => current.promise);
    old.resolve(10);
    assert.equal(await loading, 10);
    const concurrent = cached(key, 20000, async () => 30);
    current.resolve(20);
    assert.equal(await fresh, 20);
    assert.equal(await concurrent, 20);
    assert.equal(await cached(key, 20000, async () => 40), 20);
});
