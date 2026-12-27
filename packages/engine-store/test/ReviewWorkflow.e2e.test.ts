import { expect, it } from "@effect/vitest"
import { Journal } from "@smthrs/journal"
import * as SqlJournal from "@smthrs/journal/SqlJournal"
import { CacheStore } from "@smthrs/step-cache"
import { Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import * as Events from "../src/internal/JournalRecords.ts"
import * as Selection from "../src/Selection.ts"
import * as Store from "../src/SelectionStore.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { deferred, input, rule } from "./ReviewFixtures.ts"

const stack = Layer.mergeAll(
  Store.layer,
  CacheStore.layer,
  Selection.layerHeuristic,
  SqlJournal.layer({ capacity: 16, overflow: "reject" })
).pipe(Layer.provide(TestStores.database))

const source = (runId = "review") => ({ runId, lineageId: runId + "/root", sourceId: "reviewer" })
const open = (key: string) => Events.selectionDeferred(source(), deferred(key))
const settle = (planKey: string, outcome: string, runId?: string) =>
  Events.nodeSettled(source(runId), { planKey, outcome })
const hit = { scope: "src/**", affects: "test", outcome: "hit" as const }

it.effect("a recertification updates future decisions without revising a recorded deferral", () =>
  Effect.gen(function*() {
    const edges = yield* Store.SelectionStore
    const policy = yield* Selection.Selection
    const journal = yield* Journal.Journal
    yield* edges.upsert([rule({ confidence: 0.49 })])
    const before = yield* edges.snapshot()
    const first = (yield* policy.select(input({ beliefs: before })))[0]!.verdict
    if (first._tag !== "Defer") throw new Error("expected a deferral")
    const receipt = yield* journal.emitDurableUnfenced(
      Events.selectionDeferred(source(), deferred("k", { edge: first.edge, likelihood: first.likelihood }))
    )
    yield* edges.train([hit])
    const now = yield* edges.snapshot()
    expect((yield* policy.select(input({ beliefs: now })))[0]!.verdict._tag).toBe("Admit")
    expect(yield* Selection.debt("review")).toMatchObject([{
      likelihood: 0.49,
      seq: receipt.seq,
      edge: { confidence: 0.49 }
    }])
    yield* journal.emitDurableUnfenced(settle("k", "clean", "nightly"))
    expect(yield* Selection.debt("review", { repaidBy: ["nightly"] })).toEqual([])
  }).pipe(Effect.provide(stack)))

it.effect("a refused combined transaction restores training history and unpaid work together", () =>
  Effect.gen(function*() {
    const edges = yield* Store.SelectionStore
    const journal = yield* Journal.Journal
    yield* edges.upsert([rule()])
    yield* journal.emitDurableUnfenced(open("k"))
    yield* Effect.flip(journal.transact(Effect.gen(function*() {
      yield* edges.train([hit])
      yield* journal.emitDurableUnfenced(settle("k", "built"))
      return yield* Effect.fail("cancel")
    })))
    expect(yield* edges.list()).toEqual([rule()])
    expect(yield* Selection.debt("review")).toMatchObject([{ planKey: "k" }])
    yield* journal.transact(edges.train([hit]).pipe(Effect.andThen(journal.emitDurableUnfenced(settle("k", "built")))))
    expect((yield* edges.list())[0]!.evidence).toHaveLength(2)
    expect(yield* Selection.debt("review")).toEqual([])
  }).pipe(Effect.provide(stack)))

it.effect("a cache fill and a settlement become visible together after an aborted first attempt", () =>
  Effect.gen(function*() {
    const cache = yield* CacheStore.CacheStore
    const journal = yield* Journal.Journal
    yield* journal.emitDurableUnfenced(open("k"))
    const finish = Effect.gen(function*() {
      const receipt = yield* journal.emitDurableUnfenced(settle("k", "built"))
      yield* cache.put({
        keyDigest: "k",
        result: "done",
        meta: {},
        createdAtMs: 1,
        recordedRunId: "review",
        recordedEventSeq: receipt.seq
      })
      return receipt.seq
    })
    yield* Effect.flip(journal.transact(finish.pipe(Effect.andThen(Effect.fail("abort")))))
    expect(Option.isNone(yield* cache.get("k"))).toBe(true)
    expect(yield* Selection.debt("review")).toHaveLength(1)
    const seq = yield* journal.transact(finish)
    expect(Option.getOrThrow(yield* cache.get("k"))).toMatchObject({ recordedEventSeq: seq, result: "done" })
    expect(yield* Selection.debt("review")).toEqual([])
  }).pipe(Effect.provide(stack)))

it.effect("training alone does not generate journal entries, cache results, or repayment", () =>
  Effect.gen(function*() {
    const edges = yield* Store.SelectionStore
    const journal = yield* Journal.Journal
    const cache = yield* CacheStore.CacheStore
    const event = open("k")
    yield* journal.emitDurableUnfenced(event)
    yield* edges.upsert([rule()])
    yield* edges.train([hit, hit])
    expect((yield* journal.entries({ runId: event.runId, limit: 5 })).entries).toHaveLength(1)
    expect(yield* Selection.debt("review")).toHaveLength(1)
    expect(Option.isNone(yield* cache.get("k"))).toBe(true)
  }).pipe(Effect.provide(stack)))

it.effect("a newly active proposal feeds both a review report and a concrete read set", () =>
  Effect.gen(function*() {
    const edges = yield* Store.SelectionStore
    const policy = yield* Selection.Selection
    yield* edges.upsert([rule({ affects: "docs", validFromMs: 20, confidence: 0.8 })])
    const initial = yield* edges.snapshot()
    expect(yield* policy.select(input({ beliefs: initial, sinks: [] }))).toEqual([])
    yield* TestClock.adjust("20 millis")
    const beliefs = yield* edges.snapshot()
    const proposal = (yield* policy.select(input({ beliefs, sinks: [] })))[0]!.verdict
    if (proposal._tag !== "Propose") throw new Error("expected a proposal")
    const { flow, confidence, edge } = proposal
    const paths = ["src/a", "docs/b", "src/a"]
    expect(Selection.proposeReadSet({ beliefs, flow, paths })).toEqual(["src/a"])
    const lines = Selection.card({
      settlements: [],
      deferrals: [],
      cadence: "nightly",
      proposals: [{ flow, confidence, scope: edge.scope }],
      risk: Selection.risk({ changed: paths, beliefs })
    })
    expect(lines).toEqual([
      "  proposed  docs    suspected edge 0.8 - src/** touched",
      "  risk      high - src/** -> docs (0.8)"
    ])
  }).pipe(Effect.provide(stack), Effect.provide(TestClock.layer())))

it.effect("multiple review jobs repay only what each actually checked", () =>
  Effect.gen(function*() {
    const journal = yield* Journal.Journal
    for (const key of ["a", "b", "c"]) yield* journal.emitDurableUnfenced(open(key))
    yield* journal.emitDurableUnfenced(settle("a", "clean", "nightly"))
    yield* journal.emitDurableUnfenced(settle("b", "skipped", "nightly"))
    yield* journal.emitDurableUnfenced(settle("c", "failed", "weekly"))
    const keys = (runs: string[]) =>
      Effect.map(Selection.debt("review", { repaidBy: runs }), (debts) => debts.map((e) => e.planKey))
    expect(yield* keys(["nightly"])).toEqual(["b", "c"])
    expect(yield* keys(["nightly", "weekly"])).toEqual(["b"])
    expect(yield* keys([])).toEqual(["a", "b", "c"])
  }).pipe(Effect.provide(stack)))
