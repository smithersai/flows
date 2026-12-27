import { Effect } from "effect"
import { expect, it } from "vitest"
import * as Selection from "../src/Selection.ts"
import { beliefs, input, rule, select, sink, verdict } from "./ReviewFixtures.ts"

it("the exact snapshot instant activates a new edge", () => {
  expect(verdict({ beliefs: beliefs(rule({ validFromMs: 10 })) })._tag).toBe("Defer")
})
it("an empty change list admits sinks and proposes no absent flow", () => {
  expect(select({ changed: [], beliefs: beliefs(rule(), rule({ affects: "pack" })) })).toEqual([
    { nodeId: "test", verdict: { _tag: "Admit" } }
  ])
})
it("one matching path among unrelated changes is sufficient", () => {
  expect(verdict({ changed: ["docs/a", "src/x", "docs/b"] })._tag).toBe("Defer")
})
it("a high-confidence rule outside the changed scopes cannot force admission", () => {
  const relevant = rule()
  expect(verdict({ beliefs: beliefs(rule({ scope: "docs/**", confidence: 1 }), relevant) })).toMatchObject({
    _tag: "Defer",
    edge: relevant
  })
})
it("a future revision with a higher weight cannot supersede the active edge", () => {
  expect(verdict({ beliefs: beliefs(rule(), rule({ validFromMs: 11, confidence: 0.9 })) })).toMatchObject({
    _tag: "Defer",
    likelihood: 0.1
  })
})
it("equal confidence preserves the first matching explanation", () => {
  const second = rule({ evidence: ["second"], scope: "src/lib/*" })
  expect(verdict({ beliefs: beliefs(rule(), second) })).toMatchObject({ edge: rule() })
  expect(verdict({ beliefs: beliefs(second, rule()) })).toMatchObject({ edge: second })
})
it("a zero-confidence match is distinct from no match", () => {
  expect(verdict({ beliefs: beliefs(rule({ confidence: 0 })) })).toMatchObject({ _tag: "Defer", likelihood: 0 })
  expect(verdict({ beliefs: beliefs() })).toEqual({ _tag: "Admit" })
})
it("a zero threshold disables deferrals without silencing suggestions", () => {
  const rows = select({ policy: { deferBelow: 0 }, beliefs: beliefs(rule(), rule({ affects: "pack" })) })
  expect(rows.map((row) => row.verdict._tag)).toEqual(["Admit", "Propose"])
})
it("a still-deferrable historical rate raises the displayed likelihood", () => {
  expect(verdict({ sinks: [sink("test", { failures: 1, runs: 4 })] })).toEqual({
    _tag: "Defer",
    likelihood: 0.25,
    edge: rule()
  })
})
it("nonzero history below the edge confidence cannot dilute the prediction", () => {
  expect(verdict({ sinks: [sink("test", { failures: 1, runs: 20 })] })).toMatchObject({ likelihood: 0.1 })
})
it("zero observed runs leave the edge prediction finite", () => {
  expect(verdict({ sinks: [sink("test", { failures: 0, runs: 0 })] })).toMatchObject({ likelihood: 0.1 })
})
it("a failure rate exactly on the threshold is sufficient for admission", () => {
  expect(verdict({ sinks: [sink("test", { failures: 2, runs: 4 })] })).toEqual({ _tag: "Admit" })
})
it("two weak signals are compared by maximum rather than summed", () => {
  expect(verdict({ beliefs: beliefs(rule({ confidence: 0.3 })), sinks: [sink("test", { failures: 2, runs: 5 })] }))
    .toMatchObject({ _tag: "Defer", likelihood: 0.4 })
})
it("different sink decisions retain caller order when the edge list is reversed", () => {
  const rows = select({
    sinks: [sink("compile"), sink()],
    beliefs: beliefs(rule(), rule({ affects: "compile", confidence: 1 }))
  })
  expect(rows.map((r) => [r.nodeId, r.verdict._tag])).toEqual([["compile", "Admit"], ["test", "Defer"]])
})
it("a shared plan key cannot transfer an edge to a different node", () => {
  const rows = select({ sinks: [sink(), { nodeId: "compile", planKey: sink().planKey }] })
  expect(rows.map((r) => r.verdict._tag)).toEqual(["Defer", "Admit"])
})
it("a plan without sinks may still receive a missing-flow proposal", () => {
  const rows = select({ sinks: [], beliefs: beliefs(rule({ affects: "docs" })) })
  expect(rows).toMatchObject([{ nodeId: "docs", verdict: { _tag: "Propose", flow: "docs" } }])
})
it("multiple proposals follow all sink decisions in first-observed order", () => {
  const rows = select({ beliefs: beliefs(rule({ affects: "zip" }), rule(), rule({ affects: "audit" })) })
  expect(rows.map((r) => r.nodeId)).toEqual(["test", "zip", "audit"])
})
it("an improved proposal retains its original list position", () => {
  const high = rule({ affects: "zip", confidence: 0.8 })
  const rows = select({ sinks: [], beliefs: beliefs(rule({ affects: "zip" }), rule({ affects: "audit" }), high) })
  expect(rows).toMatchObject([{ nodeId: "zip", verdict: { edge: high } }, { nodeId: "audit" }])
})
it("tied absent-flow suggestions retain the original evidence", () => {
  const initial = rule({ affects: "docs" })
  const rows = select({ sinks: [], beliefs: beliefs(initial, { ...initial, evidence: ["other"] }) })
  expect(rows).toMatchObject([{ verdict: { edge: initial } }])
})
it("a duplicated changed path does not multiply decisions", () => {
  expect(select({ changed: ["src/a", "src/a", "src/b"] })).toEqual(select({ changed: ["src/a"] }))
})
it("present names are matched exactly even for flows sharing a prefix", () => {
  const rows = select({ sinks: [], present: ["docs"], beliefs: beliefs(rule({ affects: "docs/api" })) })
  expect(rows.map((r) => r.nodeId)).toEqual(["docs/api"])
})
it("the noop selector ignores absent flows and retains only candidate order", () => {
  const config = input({ sinks: [sink(), sink("compile")], beliefs: beliefs(rule(), rule({ affects: "docs" })) })
  expect(Effect.runSync(Selection.makeNoop().select(config))).toEqual([
    { nodeId: "test", verdict: { _tag: "Admit" } },
    { nodeId: "compile", verdict: { _tag: "Admit" } }
  ])
})
it("selection runs against frozen caller data without sorting or modifying evidence", () => {
  const snapshot = Object.freeze({ pinnedAtMs: 10, edges: Object.freeze([Object.freeze(rule())]) })
  const config = Object.freeze(input({ beliefs: snapshot, changed: Object.freeze(["src/file"]) }))
  expect(select(config)).toEqual(select())
})
