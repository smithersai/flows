import { expect } from "@effect/vitest"
import { Effect, PubSub } from "effect"
import { makeEventId } from "../src/JournalEvent.ts"
import { auto, check, event, other, page, run } from "./LedgerFixtures.ts"

check("an explicit producer jump advances only that producer's automatic floor", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(90))
    expect(yield* j.emitDurableUnfenced(auto("two"))).toMatchObject({ seq: 1, sourceSeq: 0 })
    expect(yield* j.emitDurableUnfenced(auto())).toMatchObject({ seq: 2, sourceSeq: 91 })
  }))
check("filling an earlier unused producer coordinate cannot lower the next allocation", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(12))
    expect(yield* j.emitDurableUnfenced(event(0))).toMatchObject({ seq: 1, sourceSeq: 0 })
    expect((yield* j.emitDurableUnfenced(auto())).sourceSeq).toBe(13)
  }))
check("another run can start both clocks at zero with the same producer", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(7))
    expect(yield* j.emitDurableUnfenced(auto("one", other))).toMatchObject({ seq: 0, sourceSeq: 0 })
  }))
check("equal source positions from two producers are independent durable identities", (j) =>
  Effect.gen(function*() {
    for (const id of ["one", "two"]) yield* j.emitDurableUnfenced(event(3, id))
    const rows = (yield* page(j)).entries
    expect(rows.map((e) => [e.sourceId, e.sourceSeq, e.seq])).toEqual([["one", 3, 0], ["two", 3, 1]])
    expect(rows[0]!.eventId).not.toBe(rows[1]!.eventId)
  }))
check("an allocated producer identity can be retried explicitly", (j) =>
  Effect.gen(function*() {
    const input = auto()
    const first = yield* j.emitDurableUnfenced(input)
    expect(yield* j.emitDurableUnfenced({ ...input, sourceSeq: first.sourceSeq })).toMatchObject({
      _tag: "Duplicate",
      seq: first.seq,
      status: "committed"
    })
  }))
check("submitting automatic identical content twice records two distinct actions", (j) =>
  Effect.gen(function*() {
    const write = j.emitDurableUnfenced(auto())
    yield* write
    yield* write
    expect((yield* page(j)).entries.map((e) => e.sourceSeq)).toEqual([0, 1])
  }))
check("a durable append raises the lossy producer floor", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(15))
    expect(yield* j.emitLossy(auto())).toMatchObject({ seq: 1, sourceSeq: 16 })
    yield* j.flush
  }))
check("a flushed telemetry event raises the durable producer floor", (j) =>
  Effect.gen(function*() {
    yield* j.emitLossy(event(17))
    yield* j.flush
    expect(yield* j.emitDurableUnfenced(auto())).toMatchObject({ seq: 1, sourceSeq: 18 })
  }))
check("a lossy retry recognizes an earlier durable commitment", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(6))
    expect(yield* j.emitLossy(event(6))).toEqual({ _tag: "Duplicate", sourceSeq: 6, seq: 0, status: "committed" })
    expect(yield* j.emitLossy(auto())).toMatchObject({ seq: 1, sourceSeq: 7 })
    yield* j.flush
  }))
check("a durable retry recognizes a settled telemetry event", (j) =>
  Effect.gen(function*() {
    yield* j.emitLossy(event(22))
    yield* j.flush
    expect(yield* j.emitDurableUnfenced(event(22))).toMatchObject({ _tag: "Duplicate", seq: 0, sourceSeq: 22 })
    expect((yield* page(j)).entries).toHaveLength(1)
  }))
check("a producer can retry an old identity after many newer admissions", (j) =>
  Effect.gen(function*() {
    for (const n of [8, 1, 4, 6]) yield* j.emitDurableUnfenced(event(n))
    expect(yield* j.emitDurableUnfenced(event(1))).toMatchObject({ _tag: "Duplicate", seq: 1 })
    expect((yield* j.emitDurableUnfenced(auto())).sourceSeq).toBe(9)
  }))
check("changing just the event type conflicts with the recorded identity", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(1))
    const err = yield* Effect.flip(j.emitDurableUnfenced({ ...event(1), eventType: "removed" }))
    expect(err.code).toBe("idempotency_conflict")
    expect((yield* page(j)).entries[0]!.eventType).toBe("added")
  }))
check("a metadata-only change conflicts across channels", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced({ ...event(1), meta: { group: "a" } })
    const err = yield* Effect.flip(j.emitLossy({ ...event(1), meta: { group: "b" } }))
    expect(err.code).toBe("idempotency_conflict")
    expect((yield* page(j)).entries[0]!.meta).toEqual({ group: "a" })
  }))
check("omitted metadata and null denote the same committed event", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(0))
    expect((yield* j.emitDurableUnfenced({ ...event(0), meta: null }))._tag).toBe("Duplicate")
    expect((yield* page(j)).entries[0]!.meta).toBeNull()
  }))
check("a rejected divergent retry does not poison a subsequent exact retry", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(1))
    yield* Effect.flip(j.emitDurableUnfenced({ ...event(1), payload: { amount: 2 } }))
    expect(yield* j.emitDurableUnfenced(event(1))).toMatchObject({ _tag: "Duplicate", seq: 0 })
  }))
check("JSON values that look like JSON syntax remain strings", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced({ ...event(0), payload: "{\"q\":1}", meta: "null" })
    expect((yield* page(j)).entries[0]).toMatchObject({ payload: "{\"q\":1}", meta: "null" })
  }))
check("false metadata and a zero payload do not become absent", (j) =>
  Effect.gen(function*() {
    yield* j.emitLossy({ ...event(1), payload: 0, meta: false })
    yield* j.flush
    expect((yield* page(j)).entries[0]).toMatchObject({ payload: 0, meta: false })
  }))
check("a queued event captures payload and metadata before the caller edits them", (j) =>
  Effect.gen(function*() {
    const payload = { rows: [1] }, meta = { view: "initial" }
    yield* j.emitLossy({ ...event(0), payload, meta })
    payload.rows.push(2)
    meta.view = "later"
    yield* j.flush
    expect((yield* page(j)).entries[0]).toMatchObject({ payload: { rows: [1] }, meta: { view: "initial" } })
  }))
check("an edited consumer result cannot rewrite a later page", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(3))
    const first = (yield* page(j)).entries[0]!
    ;(first.payload as { amount: number }).amount = 12
    expect((yield* page(j)).entries[0]!.payload).toEqual({ amount: 3 })
  }))
check("a producer containing separators and emoji can round-trip its durable event id", (j) =>
  Effect.gen(function*() {
    const input = event(14, "lane:🍎:2")
    const receipt = yield* j.emitDurableUnfenced(input)
    const stored = (yield* page(j)).entries[0]!
    expect(stored.eventId).toBe(makeEventId(run, input.sourceId, receipt.sourceSeq))
    expect(stored.sourceId).toBe(input.sourceId)
  }))
check("duplicate commits publish only one change", (j) =>
  Effect.gen(function*() {
    const sub = yield* j.changes
    yield* j.emitDurableUnfenced(event(4))
    yield* j.emitDurableUnfenced(event(4))
    expect(yield* PubSub.remaining(sub)).toBe(1)
  }))
check("pre-admission validation failures leave both automatic clocks at zero", (j) =>
  Effect.gen(function*() {
    expect((yield* Effect.flip(j.emitDurableUnfenced({ ...event(9), eventType: "" }))).code).toBe("invalid_event")
    expect(yield* j.emitDurableUnfenced(auto())).toMatchObject({ seq: 0, sourceSeq: 0 })
  }))
