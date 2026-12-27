import { Capability, CapabilityPattern, format } from "@smthrs/capability/Capability"
import { expect, it } from "vitest"
import * as Sets from "../src/CapabilitySet.ts"
import * as Events from "../src/GrantEvent.ts"
import { canonicalEnvelopePatterns, envelopeSignature } from "../src/GrantStore.ts"
import { a, allReads, b, pa, pattern, pb, read } from "./DecisionFixtures.ts"

const run = new Events.RunGrant({
  eventType: "flows.kernel.grant.run.v1",
  requestId: "q1",
  runId: "job",
  planDigest: "plan",
  capability: a,
  pattern: allReads,
  scope: "run",
  tier: "sealed"
})
const envelope = new Events.EnvelopeGrant({
  eventType: "flows.kernel.grant.envelope.v1",
  runId: "job",
  planDigest: "plan",
  patterns: [pb, pa, pb],
  scope: "run"
})
const wire = (event: Events.GrantEvent): Record<string, unknown> => {
  const result = Events.encode(event)
  if (result._tag === "Failure") throw new Error("could not encode grant")
  return JSON.parse(JSON.stringify(result.success)) as Record<string, unknown>
}
const decode = (input: unknown) => {
  const result = Events.decode(input)
  if (result._tag === "Failure") throw new Error("could not decode grant")
  return result.success
}
it("canonicalization keeps the first representative of equivalent pattern instances", () => {
  const copy = pattern(a)
  const result = canonicalEnvelopePatterns([copy, pa, pattern(a)])
  expect(result).toHaveLength(1)
  expect(result[0]).toBe(copy)
})

it("canonicalization sorts a frozen list without changing the source order", () => {
  const original = Object.freeze([pb, pa])
  const canonical = canonicalEnvelopePatterns(original)
  expect(original).toEqual([pb, pa])
  expect(canonical).toEqual([pa, pb])
  canonical.pop()
  expect(original).toHaveLength(2)
})

it("predicates sharing a resource keep separate actions", () => {
  const write = new CapabilityPattern({ action: "fs:write", resource: a.resource })
  expect(canonicalEnvelopePatterns([write, pa])).toEqual([pa, write])
})

it("an exact predicate remains part of a broader envelope's identity", () => {
  const both = envelopeSignature("job", "run", [allReads, pa])
  expect(both).not.toBe(envelopeSignature("job", "run", [allReads]))
  expect(canonicalEnvelopePatterns([allReads, pa])).toHaveLength(2)
})

it("signature serialization preserves quoted plan labels and formatted resources", () => {
  const plan = "revision \"v2\""
  const special = pattern(read("a, b.txt"))
  expect(JSON.parse(envelopeSignature(plan, "remembered", [special]))).toEqual({
    planDigest: plan,
    scope: "remembered",
    patterns: [format(special)]
  })
})

it("canonical order uses code units instead of locale display order", () => {
  const values = ["é", "a", "Z"].map((label) => pattern(read(label)))
  expect(canonicalEnvelopePatterns(values).map((p) => p.resource)).toEqual(["/work/Z", "/work/a", "/work/é"])
})

it("a normalized set owns its group independently of caller list mutation", () => {
  const group = [pa, pb]
  const set = Sets.fromPatterns(group)
  group.splice(0, 2, allReads)
  expect(set.groups).toEqual([[pa, pb]])
  expect(Sets.allows(set, read("c"))).toBe(false)
})

it("intersected representations freeze both levels of the group collection", () => {
  const set = Sets.intersect(Sets.fromPatterns([pa]), Sets.fromPatterns([pb]))
  expect(Object.isFrozen(set)).toBe(true)
  expect(Object.isFrozen(set.groups)).toBe(true)
  expect(set.groups.every((group) => Object.isFrozen(group))).toBe(true)
})

it("structural equality keeps distinct descriptions with the same covered examples", () => {
  const base = Sets.fromPatterns([allReads])
  const redundant = Sets.fromPatterns([pa, allReads])
  for (const item of [a, b]) expect(Sets.allows(base, item)).toBe(Sets.allows(redundant, item))
  expect(Sets.equals(base, redundant)).toBe(false)
})

it("an intersection preserves overlapping groups instead of synthesizing a new group", () => {
  const pc = pattern(read("c"))
  const result = Sets.intersect(Sets.fromPatterns([pa, pb]), Sets.fromPatterns([pb, pc]))
  expect(result.groups).toEqual([[pa, pb], [pb, pc]])
  expect([a, b, read("c")].map((c) => Sets.allows(result, c))).toEqual([false, true, false])
})

it("decoding JSON restores the event and nested capability model classes", () => {
  const decoded = decode(wire(run))
  expect(decoded).toBeInstanceOf(Events.RunGrant)
  if (!(decoded instanceof Events.RunGrant)) throw new Error("expected run decision")
  expect(decoded.capability).toBeInstanceOf(Capability)
  expect(decoded.pattern).toBeInstanceOf(CapabilityPattern)
})

it("encoding a run decision retains distinct requested and selected resources", () => {
  const result = wire(run)
  expect(result).toMatchObject({
    eventType: "flows.kernel.grant.run.v1",
    capability: { resource: a.resource },
    pattern: { resource: allReads.resource },
    scope: "run",
    requestId: "q1"
  })
  expect(result).not.toHaveProperty("patterns")
})

it("a run decision requires the plan identity on its durable wire form", () => {
  const input = wire(run)
  delete input.planDigest
  expect(Events.decode(input)._tag).toBe("Failure")
})

it("a request event requires its request id even when a run identity is supplied", () => {
  const input = wire(run)
  delete input.requestId
  expect(Events.decode(input)._tag).toBe("Failure")
})

it("envelope decoding rejects a collection containing a partial pattern", () => {
  const input = wire(envelope)
  expect(Events.decode({ ...input, patterns: [pa, { action: "fs:read" }] })._tag).toBe("Failure")
})

it("the event codec preserves the recorded envelope order independently of store normalization", () => {
  const decoded = decode(wire(envelope))
  expect(decoded).toMatchObject({ patterns: [pb, pa, pb], scope: "run" })
})

it("a one-call audit record can omit the plan without serializing a null placeholder", () => {
  const once = new Events.OnceGrant({
    eventType: "flows.kernel.grant.once.v1",
    requestId: "once",
    scope: "once",
    runId: "",
    capability: a,
    pattern: pa,
    tier: "sealed"
  })
  const json = wire(once)
  expect(json).not.toHaveProperty("planDigest")
  expect(decode(json)).toBeInstanceOf(Events.OnceGrant)
  expect(Events.decode({ ...json, planDigest: null })._tag).toBe("Failure")
})

it("a request cannot contain the bulk pattern list as an additional field", () => {
  expect(Events.decode({ ...wire(run), patterns: [] })._tag).toBe("Failure")
})

it("the grant event tag is required even when the versioned event type is present", () => {
  const input = wire(run)
  delete input._tag
  expect(Events.decode(input)._tag).toBe("Failure")
})

it("encoding and decoding keeps denied and granted one-call outcomes distinct", () => {
  const common = {
    requestId: "request",
    runId: "job",
    capability: a,
    pattern: pa,
    scope: "once",
    tier: "sealed"
  } as const
  const denied = wire(new Events.DeniedGrant({ ...common, eventType: "flows.kernel.grant.denied.v1" }))
  const allowed = wire(new Events.OnceGrant({ ...common, eventType: "flows.kernel.grant.once.v1" }))
  expect(denied._tag).not.toBe(allowed._tag)
  expect(decode(denied)).toBeInstanceOf(Events.DeniedGrant)
  expect(decode(allowed)).toBeInstanceOf(Events.OnceGrant)
})
