import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as KeyMaterial from "../src/KeyMaterial.ts"
import * as Plan from "../src/Plan.ts"
import { grow, literal, node, pending, plan, ref } from "./PlanCases.ts"

describe("material input semantics", () => {
  const dependencies = (...inputs: KeyMaterial.InputRef[]) =>
    KeyMaterial.dependencies(node("consumer", 1, { inputs }).material)

  it("deduplicates pending and projected references by producer id in first-use order", () => {
    expect(dependencies(pending("z"), ref("a"), ref("z", "child"), pending("a"), pending("b"))).toEqual(["z", "a", "b"])
  })

  it("does not inspect reference-like objects inside literal data", () => {
    expect(dependencies(literal({ nested: [ref("unused")] }), literal(pending("unused")), pending("real"))).toEqual([
      "real"
    ])
  })

  it("distinguishes a dotted node id from a projection onto the same spelling", () => {
    expect(dependencies(ref("a", "b"), pending("a.b"))).toEqual(["a", "a.b"])
  })

  it("does not enumerate literal payloads to collect dependencies", () => {
    const data = {
      get name(): string {
        throw new Error("unexpected inspection")
      }
    }
    expect(dependencies(literal(data), ref("other"))).toEqual(["other"])
  })

  it("a fresh dependency list cannot modify subsequent reads", () => {
    const material = node("consumer", 1, { inputs: [ref("first")] }).material
    const ids = KeyMaterial.dependencies(material)
    Array.prototype.push.call(ids, "local-only")
    expect(KeyMaterial.dependencies(material)).toEqual(["first"])
    expect(material.inputs).toEqual([ref("first")])
  })

  it("requires a nonempty source id for pending values", () => {
    expect(Schema.is(KeyMaterial.InputRef)(pending(""))).toBe(false)
  })

  it("distinguishes the root projection from an omitted path", () => {
    const valid = Schema.is(KeyMaterial.InputRef)
    expect(valid(ref("source"))).toBe(true)
    expect(valid({ _tag: "Ref", from: "source" })).toBe(false)
  })

  it("array projections use string indices on the wire", () => {
    const valid = Schema.is(KeyMaterial.InputRef)
    expect(valid(ref("rows", "0", "name"))).toBe(true)
    expect(valid({ _tag: "Ref", from: "rows", path: [0, "name"] })).toBe(false)
  })

  it("empty strings are representable as object property names", () => {
    const input = ref("object", "", "nested")
    expect(Schema.decodeUnknownSync(KeyMaterial.InputRef)(input)).toEqual(input)
  })

  it("accepts a literal null without converting it to an absent input", () => {
    const input = literal(null)
    expect(Schema.decodeUnknownSync(KeyMaterial.InputRef)(input)).toEqual(input)
  })

  it("rejects unrecognized material versions at the persistence boundary", () => {
    expect(Schema.is(KeyMaterial.KeyMaterial)({ ...node("x").material, version: "future" })).toBe(false)
  })

  it("requires omission for deterministic material and true for nondeterminism", () => {
    const valid = Schema.is(KeyMaterial.KeyMaterial)
    const material = node("x").material
    expect(valid(material)).toBe(true)
    expect(valid({ ...material, nondeterministic: true })).toBe(true)
    expect(valid({ ...material, nondeterministic: false })).toBe(false)
  })
})

describe("persisted scheduling constraints", () => {
  const accepts = (changes: Record<string, unknown>) => Schema.is(Plan.PlanNode)({ ...node("item"), ...changes })

  it("accepts negative integer priorities but refuses fractional order", () => {
    expect(accepts({ priority: -2 })).toBe(true)
    expect(accepts({ priority: 1.5 })).toBe(false)
  })

  it("requires a whole generation number even on a nested plan row", () => {
    expect(Schema.is(Plan.Plan)(plan({ ...node("x"), generation: 1.25 }))).toBe(false)
  })

  it("rejects an empty id in the dependency list", () => {
    expect(accepts({ dependsOn: ["source", ""] })).toBe(false)
  })

  it("separates scheduled node kind from material execution kind", () => {
    expect(accepts({ kind: "agent" })).toBe(true)
    expect(accepts({ kind: "sealed" })).toBe(false)
    expect(accepts({ material: { ...node("x").material, kind: "step" } })).toBe(false)
  })

  it("does not accept a plan-time strategy as a runtime response", () => {
    expect(accepts({ strategy: "lane", runtime: "stop-merge" })).toBe(true)
    expect(accepts({ strategy: "lane", runtime: "serialize" })).toBe(false)
  })

  it("conflict annotations must identify the other writer", () => {
    const conflict = { with: "", strategy: "serialize", runtime: "delay-rebase", paths: ["out"] }
    expect(accepts({ conflicts: [conflict] })).toBe(false)
  })

  it("reads legacy effects without introducing a removes member", () => {
    const effects = { reads: [], writes: [], boundaryMode: "expected" }
    const decoded = Schema.decodeUnknownSync(Plan.NodeEffects)(effects)
    expect(Object.hasOwn(decoded, "removes")).toBe(false)
    expect(decoded.boundaryMode).toBe("expected")
  })

  it("restricts a removal to path strings rather than write declarations", () => {
    const effects = { ...node("x").effects, removes: [{ _tag: "Glob", include: ["stale/*"] }] }
    expect(Schema.is(Plan.NodeEffects)(effects)).toBe(false)
  })

  it("a tree artifact belongs to writes and cannot be used as a read entry", () => {
    const tree = { _tag: "TreeArtifact", path: "build" }
    const effects = node("x").effects
    expect(accepts({ effects: { ...effects, writes: [tree] } })).toBe(true)
    expect(accepts({ effects: { ...effects, reads: [tree] } })).toBe(false)
  })

  it("enforces effect boundary mode inside a persisted plan", () => {
    expect(accepts({ effects: { ...node("x").effects, boundaryMode: "ignore" } })).toBe(false)
  })

  it("keeps each capability a string instead of coercing an object to text", () => {
    expect(accepts({ material: { ...node("x").material, capabilities: [{ name: "cache" }] } })).toBe(false)
  })
})

describe("generation selection", () => {
  it("generation zero includes every initially recorded step", () => {
    const base = plan(node("z"), node("a"))
    expect(Plan.generationNodes(base)).toEqual(base.nodes)
  })

  it("filters by row generation rather than assuming a contiguous suffix", () => {
    const current = { ...node("recent"), generation: 1 }
    const mixed = { ...plan(current, node("earlier")), generation: 1 }
    expect(Plan.generationNodes(mixed)).toEqual([current])
  })

  it("an empty generation does not re-emit nodes from its predecessor", () => {
    expect(Plan.generationNodes(grow(plan(node("base"))))).toEqual([])
  })

  it("retains declaration order for multiple additions following several generations", () => {
    const next = grow(grow(plan(node("initial")), node("first")), node("z"), node("a"))
    expect(Plan.generationNodes(next).map((n) => n.id)).toEqual(["z", "a"])
  })
})
