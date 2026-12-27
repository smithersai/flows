import { expect } from "@effect/vitest"
import { Effect } from "effect"
import { a, item, local, read, replay } from "./ReplayFixtures.ts"

local("a null cached result remains a hit with full coordinates", (s) =>
  Effect.gen(function*() {
    const e = item({ result: null, meta: null })
    yield* s.put(e)
    expect(yield* read(s)).toStrictEqual(e)
  }))
local("a JSON-shaped string remains distinct from a parsed result", (s) =>
  Effect.gen(function*() {
    const text = JSON.stringify(a.result)
    yield* s.put(item({ result: text }))
    expect((yield* s.put(a))._tag).toBe("Conflict")
    expect((yield* read(s))!.result).toBe(text)
  }))
local("object field absence differs from explicit null in a persisted result", (s) =>
  Effect.gen(function*() {
    yield* s.put(item({ result: {} }))
    expect((yield* s.put(item({ result: { note: null } })))._tag).toBe("Conflict")
  }))
local("reordered output arrays remain conflicting even when they contain equal members", (s) =>
  Effect.gen(function*() {
    yield* s.put(item({ result: [1, 2] }))
    expect((yield* s.put(item({ result: [2, 1] })))._tag).toBe("Conflict")
  }))
local("a boolean result cannot be substituted by its numeric representation", (s) =>
  Effect.gen(function*() {
    yield* s.put(item({ result: false }))
    expect((yield* s.put(item({ result: 0 })))._tag).toBe("Conflict")
  }))
local("a nested record can contain the same subobject twice without forming a cycle", (s) =>
  Effect.gen(function*() {
    const child = { n: 4 }
    const e = item({ result: [child, child] })
    yield* s.record!(e)
    expect((yield* replay(s, e))!.result).toEqual([{ n: 4 }, { n: 4 }])
  }))
local("equal numeric-looking object keys compare structurally inside collections", (s) =>
  Effect.gen(function*() {
    yield* s.put(item({ result: [{ "10": false, "2": true, label: "one" }] }))
    expect((yield* s.put(item({ result: [{ label: "one", "2": true, "10": false }] })))._tag).toBe("ExistingSame")
  }))
local(
  "the cache preserves intentional differences between composed and decomposed characters",
  (s) =>
    Effect.gen(function*() {
      yield* s.put(item({ result: "é" }))
      expect((yield* s.put(item({ result: "e\u0301" })))._tag).toBe("Conflict")
    })
)
local("embedded control characters survive the JSON and database round trip", (s) =>
  Effect.gen(function*() {
    const value = item({ result: ["\u0000", "\t", "\r\n", "\\", "\""] })
    yield* s.put(value)
    expect(yield* read(s)).toEqual(value)
  }))
local("the recording validator identifies result failures before malformed metadata", (s) =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(s.record!(item({ result: 1n, meta: 2n })))
    expect(error.message).toContain("result must have a canonical JSON form")
    expect(error.cause).toBeDefined()
  }))
local("malformed annotations cannot bypass validation through the same-result branch", (s) =>
  Effect.gen(function*() {
    yield* s.put(a)
    expect((yield* Effect.flip(s.put(item({ meta: 1n })))).code).toBe("invalid_cache")
    expect(yield* read(s)).toEqual(a)
  }))
local("recorded annotations remain independent of a result with identical field names", (s) =>
  Effect.gen(function*() {
    const value = item({ result: { status: "ready", nested: [] }, meta: { status: "stale", nested: {} } })
    yield* s.record!(value)
    expect(yield* replay(s, value)).toStrictEqual(value)
  }))
