import { expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import * as Store from "../src/SelectionStore.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { rule } from "./ReviewFixtures.ts"

const check = (title: string, body: (store: Store.Service) => Effect.Effect<void>) =>
  it.effect(title, () => Effect.flatMap(Store.make, body).pipe(Effect.provide(TestStores.database)))
const hit: Store.TrainingObservation = { scope: "src/**", affects: "test", outcome: "hit" }
const miss: Store.TrainingObservation = { ...hit, outcome: "miss" }

check("an empty training batch leaves an existing snapshot unchanged", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    yield* s.train([])
    expect((yield* s.snapshot()).edges).toEqual([rule()])
  }))
check("one scope can have several targets sorted independently of insertion order", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule(), rule({ affects: "deploy" })])
    expect((yield* s.list()).map((e) => e.affects)).toEqual(["deploy", "test"])
  }))
check("two scopes contributing to one flow train independently", (s) =>
  Effect.gen(function*() {
    const other = rule({ scope: "docs/**" })
    yield* s.upsert([other, rule()])
    yield* s.train([miss])
    const [docs, src] = yield* s.list()
    expect(docs).toEqual(other)
    expect(src!.confidence).toBe(0.05)
  }))
check("training one target does not update another target with the same scope", (s) =>
  Effect.gen(function*() {
    const other = rule({ affects: "zip" })
    yield* s.upsert([rule(), other])
    yield* s.train([hit])
    expect((yield* s.list())[1]).toEqual(other)
  }))
check("repeated coordinates in one upsert use the last complete edge", (s) =>
  Effect.gen(function*() {
    const last = rule({ evidence: [], validFromMs: 44, confidence: 0.6 })
    yield* s.upsert([rule(), last])
    expect(yield* s.list()).toEqual([last])
  }))
check("an invalid later edge cannot partially replace earlier entries", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    const result = yield* Effect.exit(s.upsert([rule({ confidence: 0.9 }), rule({ scope: "" })]))
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* s.list()).toEqual([rule()])
  }))
check("a storage rejection rolls back a valid preceding insert", (s) =>
  Effect.gen(function*() {
    const result = yield* Effect.exit(s.upsert([rule(), rule({ affects: "new", validFromMs: -1 })]))
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* s.list()).toEqual([])
  }))
check("a malformed observation prevents all earlier observations in the same batch", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    expect(Exit.isFailure(yield* Effect.exit(s.train([hit, { ...miss, affects: "" }])))).toBe(true)
    expect(yield* s.list()).toEqual([rule()])
  }))
check("an unknown observation does not truncate the rest of a valid training batch", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    yield* s.train([{ ...hit, scope: "other/**" }, miss])
    expect((yield* s.list())[0]!.evidence).toEqual(["first", JSON.stringify(miss)])
  }))
check("a hit at full confidence still adds evidence without overshooting", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule({ confidence: 1 })])
    yield* s.train([hit])
    expect((yield* s.list())[0]).toMatchObject({ confidence: 1, evidence: ["first", JSON.stringify(hit)] })
  }))
check("a miss at zero remains zero but is retained in the audit trail", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule({ confidence: 0, evidence: [] })])
    yield* s.train([miss])
    expect((yield* s.list())[0]).toMatchObject({ confidence: 0, evidence: [JSON.stringify(miss)] })
  }))
check("training can lift a zero-confidence edge back into use", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule({ confidence: 0 })])
    yield* s.train([hit])
    expect((yield* s.list())[0]!.confidence).toBe(0.05)
  }))
check("repeated observations remain separate evidence even when identical", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    yield* s.train([miss, miss, miss])
    const [edge] = yield* s.list()
    expect(edge!.confidence).toBeCloseTo(0.0125)
    expect(edge!.evidence.slice(1)).toEqual(Array(3).fill(JSON.stringify(miss)))
  }))
check("training preserves future activation dates", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule({ validFromMs: 999 })])
    yield* s.train([hit, miss])
    expect((yield* s.list())[0]!.validFromMs).toBe(999)
  }))
check("a snapshot is independent of training performed after its pin", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    const before = yield* s.snapshot()
    yield* s.train([hit])
    expect(before.edges).toEqual([rule()])
    expect((yield* s.snapshot()).edges).not.toEqual(before.edges)
  }))
check("reseeding a trained edge resets its evidence before the next update", (s) =>
  Effect.gen(function*() {
    yield* s.upsert([rule()])
    yield* s.train([hit])
    yield* s.upsert([rule({ confidence: 0.4, evidence: ["reseed"] })])
    yield* s.train([miss])
    expect((yield* s.list())[0]).toMatchObject({ confidence: 0.2, evidence: ["reseed", JSON.stringify(miss)] })
  }))
check("evidence is preserved as opaque text rather than parsed as nested JSON", (s) =>
  Effect.gen(function*() {
    const edge = rule({ evidence: ["{\"kind\":\"sample\"}", "λ\nline", ""] })
    yield* s.upsert([edge])
    expect(yield* s.list()).toEqual([edge])
  }))
check("mutating caller-owned evidence after a write does not rewrite the durable row", (s) =>
  Effect.gen(function*() {
    const evidence = ["pinned"]
    yield* s.upsert([rule({ evidence })])
    evidence.push("later")
    expect((yield* s.list())[0]!.evidence).toEqual(["pinned"])
  }))
