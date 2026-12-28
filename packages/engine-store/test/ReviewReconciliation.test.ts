import { Effect } from "effect"
import { expect, it } from "vitest"
import * as R from "../src/Reconciliation.ts"

const policy = R.makeDefault()
const diff = (patch: Partial<R.Deviation> = {}): R.Deviation => ({
  nodeId: "docs",
  keyDigest: "docs-key",
  attempt: 1,
  paths: ["output"],
  diffIdentity: "diff-1",
  declaredBy: {},
  alsoDeviatedBy: [],
  ...patch
})
const decide = (patch: Partial<R.Deviation>) => Effect.runSync(policy.onDeviation(diff(patch)))

it("a declaration by the deviating node cannot introduce a self dependency", () => {
  expect(decide({ declaredBy: { output: "docs" } })._tag).toBe("Fail")
})
it("complete external ownership outranks evidence of shared deviation", () => {
  expect(decide({ declaredBy: { output: "render" }, alsoDeviatedBy: ["api"] })).toMatchObject({
    _tag: "Reorder",
    dependsOn: ["render"]
  })
})
it("the dependency order is derived from observed paths, independent of declaration order", () => {
  expect(decide({ paths: ["b", "a"], declaredBy: { a: "compile", b: "render" } })).toEqual({
    _tag: "Reorder",
    dependsOn: ["render", "compile"],
    reason: "docs wrote paths declared by render, compile"
  })
})
it("repeated observations of the same path create only one dependency", () => {
  expect(decide({ paths: ["a", "a", "a"], declaredBy: { a: "build" } }))
    .toMatchObject({ _tag: "Reorder", dependsOn: ["build"] })
})
it("one writer can explain several distinct paths", () => {
  expect(decide({ paths: ["a", "b"], declaredBy: { a: "build", b: "build" } }))
    .toMatchObject({ _tag: "Reorder", dependsOn: ["build"] })
})
it("collects each writer once before considering a shared deviation", () => {
  expect(decide({
    paths: ["c", "a", "b", "c"],
    declaredBy: { a: "copy", b: "build", c: "build" },
    alsoDeviatedBy: ["peer"]
  })).toMatchObject({ _tag: "Reorder", dependsOn: ["build", "copy"] })
})
it("requires an explicit declaration for a filename that matches an inherited property", () => {
  expect(decide({ paths: ["constructor"] })._tag).toBe("Fail")
  expect(decide({ paths: ["constructor"], declaredBy: { constructor: "build" } }))
    .toMatchObject({ _tag: "Reorder", dependsOn: ["build"] })
})
it("a partial declaration alone cannot explain a multi-path deviation", () => {
  const result = decide({ paths: ["owned", "new"], declaredBy: { owned: "render" } })
  expect(result).toMatchObject({ _tag: "Fail", reason: expect.stringContaining("owned, new") })
})
it("an unexplained path with matching peers suggests extracting the entire change", () => {
  expect(decide({ paths: ["owned", "new"], declaredBy: { owned: "render" }, alsoDeviatedBy: ["bundle", "index"] }))
    .toEqual({
      _tag: "FactorOut",
      paths: ["owned", "new"],
      reason: "docs and bundle, index produced the same undeclared paths"
    })
})
it("an unused declaration cannot create a dependency", () => {
  expect(decide({ declaredBy: { output: "render", unrelated: "link" } })).toMatchObject({ dependsOn: ["render"] })
})
it("a node's own declaration does not prevent factoring out a repeated change", () => {
  expect(decide({ declaredBy: { output: "docs" }, alsoDeviatedBy: ["index"] }))
    .toMatchObject({ _tag: "FactorOut", paths: ["output"] })
})
it("the terminal conflict explanation counts rebases rather than execution attempts", () => {
  const result = Effect.runSync(policy.onConflict({
    nodeId: "docs",
    keyDigest: "k",
    attempt: 5,
    rebases: 2,
    conflictsWith: ["index"],
    strategy: "delay-rebase"
  }))
  expect(result).toEqual({ _tag: "Fail", reason: "docs could not land after 2 rebases under delay-rebase" })
})
it("a stop-merge conflict with no retries does not silently select a winner", () => {
  const result = Effect.runSync(policy.onConflict({
    nodeId: "docs",
    keyDigest: "k",
    attempt: 1,
    rebases: 0,
    conflictsWith: ["a", "b"],
    strategy: "stop-merge"
  }))
  expect(result).toEqual({ _tag: "Fail", reason: "docs could not land after 0 rebases under stop-merge" })
})
