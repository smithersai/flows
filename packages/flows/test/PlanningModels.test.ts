import { Schema } from "effect"
import { expect, it } from "vitest"
import { Flow, Graph, Plan } from "../src/index.ts"

const { Node } = Plan
const unit = Flow.make("models/number", { payload: {}, success: Schema.Number, body: () => Node.succeed(1) })
const masks = Array.from({ length: 8 }, (_, i) => i)
const labels = ["a", "b", "c"]
const names = (bits: number) => labels.filter((_, i) => bits & (1 << i))

it("the intersection model bounds every leaf for all three-level capability sets over three names", () => {
  for (const a of masks) {
    for (const b of masks) {
      for (const c of masks) {
        const leaf = unit.annotate(Flow.Capabilities, names(c))
        const middle = Flow.make("middle", { payload: {}, success: Schema.Number, body: () => leaf.call({}) }).annotate(
          Flow.Capabilities,
          names(b)
        )
        const top = Flow.make("top", { payload: {}, success: Schema.Number, body: () => middle.call({}) }).annotate(
          Flow.Capabilities,
          names(a)
        )
        const g = Graph.build(top, {})
        expect(Graph.nodes(g).map((n) => n.capabilities)).toEqual([names(a & b & c), names(a & b), names(a), names(a)])
      }
    }
  }
})

it("all pairs of two locations or no constraint and three invocation modes follow the isolation rule", () => {
  const locations = [undefined, "west", "east"]
  for (const a of locations) {
    for (const b of locations) {
      for (const mode of ["call", "child", "to"] as const) {
        const leaf = b === undefined ? unit : unit.annotate(Flow.Placement, b)
        const parent = Flow.make("locations", { payload: {}, success: Schema.Number, body: () => leaf[mode]({}) })
        const build = () => Graph.build(a === undefined ? parent : parent.annotate(Flow.Placement, a), {})
        if (mode === "call" && a !== undefined && b !== undefined && a !== b) expect(build).toThrow(/inline/)
        else expect(Graph.nodes(build())).toHaveLength(mode === "call" ? 3 : 2)
      }
    }
  }
})

it("all subsets of three projected fields reconstruct exactly their independent references", () => {
  for (const mask of masks) {
    const selected = names(mask)
    const tree = Node.succeed({ a: 1, b: 2, c: 3 }).pipe(
      Node.andThen((value) => Node.succeed(selected.map((name) => value[name as "a" | "b" | "c"])))
    )
    const inputs = Graph.drafts(Graph.build(tree)).find((d) => d.id === "root.then")?.material.inputs
    expect(inputs?.filter((i) => i._tag === "Ref")).toEqual(
      selected.map((name) => ({ _tag: "Ref", from: "root.andThen", path: [name] }))
    )
  }
})

it("each of the eight detached-continuation patterns reports exactly the broken members", () => {
  for (const mask of masks) {
    const members = labels.map((name, i) => {
      const source = Node.succeed(i)
      return [
        name,
        mask & (1 << i) ? source.pipe(Node.andThen((v) => Node.succeed(v))) : Node.andThen(source, Node.succeed(i))
      ] as const
    })
    const live = Node.all(Object.fromEntries(members))
    const graph = Graph.build(JSON.parse(JSON.stringify(live)) as typeof live)
    expect(Graph.diagnostics(graph).map((d) => d.node)).toEqual(names(mask).map((name) => "root.all." + name))
    if (mask === 0) expect(Graph.drafts(graph)).toHaveLength(10)
    else expect(() => Graph.drafts(graph)).toThrow()
  }
})

it("all four-stage map, sequence and branch pipelines satisfy the edge-count recurrence and dependency order", () => {
  for (let encoding = 0; encoding < 81; encoding++) {
    let code = encoding
    let tree: Plan.Node.Node<number> = Node.succeed(1)
    let nodes = 1
    let edges = 0
    for (let level = 0; level < 4; level++) {
      const op = code % 3
      code = Math.floor(code / 3)
      if (op === 0) {
        tree = Node.map(tree, (n) => n + 1)
        nodes++
        edges++
      }
      if (op === 1) {
        tree = Node.andThen(tree, Node.succeed(0))
        nodes += 2
        edges += 3
      }
      if (op === 2) {
        tree = tree.pipe(Node.branch({ if: (n) => n > 0, then: () => Node.succeed(1), else: () => Node.succeed(-1) }))
        nodes += 3
        edges += 5
      }
    }
    const graph = Graph.build(tree)
    const ids = Graph.nodes(graph).map((n) => n.id)
    expect(new Set(ids).size).toBe(nodes)
    expect(Graph.edges(graph)).toHaveLength(edges)
    for (const edge of Graph.edges(graph)) {
      expect(ids.indexOf(edge.from)).toBeGreaterThanOrEqual(0)
      expect(ids.indexOf(edge.from)).toBeLessThan(ids.indexOf(edge.to))
    }
  }
})
