import { Option, Schema } from "effect"
import { expect, it } from "vitest"
import * as C from "../src/Capability.ts"
import * as P from "../src/Permission.ts"
import { projected, read, request, restored, rule } from "./PolicyFixture.ts"

const wire = Schema.encodeSync(P.PermissionRequired)
const load = Schema.decodeUnknownSync(P.PermissionRequired)
const record = wire(request({ runId: "job", meta: { size: 0 } }))
const denial = P.permissionDenied(read, "archived")
const store = new P.GrantStoreError({ code: "store_closed" })
const decodeRule = Schema.decodeUnknownSync(P.Rule)
const policy = Schema.encodeSync(P.Rule)(rule("allow"))

it("hydrates nested capability instances on request recovery", () => {
  expect(load(JSON.parse(JSON.stringify(record))).capability).toBeInstanceOf(C.Capability)
})
it("request metadata preserves structured arrays, null and false across JSON storage", () => {
  const meta = { reasons: [null, false, "draft"], details: { attempt: 1 } }
  expect(load(JSON.parse(JSON.stringify(wire(request({ meta }))))).meta).toEqual(meta)
})
it("an absent run id survives an encode and decode cycle", () => {
  expect(load(JSON.parse(JSON.stringify(wire(request())))).runId).toBeUndefined()
})
it("an empty run id is distinct from an absent run id", () => {
  expect(load(wire(request({ runId: "" }))).runId).toBe("")
})
it("two default request records have independent metadata containers", () => {
  const left = request()
  expect(request().meta).not.toBe(left.meta)
  expect(left.meta).toEqual({})
})
it("a request takes a top-level snapshot of replacement metadata", () => {
  const input: Record<string, unknown> = { keep: 1 }
  const req = request({ meta: input })
  delete input.keep
  input.added = 2
  expect(req.meta).toEqual({ keep: 1 })
})
it("journal ids preserve whitespace and normalization form", () => {
  const requestId = "  re\u0301view  "
  expect(load(wire(request({ requestId }))).requestId).toBe(requestId)
})
it("readers ignore an optional future annotation without dropping current fields", () => {
  const decoded = load({ ...record, annotation: "new" })
  expect(wire(decoded)).toEqual(record)
})
it("a stored denial reconstructs the original action and reason", () => {
  const data = Schema.encodeSync(P.PermissionDenied)(denial)
  expect(Schema.decodeUnknownSync(P.PermissionDenied)(JSON.parse(JSON.stringify(data)))).toMatchObject({
    reason: "archived",
    capability: read
  })
})
it("a tagged denial cannot be decoded as a pending request", () => {
  expect(() => load({ ...record, _tag: denial._tag })).toThrow()
})
it("the durable code and tag must describe the same outcome", () => {
  expect(() => load({ ...record, code: denial.code })).toThrow()
})
it("journal loading rejects a request whose effect tier was lost", () => {
  const { tier, ...incomplete } = record
  expect(() => load(incomplete)).toThrow()
})
it("a persisted request requires an exact action", () => {
  expect(() => load({ ...record, capability: { action: "fs:*", resource: "a" } })).toThrow()
})
it("a missing id cannot be inferred from the run id", () => {
  const { requestId, ...incomplete } = record
  expect(() => load(incomplete)).toThrow()
})
it("null metadata cannot be substituted for the request record", () => {
  expect(() => load({ ...record, meta: null })).toThrow()
})
it("a denial must retain a textual reason", () => {
  const data = Schema.encodeSync(P.PermissionDenied)(denial)
  expect(() => Schema.decodeUnknownSync(P.PermissionDenied)({ ...data, reason: 1 })).toThrow()
})
it("stored rules recover a pattern instance", () => {
  expect(decodeRule(policy).pattern).toBeInstanceOf(C.CapabilityPattern)
})
it("an unknown effect cannot silently become an ask decision", () => {
  expect(() => decodeRule({ ...policy, effect: "later" })).toThrow()
})
it("a partially recorded pattern cannot become a wildcard", () => {
  expect(() => decodeRule({ ...policy, pattern: { action: "fs:*" } })).toThrow()
})
it("empty rule resources are not replaced by global patterns", () => {
  expect(decodeRule({ ...policy, pattern: { action: "*", resource: "" } }).pattern.resource).toBe("")
})
it("a descriptor of zero survives platform projection", () => {
  expect(projected(denial, 0).reason).toMatchObject({ pathOrDescriptor: 0 })
})
it("a deliberately empty descriptor label is preserved", () => {
  expect(projected(store, "").reason).toMatchObject({ pathOrDescriptor: "" })
})
it("the operation's reported path can differ from the logical resource", () => {
  const p = projected(denial, "./readme.md")
  expect(p.reason).toMatchObject({ pathOrDescriptor: "./readme.md" })
  expect(Option.getOrThrow(P.fromPlatformError(p))).toMatchObject({ capability: { resource: "docs/readme.md" } })
})
it("the same request projected by two modules keeps one response identity", () => {
  const original = request()
  const other = P.toPlatformError({ module: "Archive", method: "inspect", error: original })
  expect(Option.getOrThrow(P.fromPlatformError(other))).toBe(restored(original))
})
it("the store error retains the exact underlying object on projection", () => {
  const cause = new Error("closed handle")
  const issue = new P.GrantStoreError({ code: "journal_failed", cause })
  expect(restored(issue)).toBe(issue)
  expect((restored(issue) as P.GrantStoreError).cause).toBe(cause)
})
it("a store message is optional even in unattended output", () => {
  expect(P.formatError(store)).toBe("grant store store_closed")
})
it("an empty optional store message does not leave a trailing separator", () => {
  expect(P.formatError(new P.GrantStoreError({ code: "duplicate_request", message: "" }))).toBe(
    "grant store duplicate_request"
  )
})
it("user-facing store diagnostics omit structured cause details", () => {
  const issue = new P.GrantStoreError({ code: "journal_failed", message: "offline", cause: new Error("transport") })
  expect(P.formatError(issue)).toBe("grant store journal_failed: offline")
})
it("request reports include the response key and exclude unrelated metadata", () => {
  const result = P.formatError(request({ runId: "run-only", meta: { note: "editor-only" } }))
  expect(result).toBe("permission_required: fs:read:docs/readme.md (tier sealed, request review-47)")
})
it("line breaks in the resource and denial reason are escaped independently", () => {
  const d = P.permissionDenied(C.make("fs:read", "one\r\ntwo"), "why\u2028next\u2029")
  expect(P.formatError(d)).toBe("permission_denied: fs:read:one\\r\\ntwo: why\\u2028next\\u2029")
})
it("literal backslashes and tabs on one line survive formatting", () => {
  expect(P.formatError(P.permissionDenied(read, "one\\two\tthree"))).toContain("one\\two\tthree")
})
it("a rendered projection cannot change the stored rejection reason", () => {
  const d = P.permissionDenied(read, "old\rnew")
  const platform = projected(d)
  expect(platform.reason).toMatchObject({ description: P.formatError(d) })
  expect(restored(d)).toMatchObject({ reason: "old\rnew" })
})
it("a store code remains distinct from a permission denial during recovery", () => {
  expect(() => Schema.decodeUnknownSync(P.GrantStoreErrorCode)(denial.code)).toThrow()
})
it("plain journal records retain their permission error discriminant", () => {
  expect(P.isPermissionError(JSON.parse(JSON.stringify(record)))).toBe(true)
})
it("an unrelated tagged outcome does not become a kernel failure through a matching code", () => {
  expect(P.isPermissionError({ _tag: "SaveFailed", code: "permission_required" })).toBe(false)
})
