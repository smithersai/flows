import { Schema } from "effect"
import { expect, it } from "vitest"
import { Action, Flow, Graph, Plan } from "../src/index.ts"

const { Node } = Plan
const Find = Action.make("catalog/find", {
  payload: { id: Schema.String },
  success: Schema.Struct({ name: Schema.String, cost: Schema.Number }),
  error: Schema.String
})
const Save = Action.make("catalog/save", { payload: { text: Schema.String }, success: Schema.String })
const lookup = () => Find.call({ id: "item" })
const at = (graph: Graph.Graph, id: string) => {
  const found = Graph.nodes(graph).find((n) => n.id === id)
  if (!found) throw new Error("missing planned node: " + id)
  return found
}
const refs = (graph: Graph.Graph, id: string) => at(graph, id).draft.material.inputs.filter((i) => i._tag === "Ref")
const plan = () => Graph.build(lookup().pipe(Node.andThen((item) => Save.call({ text: item.name }))))
const branching = () =>
  Graph.build(
    lookup().pipe(Node.branch({
      if: (item) => item.cost > 50,
      then: (item) => Save.call({ text: item.name }),
      else: () => Node.succeed("skip")
    }))
  )

it("a caller-defined graph root namespaces both steps and dependencies", () => {
  const g = Graph.build(lookup().pipe(Node.map((item) => item.cost)), undefined, { root: "order.9" })
  expect(Graph.edges(g)).toEqual([{ from: "order.9.map", to: "order.9", reason: "value" }])
})

it("the default action draft identifies the operation and its input value", () => {
  const [draft] = Graph.drafts(Graph.build(lookup()))
  expect(draft?.material).toMatchObject({
    body: { _tag: "ActionCall", action: "catalog/find" },
    inputs: [{ _tag: "Literal", value: { id: "item" } }]
  })
})

it("mapping a result defers all user computation to interpretation", () => {
  const g = Graph.build(
    lookup().pipe(Node.map(() => {
      throw new Error("too early")
    }))
  )
  expect(at(g, "root").dependencies).toEqual(["root.map"])
})

it("reusing one declaration at multiple call sites yields independent addresses", () => {
  const one = lookup()
  const g = Graph.build(Node.all({ current: one, previous: one }))
  expect(at(g, "root").dependencies).toEqual(["root.all.current", "root.all.previous"])
  expect(at(g, "root.all.previous").dependencies).toEqual([])
})

it("a named join publishes its result members in declaration order", () => {
  const g = Graph.build(Node.all({ z: Node.succeed(1), a: lookup() }))
  expect(at(g, "root").draft.material.body).toMatchObject({ members: ["z", "a"] })
})

it("an empty fan-out remains a compilable result with no prerequisites", () => {
  const g = Graph.build(Node.all({}))
  expect(Graph.drafts(g)).toHaveLength(1)
  expect(Graph.edges(g)).toEqual([])
  expect(at(g, "root").draft.material.inputs).toEqual([])
})

it("draft order lets a single-pass consumer resolve every nested join", () => {
  const g = Graph.build(Node.all({ items: Node.all({ a: lookup(), b: lookup() }), label: Node.succeed("cart") }))
  expect(Graph.drafts(g).map((d) => d.id)).toEqual([
    "root.all.items.all.a",
    "root.all.items.all.b",
    "root.all.items",
    "root.all.label",
    "root"
  ])
})

it("a dynamic continuation is constructed once per build with no eager call", () => {
  let count = 0
  const operation = lookup().pipe(Node.andThen((item) => {
    count++
    return Save.call({ text: item.name })
  }))
  expect(count).toBe(0)
  Graph.build(operation)
  expect(count).toBe(1)
  Graph.build(operation)
  expect(count).toBe(2)
})

it("a continuation carries both a scheduling gate and the field it consumes", () => {
  expect(at(plan(), "root.then").draft.material.inputs).toEqual([
    { _tag: "Literal", value: { text: { _tag: "PlannedInput", path: ["name"] } } },
    { _tag: "Ref", from: "root.andThen", path: ["name"] },
    { _tag: "Pending", from: "root.andThen" }
  ])
})

it("static sequencing waits for an upstream result without claiming to read it", () => {
  const g = Graph.build(lookup().pipe(Node.andThen(Node.succeed("ready"))))
  expect(refs(g, "root.then")).toEqual([])
  expect(at(g, "root.then").dependencies).toEqual(["root.andThen"])
  expect(at(g, "root").draft.material.body).toMatchObject({ static: true })
})

it("a continuation join records its producer and its result as separate values", () => {
  expect(refs(plan(), "root")).toEqual([{ _tag: "Ref", from: "root.andThen", path: [] }, {
    _tag: "Ref",
    from: "root.then",
    path: []
  }])
})

it("repeated reads through an object and an array require only one reference", () => {
  const g = Graph.build(
    lookup().pipe(Node.andThen((item) => Node.succeed({ label: item.name, aliases: [item.name, item.name] })))
  )
  expect(refs(g, "root.then")).toEqual([{ _tag: "Ref", from: "root.andThen", path: ["name"] }])
})

it("independent fields of the same result stay distinct in sorted payload order", () => {
  const g = Graph.build(lookup().pipe(Node.andThen((item) => Node.succeed({ z: item.cost, a: item.name }))))
  expect(refs(g, "root.then").map((input) => input.path)).toEqual([["name"], ["cost"]])
})

it("passing the whole record does not consume just one projected field", () => {
  const g = Graph.build(lookup().pipe(Node.andThen((item) => Node.succeed({ all: item, name: item.name }))))
  expect(refs(g, "root.then").map((input) => input.path)).toEqual([[], ["name"]])
})

it("a named fan-in is projected through the join rather than the original leaf", () => {
  const g = Graph.build(Node.all({ book: lookup() }).pipe(Node.andThen((out) => Save.call({ text: out.book.name }))))
  expect(refs(g, "root.then")).toEqual([{ _tag: "Ref", from: "root.andThen", path: ["book", "name"] }])
})

it("inner continuations preserve references captured from the outer scope", () => {
  const g = Graph.build(
    lookup().pipe(Node.andThen((a) => lookup().pipe(Node.andThen((b) => Node.succeed([a.name, b.name])))))
  )
  expect(refs(g, "root.then.then").map((r) => r.from)).toEqual(["root.andThen", "root.then.andThen"])
})

it("a branch predicate is never evaluated to decide which steps to plan", () => {
  const g = Graph.build(
    lookup().pipe(Node.branch({
      if: () => {
        throw new Error("too early")
      },
      then: () => Node.succeed(1),
      else: () => Node.succeed(2)
    }))
  )
  expect(at(g, "root").dependencies).toEqual(["root.branch", "root.then", "root.else"])
})

it("both branches wait for the decision even when an arm ignores its subject", () => {
  const edges = Graph.edges(branching()).filter((e) => e.reason === "continuation")
  expect(edges).toEqual([{ from: "root.branch", to: "root.then", reason: "continuation" }, {
    from: "root.branch",
    to: "root.else",
    reason: "continuation"
  }])
})

it("branch parameters become field references only where used", () => {
  const g = branching()
  expect(refs(g, "root.then")).toEqual([{ _tag: "Ref", from: "root.branch", path: ["name"] }])
  expect(refs(g, "root.else")).toEqual([])
})

it("an inner branch can combine its subject with the outer decision", () => {
  const g = Graph.build(
    lookup().pipe(Node.branch({
      if: (item) => item.cost > 1,
      then: (outer) =>
        lookup().pipe(Node.branch({
          if: (item) => item.cost > 2,
          then: (inner) => Node.succeed([outer.name, inner.name]),
          else: () => Node.succeed([])
        })),
      else: () => Node.succeed([])
    }))
  )
  expect(refs(g, "root.then.then").map((r) => r.from)).toEqual(["root.branch", "root.then.branch"])
})

const recover = () =>
  Graph.build(lookup().pipe(Node.catch({ error: Schema.String, onFailure: (message) => Save.call({ text: message }) })))

it("a catch arm exposes the failure dependency apart from ordinary values", () => {
  expect(Graph.edges(recover()).filter((e) => e.reason === "failure")).toEqual([{
    from: "root.protected",
    to: "root.failure",
    reason: "failure"
  }])
})

it("a fallback action reads the failed step's typed error", () => {
  expect(refs(recover(), "root.failure")).toEqual([{ _tag: "Ref", from: "root.protected", path: [] }])
})

it("a protected result and its fallback are both visible to the parent", () => {
  expect(at(recover(), "root").dependencies).toEqual(["root.protected", "root.failure"])
})

it("a mapped join can be the protected region of a recovery", () => {
  const g = Graph.build(
    Node.all({ book: lookup() }).pipe(
      Node.map((group) => group.book.cost),
      Node.catch({ error: Schema.String, onFailure: () => Node.succeed(0) })
    )
  )
  expect(at(g, "root.protected").kind).toBe("Map")
  expect(at(g, "root.protected.map").kind).toBe("All")
})

const detached = <A extends Plan.Node.Any>(node: A): A => JSON.parse(JSON.stringify(node)) as A
it("a serialized declaration call remains inspectable without executing its body", () => {
  const leaf = Flow.make("catalog/item", { payload: {}, success: Schema.String, body: () => Node.succeed("known") })
  const g = Graph.build(detached(leaf.call({})))
  expect(Graph.nodes(g).map((n) => n.kind)).toEqual(["FlowCall"])
  expect(at(g, "root").draft.material.body).toMatchObject({ flow: "catalog/item", mode: "inline" })
})

it("a serialized static continuation still supplies its second step", () => {
  const g = Graph.build(detached(lookup().pipe(Node.andThen(Node.succeed(1)))))
  expect(Graph.diagnostics(g)).toEqual([])
  expect(at(g, "root.then").payload).toBe(1)
})

const live = () => lookup().pipe(Node.andThen((item) => Save.call({ text: item.name })))
const lost = () => detached(live())
it("loss of a continuation reports the enclosing address", () => {
  const g = Graph.build(lost(), undefined, { root: "review" })
  expect(Graph.diagnostics(g)).toMatchObject([{ code: "invalid_continuation", node: "review" }])
  expect(at(g, "review").dependencies).toEqual(["review.andThen"])
})

it("a non-node continuation is recoverable for graph inspection", () => {
  const g = Graph.build(lookup().pipe(Node.andThen(() => 42 as never)))
  expect(Graph.diagnostics(g)[0]?.message).toContain("did not produce a Node")
  expect(at(g, "root.andThen").kind).toBe("ActionCall")
})

it("a refused continuation does not hide an unrelated parallel member", () => {
  const g = Graph.build(detached(Node.all({ bad: live(), good: lookup() })))
  expect(at(g, "root.all.good").payload).toEqual({ id: "item" })
  expect(Graph.diagnostics(g)).toHaveLength(1)
})

it("multiple incomplete arms are reported in authoring order", () => {
  const g = Graph.build(detached(Node.all({ z: live(), a: live() })))
  expect(Graph.diagnostics(g).map((d) => d.node)).toEqual(["root.all.z", "root.all.a"])
})

it("draft extraction refuses the first diagnostic without losing later ones", () => {
  const g = Graph.build(detached(Node.all({ left: live(), right: live() })))
  expect(() => Graph.drafts(g)).toThrow(Graph.diagnostics(g)[0])
  expect(Graph.diagnostics(g)).toHaveLength(2)
})

it("a later local build remains independent of a detached plan's diagnostics", () => {
  const local = lookup().pipe(Node.andThen((item) => Save.call({ text: item.name })))
  const broken = Graph.build(detached(local))
  expect(Graph.drafts(Graph.build(local))).toHaveLength(3)
  expect(Graph.diagnostics(broken)).toHaveLength(1)
})
