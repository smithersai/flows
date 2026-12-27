import { expect, it } from "@effect/vitest"
import type { JournalEvent } from "@smthrs/journal"
import { Effect } from "effect"
import * as Selection from "../src/Selection.ts"
import * as Store from "../src/SelectionStore.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { close, owe, stub } from "./ReviewDebtJournal.ts"
import { beliefs, rule, select, sink, verdict } from "./ReviewFixtures.ts"

const seed = Number(process.env.FC_SEED ?? 20261227) >>> 0
function random(offset: number) {
  let state = (seed + offset) >>> 0
  return (size: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * size)
  }
}

it("all three-step histories over two plan keys agree with the last relevant event per key", () => {
  for (let trace = 0; trace < 64; trace++) {
    const rows = Array.from({ length: 3 }, (_, i) => {
      const op = (trace >> (i * 2)) & 3
      const key = op % 2 ? "a" : "b"
      return op < 2 ? owe(i, key) : close(i, key)
    })
    const debts = Effect.runSync(stub(rows, {}, 1).query())
    for (const key of ["a", "b"]) {
      const last = [...rows].reverse().find((r) => (r.payload as { planKey: string }).planKey === key)
      const expected = last?.eventType === "flows.engine.selection-deferred" ? last.seq : undefined
      expect(debts.find((d) => d.planKey === key)?.seq).toBe(expected)
    }
  }
})

it("all quarter-step likelihoods and thresholds agree with the two-condition deferral rule", () => {
  for (let score = 0; score <= 4; score++) {
    for (let misses = 0; misses <= 4; misses++) {
      for (let limit = 0; limit <= 4; limit++) {
        const result = verdict({
          sinks: [sink("test", { failures: misses, runs: 4 })],
          beliefs: beliefs(rule({ confidence: score / 4 })),
          policy: { deferBelow: limit / 4 }
        })
        expect(result._tag === "Defer").toBe(score < limit && misses < limit)
        if (result._tag === "Defer") expect(result.likelihood * 4).toBe(Math.max(score, misses))
      }
    }
  }
})

it("every subset of three present flows suppresses exactly its own proposals", () => {
  const names = ["a", "b", "c"]
  const edges = names.flatMap((affects) => [rule({ affects }), rule({ affects, confidence: 0.8 })])
  for (let mask = 0; mask < 8; mask++) {
    const present = names.filter((_, i) => mask & (1 << i))
    const selected = select({ sinks: [], present, beliefs: beliefs(...edges) })
    expect(selected.map((r) => r.nodeId)).toEqual(names.filter((n) => !present.includes(n)))
    expect(selected.every((r) => r.verdict._tag === "Propose" && r.verdict.confidence === 0.8)).toBe(true)
  }
})

it.effect("every four-observation training history agrees with exact rational updates", () =>
  Effect.gen(function*() {
    const store = yield* Store.make
    const edges = Array.from({ length: 16 }, (_, i) => rule({ affects: "job-" + i, confidence: 0.5, evidence: [] }))
    yield* store.upsert(edges)
    for (const [mask, edge] of edges.entries()) {
      let numerator = 1, denominator = 2
      const outcomes: Store.TrainingObservation[] = []
      for (let i = 0; i < 4; i++) {
        const hit = Boolean(mask & (1 << i))
        if (hit) {
          numerator = 19 * numerator + denominator
          denominator *= 20
        } else denominator *= 2
        outcomes.push({ scope: edge.scope, affects: edge.affects, outcome: hit ? "hit" : "miss" })
      }
      yield* store.train(outcomes)
      const actual = (yield* store.list()).find((e) => e.affects === edge.affects)!
      expect(actual.confidence).toBeCloseTo(numerator / denominator, 12)
      expect(actual.evidence.map((text) => JSON.parse(text))).toEqual(outcomes)
    }
  }).pipe(Effect.provide(TestStores.database)))

it("seeded changed-path order and duplicates cannot affect heuristic decisions or risk", () => {
  const next = random(1)
  for (let i = 0; i < 50; i++) {
    const edges = beliefs(...Array.from({ length: 6 }, () =>
      rule({
        scope: "p" + next(5) + "/*",
        affects: next(2) ? "test" : "docs",
        confidence: next(11) / 10
      })))
    const paths = Array.from({ length: 4 }, () => "p" + next(5) + "/a")
    const expanded = [...paths, ...paths].reverse()
    expect(select({ beliefs: edges, changed: expanded })).toEqual(select({ beliefs: edges, changed: paths }))
    expect(Selection.risk({ beliefs: edges, changed: expanded })).toEqual(
      Selection.risk({ beliefs: edges, changed: paths })
    )
  }
})

it("seeded exact-scope read sets agree with ordered membership across pins and flows", () => {
  const next = random(2)
  for (let i = 0; i < 40; i++) {
    const edges = Array.from({ length: 12 }, () =>
      rule({
        scope: "src/" + next(6),
        validFromMs: next(15),
        affects: next(2) ? "test" : "pack"
      }))
    const paths = Array.from({ length: 12 }, () => "src/" + next(8))
    const live = new Set(edges.filter((e) => e.affects === "test" && e.validFromMs <= 10).map((e) => e.scope))
    expect(Selection.proposeReadSet({ beliefs: beliefs(...edges), paths, flow: "test" }))
      .toEqual([...new Set(paths)].filter((p) => live.has(p)))
  }
})

it("seeded debt traces are invariant to page width, including gaps and ignored outcomes", () => {
  const next = random(3)
  const rows: JournalEvent.Entry[] = []
  const expected = new Map<string, number>()
  for (let i = 0; i < 128; i++) {
    const n = i * 3, key = "k" + next(10), op = next(4)
    if (op < 2) {
      rows.push(owe(n, key))
      expected.set(key, n)
    } else if (op === 2) {
      rows.push(close(n, key, "clean"))
      expected.delete(key)
    } else rows.push(close(n, key, "skipped"))
  }
  for (const width of [1, 3, 11, 512]) {
    const result = Effect.runSync(stub(rows, {}, width).query())
    expect(result.map((e) => [e.planKey, e.seq])).toEqual([...expected])
  }
})

it("seeded repayments are monotone even when the repaying runs defer other work", () => {
  const next = random(4)
  const keys = Array.from({ length: 16 }, (_, i) => "job-" + i)
  const pending = new Set(keys)
  const runs: Record<string, JournalEvent.Entry[]> = {}
  const primary = keys.map((key, i) => owe(i, key))
  for (let r = 0; r < 8; r++) {
    runs["r" + r] = Array.from({ length: 6 }, (_, seq) => {
      const key = keys[next(keys.length)]!
      if (next(2)) return owe(seq, key)
      pending.delete(key)
      return close(seq, key, "built")
    })
    expect(Effect.runSync(stub(primary, runs).query(Object.keys(runs))).map((d) => d.planKey)).toEqual([...pending])
  }
})
