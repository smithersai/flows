import { describe, expect, it } from "vitest"
import { Effects, Flow, Graph, Node, Placement } from "../src/index.ts"

type Policy = Effects.Declaration["onConflict"]
const write = (onConflict: Policy = "serialize", ...writes: string[]) =>
  Effects.make({
    mode: "hermetic",
    reads: [],
    writes: writes.length ? writes : ["out"],
    onConflict
  })
const job = (policy: Policy = "serialize", ...paths: string[]) => Node.dynamic({ effects: write(policy, ...paths) })
const pair = (a: Node.Any, b: Node.Any) => Graph.build(Node.all({ a, b }))
const merge = (graph: Graph.Graph) => Graph.nodes(graph).find((n) => n.kind === "LaneMerge")
const local = Placement.local()
const remote = Placement.remote({ target: "east" })

describe("Planner traversal", () => {
  it("represents an empty parallel group as a dependency-free result", () => {
    const graph = Graph.build(Node.all({}))
    expect(Graph.nodes(graph)).toMatchObject([{ kind: "All", dependencies: [] }])
    expect(Graph.edges(graph)).toEqual([])
  })
  it("plans shared AST occurrences independently", () => {
    const shared = job("fail")
    expect(Graph.conflicts(pair(shared, shared))).toMatchObject([{ nodes: ["root.all.a", "root.all.b"] }])
  })
  it("rejects a non-node callback result at its nested sequence location", () => {
    const bad = Node.andThen(Node.succeed(1), () => 42 as never)
    expect(() => Graph.build(Node.all({ bad }))).toThrow(
      expect.objectContaining({ code: "invalid_continuation", member: "root.all.bad" })
    )
  })
  it("retains deferred builders through multiple annotation copies", () => {
    let calls = 0
    const seq = Node.succeed(0).pipe(
      Node.andThen(() => {
        calls++
        return Node.dynamic({})
      }),
      Node.within(local),
      Node.lane({ id: "a" }),
      Node.withEffects(write())
    )
    expect(Graph.nodes(Graph.build(seq))).toContainEqual(
      expect.objectContaining({
        id: "root.then",
        kind: "Dynamic",
        placement: local,
        lane: { id: "a" },
        effectiveEffects: write()
      })
    )
    expect(calls).toBe(1)
  })
  it("rebuilds continuations independently on subsequent plans", () => {
    let builds = 0
    const seq = Node.andThen(Node.succeed(1), () => Node.succeed(++builds))
    Graph.build(seq)
    Graph.build(seq)
    expect(builds).toBe(2)
  })
  it("keeps failures raised by user builders intact", () => {
    const error = new Error("unavailable definition")
    const seq = Node.andThen(Node.succeed(1), () => {
      throw error
    })
    expect(() => Graph.build(seq)).toThrow(error)
  })
  it("uses the anonymous missing body diagnostic for direct plans", () => {
    expect(() => Graph.build(Flow.make({}))).toThrow("Cannot build a flow without a body")
  })
  it("does not expand registered tools as work", () => {
    const flow = Flow.make({ flows: [Flow.make({ name: "tool" }), "deferred"] })
    expect(Graph.nodes(Graph.build(flow)).map((n) => n.kind)).toEqual(["Dynamic"])
  })
})

describe("Execution context", () => {
  it("limits placement projection to assigned subtrees", () => {
    const graph = pair(Node.within(Node.map(Node.succeed(1), String), local), Node.succeed(2))
    expect(Graph.placements(graph)).toEqual([{ nodeId: "root.all.a", placement: local }, {
      nodeId: "root.all.a.map",
      placement: local
    }])
  })
  it("lets the callee select a distinct site from the call wrapper", () => {
    const child = Flow.make({ model: "small" }).pipe(Flow.within(remote))
    const graph = Graph.build(Node.within(child(undefined), local))
    expect(Graph.placements(graph)).toEqual([{ nodeId: "root", placement: local }, {
      nodeId: "root.flow",
      placement: remote
    }])
  })
  it("preserves the enclosing lane for siblings of a reassigned child", () => {
    const group = Node.all({ x: Node.lane(job("serialize", "a"), { id: "inner" }), y: job("serialize", "b") })
    const graph = Graph.build(Node.lane(group, { id: "outer", landing: "manual" }))
    expect(Graph.nodes(graph).map((n) => n.lane)).toEqual([{ id: "outer", landing: "manual" }, { id: "inner" }, {
      id: "outer",
      landing: "manual"
    }])
  })
  it("exposes normalized root capabilities to layer resolution", () => {
    const requests: Graph.LayerRequest[] = []
    Graph.build(
      Flow.make({ model: "writer", effects: write(), capabilities: ["z", "a", "z"] }).pipe(Flow.within(remote)),
      undefined,
      {
        resolveLayers: (r) => {
          requests.push(r)
          return []
        }
      }
    )
    expect(requests).toEqual([{
      nodeId: "root",
      kind: "Dynamic",
      model: "writer",
      effects: write(),
      capabilities: ["a", "z"],
      placement: remote
    }])
  })
  it("does not attach a child model to the layer request for a grouping node", () => {
    const requests: Graph.LayerRequest[] = []
    Graph.build(Node.all({ task: Node.dynamic({ model: "worker" }) }), undefined, {
      resolveLayers: (r) => {
        requests.push(r)
        return []
      }
    })
    expect(requests.find((r) => r.kind === "All")?.model).toBeUndefined()
    expect(requests.map((r) => r.kind).sort()).toEqual(["All", "Dynamic"])
  })
  it("propagates layer resolution failures without building a partial plan", () => {
    expect(() =>
      Graph.build(job(), undefined, {
        resolveLayers: () => {
          throw new Error("unknown layer")
        }
      })
    ).toThrow("unknown layer")
  })
  it("does not restore a discarded capability at a deeper call", () => {
    const leaf = Flow.make({ model: "small", capabilities: ["a", "b"] })
    const mid = Flow.make({ body: () => leaf(undefined), capabilities: ["a"] })
    const graph = Graph.build(Flow.make({ body: () => mid(undefined), capabilities: ["b", "a"] }))
    expect(Graph.nodes(graph).map((n) => n.capabilities)).toEqual([["a", "b"], ["a"], ["a"]])
  })
  it("does not infer caller capabilities from a standalone call", () => {
    const flow = Flow.make({ model: "smart", capabilities: ["read"] })
    expect(Graph.nodes(Graph.build(flow(undefined))).map((n) => n.capabilities)).toEqual([[], []])
  })
})

describe("Effective scope", () => {
  it("leaves pure nodes without inherited work effects", () => {
    const graph = Graph.build(Flow.make({ body: () => Node.succeed(0), effects: write() }))
    expect(Graph.effects(graph)).toEqual([])
  })
  it("prioritizes work annotations over inline declarations", () => {
    const override = write("fail", "docs")
    expect(Graph.effects(Graph.build(Node.withEffects(job(), override)))).toEqual([{
      nodeId: "root",
      declared: override,
      effective: override
    }])
  })
  it("uses an annotated call as fallback scope when the callee omits effects", () => {
    const call = Flow.make({ model: "small" })(undefined)
    expect(Graph.effects(Graph.build(Node.withEffects(call, write())))).toEqual([
      { nodeId: "root", declared: write(), effective: undefined },
      { nodeId: "root.flow", declared: undefined, effective: write() }
    ])
  })
  it("prefers the callee declaration for its body even on a decorated call", () => {
    const call = Flow.make({ model: "small", effects: write() })(undefined)
    const graph = Graph.build(Node.withEffects(call, write("lane", "*")))
    expect(Graph.effects(graph).find((e) => e.nodeId === "root.flow")?.effective).toEqual(write())
  })
  it("projects mode widening as a typed diagnostic", () => {
    const child = Node.dynamic({ effects: { ...write(), mode: "expected" } })
    const graph = Graph.build(Flow.make({ effects: write(), body: () => child }))
    expect(Graph.diagnostics(graph)).toMatchObject([{ code: "effect_mode_widening", paths: [] }])
    expect(Graph.diagnostics(graph)[0]).toBeInstanceOf(Graph.GraphBuildError)
  })
  it("checks tier widening against the nearest group declaration", () => {
    const child = Node.dynamic({ effects: { ...write(), tier: "compensable" } })
    const flow = Flow.make({
      effects: { ...write(), tier: "irreversible" },
      body: () => Node.withEffects(Node.all({ child }), write())
    })
    expect(Graph.diagnostics(Graph.build(flow))).toMatchObject([{ code: "effect_tier_widening" }])
  })
  it("collects independent violations in sibling order", () => {
    const graph = Graph.build(
      Node.withEffects(Node.all({ z: job("serialize", "z"), a: job("serialize", "a") }), write())
    )
    expect(Graph.diagnostics(graph).map((d) => d.paths)).toEqual([["z"], ["a"]])
  })
})

describe("Parallel scheduling", () => {
  it("ignores writes on pure declarations when selecting conflicting work", () => {
    const graph = pair(Node.withEffects(Node.succeed(1), write("fail")), job("fail"))
    expect(Graph.conflicts(graph)).toEqual([])
  })
  it("reports all contested paths in one failure without inserting an ordering edge", () => {
    const graph = pair(job("fail", "z", "a"), job("lane", "*"))
    expect(Graph.diagnostics(graph)).toMatchObject([{
      code: "write_conflict",
      nodes: ["root.all.a", "root.all.b"],
      paths: ["a", "z"]
    }])
    expect(Graph.edges(graph).map((e) => e.reason)).toEqual(["value", "value"])
  })
  it("retains each failing pair for three concurrent writers", () => {
    const graph = Graph.build(Node.all({ a: job("fail"), b: job("fail"), c: job("fail") }))
    expect(Graph.diagnostics(graph).map((d) => d.nodes)).toEqual([["root.all.a", "root.all.b"], [
      "root.all.a",
      "root.all.c"
    ], ["root.all.b", "root.all.c"]])
  })
  it("serializes only overlapping pairs in a chain of writes", () => {
    const graph = Graph.build(
      Node.all({ a: job("serialize", "a"), b: job("serialize", "a", "b"), c: job("serialize", "b") })
    )
    expect(Graph.edges(graph).filter((e) => e.reason === "conflict")).toEqual([
      { from: "root.all.a", to: "root.all.b", reason: "conflict" },
      { from: "root.all.b", to: "root.all.c", reason: "conflict" }
    ])
  })
  it("retains a common placement on a lane merge even with different option order", () => {
    const left = Placement.remote({ target: "east", profile: "fast" })
    const right = Placement.remote({ profile: "fast", target: "east" })
    expect(merge(pair(Node.within(job("lane"), left), Node.within(job(), right)))?.placement).toEqual(left)
  })
  it("leaves cross-site merges unplaced", () => {
    const graph = pair(Node.within(job("lane"), local), Node.within(job(), remote))
    expect(merge(graph)).toMatchObject({ placement: undefined })
    expect(Graph.placements(graph)).toHaveLength(2)
  })
  it("scopes merge reads and writes to contested paths only", () => {
    const graph = pair(job("lane", "docs/**", "a"), job("serialize", "docs/x", "b"))
    const expected = { ...write("serialize", "docs/x"), reads: ["docs/x"], tier: "compensable" }
    expect(merge(graph)).toMatchObject({
      declaredEffects: expected,
      effectiveEffects: expected,
      annotations: { effects: expected }
    })
  })
  it("inserts a single merge dependency for a shared consumer", () => {
    const graph = pair(job("lane"), job())
    const id = merge(graph)?.id
    expect(Graph.edges(graph).filter((e) => e.from === id)).toEqual([{ from: id, to: "root", reason: "lane-merge" }])
  })
  it("waits for the merge at each separate consumer", () => {
    const graph = pair(Node.map(job("lane"), String), Node.map(job(), String))
    const id = merge(graph)?.id
    expect(Graph.edges(graph).filter((e) => e.from === id).map((e) => e.to).sort()).toEqual([
      "root.all.a",
      "root.all.b"
    ])
  })
})
