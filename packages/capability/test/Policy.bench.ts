import { Option, Schema } from "effect"
import { bench } from "vitest"
import * as C from "../src/Capability.ts"
import * as P from "../src/Permission.ts"
import { actions, pattern, read, request, restored, rule } from "./PolicyFixture.ts"

const budget = { time: 200, warmupTime: 40, throws: true }
const guard = (valid: boolean) => {
  if (!valid) throw new Error("unexpected decision")
}
const unrelated = Array.from({ length: 100 }, (_, i) => rule("ask", "fs:*", "volume/" + i + "/**"))
const config = [...unrelated, rule("allow", "fs:*", "docs/**")]
const veto = [...unrelated, rule("deny", "fs:*", "docs/**")]
const overrides = Array.from({ length: 10 }, () => unrelated)
const workload = [config, ...overrides]
const stopped = [veto, ...overrides]
const exact = actions.map((action) => C.format(C.make(action, "workspace:shared:folder")))
const patterns = actions.map((action) => pattern(action, "docs/**"))
const pending = request({ runId: "docs", meta: { authors: ["Ada", "Alan"], changes: 42 } })
const codec = Schema.Array(P.Rule)
const data = Schema.encodeSync(codec)(config)
const decode = Schema.decodeUnknownSync(codec)
const denied = P.permissionDenied(read, "line one\nline two\r\nline three")
const entries = unrelated.map((_, i) => C.make("fs:write", "docs/section-" + i + "/page.md"))
const options = { workspaceRoot: "/project" }
bench("evaluate 1,101 ordered document rules across 11 scopes", () => {
  guard(P.evaluate(workload, read) === "allow")
}, budget)
bench("resolve a configured refusal with ten later scopes", () => {
  guard(P.evaluate(stopped, read) === "deny")
}, budget)
bench("load 101 rules from a decoded journal page", () => {
  guard(decode(data).length === config.length)
}, budget)
bench("parse one colon-delimited resource for each action", () => {
  for (const input of exact) guard(Option.isSome(C.parse(input)))
}, budget)
bench("match one read against all action-specific selectors", () => {
  guard(patterns.filter((p) => C.matches(p, read)).length === 1)
}, budget)
bench("classify 100 workspace document updates", () => {
  for (const item of entries) guard(C.tierOf(item, options) === "compensable")
}, budget)
bench("recover a suspended request through the platform error adapter", () => {
  guard(restored(pending) === pending)
}, budget)
bench("render a multiline refusal on one line", () => {
  guard(P.formatError(denied).endsWith("line three"))
}, budget)
bench("encode a request with nested document metadata", () => {
  guard(Schema.encodeSync(P.PermissionRequired)(pending).meta.changes === 42)
}, budget)
