import { it } from "@effect/vitest"
import { Effect, Option } from "effect"
import * as Cache from "../src/CacheStore.ts"
import * as TestCache from "../src/test/TestCacheStore.ts"

export const item = (patch: Partial<Cache.CacheEntry> = {}): Cache.CacheEntry => ({
  keyDigest: "draw",
  result: { width: 16 },
  meta: { stage: "draft" },
  createdAtMs: 10,
  recordedRunId: "a",
  recordedEventSeq: 0,
  ...patch
})
export const a = item()
export const b = item({ result: { width: 24 }, meta: { stage: "final" }, recordedEventSeq: 2, createdAtMs: 20 })
export const c = item({ result: false, recordedRunId: "b" })
export const by = (e: Cache.CacheEntry) => ({ runId: e.recordedRunId, eventSeq: e.recordedEventSeq })
export const selector = (e: Cache.CacheEntry) => ({ recordedBy: by(e) })
export const fence = (e: Cache.CacheEntry) => ({ ifRecordedBy: by(e) })
export const read = (store: Cache.Service, e = a) => Effect.map(store.get(e.keyDigest), Option.getOrUndefined)
export const replay = (store: Cache.Service, e: Cache.CacheEntry) =>
  Effect.map(store.get(e.keyDigest, selector(e)), Option.getOrUndefined)
export const local = <E>(title: string, body: (store: Cache.Service) => Effect.Effect<void, E>) =>
  it.effect(title, () => Effect.flatMap(Cache.CacheStore, body).pipe(Effect.provide(TestCache.layer)))
