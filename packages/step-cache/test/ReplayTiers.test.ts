import { Effect, Option } from "effect"
import { expect, it } from "vitest"
import * as Cache from "../src/CacheStore.ts"
import * as Combined from "../src/CombinedCacheStore.ts"
import { a, b, c, fence, read, replay, selector } from "./ReplayFixtures.ts"

const run = Effect.runSync
const error = new Cache.CacheStoreError({ code: "persistence_failed", message: "offline" })
const fail = () => Effect.fail(error)
const miss = () => Effect.succeed(Option.none<Cache.CacheEntry>())
const hit = (entry: Cache.CacheEntry) => () => Effect.succeed(Option.some(entry))
const inserted = () => Effect.succeed({ _tag: "Inserted" } as const)
const same = () => Effect.succeed({ _tag: "ExistingSame" } as const)
const conflict = () => Effect.succeed({ _tag: "Conflict" } as const)
type Config = Partial<Cache.Service>
function tiers(left: Config, right: Config, publication: "deferred" | "inline" = "inline") {
  const calls: string[] = []
  function trace(side: string, config: Config): Cache.Service {
    const s = Cache.makeNoop(config)
    const log = (op: string) => calls.push(side + "." + op)
    return {
      get: (key, options) => {
        log("get")
        return s.get(key, options)
      },
      put: (e) => {
        log("put")
        return s.put(e)
      },
      evict: (key, options) => {
        log("evict")
        return s.evict(key, options)
      },
      ...(s.record
        ? {
          record: (e: Cache.CacheEntry) => {
            log("record")
            return s.record!(e)
          }
        }
        : {})
    }
  }
  return { calls, combined: Combined.make({ local: trace("L", left), remote: trace("R", right), publication }) }
}

it("local read failure stops lookup before the shared tier", () => {
  const { combined, calls } = tiers({ get: fail }, { get: hit(a) })
  expect(run(Effect.flip(read(combined)))).toBe(error)
  expect(calls).toEqual(["L.get"])
})
it("a remote failure after a local miss is not negative-cached", () => {
  let offline = true
  const { combined } = tiers({ get: miss, put: inserted }, { get: () => offline ? fail() : hit(a)() })
  expect(run(Effect.flip(read(combined)))).toBe(error)
  offline = false
  expect(run(read(combined))).toEqual(a)
})
it("a failed head write-back prevents returning an unpersisted result", () => {
  const { combined, calls } = tiers({ get: miss, put: fail }, { get: hit(a) })
  expect(run(Effect.flip(read(combined)))).toBe(error)
  expect(calls).toEqual(["L.get", "R.get", "L.put"])
})
it("an exact hit cannot be promoted when recording fails", () => {
  const { combined, calls } = tiers({ get: miss, record: fail, put: inserted }, { get: hit(a) })
  expect(run(Effect.flip(replay(combined, a)))).toBe(error)
  expect(calls).toEqual(["L.get", "R.get", "L.record"])
})
it("a read error after contested write-back takes precedence over the shared row", () => {
  let count = 0
  const { combined } = tiers({ get: () => count++ ? fail() : miss(), put: conflict }, { get: hit(a) })
  expect(run(Effect.flip(read(combined)))).toBe(error)
})
it("a custom ledger that cannot immediately reread still returns the exact shared record", () => {
  const { combined, calls } = tiers({ get: miss, record: () => Effect.void }, { get: hit(a) })
  expect(run(replay(combined, a))).toEqual(a)
  expect(calls).toEqual(["L.get", "R.get", "L.record", "L.get"])
})
it("equal write-back defers to authoritative local metadata", () => {
  let count = 0
  const winner = { ...a, meta: "local winner" }
  const { combined } = tiers({ get: () => count++ ? hit(winner)() : miss(), put: same }, { get: hit(a) })
  expect(run(read(combined))).toEqual(winner)
})
it("a successful unselected installation does not require read-after-write support", () => {
  let count = 0
  const { combined } = tiers({ get: () => count++ ? fail() : miss(), put: inserted }, { get: hit(a) })
  expect(run(combined.get(a.keyDigest, {}))).toEqual(Option.some(a))
  expect(count).toBe(1)
})
it("a matching run but a different event is a fallback eligible for head installation", () => {
  const { combined, calls } = tiers({ get: miss, put: inserted, record: fail }, { get: hit(b) })
  expect(run(replay(combined, a))).toEqual(b)
  expect(calls).toEqual(["L.get", "R.get", "L.put", "L.get"])
})
it("an equal event number from a different run cannot satisfy an exact ledger lookup", () => {
  const { combined, calls } = tiers({ get: miss, put: inserted, record: fail }, { get: hit(c) })
  expect(run(replay(combined, a))).toEqual(c)
  expect(calls).toContain("L.put")
})
it("an exact lookup without a ledger stays repeatable without filling the head", () => {
  const { combined, calls } = tiers({ get: miss }, { get: hit(a) })
  run(replay(combined, a))
  run(replay(combined, a))
  expect(calls).toEqual(["L.get", "R.get", "L.get", "R.get"])
})
it("deferred publication still allows shared lookups and local write-back", () => {
  const { combined, calls } = tiers({ get: miss, put: inserted }, { get: hit(b) }, "deferred")
  expect(run(read(combined))).toEqual(b)
  expect(calls).toEqual(["L.get", "R.get", "L.put"])
})
it("deferred mode still records exact historical hits", () => {
  const recorded: Cache.CacheEntry[] = []
  const { combined } = tiers(
    {
      get: miss,
      record: (e) =>
        Effect.sync(() => {
          recorded.push(e)
        })
    },
    { get: hit(c) },
    "deferred"
  )
  run(replay(combined, c))
  expect(recorded).toEqual([c])
})
it("a miss passes both key and historical coordinates unchanged to the shared tier", () => {
  const args: unknown[] = []
  const { combined } = tiers({ get: miss }, {
    get: (key, options) => {
      args.push(key, options)
      return miss()
    }
  })
  expect(run(replay(combined, b))).toBeUndefined()
  expect(args).toEqual([b.keyDigest, selector(b)])
})
it("a failed local publication prevents every shared write", () => {
  const { combined, calls } = tiers({ put: fail }, { put: inserted })
  expect(run(Effect.flip(combined.put(a)))).toBe(error)
  expect(calls).toEqual(["L.put"])
})
it("a shared conflict cannot revise a successful local installation", () => {
  const { combined, calls } = tiers({ put: inserted }, { put: conflict })
  expect(run(combined.put(a))).toEqual({ _tag: "Inserted" })
  expect(calls).toEqual(["L.put", "R.put"])
})
it("an equal local publication forwards the incoming event to a missing shared tier", () => {
  const published: Cache.CacheEntry[] = []
  const { combined } = tiers({ put: same }, {
    put: (e) => {
      published.push(e)
      return inserted()
    }
  })
  expect(run(combined.put(b))).toEqual({ _tag: "ExistingSame" })
  expect(published).toEqual([b])
})
it("a shared existing result does not downgrade a local insertion", () => {
  const { combined } = tiers({ put: inserted }, { put: same })
  expect(run(combined.put(a))._tag).toBe("Inserted")
})
it("deferred duplicate puts stay entirely local", () => {
  const { combined, calls } = tiers({ put: same }, { put: fail }, "deferred")
  expect(run(combined.put(a))._tag).toBe("ExistingSame")
  expect(calls).toEqual(["L.put"])
})
it("the second tier receives the publication only after the local effect finishes", () => {
  const order: string[] = []
  const { combined } = tiers({
    put: () =>
      Effect.sync(() => {
        order.push("committed")
        return { _tag: "Inserted" } as const
      })
  }, {
    put: () => {
      order.push("forwarded")
      return inserted()
    }
  })
  const op = combined.put(a)
  expect(order).toEqual([])
  run(op)
  expect(order).toEqual(["committed", "forwarded"])
})
it("conditional eviction forwards the expected local owner unchanged", () => {
  const args: unknown[] = []
  const { combined } = tiers({
    evict: (key, options) => {
      args.push(key, options)
      return Effect.succeed(true)
    }
  }, {})
  run(combined.evict(c.keyDigest, fence(c)))
  expect(args).toEqual([c.keyDigest, fence(c)])
})
it("an unsuccessful local eviction makes no attempt to evict a shared row", () => {
  const { combined, calls } = tiers({ evict: () => Effect.succeed(false) }, { evict: () => Effect.succeed(true) })
  expect(run(combined.evict(a.keyDigest))).toBe(false)
  expect(calls).toEqual(["L.evict"])
})
it("eviction failures stay typed without a second-tier fallback", () => {
  const { combined } = tiers({ evict: fail }, { evict: () => Effect.succeed(true) })
  expect(run(Effect.flip(combined.evict(a.keyDigest)))).toBe(error)
})
it("a failed shared service acquisition prevents exposing a partial combined layer", async () => {
  const layer = Combined.layer({ local: Effect.succeed(Cache.makeNoop()), remote: Effect.fail("offline") })
  const get = Effect.service(Cache.CacheStore).pipe(Effect.provide(layer), Effect.flip)
  expect(await Effect.runPromise(get)).toBe("offline")
})
