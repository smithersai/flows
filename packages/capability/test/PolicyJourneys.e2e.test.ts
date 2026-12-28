import { Option, Schema } from "effect"
import { expect, it } from "vitest"
import { Capability as C, Permission as P } from "../src/index.ts"
import { projected, request, restored, rule } from "./PolicyFixture.ts"

const encode = Schema.encodeSync(Schema.Array(P.Rule))
const load = Schema.decodeUnknownSync(Schema.Array(P.Rule))
const readRules = (rules: P.Rule[]) => load(JSON.parse(JSON.stringify(encode(rules))))
const cap = (key: string) => Option.getOrThrow(C.parse(key))
const hydrate = (issue: P.PermissionRequired) =>
  Schema.decodeUnknownSync(P.PermissionRequired)(
    JSON.parse(JSON.stringify(Schema.encodeSync(P.PermissionRequired)(issue)))
  )

it("replays an unanswered file request, then applies its exact run grant", () => {
  const item = cap("fs:write:/work/plan")
  const tier = C.tierOf(item, { workspaceRoot: "/work" })
  const rules = readRules([rule("ask", "fs:*")])
  expect(P.evaluate([rules], item)).toBe("ask")
  const saved = hydrate(request({ runId: "release", capability: item, tier }))
  expect(restored(saved)).toMatchObject({ tier: "compensable", runId: "release" })
  const grants = readRules([rule("allow", saved.capability.action, saved.capability.resource)])
  expect(P.evaluate([rules, grants], item)).toBe("allow")
  expect(P.evaluate([rules, grants], cap("fs:write:/work/another"))).toBe("ask")
})
it("a persisted configured refusal survives a user override and host projection", () => {
  const policy = readRules([rule("deny", "net:*")])
  const item = cap("net:post:https://example.invalid/publish")
  expect(P.evaluate([policy, readRules([rule("allow", "net:post")])], item)).toBe("deny")
  const error = P.permissionDenied(item, "publishing disabled")
  const platform = P.toPlatformError({ module: "HttpClient", method: "post", error })
  expect(Option.getOrThrow(P.fromPlatformError(platform))).toBe(error)
  expect(platform.reason).toMatchObject({
    description: "permission_denied: net:post:https://example.invalid/publish: publishing disabled"
  })
})
it("an archived command request retains the execution tier and idempotency requirement", () => {
  const item = cap("proc:spawn:format docs")
  const saved = hydrate(
    request({ tier: C.tierOf(item, { workspaceRoot: "." }), capability: item, meta: { step: "docs" } })
  )
  expect(C.requiresIdempotencyKey(saved.tier)).toBe(true)
  expect(restored(saved)).toMatchObject({ meta: { step: "docs" }, capability: item })
})
it("removing the most recent persisted override recovers the earlier rule", () => {
  const item = cap("model:call:local:docs")
  const base = readRules([rule("ask", "model:*")])
  const session = readRules([rule("allow", "model:call", "local:*")])
  const override = readRules([rule("deny", "model:call", "local:docs")])
  expect([[], [session], [session, override], [session]].map((extra) => P.evaluate([base, ...extra], item))).toEqual([
    "ask",
    "allow",
    "deny",
    "allow"
  ])
})
it("a journal failure is recoverable from a filesystem failure even with no pending request", () => {
  const issue = new P.GrantStoreError({ code: "journal_failed", message: "append failed" })
  const data = Schema.encodeSync(P.GrantStoreError)(issue)
  const loaded = Schema.decodeUnknownSync(P.GrantStoreError)(JSON.parse(JSON.stringify(data)))
  const platform = projected(loaded, 1)
  expect(Option.getOrThrow(P.fromPlatformError(platform))).toMatchObject({
    code: "journal_failed",
    message: "append failed"
  })
  expect(platform.reason).toMatchObject({
    pathOrDescriptor: 1,
    description: "grant store journal_failed: append failed"
  })
})
it("a Windows file decision survives JSON persistence without changing display spelling", () => {
  const item = cap("fs:read:D:\\Docs\\ReadMe.md")
  const rules = readRules([rule("allow", "fs:read", "d:/docs/*.md")])
  const saved = hydrate(request({ capability: item }))
  expect(P.evaluate([rules], saved.capability)).toBe("allow")
  expect(C.format(saved.capability)).toBe("fs:read:D:\\Docs\\ReadMe.md")
})
it("an approval prompt reconstructed from a host error preserves the original response payload", () => {
  const issued = request({ runId: "job", requestId: "stage\n2", meta: { labels: ["a", "b"] } })
  const message = projected(issued)
  expect(message.message).not.toContain("stage\n2")
  const observed = Option.getOrThrow(P.fromPlatformError(message))
  if (!(observed instanceof P.PermissionRequired)) throw new Error("missing request")
  expect(hydrate(observed)).toEqual(issued)
})
it("reloaded workspace rules distinguish inspection from a planned mutation", () => {
  const rules = readRules([rule("ask", "jj:*"), rule("allow", "jj:status", "repo")])
  const commands = [cap("jj:status:repo"), cap("jj:restore:repo")]
  expect(commands.map((item) => [P.evaluate([rules], item), C.tierOf(item, { workspaceRoot: "/work" })])).toEqual([[
    "allow",
    "sealed"
  ], ["ask", "compensable"]])
})
