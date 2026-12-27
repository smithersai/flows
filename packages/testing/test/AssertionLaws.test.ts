import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { firstDivergence } from "../src/Divergence.ts"
import { decode } from "../src/Fixture.ts"
import { expectJournal } from "../src/JournalAssertions.ts"
import { render } from "../src/Plan.ts"
import { expectPlan } from "../src/PlanAssertions.ts"
import { expectScores, type ScoreSample } from "../src/ScoreGate.ts"

const row = (stepKey: string, index: number) => ({ stepKey, index, outcome: "completed" as const, kind: "step" })
const sample = (value: number, index: number): ScoreSample => ({
  case: "case" + index,
  kind: "score",
  stepKey: "review",
  scorer: "judge",
  value
})
const sequences = (max: number) =>
  Array.from({ length: 2 ** (max + 1) - 1 }, (_, i) => (i + 1).toString(2).slice(1).split(""))
const passes = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSyncExit(effect)._tag === "Success"

describe("Finite assertion domains", () => {
  it("accepts exactly the subsequences of every binary journal through four entries", () => {
    for (const keys of sequences(4)) {
      const journal = expectJournal(keys.map(row))
      const allowed = new Set(
        Array.from({ length: 1 << keys.length }, (_, mask) => keys.filter((_, i) => mask & (1 << i)).join(""))
      )
      for (const target of sequences(3)) {
        expect(passes(journal.executedInOrder(target))).toBe(allowed.has(target.join("")))
      }
    }
  })
  it("checks mean and minimum against integer totals on a quarter-point grid", () => {
    const grid = [0, 1, 2, 3, 4]
    for (const a of grid) {
      for (const b of grid) {
        const gate = expectScores([a / 4, b / 4].map(sample))
        for (const limit of grid) {
          expect(passes(gate.mean(limit / 4))).toBe(a + b >= 2 * limit)
          expect(passes(gate.min(limit / 4))).toBe(a >= limit && b >= limit)
        }
      }
    }
  })
  it("implements subset and equality for every directed edge set on two vertices", () => {
    const edges = ["a", "b"].flatMap((from) => ["a", "b"].map((to) => ({ from, to })))
    const subsets = Array.from({ length: 16 }, (_, mask) => edges.filter((_, i) => mask & (1 << i)))
    subsets.forEach((actual, i) => {
      const plan = expectPlan({
        nodes: ["a", "b"].map((id) => ({ id, key: id, kind: "step", sealed: true, effects: [] })),
        edges: actual
      })
      subsets.forEach((expected, j) => {
        expect(passes(plan.edges(expected))).toBe((i & j) === j)
        expect(passes(plan.edges(expected, { exact: true }))).toBe(i === j)
      })
    })
  })
  it("accepts every documented stop reason for both previous and current turns at all effort levels", () => {
    const reasons = ["stop", "length", "tool-calls", "content-filter", "error", "aborted", "unknown"]
    for (const stopReason of reasons) {
      for (const reasoningEffort of ["none", "minimal", "low", "medium", "high", "xhigh"]) {
        const request = {
          modelId: "recorded",
          system: [],
          messages: [{ role: "assistant", content: [], stopReason }],
          tools: [],
          params: { reasoningEffort }
        }
        const fixture = { calls: [{ request, model: "recorded", events: [{ type: "settle", stopReason }] }] }
        expect(Effect.runSync(decode(fixture))).toEqual(fixture)
      }
    }
  })
})

const seed = Number(process.env.FUZZ_SEED ?? 20261227)
const trials = (check: (pick: (n: number) => number) => void) => {
  let state = seed >>> 0
  const pick = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * n)
  }
  for (let i = 0; i < 64; i++) check(pick)
}

describe("Seeded observations " + seed, () => {
  it("matches noncontiguous execution counts to both supported delivery assertions", () => {
    trials((pick) => {
      const rows = Array.from({ length: pick(20) }, (_, i) => row(String(pick(5)), i))
      const count = rows.filter((r) => r.stepKey === "2").length
      const observed = expectJournal(rows).effect("2")
      expect(passes(observed.atLeastOnce())).toBe(count >= 1)
      expect(passes(observed.journaledAtMostOnce())).toBe(count <= 1)
    })
  })
  it("identifies the earliest changed sparse index in either comparison direction", () => {
    trials((pick) => {
      let index = 0
      const rows = Array.from({ length: 1 + pick(20) }, (_, i) => ({ ...row("a", index += 1 + pick(8)), value: i }))
      const first = pick(rows.length)
      const changed = rows.map((r, i) => i >= first ? { ...r, value: -1 } : r)
      expect(Option.getOrThrow(firstDivergence(rows, changed))).toEqual({
        index: rows[first]!.index,
        field: "value",
        expected: first,
        actual: -1
      })
      expect(Option.getOrThrow(firstDivergence(changed, rows))).toEqual({
        index: rows[first]!.index,
        field: "value",
        expected: -1,
        actual: first
      })
    })
  })
  it("renders the same plan after reordering nodes, edges and declared effects", () => {
    trials((pick) => {
      const nodes = Array.from({ length: 2 + pick(12) }, (_, i) => ({
        id: "n" + i,
        key: String(i),
        kind: "step",
        sealed: pick(2) === 1,
        effects: Array.from({ length: pick(5) }, () => "e" + pick(8))
      }))
      const edges = nodes.slice(1).map((node, i) => ({ from: nodes[pick(i + 1)]!.id, to: node.id }))
      const expected = render({ nodes, edges })
      expect(
        render({
          nodes: nodes.map((n) => ({ ...n, effects: [...n.effects].reverse() })).reverse(),
          edges: [...edges].reverse()
        })
      ).toBe(expected)
    })
  })
  it("agrees with each case minimum independently of interleaved scorers", () => {
    trials((pick) => {
      const samples = Array.from({ length: 12 }, (_, i) => sample(pick(9) / 8, i % 3))
      const thresholds = [pick(9) / 8, pick(9) / 8, pick(9) / 8]
      const limits = Object.fromEntries(thresholds.map((v, i) => ["case" + i, v]))
      const expected = samples.every((s, i) => s.kind === "score" && s.value >= thresholds[i % 3]!)
      expect(passes(expectScores(samples).perCase(limits))).toBe(expected)
    })
  })
})
