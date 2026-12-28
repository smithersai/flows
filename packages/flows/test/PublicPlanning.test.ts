import { Context, Schema } from "effect"
import { expect, it } from "vitest"
import { Action, Flow, Graph, Plan } from "../src/index.ts"

const { Node } = Plan
const payload = { city: Schema.String }
const input = { city: "Leeds" }
const Forecast = Action.make("weather/forecast", { payload, success: Schema.Number })
const Weather = Flow.make("weather/report", { payload, success: Schema.Number, body: (info) => Forecast.call(info) })
const place = (value: unknown) => Weather.annotate(Flow.Placement, value)
const wrap = <R = never>(body: () => Plan.Node.Node<number, never, R>) =>
  Flow.make("weather/summary", { payload: {}, success: Schema.Number, body })
const read = (g: Graph.Graph, id = "root") => {
  const result = Graph.nodes(g).find((n) => n.id === id)
  if (!result) throw new Error("missing " + id)
  return result
}
const inspect = (node: Plan.Node.Any) => read(Graph.build(node))
const refusal = (build: () => unknown) => {
  try {
    build()
  } catch (error) {
    if (error instanceof Plan.GraphBuildError.GraphBuildError) return error
    throw error
  }
  throw new Error("expected a planning diagnostic")
}
const effects = { reads: [], writes: [], removes: ["old.json"], boundaryMode: "expected" } as const

it("a top-level payload is visible both at the entry and inside the authored action", () => {
  const g = Graph.build(Weather, input)
  expect(Graph.nodes(g).map((n) => [n.id, n.payload])).toEqual([["root.flow", input], ["root", input]])
})

it("the inline call result is the value of the spliced body", () => {
  const root = inspect(Weather.call(input))
  expect(root.dependencies).toEqual(["root.flow"])
  expect(root.draft.material.inputs).toContainEqual({ _tag: "Ref", from: "root.flow", path: [] })
})

it("a boundary holds the child payload without invoking its body builder", () => {
  const child = wrap(() => {
    throw new Error("do not evaluate")
  })
  const g = Graph.build(child.child({}))
  expect(Graph.nodes(g)).toHaveLength(1)
  expect(read(g).draft.material.body).toMatchObject({ mode: "boundary", flow: child._tag })
})

it("a handoff records a new round instead of inlining another forecast", () => {
  const handoff = inspect(Weather.to(input))
  expect(handoff.dependencies).toEqual([])
  expect(handoff.draft.material.body).toMatchObject({ mode: "handoff", flow: Weather._tag })
  expect(handoff.payload).toEqual(input)
})

it("two inline calls of the same declaration are siblings rather than recursion", () => {
  const g = Graph.build(Node.all({ north: Weather.call(input), south: Weather.call({ city: "York" }) }))
  expect(read(g, "root.all.north.flow").payload).toEqual(input)
  expect(read(g, "root.all.south.flow").payload).toEqual({ city: "York" })
})

it("mutual recursion identifies the precise repeated call", () => {
  let next: () => Plan.Node.Node<number>
  const first = wrap(() => next())
  const second = Flow.make("weather/other", { payload: {}, success: Schema.Number, body: () => first.call({}) })
  next = () => second.call({})
  expect(refusal(() => Graph.build(first, {}))).toMatchObject({
    code: "recursion_requires_boundary",
    node: "root.flow.flow"
  })
})

it("two declarations with the same display tag can inline without forming a cycle", () => {
  const inner = wrap(() => Node.succeed(8))
  const outer = wrap(() => inner.call({}))
  expect(read(Graph.build(outer, {}), "root.flow.flow").payload).toBe(8)
})

it("a recursive declaration can deliberately stop expansion at a child", () => {
  const descend = (): Plan.Node.Node<number> => tree.child({})
  const tree = wrap(descend)
  expect(read(Graph.build(tree, {}), "root.flow").draft.material.body).toMatchObject({ mode: "boundary" })
})

it("an unconstrained caller can inline a specifically placed flow", () => {
  const g = Graph.build(wrap(() => place("edge").call(input)), {})
  expect(read(g, "root.flow").placement).toBe("edge")
})

it("placement directives compare structurally through nested key reordering", () => {
  const child = place({ zone: "eu", size: { cpu: 2, ram: 4 } })
  const parent = wrap(() => child.call(input)).annotate(Flow.Placement, { size: { ram: 4, cpu: 2 }, zone: "eu" })
  expect(Graph.drafts(Graph.build(parent, {}))).toHaveLength(3)
})

it("an incompatible inline placement recommends the boundary at the conflicting site", () => {
  const parent = wrap(() => place("gpu").call(input)).annotate(Flow.Placement, "cpu")
  const error = refusal(() => Graph.build(parent, {}))
  expect(error).toMatchObject({ code: "placement_requires_boundary", node: "root.flow" })
  expect(error.message).toContain("weather/report.child")
})

it("an unplaced middle declaration carries its caller's placement restrictions", () => {
  const middle = wrap(() => place("coast").call(input))
  const top = wrap(() => middle.call({})).annotate(Flow.Placement, "inland")
  expect(refusal(() => Graph.build(top, {}))).toMatchObject({
    node: "root.flow.flow",
    code: "placement_requires_boundary"
  })
})

it("a boundary isolates incompatible parent and child locations", () => {
  const parent = wrap(() => place("east").child(input)).annotate(Flow.Placement, "west")
  const g = Graph.build(parent, {})
  expect(Graph.nodes(g).map((n) => n.placement)).toEqual(["east", "west"])
})

it("a flow annotation never changes an earlier plan built from the same declaration", () => {
  const before = Graph.build(Weather, input)
  const after = Graph.build(place({ zone: 1 }), input)
  expect(read(before).placement).toBeUndefined()
  expect(read(after).placement).toEqual({ zone: 1 })
  expect(read(Graph.build(Weather, input)).placement).toBeUndefined()
})

it("annotation merges can replace placement while retaining the original effects", () => {
  const original = place("desktop").annotate(Flow.EffectsDeclaration, effects)
  const edited = original.annotateMerge(Context.make(Flow.Placement, "worker"))
  const root = read(Graph.build(edited, input))
  expect(root.placement).toBe("worker")
  expect(root.draft.effects).toEqual(effects)
  expect(read(Graph.build(original, input)).placement).toBe("desktop")
})

it("a declared capability ceiling is normalized before reaching action planning", () => {
  const g = Graph.build(Weather.annotate(Flow.Capabilities, ["write", "read", "read"]), input)
  expect(read(g, "root.flow").capabilities).toEqual(["read", "write"])
})

it("a nested action receives only shared capabilities from both declarations", () => {
  const child = Weather.annotate(Flow.Capabilities, ["read", "publish"])
  const parent = wrap(() => child.call(input)).annotate(Flow.Capabilities, ["read", "write"])
  const g = Graph.build(parent, {})
  expect(read(g, "root.flow").capabilities).toEqual(["read", "write"])
  expect(read(g, "root.flow.flow").capabilities).toEqual(["read"])
})

it("a callee without declarations drops the enclosing capabilities in its body", () => {
  const g = Graph.build(wrap(() => Weather.call(input)).annotate(Flow.Capabilities, ["print"]), {})
  expect(read(g, "root.flow.flow").capabilities).toEqual([])
})

it("a standalone node does not gain permissions just by naming a capable callee", () => {
  const report = Weather.annotate(Flow.Capabilities, ["forecast"])
  expect(read(Graph.build(report.call(input)), "root.flow").capabilities).toEqual([])
})

it("a child carries its own declared requirements despite its opaque body", () => {
  const report = Weather.annotate(Flow.Capabilities, ["write", "archive"])
  expect(inspect(report.child(input)).draft.material.body).toMatchObject({
    declaration: { capabilities: ["archive", "write"] }
  })
})

it("flow-level removals are attributed to the flow and not copied to inner actions", () => {
  const g = Graph.build(Weather.annotate(Flow.EffectsDeclaration, effects), input)
  expect(read(g).draft.effects).toEqual(effects)
  expect(read(g, "root.flow").draft.effects.removes ?? []).toEqual([])
})

it("an action can publish its own effects for a consumer resolving layers", () => {
  const action = Action.make("weather/cleanup", {
    payload,
    success: Schema.Number,
    annotations: Context.make(Flow.EffectsDeclaration, effects)
  })
  const seen: unknown[] = []
  const g = Graph.build(action.call(input), undefined, {
    resolveLayers: (r) => {
      seen.push(r.effects)
      return ["files"]
    }
  })
  expect(seen).toEqual([effects])
  expect(read(g).draft.effects).toEqual(effects)
})

it("an action's placement is available before provider selection", () => {
  const action = Action.make("weather/local", {
    payload,
    success: Schema.Number,
    annotations: Context.make(Flow.Placement, "local")
  })
  const g = Graph.build(action.call(input), undefined, {
    resolveLayers: (r) => r.placement === "local" ? ["local-store"] : []
  })
  expect(read(g).draft.material.layers).toEqual(["local-store"])
})

it("resolver calls arrive bottom-up for each individual node", () => {
  const seen: string[] = []
  Graph.build(Weather, input, {
    resolveLayers: (r) => {
      seen.push(r.nodeId + "/" + r.kind)
      return []
    }
  })
  expect(seen).toEqual(["root.flow/ActionCall", "root/FlowCall"])
})

it("provider choices are normalized even when returned through an iterator", () => {
  const g = Graph.build(lookup(), undefined, {
    resolveLayers: function*() {
      yield "z"
      yield "a"
      yield "z"
    }
  })
  expect(read(g).draft.material.layers).toEqual(["a", "z"])
})
function lookup() {
  return Forecast.call(input)
}

it("a resolver's selections do not leak into neighboring actions", () => {
  const g = Graph.build(Node.all({ hot: lookup(), cold: lookup() }), undefined, {
    resolveLayers: (r) => r.nodeId.endsWith("hot") ? ["memory"] : []
  })
  expect(Graph.nodes(g).map((n) => n.draft.material.layers)).toEqual([["memory"], [], []])
})

it("a layer resolution error is surfaced unchanged to the calling host", () => {
  const failed = new Error("no local adapter")
  expect(() =>
    Graph.build(Weather, input, {
      resolveLayers: () => {
        throw failed
      }
    })
  ).toThrow(failed)
})

it("a compensable action remains compensable under a sealed join", () => {
  const action = Action.make("weather/archive", { payload, success: Schema.Number, tier: "compensable" })
  const g = Graph.build(Node.all({ save: action.call(input) }))
  expect(Graph.nodes(g).map((n) => n.draft.material.kind)).toEqual(["compensable", "sealed"])
})

it("an irreversible action keeps its tier at an inline call site", () => {
  const action = Action.make("weather/notify", { payload, success: Schema.Number, tier: "irreversible" })
  const g = Graph.build(wrap(() => action.call(input)), {})
  expect(read(g, "root.flow").draft.material.body).toMatchObject({ tier: "irreversible" })
})

it("a nondeterministic declaration marks only its action draft", () => {
  const action = Action.make("weather/current", { payload, success: Schema.Number, nondeterministic: true })
  const g = Graph.build(wrap(() => action.call(input)), {})
  expect(read(g, "root.flow").draft.material.nondeterministic).toBe(true)
  expect(read(g).draft.material.nondeterministic).toBeUndefined()
})

it("the graph retains a snapshot of the original entry payload", () => {
  const changing = { city: "Leeds" }
  const g = Graph.build(Weather, changing)
  changing.city = "Newcastle"
  expect(read(g).payload).toEqual(input)
  expect(read(g, "root.flow").payload).toEqual(input)
})

it("aliased plain data can occupy two branches of a single payload", () => {
  const shared = { station: "A" }
  const g = Graph.build(Weather, { ...input, labels: [shared, shared] })
  expect(read(g).payload).toEqual({ ...input, labels: [{ station: "A" }, { station: "A" }] })
})

it("a cyclic entry fails before invoking the user's body", () => {
  const recursive: unknown[] = []
  recursive.push(recursive)
  const guarded = wrap(() => {
    throw new Error("body was invoked")
  })
  expect(refusal(() => Graph.build(guarded, { a: recursive }, { root: "job" }))).toMatchObject({
    code: "cyclic_payload",
    node: "job"
  })
})

it("excessive entry nesting has a payload diagnostic distinct from graph depth", () => {
  let value: unknown = 0
  for (let i = 0; i < 1002; i++) value = [value]
  expect(refusal(() => Graph.build(Weather, { value }))).toMatchObject({ code: "payload_too_deep", node: "root" })
})

it("deeply nested mapping is bounded by the topology limit", () => {
  let node = Node.succeed(1)
  for (let i = 0; i < 1001; i++) node = Node.map(node, (v) => v + 1)
  expect(refusal(() => Graph.build(node))).toMatchObject({ code: "graph_too_deep" })
})

it("a parked flow preserves the authored wake time and correlation token in its plan", () => {
  const reason = { reason: "quota", wakeAt: 4200, token: "weekly" }
  expect(inspect(Flow.park(reason)).payload).toEqual({ _tag: "Park", reason })
})

it("a positional parking request without a token omits the optional field", () => {
  const outcome = inspect(Flow.park("operator")).payload
  expect(Flow.isOutcome(outcome)).toBe(true)
  expect(outcome).not.toHaveProperty("reason.token")
  expect(outcome).toEqual({ _tag: "Park", reason: { reason: "operator" } })
})
