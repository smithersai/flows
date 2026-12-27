import { Effect } from "effect"
import * as Selection from "../src/Selection.ts"

export const rule = (patch: Partial<Selection.SuspectedEdge> = {}): Selection.SuspectedEdge => ({
  scope: "src/**",
  affects: "test",
  confidence: 0.1,
  validFromMs: 0,
  evidence: ["first"],
  ...patch
})
export const beliefs = (...edges: Selection.SuspectedEdge[]): Selection.BeliefSnapshot => ({ edges, pinnedAtMs: 10 })
export const sink = (nodeId = "test", stats?: Selection.Candidate["stats"]): Selection.Candidate => ({
  nodeId,
  planKey: "key-" + nodeId,
  stats
})
export const input = (patch: Partial<Selection.Input> = {}): Selection.Input => ({
  changed: ["src/lib/index.ts"],
  sinks: [sink()],
  present: ["test", "compile"],
  beliefs: beliefs(rule()),
  policy: { deferBelow: 0.5 },
  ...patch
})
const service = Selection.makeHeuristic()
export const select = (patch: Partial<Selection.Input> = {}) => Effect.runSync(service.select(input(patch)))
export const verdict = (patch: Partial<Selection.Input> = {}) => select(patch)[0]!.verdict
export const deferred = (planKey: string, patch: Partial<Omit<Selection.DebtEntry, "seq">> = {}) => ({
  planId: "main",
  nodeId: "test",
  planKey,
  edge: rule(),
  likelihood: 0.1,
  ...patch
})
