import { expect, it } from "@effect/vitest"
import { DurableWriter, type Service as WriterService } from "@smthrs/database/DurableWriter"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Effect, Metric } from "effect"
import * as Cache from "../src/CacheStore.ts"
import { hit, miss, put } from "../src/CacheStoreMetrics.ts"
import * as Migrations from "../src/Migrations.ts"
import { a, b, c, fence, read, replay } from "./ReplayFixtures.ts"

const check = <E>(name: string, test: (store: Cache.Service, tx: WriterService) => Effect.Effect<void, E>) =>
  it.effect(name, () =>
    Effect.gen(function*() {
      const store = yield* Cache.CacheStore
      const writer = yield* DurableWriter
      yield* test(store, writer)
    }).pipe(
      Effect.provide(Cache.layer),
      Effect.provide(Migrations.layer),
      Effect.provide(TestDatabase.layer),
      Effect.provideService(Metric.MetricRegistry, new Map())
    ))

const count = (m: typeof hit) => Effect.map(Metric.value(m), (state) => state.count)
const totals = Effect.all([count(put.Inserted), count(put.ExistingSame), count(put.Conflict)])

check("aborting a put removes both the head and the provenance row", (s, tx) =>
  Effect.gen(function*() {
    yield* Effect.flip(tx.write(s.put(a).pipe(Effect.andThen(Effect.fail("abort")))))
    expect(yield* read(s)).toBeUndefined()
    expect(yield* replay(s, a)).toBeUndefined()
  }))
check("aborted record-only work cannot reserve a first-writer slot", (s, tx) =>
  Effect.gen(function*() {
    yield* Effect.flip(tx.write(s.record!(a).pipe(Effect.andThen(Effect.fail("abort")))))
    const retry = { ...a, result: "corrected" }
    yield* s.record!(retry)
    expect(yield* replay(s, a)).toEqual(retry)
  }))
check("eviction followed by rollback restores the old head and its owner", (s, tx) =>
  Effect.gen(function*() {
    yield* s.put(a)
    yield* Effect.flip(tx.write(s.evict(a.keyDigest, fence(a)).pipe(Effect.andThen(Effect.fail("abort")))))
    expect(yield* read(s)).toEqual(a)
    expect(yield* s.evict(a.keyDigest, fence(a))).toBe(true)
  }))
check(
  "an unrelated invalid publication rolls back a replacement and its new recording",
  (s, tx) =>
    Effect.gen(function*() {
      yield* s.put(a)
      yield* Effect.flip(tx.write(Effect.gen(function*() {
        yield* s.evict(a.keyDigest)
        yield* s.put(b)
        yield* s.put({ ...c, keyDigest: "" })
      })))
      expect(yield* read(s)).toEqual(a)
      yield* s.evict(a.keyDigest)
      expect(yield* replay(s, b)).toBeUndefined()
    })
)
check(
  "a conflict's ledger insertion is rolled back when the enclosing operation refuses it",
  (s, tx) =>
    Effect.gen(function*() {
      yield* s.put(a)
      yield* Effect.flip(tx.write(Effect.gen(function*() {
        const result = yield* s.put(b)
        if (result._tag === "Conflict") return yield* Effect.fail("divergent")
      })))
      expect(yield* replay(s, b)).toEqual(a)
    })
)
check("multiple reads in one writer observe a head change and its retained history", (s, tx) =>
  Effect.gen(function*() {
    const values = yield* tx.write(Effect.gen(function*() {
      yield* s.put(a)
      const first = yield* read(s)
      yield* s.evict(a.keyDigest)
      yield* s.put(b)
      return [first, yield* read(s), yield* replay(s, a)]
    }))
    expect(values).toEqual([a, b, a])
    expect(yield* read(s)).toEqual(b)
  }))
check("a committed record and a different head become visible after commit", (s, tx) =>
  Effect.gen(function*() {
    yield* tx.write(s.record!(c).pipe(Effect.andThen(s.put(a))))
    expect(yield* replay(s, c)).toEqual(c)
    expect(yield* read(s)).toEqual(a)
  }))
check("exact replay counts a hit without needing a head", (s) =>
  Effect.gen(function*() {
    yield* s.record!(a)
    yield* replay(s, a)
    expect(yield* Effect.all([count(hit), count(miss)])).toEqual([1, 0])
  }))
check("a ledger miss answered by the head is a single hit", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    yield* replay(s, c)
    expect(yield* Effect.all([count(hit), count(miss)])).toEqual([1, 0])
  }))
check("missing both historical and current values counts once", (s) =>
  Effect.gen(function*() {
    yield* replay(s, a)
    expect(yield* Effect.all([count(hit), count(miss)])).toEqual([0, 1])
  }))
check("recording and re-recording do not claim publication outcomes", (s) =>
  Effect.gen(function*() {
    yield* s.record!(a)
    yield* s.record!(a)
    expect(yield* totals).toEqual([0, 0, 0])
  }))
check("invalid requests contribute neither a miss nor a put outcome", (s) =>
  Effect.gen(function*() {
    yield* Effect.flip(s.get(""))
    yield* Effect.flip(s.put({ ...a, createdAtMs: -1 }))
    expect(yield* totals).toEqual([0, 0, 0])
    expect(yield* count(miss)).toBe(0)
  }))
check("a failed fenced eviction does not register a cache read", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    yield* s.evict(a.keyDigest, fence(b))
    expect(yield* Effect.all([count(hit), count(miss)])).toEqual([0, 0])
  }))
check("an eviction followed by reinstallation counts two distinct insertions", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    yield* s.evict(a.keyDigest)
    yield* s.put(a)
    expect(yield* totals).toEqual([2, 0, 0])
  }))
