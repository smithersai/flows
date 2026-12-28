import { expect, it } from "vitest"
import * as C from "../src/Capability.ts"
import * as P from "../src/Permission.ts"
import { pattern, read, rule } from "./PolicyFixture.ts"

const allow = rule("allow")
const refuse = rule("deny")
const ask = rule("ask")
const other = rule("deny", "fs:write")
const archive = rule("deny", "fs:read", "archive/**")
const owner = rule("allow", "*", "**")
const note = rule("allow", "fs:read", "docs/readme.md")
const configured = rule("deny", "fs:*", "docs/**")
const decide = (...rules: ReadonlyArray<ReadonlyArray<P.Rule>>) => P.evaluate(rules, read)

it("an empty policy collection has no implicit grant", () => {
  expect(decide()).toBe("ask")
})
it("an empty configured set keeps later scopes separate", () => {
  expect(decide([], [refuse], [allow])).toBe("allow")
})
it("an empty middle scope does not reset a choice", () => {
  expect(decide([allow], [], [archive])).toBe("allow")
})
it("unrelated later actions leave the effective choice unchanged", () => {
  expect(decide([ask], [note], [other])).toBe("allow")
})
it("one explicit ask can suspend a prior global approval", () => {
  expect(decide([owner], [ask])).toBe("ask")
})
it("a scoped ask clears an earlier scoped refusal", () => {
  expect(decide([allow], [refuse], [ask])).toBe("ask")
})
it("a configured refusal wins over a narrower one-file grant", () => {
  expect(decide([configured], [note])).toBe("deny")
})
it("an ask cannot reopen a configured refusal", () => {
  expect(decide([configured], [ask])).toBe("deny")
})
it("an unrelated configured refusal is not a global veto", () => {
  expect(decide([archive], [owner])).toBe("allow")
})
it("a configured ask allows the run scope to resolve a previous deny", () => {
  expect(decide([refuse, ask], [note])).toBe("allow")
})
it("an unrelated tail rule does not clear the last configured deny", () => {
  expect(decide([refuse, archive], [owner])).toBe("deny")
})
it("a last configured allow can be replaced by a narrower runtime ask", () => {
  expect(decide([refuse, note], [ask])).toBe("ask")
})
it("policy order outranks pattern specificity inside the configured scope", () => {
  expect(decide([note, configured])).toBe("deny")
})
it("narrow exceptions can supersede broad configured rules before reduction", () => {
  expect(decide([configured, note])).toBe("allow")
})
it("a scoped deny can replace a matching configured allow", () => {
  expect(decide([note], [refuse, other])).toBe("deny")
})
it("a scoped approval applies after a refusal within one override", () => {
  expect(decide([ask], [refuse, note])).toBe("allow")
})
it("a later run can narrow a session-level wildcard grant", () => {
  expect(decide([], [owner], [configured])).toBe("deny")
})
it("an explicit ask in the middle of an override is not terminal", () => {
  expect(decide([allow], [other, ask, refuse])).toBe("deny")
})
it("repeated identical rules do not accumulate decisions", () => {
  expect(decide([ask], [note, note, note])).toBe("allow")
})
it("the original order of a frozen policy is stable across evaluations", () => {
  const rules = Object.freeze([note, other, ask, archive])
  expect(decide(rules, [allow])).toBe("allow")
  expect(decide(rules)).toBe("ask")
  expect(rules[0]).toBe(note)
})
it("two decisions over the same file can differ by operation", () => {
  const config = [note, other]
  expect([read, C.make("fs:write", read.resource)].map((cap) => P.evaluate([config], cap))).toEqual(["allow", "deny"])
})
it("replacing one scope does not mutate the base rules", () => {
  const base = [owner]
  expect(decide(base, [refuse])).toBe("deny")
  expect(decide(base)).toBe("allow")
})
it("removing the last matching rule reveals the earlier decision", () => {
  const override = [refuse, note]
  expect(decide([], override)).toBe("allow")
  override.pop()
  expect(decide([], override)).toBe("deny")
})
it("a namespace rule applies to both document operations but not a network read", () => {
  const policy = [[rule("allow", "fs:*")]]
  expect(
    [read, C.make("fs:write", read.resource), C.make("net:get", read.resource)].map((cap) => P.evaluate(policy, cap))
  ).toEqual(["allow", "allow", "ask"])
})
it("matching the operation alone is insufficient to change the decision", () => {
  expect(decide([allow], [archive])).toBe("allow")
})
it("a folder rule is sensitive to the full resource name", () => {
  const rules = [[rule("allow", "fs:read", "docs/**")]]
  expect(["docs/ch1/a", "docs-old/ch1/a", "notes/docs/a"].map((r) => P.evaluate(rules, C.make("fs:read", r)))).toEqual([
    "allow",
    "ask",
    "ask"
  ])
})
it("a wildcard command suffix treats a bare executable as a complete command", () => {
  const rules = [[rule("allow", "proc:spawn", "build *")]]
  expect(["build", "build docs", "builder"].map((r) => P.evaluate(rules, C.make("proc:spawn", r)))).toEqual([
    "allow",
    "allow",
    "ask"
  ])
})
it("a specific model provider is selected by a multi-part identifier", () => {
  const rules = [[rule("allow", "model:call", "local:docs:*")]]
  expect(P.evaluate(rules, C.make("model:call", "local:docs:summary"))).toBe("allow")
  expect(P.evaluate(rules, C.make("model:call", "local:code:summary"))).toBe("ask")
})
it("a single resource selector can apply to different operations within one namespace", () => {
  const policy = [[rule("ask", "*"), rule("allow", "jj:*", "repo-a")]]
  expect(["repo-a", "repo-b"].map((name) => P.evaluate(policy, C.make("jj:workspace-add", name)))).toEqual([
    "allow",
    "ask"
  ])
})
it("rule evaluation operates directly on an empty resource string", () => {
  const policy = [[rule("allow", "jj:status", "")]]
  expect(["", "repo"].map((r) => P.evaluate(policy, C.make("jj:status", r)))).toEqual(["allow", "ask"])
})

const covers = (left: C.PatternAction, l: string, right: C.PatternAction, r: string) =>
  C.subsumes(pattern(left, l), pattern(right, r))
it("a global resource rule can still be action specific", () => {
  expect(covers("fs:read", "**", "fs:write", "docs/a")).toBe(false)
})
it("a global action cannot compensate for an unrelated resource", () => {
  expect(covers("*", "docs/**", "fs:read", "src/a")).toBe(false)
})
it("a namespace covers a more specific rule with an identical resource", () => {
  expect(covers("jj:*", "repo", "jj:diff", "repo")).toBe(true)
})
it("an exact operation cannot cover a namespace pattern", () => {
  expect(covers("net:get", "**", "net:*", "**")).toBe(false)
})
it("a namespace does not contain the all-operations wildcard", () => {
  expect(covers("model:*", "**", "*", "**")).toBe(false)
})
it("path separator spelling does not distinguish two otherwise identical patterns", () => {
  expect(covers("fs:*", "docs\\drafts\\*", "fs:read", "docs/drafts/*")).toBe(true)
})
it("a recursive prefix includes a deeper wildcard selector", () => {
  expect(covers("fs:read", "docs/**", "fs:read", "docs/2026/??.md")).toBe(true)
})
it("a directory selector distinguishes its own path from its descendants", () => {
  expect(covers("fs:*", "docs/**", "fs:read", "docs")).toBe(false)
})
it("a trailing separator alone does not reserve a recursive prefix", () => {
  expect(covers("fs:*", "docs/", "fs:read", "docs/a")).toBe(false)
})
it("resource scope is not expanded for two ordinary glob suffixes", () => {
  expect(covers("fs:read", "docs/*.md", "fs:read", "docs/a*.md")).toBe(false)
})
