'use strict';

const assert = require('assert');
const { createBoundedCache } = require('./bounded_cache');

module.exports = function runBoundedCacheTest() {
  let now = 1000;
  const cache = createBoundedCache({ maxEntries: 2, maxBytes: 10, ttlMs: 50, now: () => now });
  assert.strictEqual(cache.set('a', 'A', { bytes: 4 }), true);
  assert.strictEqual(cache.set('b', 'B', { bytes: 4 }), true);
  assert.strictEqual(cache.get('a'), 'A');
  assert.strictEqual(cache.set('c', 'C', { bytes: 4 }), true);
  assert.strictEqual(cache.get('b'), undefined);
  assert.strictEqual(cache.set('huge', 'H', { bytes: 11 }), false);
  now += 51;
  assert.strictEqual(cache.get('a'), undefined);
  assert.strictEqual(cache.status().entries, 0);
  assert.strictEqual(cache.set('d', 'D', { bytes: 6 }), true);
  assert.strictEqual(cache.set('e', 'E', { bytes: 6 }), true);
  assert.strictEqual(cache.get('d'), undefined);
  assert.strictEqual(cache.status().bytes, 6);
};
