import * as Effect from "effect/Effect"
import { bench } from "vitest"
import { eventType, fromEntries } from "../src/EffectBoundary.ts"
import { make } from "../src/MemoryTimeTravelStore.ts"
import { anchor, decision, edge, entry, frame, owner, started } from "./HistoryFixtures.ts"

const records = Array.from({ length: 1000 }, (_, i) => i % 2 ? decision(i, { i }) : started(i, "step", i / 2))
const snapshots = Array.from({ length: 100 }, (_, i) => anchor(10 * i))
const edges = Array.from({ length: 100 }, (_, i) => edge(i === 0 ? "r" : String(i), 500, String(i + 1)))
const history = { records, snapshots, edges }
const store = make(history)
const half = frame(499)
const boundaries = Array.from({ length: 100 }, (_, i) =>
  entry(i, eventType, {
    version: 1,
    effect: {
      id: "action-" + Math.floor(i / 2),
      kind: "render",
      tier: "sealed",
      status: i % 2 ? "succeeded" : "intended",
      runId: "r",
      lineageId: "root"
    }
  }))
const run = Effect.runSync
bench("read the decision at a mid-run gap", () => {
  run(store.stateAt("r", frame(500)))
})
bench("derive attempts at the head", () => {
  run(store.attemptsAt("r", frame(999)))
})
bench("find the nearest preceding pointer", () => {
  run(store.snapshotAt("r", half))
})
bench("walk 100 generations of children", () => {
  run(store.descendants("r", half))
})
bench("seed and fork a mixed history at midpoint", () => {
  run(make(history).createFork("r", half))
})
bench("seed and archive a suffix with attached children", () => {
  run(make(history).archiveAndTruncate("r", half, [], owner))
})
bench("fold 50 pairs of effect boundaries", () => {
  run(fromEntries(boundaries))
})
