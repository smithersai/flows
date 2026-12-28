import { Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import { expect, it } from "vitest"
import { Action, Flow, Graph, Plan } from "../src/index.ts"

const { Node } = Plan
const params = { seed: Number(process.env.FC_SEED ?? 20261227), numRuns: Number(process.env.FC_NUM_RUNS ?? 64) }
const text = fc.string({ maxLength: 24 })
const rows = fc.array(fc.record({ name: text, units: fc.nat({ max: 10000 }) }), { maxLength: 24 })
const order = Flow.make("laws/order", {
  payload: { name: Schema.String, units: Schema.Number },
  success: Schema.Number,
  body: (row) => Node.succeed(row.units)
})

it("generated orders survive planning in declaration order without changing the input", () => {
  fc.assert(
    fc.property(rows, (items) => {
      const before = JSON.stringify(items)
      const graph = Graph.build(Node.all(Object.fromEntries(items.map((row, i) => ["item" + i, order.call(row)]))))
      expect(Graph.nodes(graph).filter((n) => n.kind === "FlowCall").map((n) => n.payload)).toEqual(items)
      expect(JSON.stringify(items)).toBe(before)
    }),
    params
  )
})

it("generated provider permutations and duplicates leave the same drafts", () => {
  fc.assert(
    fc.property(fc.array(text, { maxLength: 12 }), (layers) => {
      const input = { name: "pencil", units: 1 }
      const build = (names: string[]) => Graph.drafts(Graph.build(order, input, { resolveLayers: () => names }))
      expect(build(layers)).toEqual(build([...layers, ...layers].reverse()))
    }),
    params
  )
})

it("changing graph addresses relocates every edge without changing its meaning", () => {
  fc.assert(
    fc.property(fc.nat({ max: 20000 }), fc.array(fc.boolean(), { maxLength: 16 }), (id, levels) => {
      let tree: Plan.Node.Node<number> = Node.succeed(0)
      for (const map of levels) tree = map ? Node.map(tree, (n) => n + 1) : Node.andThen(tree, Node.succeed(0))
      const root = "run." + id
      const relocated = Graph.build(tree, undefined, { root })
      const original = Graph.build(tree)
      expect(Graph.edges(relocated)).toEqual(
        Graph.edges(original).map((e) => ({ ...e, from: root + e.from.slice(4), to: root + e.to.slice(4) }))
      )
    }),
    params
  )
})

it("generated shared record projections deduplicate by path in first-use order", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("unit" as const, "total" as const, "qty" as const), { maxLength: 42 }),
      (paths) => {
        const tree = Node.succeed({ unit: 1, total: 2, qty: 2 }).pipe(
          Node.andThen((row) => Node.succeed(paths.map((key) => row[key])))
        )
        const inputs = Graph.drafts(Graph.build(tree)).find((d) => d.id === "root.then")?.material.inputs
        expect(inputs?.filter((input) => input._tag === "Ref").map((input) => input.path)).toEqual(
          [...new Set(paths)].map((key) => [key])
        )
      }
    ),
    params
  )
})

it("all generated nested serializable values are preserved as graph literal inputs", () => {
  fc.assert(
    fc.property(fc.jsonValue().map((v) => JSON.parse(JSON.stringify(v)) as unknown), (value) => {
      const graph = Graph.build(Node.succeed(value))
      expect(Graph.drafts(graph)[0]?.material.inputs).toEqual([{ _tag: "Literal", value }])
    }),
    params
  )
})

it("changing selected leaf values leaves the other members' drafts intact", () => {
  fc.assert(
    fc.property(rows, fc.nat(), (items, offset) => {
      if (items.length === 0) return
      const target = offset % items.length
      const build = (changed: boolean) =>
        Graph.drafts(Graph.build(Node.all(Object.fromEntries(items.map((row, i) => [
          "p" + i,
          Node.succeed(changed && target === i ? { ...row, units: row.units + 1 } : row)
        ])))))
      const before = build(false), after = build(true)
      expect(after[target]).not.toEqual(before[target])
      expect(after.filter((_, i) => i !== target)).toEqual(before.filter((_, i) => i !== target))
    }),
    params
  )
})

it("generated action payloads retain equivalent literal inputs under object key reordering", () => {
  const save = Action.make("laws/save", { payload: { name: Schema.String, units: Schema.Number } })
  fc.assert(
    fc.property(text, fc.integer(), (name, units) => {
      const a = Graph.drafts(Graph.build(save.call({ name, units })))
      const b = Graph.drafts(Graph.build(save.call({ units, name })))
      expect(a).toEqual(b)
    }),
    params
  )
})

it("parked outcomes preserve arbitrary nonempty tokens and nonnegative deadlines", () => {
  fc.assert(
    fc.property(fc.string({ minLength: 1, maxLength: 32 }), fc.nat(), (token, wakeAt) => {
      const reason = { reason: "slot", token, wakeAt }
      const outcome = Graph.nodes(Graph.build(Flow.park(reason)))[0]?.payload
      expect(Flow.isOutcome(outcome)).toBe(true)
      expect(outcome).toEqual({ _tag: "Park", reason })
    }),
    params
  )
})
