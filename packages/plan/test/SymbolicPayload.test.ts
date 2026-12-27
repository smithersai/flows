import { describe, expect, it } from "vitest"
import * as Node from "../src/Node.ts"
import * as Planned from "../src/Planned.ts"

const source = () =>
  Planned.make<{
    records: ReadonlyArray<{ label: string }>
    subject: { result: number; nested: { value: string } }
    "subject.result": number
  }>("build")

function payload(value: unknown): unknown {
  const ast = Node.succeed(value).ast
  if (ast._tag !== "Succeed") throw new Error("Expected a literal node")
  return ast.value
}

describe("projection paths", () => {
  it("sibling projections do not extend each other's paths", () => {
    const parent = source().subject
    const first = parent.nested.value
    const second = parent.result
    expect(Planned.reference(parent)?.path).toEqual(["subject"])
    expect(Planned.reference(first)?.path).toEqual(["subject", "nested", "value"])
    expect(Planned.reference(second)?.path).toEqual(["subject", "result"])
  })

  it("keeps a literal dotted member distinct from nested access", () => {
    const value = source()
    expect(Planned.reference(value["subject.result"])?.path).toEqual(["subject.result"])
    expect(Planned.reference(value.subject.result)?.path).toEqual(["subject", "result"])
  })

  it("array length stays symbolic", () => {
    expect(Planned.reference(source().records.length)).toEqual({ node: "build", path: ["records", "length"] })
  })

  it("Promise resolution returns the original projection without evaluating it", async () => {
    const value = source().subject.nested
    const result = await Promise.resolve(value)
    expect(result === value).toBe(true)
    expect(Planned.reference(result)?.path).toEqual(["subject", "nested"])
  })

  it("a failed coercion retains the full array projection in the build error", () => {
    const field = source().records[3]!.label
    expect(() => Number(field)).toThrow(expect.objectContaining({
      code: "planned_value_computed",
      node: "build",
      path: ["records", "3", "label"]
    }))
  })

  it("object spread identifies the exact nested object that would be enumerated", () => {
    const value = source()
    expect(() => ({ ...value.subject.nested })).toThrow(expect.objectContaining({
      path: ["subject", "nested"],
      message: expect.stringContaining("property enumeration")
    }))
  })

  it("failure to enumerate does not poison later symbolic projections", () => {
    const value = source().subject
    expect(() => Object.keys(value)).toThrow()
    expect(Planned.reference(value.result)?.path).toEqual(["subject", "result"])
  })

  it("a rehydrated reference record is ordinary data rather than a live placeholder", () => {
    const serialized = JSON.stringify(payload(source().subject))
    const restored: unknown = JSON.parse(serialized)
    expect(Planned.isPlanned(restored)).toBe(false)
    expect(Planned.reference(restored)).toBeUndefined()
    expect(restored).toEqual({ _tag: "PlannedReference", node: "build", path: ["subject"] })
  })
})

describe("literal snapshots", () => {
  it("captures a nested object before the caller mutates its fields", () => {
    const input = { result: { labels: ["first"] } }
    const snapshot = payload(input)
    input.result.labels[0] = "edited"
    input.result.labels.push("second")
    expect(snapshot).toEqual({ result: { labels: ["first"] } })
  })

  it("different node constructions take independent snapshots of a shared input", () => {
    const data = [{ state: "draft" }]
    const earlier = payload(data)
    data[0]!.state = "published"
    const later = payload(data)
    expect(earlier).toEqual([{ state: "draft" }])
    expect(later).toEqual([{ state: "published" }])
  })

  it("serializes a reference embedded in an array without touching neighboring scalar types", () => {
    const result = payload([null, false, 0, source().records[1]!.label, ""])
    expect(result).toEqual([null, false, 0, {
      _tag: "PlannedReference",
      node: "build",
      path: ["records", "1", "label"]
    }, ""])
  })

  it("copies projection paths instead of sharing the live reference array", () => {
    const field = source().subject.result
    const recorded = payload(field) as Planned.Reference
    expect(recorded.path).toEqual(["subject", "result"])
    expect(recorded.path).not.toBe(Planned.reference(field)?.path)
  })

  it("ignores non-enumerable metadata without invoking the getter", () => {
    const input = Object.defineProperty({ label: "yes" }, "hidden", {
      get() {
        throw new Error("metadata evaluated")
      }
    })
    expect(payload(input)).toEqual({ label: "yes" })
  })

  it("captures inherited methods neither as fields nor prototype state", () => {
    class Item {
      name = "record"
      describe() {
        return this.name
      }
    }
    const snapshot = payload(new Item())
    expect(snapshot).toEqual({ name: "record" })
    expect(Object.getPrototypeOf(snapshot as object)).toBeNull()
  })

  it("clones a shared object once across both array and object paths", () => {
    const shared = { label: source().subject.result }
    const snapshot = payload({ direct: shared, list: [shared] }) as { direct: object; list: object[] }
    expect(snapshot.direct).toBe(snapshot.list[0])
    expect(snapshot.direct).not.toBe(shared)
    expect(snapshot.direct).toEqual({ label: { _tag: "PlannedReference", node: "build", path: ["subject", "result"] } })
  })

  it("recognizes an unsupported built-in behind several ordinary containers", () => {
    expect(() => Node.actionCall({}, "persist", { rows: [{ meta: new Map() }] })).toThrow(TypeError)
  })
})

describe("call graph ownership", () => {
  it("equal action names do not merge their live declarations", () => {
    const a = { revision: 1 }
    const b = { revision: 2 }
    const first = Node.actionCall(a, "save", null).ast
    const second = Node.actionCall(b, "save", null).ast
    if (first._tag !== "ActionCall" || second._tag !== "ActionCall") throw new Error("Expected action calls")
    expect(first).toEqual(second)
    expect(Node.declaration(first)).toBe(a)
    expect(Node.declaration(second)).toBe(b)
  })

  it("serialization drops the live declaration while retaining the handoff target", () => {
    const live = {
      run: () => {
        throw new Error("plan execution")
      }
    }
    const ast = Node.flowCall(live, "child", "handoff", { id: 1 }).ast
    const restored = JSON.parse(JSON.stringify(ast)) as Node.Ast
    if (restored._tag !== "FlowCall") throw new Error("Expected flow call")
    expect(restored).toEqual({ _tag: "FlowCall", mode: "handoff", flow: "child", payload: { id: 1 } })
    expect(Node.declaration(restored)).toBeUndefined()
  })

  it("an assembled graph retains the original child after the input record changes", () => {
    const inputs = { child: Node.succeed(1) }
    const graph = Node.all(inputs)
    inputs.child = Node.succeed(2)
    expect(graph.ast).toEqual({ _tag: "All", nodes: { child: { _tag: "Succeed", value: 1 } } })
  })

  it("a shared call keeps its declaration at both positions in a named fan-out", () => {
    const declaration = { name: "publish" }
    const call = Node.actionCall(declaration, "publish", source().subject)
    const graph = Node.all({ one: call, two: call }).ast
    if (graph._tag !== "All") throw new Error("Expected fan-out")
    const left = graph.nodes["one"]
    const right = graph.nodes["two"]
    if (left?._tag !== "ActionCall" || right?._tag !== "ActionCall") throw new Error("Expected action calls")
    expect(Node.declaration(left)).toBe(declaration)
    expect(Node.declaration(right)).toBe(declaration)
  })

  it("an empty fan-out is serializable and has no hidden child", () => {
    expect(JSON.parse(JSON.stringify(Node.all({}).ast))).toEqual({ _tag: "All", nodes: {} })
  })

  it("an invalid nested group names the member within its own scope", () => {
    expect(() => Node.all({ group: Node.all({ ok: Node.succeed(1), missing: null as unknown as Node.Any }) }))
      .toThrow(expect.objectContaining({ code: "invalid_all_member", node: "missing" }))
  })
})
