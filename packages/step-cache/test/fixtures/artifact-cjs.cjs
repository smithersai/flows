const assert = require("node:assert/strict")
const Effect = require("effect/Effect")
const root = require("../../dist/cjs/index.js")
const CacheStore = require("../../dist/cjs/CacheStore.js")

assert.strictEqual(root.CacheStore.CacheStore, CacheStore.CacheStore)
assert.strictEqual(root.CacheStore.CacheStoreError, CacheStore.CacheStoreError)

const encoded = Effect.runSync(CacheStore.encodeCanonical({ b: 2, a: 1 }, "result"))
assert.equal(encoded, '{"a":1,"b":2}')
