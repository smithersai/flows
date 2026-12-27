import { describe, expect, it } from "vitest"
import * as KeyMaterial from "../src/KeyMaterial.ts"
import * as Plan from "../src/Plan.ts"
import { diff } from "../src/PlanDiff.ts"
import { grow, key, literal, node, pending, plan, ref } from "./PlanCases.ts"

type Material = Partial<KeyMaterial.KeyMaterial>

const changed = (before: Material, after: Material) =>
  diff(plan(node("work", 1, before)), plan(node("work", 2, after))).rekeyed[0]!.changed

describe("ordered plan reports", () => {
  it("classifies the first snapshot in recorded order even when several steps share a key", () => {
    const next = plan(node("z"), node("a"), node("m"))
    expect(diff(plan(), next)).toEqual({ added: ["z", "a", "m"], removed: [], rekeyed: [], unchanged: [] })
  })

  it("keeps removed ids in previous order and survivors in next order", () => {
    const previous = plan(node("z"), node("x"), node("a"), node("y"))
    const result = diff(previous, plan(node("y"), node("x")))
    expect(result.removed).toEqual(["z", "a"])
    expect(result.unchanged).toEqual(["y", "x"])
  })

  it("a renamed id is an addition and removal even if it carries the old key", () => {
    const old = node("before")
    const next = { ...old, id: "after" }
    expect(diff(plan(old), plan(next))).toEqual({ added: ["after"], removed: ["before"], rekeyed: [], unchanged: [] })
  })

  it("keeps distinct ids whose names contain dots and slashes", () => {
    const result = diff(plan(node("build.a"), node("build/a")), plan(node("build/a", 2), node("build.a")))
    expect(result.unchanged).toEqual(["build.a"])
    expect(result.rekeyed.map((r) => r.id)).toEqual(["build/a"])
  })

  it("uses case-sensitive identity for named steps", () => {
    const result = diff(plan(node("Publish")), plan(node("publish")))
    expect([result.removed, result.added]).toEqual([["Publish"], ["publish"]])
  })

  it("reports each direction of a key swap without pairing unrelated ids", () => {
    const before = plan(node("a", 1), node("b", 2))
    const after = plan(node("b", 1), node("a", 2))
    expect(diff(before, after).rekeyed).toEqual([
      { id: "b", from: key(2), to: key(1), changed: [] },
      { id: "a", from: key(1), to: key(2), changed: [] }
    ])
  })

  it("preserves the declaration order of interleaved changes within each category", () => {
    const old = plan(node("a"), node("b"), node("c"), node("d"))
    const next = plan(node("d", 2), node("z"), node("a"), node("c", 2), node("m"), node("b"))
    const result = diff(old, next)
    expect(result.added).toEqual(["z", "m"])
    expect(result.unchanged).toEqual(["a", "b"])
    expect(result.rekeyed.map((entry) => entry.id)).toEqual(["d", "c"])
  })

  it("an unchanged key wins over a representation change in the material", () => {
    const old = node("a")
    const next = node("a", 1, { body: { label: "renamed" } })
    expect(diff(plan(old), plan(next)).unchanged).toEqual(["a"])
  })

  it("changes to scheduling metadata do not invent field attribution", () => {
    const after: Plan.PlanNode = {
      ...node("a", 2),
      runtime: "stop-merge",
      strategy: "lane",
      generation: 1,
      priority: 100,
      conflicts: [{ with: "b", paths: ["x"], strategy: "lane", runtime: "stop-merge" }]
    }
    expect(diff(plan(node("a")), plan(after)).rekeyed[0]?.changed).toEqual([])
  })

  it("a key-only revision still reports both endpoints", () => {
    const result = diff(plan(node("compile", 7)), plan(node("compile", 11)))
    expect(result.rekeyed).toEqual([{ id: "compile", from: key(7), to: key(11), changed: [] }])
  })

  it("an append-only generation compares as additions while retaining old ids", () => {
    const original = plan(node("root"))
    const next = grow(original, node("b", 3, { inputs: [pending("root")] }), node("a"))
    expect(diff(original, next)).toEqual({ added: ["b", "a"], unchanged: ["root"], removed: [], rekeyed: [] })
  })
})

describe("field attribution", () => {
  it("finds removed trailing inputs after the shorter list ends", () => {
    expect(changed({ inputs: [literal(0), literal(1), literal(2)] }, { inputs: [literal(0)] }))
      .toEqual(["input[1]", "input[2]"])
  })

  it("insertion in the middle shifts every later input slot", () => {
    expect(changed({ inputs: [literal(0), literal(2)] }, { inputs: [literal(0), literal(1), literal(2)] }))
      .toEqual(["input[1]", "input[2]"])
  })

  it("labels a changed projection even when its producer stays fixed", () => {
    expect(changed({ inputs: [ref("a", "item", "x")] }, { inputs: [ref("a", "item", "y")] }))
      .toEqual(["input[0]"])
  })

  it("does not flatten dotted projection segments", () => {
    expect(changed({ inputs: [ref("a", "item.x")] }, { inputs: [ref("a", "item", "x")] }))
      .toEqual(["input[0]"])
  })

  it("switching from pending to a root projection is a declaration change", () => {
    expect(changed({ inputs: [pending("a")] }, { inputs: [ref("a")] })).toEqual(["input[0]"])
  })

  it("literal type changes are visible even for equal display text", () => {
    expect(changed({ inputs: [literal(1), literal(false)] }, { inputs: [literal("1"), literal("false")] }))
      .toEqual(["input[0]", "input[1]"])
  })

  it("compares record members recursively when another field forces a new key", () => {
    const before = { body: [{ a: null, b: { y: 2, x: 1 } }] }
    const after = { body: [{ b: { x: 1, y: 2 }, a: null }], layers: ["test"] }
    expect(changed(before, after)).toEqual(["layers"])
  })

  it("compares arrays positionally inside literal inputs", () => {
    expect(changed({ inputs: [literal({ ids: [1, 2] })] }, { inputs: [literal({ ids: [2, 1] })] })).toEqual([
      "input[0]"
    ])
  })

  it("a key with punctuation remains distinct from a nested object", () => {
    expect(changed({ body: { "x.y": 1 } }, { body: { x: { y: 1 } } })).toEqual(["body"])
  })

  it("placement absence and explicit null remain distinguishable", () => {
    expect(changed({}, { placement: null })).toEqual(["placement"])
  })

  it("removing nondeterminism is visible when the next declaration omits it", () => {
    expect(changed({ nondeterministic: true }, {})).toEqual(["nondeterministic"])
  })

  it("attribution separates material effects from scheduler path declarations", () => {
    const old = node("x", 1, { effects: { writes: ["out"] } })
    const next = { ...node("x", 2, { effects: old.material.effects }), effects: { ...old.effects, writes: ["new"] } }
    expect(diff(plan(old), plan(next)).rekeyed[0]?.changed).toEqual([])
  })

  it("keeps numbered input labels in numeric order past the first ten positions", () => {
    const inputs = Array.from({ length: 12 }, (_, i) => literal(i))
    const edited = inputs.map((input, i) => i === 2 || i === 10 ? literal(-1) : input)
    expect(changed({ inputs }, { inputs: edited })).toEqual(["input[2]", "input[10]"])
  })
})

describe("dependency attribution", () => {
  const editedSource = (inputs: ReadonlyArray<KeyMaterial.InputRef>) => {
    const before = plan(node("consumer", 1, { inputs }), node("source", 2))
    const after = plan(node("consumer", 3, { inputs }), node("source", 4, { body: "v2" }))
    return diff(before, after).rekeyed[0]!.changed
  }

  it("resolves a rekeyed dependency even when recorded after its consumer", () => {
    expect(editedSource([ref("source", "result")])).toEqual(["input[0]"])
  })

  it("attributes each use rather than collapsing repeated projections to one edge", () => {
    expect(editedSource([pending("source"), literal(1), ref("source", "payload"), ref("source", "payload")]))
      .toEqual(["input[0]", "input[2]", "input[3]"])
  })

  it("a literal shaped like a reference stays inert", () => {
    expect(editedSource([literal(pending("source"))])).toEqual([])
  })

  it("a changed projection and changed producer yield only one label for the slot", () => {
    const before = plan(node("a"), node("b", 1, { inputs: [ref("a", "x")] }))
    const after = plan(node("a", 2), node("b", 2, { inputs: [ref("a", "y")] }))
    expect(diff(before, after).rekeyed[1]?.changed).toEqual(["input[0]"])
  })

  it("does not attribute an ordering-only dependency as a material input", () => {
    const before = plan(node("a"), { ...node("b"), dependsOn: ["a"] })
    const after = plan(node("a", 2), { ...node("b", 2), dependsOn: ["a"] })
    expect(diff(before, after).rekeyed[1]?.changed).toEqual([])
  })

  it("combines edits and propagated references while skipping unaffected producers", () => {
    const inputs = [ref("a"), ref("b"), pending("c"), literal(1)]
    const before = plan(node("a"), node("b"), node("c"), node("d", 1, { inputs }))
    const after = plan(
      node("a", 2),
      node("b"),
      node("c", 2),
      node("d", 2, {
        inputs: [...inputs.slice(0, 3), literal(2)],
        placement: "local"
      })
    )
    expect(diff(before, after).rekeyed.at(-1)?.changed).toEqual(["placement", "input[0]", "input[2]", "input[3]"])
  })

  it("does not force a report on a consumer with an unchanged key", () => {
    const consumer = node("b", 5, { inputs: [ref("a")] })
    expect(diff(plan(node("a"), consumer), plan(node("a", 2), consumer)).unchanged).toEqual(["b"])
  })
})
