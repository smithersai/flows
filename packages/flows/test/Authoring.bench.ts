import { Schema } from "effect"
import { bench } from "vitest"
import { Action, Flow, Graph, Plan } from "../src/index.ts"

const { Node } = Plan
const budget = { time: 200, warmupTime: 50, throws: true }
const payload = { value: Schema.Number }
const score = Action.make("bench/score", { payload, success: Schema.Number })
const report = Flow.make("bench/report", { payload, success: Schema.Number, body: (input) => score.call(input) })
const indices = Array.from({ length: 64 }, (_, i) => i)
const inline = Node.all(Object.fromEntries(indices.map((value) => ["item" + value, report.call({ value })])))
const child = Node.all(Object.fromEntries(indices.map((value) => ["item" + value, report.child({ value })])))
const select = Node.all(Object.fromEntries(indices.map((value) => [
  "item" + value,
  score.call({ value }).pipe(
    Node.branch({ if: (n) => n >= 0, then: (n) => score.call({ value: n }), else: () => Node.succeed(0) })
  )
])))
const mapped = indices.reduce<Plan.Node.Node<number>>((node) => Node.map(node, (n) => n + 1), Node.succeed(0))
const projected = Node.succeed({ name: "abc", count: 1 }).pipe(
  Node.andThen((row) => Node.succeed(indices.map((i) => ({ i, name: row.name, count: row.count }))))
)
const valid = (graph: Graph.Graph, size: number) => {
  if (Graph.drafts(graph).length !== size) throw new Error("incomplete plan")
}

bench("Author and plan 64 independent named action calls", () => {
  const batch = Node.all(Object.fromEntries(indices.map((value) => ["item" + value, score.call({ value })])))
  valid(Graph.build(batch), 65)
}, budget)

bench("Expand 64 inline reports into their actions", () => {
  valid(Graph.build(inline), 129)
}, budget)

bench("Plan 64 child reports as execution boundaries", () => {
  valid(Graph.build(child), 65)
}, budget)

bench("Plan both arms of 64 independent decisions", () => {
  valid(Graph.build(select), 257)
}, budget)

bench("Traverse a 64-stage linear mapping pipeline", () => {
  valid(Graph.build(mapped), 65)
}, budget)

bench("Deduplicate 128 projections inside one nested payload", () => {
  const graph = Graph.build(projected)
  valid(graph, 3)
  if (graph.nodes[1]?.draft.material.inputs.filter((i) => i._tag === "Ref").length !== 2) {
    throw new Error("projection count")
  }
}, budget)

bench("Resolve and normalize provider sets for a batch of reports", () => {
  const graph = Graph.build(inline, undefined, { resolveLayers: (req) => [req.kind, "default", "worker", "default"] })
  valid(graph, 129)
  if (graph.nodes.some((node) => node.draft.material.layers.length !== 3)) throw new Error("provider selection")
}, budget)
