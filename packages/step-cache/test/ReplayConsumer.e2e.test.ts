import { expect } from "@effect/vitest"
import { Effect } from "effect"
import type { CacheEntry } from "../src/CacheStore.ts"
import { CombinedCacheStore } from "../src/index.ts"
import { a, b, c, fence, local, read, replay } from "./ReplayFixtures.ts"
import { offline } from "./ReplayTransport.ts"

local(
  "a published result can be downloaded again after local eviction and then served offline",
  (s) =>
    Effect.gen(function*() {
      let published: CacheEntry | undefined
      const http = offline((request) => {
        if (request.method === "PUT") {
          published = JSON.parse(request.body) as CacheEntry
          return new Response(null, { status: 201 })
        }
        return published ? Response.json(published) : new Response(null, { status: 404 })
      })
      const cache = CombinedCacheStore.make({ local: s, remote: yield* http.store })
      yield* cache.put(a)
      yield* cache.evict(a.keyDigest, fence(a))
      expect(yield* read(cache)).toEqual(a)
      published = undefined
      expect(yield* read(cache)).toEqual(a)
      expect(http.calls.map((r) => r.method)).toEqual(["PUT", "GET"])
    })
)

local("historical replay then a live lookup warm different local slots", (s) =>
  Effect.gen(function*() {
    const http = offline((request) => Response.json(request.url.searchParams.has("recordedRunId") ? a : b))
    const cache = CombinedCacheStore.make({ local: s, remote: yield* http.store })
    expect(yield* replay(cache, a)).toEqual(a)
    expect(yield* read(s)).toBeUndefined()
    expect(yield* read(cache)).toEqual(b)
    expect(yield* replay(cache, a)).toEqual(a)
    expect(yield* read(cache)).toEqual(b)
    expect(http.calls).toHaveLength(2)
  }))

local(
  "a shared publication outage leaves a retryable local entry with unchanged provenance",
  (s) =>
    Effect.gen(function*() {
      let available = false
      const http = offline(() => new Response(null, { status: available ? 201 : 503 }))
      const cache = CombinedCacheStore.make({ local: s, remote: yield* http.store })
      expect((yield* Effect.flip(cache.put(c))).code).toBe("persistence_failed")
      expect(yield* replay(cache, c)).toEqual(c)
      available = true
      expect((yield* cache.put(c))._tag).toBe("ExistingSame")
      expect(http.calls.map((r) => JSON.parse(r.body))).toEqual([c, c])
    })
)

local(
  "a conflicting second producer remains replayable without publishing its disagreement",
  (s) =>
    Effect.gen(function*() {
      const http = offline(() => new Response(null, { status: 201 }))
      const cache = CombinedCacheStore.make({ local: s, remote: yield* http.store })
      yield* cache.put(a)
      expect((yield* cache.put(b))._tag).toBe("Conflict")
      expect(yield* read(cache)).toEqual(a)
      expect(yield* replay(cache, b)).toEqual(b)
      expect(http.calls.map((r) => JSON.parse(r.body))).toEqual([a])
    })
)

local(
  "a bad shared response leaves no residue and a later good response can warm the same key",
  (s) =>
    Effect.gen(function*() {
      let correct = false
      const http = offline(() => Response.json(correct ? b : { ...b, keyDigest: "other" }))
      const cache = CombinedCacheStore.make({ local: s, remote: yield* http.store })
      expect((yield* Effect.flip(read(cache))).code).toBe("decode_failed")
      expect(yield* read(s)).toBeUndefined()
      expect(yield* replay(s, b)).toBeUndefined()
      correct = true
      expect(yield* read(cache)).toEqual(b)
      expect(yield* replay(cache, b)).toEqual(b)
      expect(http.calls).toHaveLength(2)
    })
)

local(
  "a deferred publisher explicitly syncs after local commit, retaining read-through behavior",
  (s) =>
    Effect.gen(function*() {
      let shared: CacheEntry | undefined
      const http = offline((request) => {
        if (request.method === "PUT") {
          shared = JSON.parse(request.body) as CacheEntry
          return new Response(null, { status: 201 })
        }
        return shared ? Response.json(shared) : new Response(null, { status: 404 })
      })
      const remote = yield* http.store
      const cache = CombinedCacheStore.make({ local: s, remote, publication: "deferred" })
      yield* cache.put(b)
      expect(http.calls).toEqual([])
      yield* remote.put((yield* read(s))!)
      yield* cache.evict(b.keyDigest)
      expect(yield* read(cache)).toEqual(b)
      expect(http.calls.map((r) => r.method)).toEqual(["PUT", "GET"])
    })
)
