import { expect } from "@effect/vitest"
import { Effect } from "effect"
import { a, b, c, fence, item, local, read, replay } from "./ReplayFixtures.ts"

local("an unheaded recording is visible only to its own event in the run", (s) =>
  Effect.gen(function*() {
    yield* s.record!(a)
    expect(yield* replay(s, b)).toBeUndefined()
    expect(yield* replay(s, a)).toEqual(a)
  }))
local("unheaded recordings at equal event numbers are private to their runs", (s) =>
  Effect.gen(function*() {
    yield* s.record!(a)
    yield* s.record!(c)
    expect(yield* replay(s, a)).toEqual(a)
    expect(yield* replay(s, c)).toEqual(c)
  }))
local("a single journal event can retain independent results under two keys", (s) =>
  Effect.gen(function*() {
    const other = item({ keyDigest: "resize", result: 100 })
    yield* s.record!(a)
    yield* s.record!(other)
    expect(yield* replay(s, other)).toEqual(other)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local("record-only history does not count as an evictable head", (s) =>
  Effect.gen(function*() {
    yield* s.record!(a)
    expect(yield* s.evict(a.keyDigest, fence(a))).toBe(false)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local("recording the current result under a newer event preserves its own annotations", (s) =>
  Effect.gen(function*() {
    const later = { ...b, result: a.result }
    yield* s.put(a)
    yield* s.record!(later)
    expect(yield* replay(s, later)).toEqual(later)
    expect(yield* read(s)).toEqual(a)
  }))
local("a second recording cannot rewrite the original event's timestamp and metadata", (s) =>
  Effect.gen(function*() {
    yield* s.record!(b)
    yield* s.record!({ ...b, createdAtMs: 1, meta: "earlier" })
    expect(yield* replay(s, b)).toEqual(b)
  }))
local("a recorded-only entry can be promoted to head by a later publication", (s) =>
  Effect.gen(function*() {
    yield* s.record!(b)
    expect((yield* s.put(b))._tag).toBe("Inserted")
    expect(yield* read(s)).toEqual(b)
  }))
local("recording a different historical result never changes head conflict resolution", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    yield* s.record!(b)
    expect((yield* s.put(b))._tag).toBe("Conflict")
    expect(yield* replay(s, b)).toEqual(b)
    expect(yield* read(s)).toEqual(a)
  }))
local("a head conflict still records the new event's actual computation", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    expect((yield* s.put(c))._tag).toBe("Conflict")
    yield* s.evict(a.keyDigest)
    expect(yield* replay(s, c)).toEqual(c)
  }))
local("an equal publication at another coordinate records its own metadata", (s) =>
  Effect.gen(function*() {
    const equal = { ...b, result: a.result }
    yield* s.put(a)
    expect((yield* s.put(equal))._tag).toBe("ExistingSame")
    expect(yield* replay(s, b)).toEqual(equal)
    expect(yield* read(s)).toEqual(a)
  }))
local("replacing an evicted head at an existing coordinate cannot rewrite replay", (s) =>
  Effect.gen(function*() {
    const revised = { ...a, result: 21 }
    yield* s.put(a)
    yield* s.evict(a.keyDigest)
    expect((yield* s.put(revised))._tag).toBe("Inserted")
    expect(yield* read(s)).toEqual(revised)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local(
  "a ledger-only version takes precedence even over a later head with identical coordinates",
  (s) =>
    Effect.gen(function*() {
      yield* s.record!(a)
      const newer = { ...a, meta: "new" }
      yield* s.put(newer)
      expect(yield* replay(s, newer)).toEqual(a)
      expect(yield* read(s)).toEqual(newer)
    })
)
local("a fallback read does not materialize a phantom recording", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    expect(yield* replay(s, b)).toEqual(a)
    yield* s.evict(a.keyDigest)
    expect(yield* replay(s, b)).toBeUndefined()
  }))
local(
  "the fallback head is selected by key even when another key has an exact recording",
  (s) =>
    Effect.gen(function*() {
      yield* s.record!({ ...c, keyDigest: "resize" })
      yield* s.put(b)
      expect(yield* replay(s, c)).toEqual(b)
    })
)
local("an older timestamp cannot displace a newer head during backfill", (s) =>
  Effect.gen(function*() {
    yield* s.put(b)
    yield* s.put(a)
    expect(yield* read(s)).toEqual(b)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local("the same run's stale eviction cannot delete its later publication", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    yield* s.evict(a.keyDigest, fence(a))
    yield* s.put(b)
    expect(yield* s.evict(a.keyDigest, fence(a))).toBe(false)
    expect(yield* read(s)).toEqual(b)
  }))
local(
  "eviction uses publication coordinates even when both events computed equal values",
  (s) =>
    Effect.gen(function*() {
      yield* s.put(a)
      yield* s.put({ ...b, result: a.result })
      expect(yield* s.evict(a.keyDigest, fence(b))).toBe(false)
      expect(yield* s.evict(a.keyDigest, fence(a))).toBe(true)
    })
)
local("repeating an eviction removes no second result and preserves history", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    expect(yield* s.evict(a.keyDigest)).toBe(true)
    expect(yield* s.evict(a.keyDigest)).toBe(false)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local("evicting one key leaves a sibling from the same event in place", (s) =>
  Effect.gen(function*() {
    const sibling = item({ keyDigest: "other" })
    yield* s.put(a)
    yield* s.put(sibling)
    yield* s.evict(a.keyDigest, fence(a))
    expect(yield* read(s, sibling)).toEqual(sibling)
  }))
local("an eviction prepared before a replacement rechecks coordinates when executed", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    const pending = s.evict(a.keyDigest, fence(a))
    yield* s.evict(a.keyDigest)
    yield* s.put(c)
    expect(yield* pending).toBe(false)
    expect(yield* read(s)).toEqual(c)
  }))
local("reusing a head-read effect observes changes without rebuilding it", (s) =>
  Effect.gen(function*() {
    const op = read(s)
    expect(yield* op).toBeUndefined()
    yield* s.put(a)
    expect(yield* op).toEqual(a)
    yield* s.evict(a.keyDigest)
    expect(yield* op).toBeUndefined()
  }))
local("editing the input object after recording cannot alter persisted replay data", (s) =>
  Effect.gen(function*() {
    const result = { list: [1] }, meta = { note: "new" }
    yield* s.record!(item({ result, meta }))
    result.list.push(2)
    meta.note = "changed"
    expect(yield* replay(s, a)).toMatchObject({ result: { list: [1] }, meta: { note: "new" } })
  }))
local("editing a decoded result does not affect subsequent head or recording reads", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    const first = yield* read(s)
    const result = first!.result as { width: number }
    result.width++
    expect(yield* read(s)).toEqual(a)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local("both event and creation coordinates support the exact safe integer maximum", (s) =>
  Effect.gen(function*() {
    const high = item({ recordedEventSeq: Number.MAX_SAFE_INTEGER, createdAtMs: Number.MAX_SAFE_INTEGER })
    yield* s.put(high)
    expect(yield* replay(s, high)).toEqual(high)
    expect(yield* s.evict(high.keyDigest, fence(high))).toBe(true)
  }))
local("a zero creation time and event sequence remain meaningful in a recording", (s) =>
  Effect.gen(function*() {
    const epoch = item({ createdAtMs: 0 })
    yield* s.record!(epoch)
    expect(yield* replay(s, epoch)).toEqual(epoch)
  }))
local(
  "invalid metadata on a replacement leaves both the head and incoming replay slot untouched",
  (s) =>
    Effect.gen(function*() {
      yield* s.put(a)
      expect((yield* Effect.flip(s.put({ ...b, meta: 1n }))).message).toContain("meta")
      expect(yield* read(s)).toEqual(a)
      yield* s.evict(a.keyDigest)
      expect(yield* replay(s, b)).toBeUndefined()
    })
)
local("a rejected recording leaves the coordinate available to a corrected result", (s) =>
  Effect.gen(function*() {
    expect((yield* Effect.flip(s.record!({ ...a, result: 1n }))).code).toBe("invalid_cache")
    yield* s.record!(a)
    expect(yield* replay(s, a)).toEqual(a)
  }))
local(
  "an out-of-range historical coordinate is rejected even with a matching head present",
  (s) =>
    Effect.gen(function*() {
      yield* s.put(a)
      const failure = yield* Effect.flip(s.record!({ ...a, recordedEventSeq: Number.MAX_SAFE_INTEGER + 1 }))
      expect(failure.code).toBe("invalid_cache")
      expect(yield* read(s)).toEqual(a)
    })
)
local("lookup distinguishes case in both run and cache identifiers", (s) =>
  Effect.gen(function*() {
    yield* s.record!(a)
    expect(yield* replay(s, item({ recordedRunId: "A" }))).toBeUndefined()
    expect(yield* replay(s, item({ keyDigest: "DRAW" }))).toBeUndefined()
  }))
local(
  "a former conflict can become head after eviction without displacing older evidence",
  (s) =>
    Effect.gen(function*() {
      yield* s.put(a)
      yield* s.put(b)
      yield* s.evict(a.keyDigest)
      expect((yield* s.put(b))._tag).toBe("Inserted")
      expect(yield* read(s)).toEqual(b)
      expect(yield* replay(s, a)).toEqual(a)
    })
)
