import { expect, it } from "vitest"
import { card, type CardInput, proposeReadSet, risk } from "../src/Selection.ts"
import { beliefs, rule } from "./ReviewFixtures.ts"

const paths = (scope: string, ...paths: string[]) =>
  proposeReadSet({ beliefs: beliefs(rule({ scope })), flow: "test", paths })
const report = (patch: Partial<CardInput> = {}) =>
  card({ settlements: [], deferrals: [], proposals: [], cadence: "weekly", ...patch })

it("literal punctuation in workspace paths is not a regular expression", () => {
  const exact = "src/a+b.(old)[1].ts"
  expect(paths(exact, "src/ab.old1.ts", exact, "src/a+bX(old)[1].ts")).toEqual([exact])
})
it("a star allows an empty filename segment", () => {
  expect(paths("a*.ts", "a.ts", "a1.ts", "a1.js")).toEqual(["a.ts", "a1.ts"])
})
it("the single-character wildcard cannot consume a slash or an empty position", () => {
  expect(paths("a?b", "ab", "a/b", "a-b", "a12b")).toEqual(["a-b"])
})
it("recursive and single-level wildcards compose in one scope", () => {
  expect(paths("lib/**/test/*.ts", "lib/a/b/test/x.ts", "lib/a/test/n/y.ts", "lib/a/test/z.ts"))
    .toEqual(["lib/a/b/test/x.ts", "lib/a/test/z.ts"])
})
it("workspace case distinctions survive the read-set fold", () => {
  expect(paths("Docs/*", "docs/a", "Docs/A", "Docs/a")).toEqual(["Docs/A", "Docs/a"])
})
it("overlapping scopes return one proposed read per workspace path", () => {
  const snapshot = beliefs(rule(), rule({ scope: "src/*.ts" }))
  expect(proposeReadSet({ beliefs: snapshot, flow: "test", paths: ["src/b.ts", "src/a.ts"] })).toEqual([
    "src/b.ts",
    "src/a.ts"
  ])
})
it("a zero-confidence live declaration still contributes proposed reads", () => {
  expect(proposeReadSet({ beliefs: beliefs(rule({ confidence: 0 })), flow: "test", paths: ["src/index.ts"] })).toEqual([
    "src/index.ts"
  ])
})
it("risk counts each matching edge once regardless of how many files it covers", () => {
  expect(risk({ beliefs: beliefs(rule()), changed: ["src/x", "src/a", "src/x"] })).toEqual({
    level: "low",
    reasons: ["src/** -> test (0.1)"]
  })
})
it("risk keeps the weaker explanations even when a later signal sets the level", () => {
  const edges = beliefs(rule(), rule({ scope: "src/*.ts", confidence: 0.9 }))
  expect(risk({ beliefs: edges, changed: ["src/x.ts"] })).toEqual({
    level: "high",
    reasons: ["src/** -> test (0.1)", "src/*.ts -> test (0.9)"]
  })
})
it("several individually low risks do not accumulate into a high rating", () => {
  const edges = ["test", "build", "check"].map((affects) => rule({ affects, confidence: 0.3 }))
  expect(risk({ beliefs: beliefs(...edges), changed: ["src/x"] }).level).toBe("low")
})
it("an empty report has no placeholder rows", () => {
  expect(report()).toEqual([])
})
it("a deferral record alone cannot create a settlement", () => {
  expect(report({ deferrals: [{ nodeId: "test", likelihood: 0.4 }] })).toEqual([])
})
it("a second prediction for a node replaces the earlier likelihood", () => {
  const lines = report({
    settlements: [{ nodeId: "test", outcome: "deferred" }],
    deferrals: [{ nodeId: "test", likelihood: 0.3 }, { nodeId: "test", likelihood: 0.1 }]
  })
  expect(lines).toEqual(["  deferred  test    fail likelihood 0.1 - recert weekly"])
})
it("deferral annotations are joined by node rather than array index", () => {
  const lines = report({
    settlements: ["a", "b"].map((nodeId) => ({ nodeId, outcome: "deferred" })),
    deferrals: [{ nodeId: "b", likelihood: 0.2 }, { nodeId: "a", likelihood: 0.3 }]
  })
  expect(lines).toEqual([
    "  deferred  a    fail likelihood 0.3 - recert weekly",
    "  deferred  b    fail likelihood 0.2 - recert weekly"
  ])
})
it("nonstandard outcome labels longer than the column are not truncated", () => {
  expect(report({ settlements: [{ nodeId: "compile", outcome: "interrupted" }] })).toEqual(["  interrupted  compile"])
})
it("a prior deferral cannot relabel an executed settlement", () => {
  expect(
    report({ settlements: [{ nodeId: "check", outcome: "built" }], deferrals: [{ nodeId: "check", likelihood: 0.2 }] })
  )
    .toEqual(["  run       check"])
})
it("a risk-only report retains ordered reasons on a single line", () => {
  expect(report({ risk: { level: "high", reasons: ["docs", "release"] } })).toEqual([
    "  risk      high - docs; release"
  ])
})
