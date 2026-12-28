import { Option, Schema } from "effect"
import { expect, it } from "vitest"
import * as C from "../src/Capability.ts"
import { pattern } from "./PolicyFixture.ts"

const parse = (s: string) => Option.getOrThrow(C.parse(s))
const match = (selector: string, resource: string) =>
  C.matches(pattern("fs:read", selector), C.make("fs:read", resource))
const tier = (root: string, file: string) => C.tierOf(C.make("fs:write", file), { workspaceRoot: root })

it("keeps a Windows volume and alternate stream suffix in the resource", () => {
  expect(parse("fs:read:D:\\docs\\draft.txt:summary").resource).toBe("D:\\docs\\draft.txt:summary")
})
it("retains an IPv6 URL with a port as one resource", () => {
  expect(parse("net:get:https://[::1]:8000/status").resource).toBe("https://[::1]:8000/status")
})
it("distinguishes a missing resource delimiter from an empty resource", () => {
  expect(Option.isNone(C.parse("jj:status"))).toBe(true)
  expect(parse("jj:status:").resource).toBe("")
})
it("preserves empty segments in a provider identifier", () => {
  expect(parse("model:call::org::model:").resource).toBe(":org::model:")
})
it("operation names are case sensitive even with a drive letter", () => {
  expect(Option.isNone(C.parse("fs:Read:D:/docs"))).toBe(true)
})
it("the concrete parser does not interpret a formatted pattern as an action", () => {
  expect(Option.isNone(C.parse(C.format(pattern("jj:*", "repo"))))).toBe(true)
})
it("a journaled resource with question marks remains a literal capability", () => {
  const cap = parse("net:get:https://example.invalid/q?word=a:b")
  expect(Schema.encodeSync(C.Capability)(cap)).toEqual({
    action: "net:get",
    resource: "https://example.invalid/q?word=a:b"
  })
})
it("formatting a command maintains interior and trailing spaces", () => {
  expect(C.format(C.make("proc:spawn", "report   final "))).toBe("proc:spawn:report   final ")
})
it("matching a folder prefix and suffix permits an empty middle component", () => {
  expect(match("docs/*index.md", "docs/index.md")).toBe(true)
})
it("one question mark in a suffix requires a character", () => {
  expect(match("doc?.md", "doc.md")).toBe(false)
  expect(match("doc?.md", "doc1.md")).toBe(true)
})
it("question marks count UTF-16 units for supplementary characters", () => {
  expect(match("?.md", "📘.md")).toBe(false)
  expect(match("??.md", "📘.md")).toBe(true)
})
it("a trailing wildcard can match an empty resource", () => {
  expect(match("*", "")).toBe(true)
})
it("a bare resource selects only the complete path", () => {
  expect(match("notes", "notebook/notes")).toBe(false)
  expect(match("notes", "notes/")).toBe(false)
})
it("glob metacharacters within the resource do not act as a pattern", () => {
  expect(match("report.txt", "*.txt")).toBe(false)
})
it("a suffix match can advance past an earlier occurrence of the same delimiter", () => {
  expect(match("*-final.txt", "draft-final.txt-final.txt")).toBe(true)
})
it("matching a Windows pattern against a slash path preserves the spelling of both inputs", () => {
  const p = pattern("fs:*", "D:\\Docs\\*.MD")
  const cap = C.make("fs:read", "d:/docs/File.md")
  expect(C.matches(p, cap)).toBe(true)
  expect(p.resource).toBe("D:\\Docs\\*.MD")
  expect(cap.resource).toBe("d:/docs/File.md")
})
it("a drive-letter resource selects case folding even if the selector omits its drive", () => {
  expect(match("*/REPORT.TXT", "e:/docs/report.txt")).toBe(true)
})
it("two path styles may mix separators in a relative path", () => {
  expect(match("docs\\2026/*.txt", "docs/2026\\log.txt")).toBe(true)
})
it("wildcards preserve literal brackets in document names", () => {
  expect(match("draft[?].txt", "draft[2].txt")).toBe(true)
  expect(match("draft[?].txt", "draft2.txt")).toBe(false)
})
it("an empty pattern is distinct from the recursive selector", () => {
  expect(match("", "")).toBe(true)
  expect(match("", "a")).toBe(false)
})
it("the same write is classified against each run's own selected workspace", () => {
  expect([tier("/jobs/one", "/jobs/one/report"), tier("/jobs/two", "/jobs/one/report")]).toEqual([
    "compensable",
    "irreversible"
  ])
})
it("write classification collapses repeated directory separators", () => {
  expect(tier("/jobs//one/", "/jobs/one//notes")).toBe("compensable")
})
it("a Windows workspace and relative subdirectory share a compensable write tier", () => {
  expect(tier("D:/reports", "2026\\march.txt")).toBe("compensable")
})
it("a network request and a network submission have different persistence needs", () => {
  const options = { workspaceRoot: "/work" }
  const url = "https://example.invalid/report"
  expect(
    (["net:get", "net:post"] as const).map((action) => C.requiresIdempotencyKey(C.tierOf(C.make(action, url), options)))
  ).toEqual([false, true])
})
it("replaying a recorded workspace operation is independent of the working directory", () => {
  const op = parse("jj:workspace-add:other")
  expect(["one", "two", ""].map((workspaceRoot) => C.tierOf(op, { workspaceRoot }))).toEqual([
    "compensable",
    "compensable",
    "compensable"
  ])
})
