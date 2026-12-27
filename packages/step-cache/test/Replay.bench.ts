import { Effect, Option } from "effect"
import { bench } from "vitest"
import * as Cache from "../src/CacheStore.ts"
import * as Combined from "../src/CombinedCacheStore.ts"
import * as TestCache from "../src/test/TestCacheStore.ts"
import { a, b, c, fence, selector } from "./ReplayFixtures.ts"
import { offline } from "./ReplayTransport.ts"

const result = Array.from({ length: 128 }, (_, i) => ({ label: "row " + i, fields: [i, null, false], rank: 128 - i }))
const combined = Combined.make({
  local: Cache.makeNoop({ get: () => Effect.succeed(Option.some(a)) }),
  remote: Cache.makeNoop()
})
const remote = offline(() => Response.json(b))
const transport = Effect.runSync(remote.store)
bench("encode 128 result records as canonical JSON", () => {
  Effect.runSync(Cache.encodeCanonical(result, "result"))
})
bench("validate a replay coordinate", () => {
  Effect.runSync(Cache.validateFence(selector(a).recordedBy))
})
bench("dispatch a combined local hit", () => {
  Effect.runSync(combined.get(a.keyDigest))
})
bench("decode a response through the in-process HTTP client", async () => {
  remote.calls.length = 0
  await Effect.runPromise(transport.get(b.keyDigest, selector(b)))
})

// Each sample opens the same fresh SQLite schema, seeds a head and a historical
// recording, and runs a batch so a benchmark never inherits writes from another.
function batch<A>(name: string, op: (s: Cache.Service) => Effect.Effect<A, Cache.CacheStoreError>) {
  const program = Effect.gen(function*() {
    const s = yield* Cache.CacheStore
    yield* s.put(a)
    yield* s.record!(b)
    for (let i = 0; i < 64; i++) yield* op(s)
  }).pipe(Effect.provide(TestCache.layer))
  bench("open SQLite and " + name, async () => {
    await Effect.runPromise(program)
  })
}
batch("read 64 heads", (s) => s.get(a.keyDigest))
batch("read 64 historical results", (s) => s.get(b.keyDigest, selector(b)))
batch("resolve 64 replay fallbacks", (s) => s.get(c.keyDigest, selector(c)))
batch("compare 64 same-result publications", (s) => s.put(a))
batch("resolve 64 conflicts", (s) => s.put(b))
batch("evict and reinstall 64 times", (s) => s.evict(a.keyDigest, fence(a)).pipe(Effect.andThen(s.put(a))))
