import { Effect } from "effect"
import { bench } from "vitest"
import { firstDivergence } from "../src/Divergence.ts"
import { decode } from "../src/Fixture.ts"
import { expectJournal } from "../src/JournalAssertions.ts"
import { render } from "../src/Plan.ts"
import { expectPlan } from "../src/PlanAssertions.ts"
import { expectScores, type ScoreSample } from "../src/ScoreGate.ts"

const options = { time: 200, warmupTime: 50, throws: true }
const rows = Array.from({ length: 512 }, (_, index) => ({
  index,
  stepKey: "step" + index,
  kind: "step",
  outcome: "completed" as const,
  value: { id: index, data: [true, null, "text"] }
}))
const changed = rows.map((row, i) => i === 511 ? { ...row, outcome: "failed" as const } : row)
const keys = rows.filter((_, i) => i % 4 === 0).map((r) => r.stepKey)
const plan = {
  nodes: rows.map((r) => ({
    id: r.stepKey,
    key: r.stepKey,
    kind: r.kind,
    sealed: false,
    effects: ["write:out", "read:src"]
  })),
  edges: rows.slice(1).map((r, i) => ({ from: rows[i]!.stepKey, to: r.stepKey }))
}
const requirements = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ["case" + i, 0.5]))
const samples = rows.map((r): ScoreSample => ({
  case: "case" + (r.index % 32),
  stepKey: r.stepKey,
  kind: "score",
  scorer: "exact",
  value: 1
}))
const fixture = {
  calls: Array.from({ length: 24 }, (_, i) => ({
    model: "recorded",
    request: { modelId: "recorded", system: [], messages: [], tools: [], params: { maxTokens: i + 1 } },
    events: [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", text: "response" }, {
      type: "text-end",
      id: "t"
    }, { type: "settle", stopReason: "stop" }]
  }))
}

bench("Compare a nested journal through a late divergence", () => {
  firstDivergence(rows, changed)
}, options)
bench("Match a 128-step subsequence within 512 records", () => {
  Effect.runSync(expectJournal(rows).executedInOrder(keys))
}, options)
bench("Render a 512-node plan snapshot", () => {
  render(plan)
}, options)
bench("Check the exact dependency set of a long pipeline", () => {
  Effect.runSync(expectPlan(plan).edges(plan.edges, { exact: true }))
}, options)
bench("Grade 32 interleaved cases with individual minima", () => {
  Effect.runSync(expectScores(samples).perCase(requirements))
}, options)
bench("Decode 24 recorded text streams", () => {
  Effect.runSync(decode(fixture))
}, options)
