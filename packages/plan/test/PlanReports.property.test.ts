import { FastCheck as fc } from "effect/testing"
import { describe, expect, it } from "vitest"
import * as KeyMaterial from "../src/KeyMaterial.ts"
import * as Node from "../src/Node.ts"
import * as Plan from "../src/Plan.ts"
import { diff } from "../src/PlanDiff.ts"
import * as Planned from "../src/Planned.ts"
import { grow, literal, node, pending, plan, ref } from "./PlanCases.ts"

const params = {
  seed: Number(process.env.FC_SEED ?? 17029),
  numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
  interruptAfterTimeLimit: 20_000,
  markInterruptAsFailure: true
} satisfies fc.Parameters<unknown>

const ids = ["north", "east", "south", "west"]
const subset = (mask: number, revision: number) =>
  plan(...ids.flatMap((id, i) => (mask & (1 << i)) === 0 ? [] : [node(id, revision)]))

describe("bounded reports", () => {
  it("every pair of four-node subsets partitions into additions, removals and retained ids", () => {
    for (let left = 0; left < 16; left++) {
      for (let right = 0; right < 16; right++) {
        const report = diff(subset(left, 1), subset(right, 1))
        const names = (bits: number) => ids.filter((_, index) => (bits & (1 << index)) !== 0)
        expect(report).toEqual({
          added: names(right & ~left),
          removed: names(left & ~right),
          unchanged: names(left & right),
          rekeyed: []
        })
      }
    }
  })

  it("all four-producer revision subsets attribute exactly the affected repeated reference positions", () => {
    const inputs = [...ids.map((id) => ref(id, "value")), ...ids.map(pending)]
    const before = plan(...ids.map((id) => node(id)), node("use", 10, { inputs }))
    for (let mask = 0; mask < 16; mask++) {
      const moved = (i: number) => (mask & (1 << (i % ids.length))) !== 0
      const after = plan(...ids.map((id, i) => node(id, moved(i) ? 2 : 1)), node("use", 11, { inputs }))
      expect(diff(before, after).rekeyed.at(-1)?.changed).toEqual(
        inputs.flatMap((_, i) => moved(i) ? ["input[" + i + "]"] : [])
      )
    }
  })

  it("all subsets of local material fields preserve the reporting order", () => {
    const labels = ["body", "layers", "capabilities", "effects", "placement", "nondeterministic"]
    for (let mask = 0; mask < 64; mask++) {
      const next = node("a", 2, {
        ...(mask & 1 ? { body: 1 } : {}),
        ...(mask & 2 ? { layers: ["host"] } : {}),
        ...(mask & 4 ? { capabilities: ["write"] } : {}),
        ...(mask & 8 ? { effects: { files: [] } } : {}),
        ...(mask & 16 ? { placement: "host" } : {}),
        ...(mask & 32 ? { nondeterministic: true as const } : {})
      })
      const report = diff(plan(node("a")), plan(next))
      expect(report.rekeyed[0]?.changed).toEqual(labels.filter((_, i) => (mask & (1 << i)) !== 0))
    }
  })
})

const revisions = fc.uniqueArray(fc.integer({ min: 0, max: 30 }), { maxLength: 20 })
const asPlan = (values: ReadonlyArray<number>, version: number) =>
  plan(...values.map((n) => node("task-" + n, version + n, { body: version })))

describe("consumer properties", () => {
  it("reversing a diff reverses every key pair and swaps membership changes", () => {
    fc.assert(
      fc.property(revisions, revisions, (a, b) => {
        const left = asPlan(a, 1)
        const right = asPlan(b, 40)
        const forward = diff(left, right)
        const reverse = diff(right, left)
        expect(forward.added).toEqual(reverse.removed)
        expect(forward.removed).toEqual(reverse.added)
        const endpoints = new Map(reverse.rekeyed.map((item) => [item.id, item]))
        expect(endpoints.size).toBe(forward.rekeyed.length)
        for (const item of forward.rekeyed) {
          expect(endpoints.get(item.id)).toEqual({ ...item, from: item.to, to: item.from })
        }
      }),
      params
    )
  })

  it("a revision of every survivor does not change added and removed sets", () => {
    fc.assert(
      fc.property(revisions, revisions, (a, b) => {
        const before = asPlan(a, 1)
        const same = diff(before, asPlan(b, 1))
        const revised = diff(before, asPlan(b, 40))
        expect(revised.rekeyed.map((r) => r.id)).toEqual(same.unchanged)
        expect(revised.added).toEqual(same.added)
        expect(revised.removed).toEqual(same.removed)
      }),
      params
    )
  })

  it("last-generation selection agrees with a partition of the ordered rows", () => {
    fc.assert(
      fc.property(revisions, fc.nat({ max: 20 }), (values, split) => {
        const initial = asPlan(values.slice(0, split), 1)
        const appended = asPlan(values.slice(split), 1)
        const grown = grow(initial, ...appended.nodes)
        const recent = Plan.generationNodes(grown)
        expect(recent.map((n) => n.id)).toEqual(diff(initial, grown).added)
        expect(recent.map((n) => n.key)).toEqual(appended.nodes.map((n) => n.key))
        expect(recent.every((n) => n.generation === 1)).toBe(true)
      }),
      params
    )
  })

  it("dependency projection preserves first occurrence while ignoring interleaved literals", () => {
    const slots = fc.array(fc.integer({ min: 0, max: 11 }), { maxLength: 40 })
    fc.assert(
      fc.property(slots, (entries) => {
        const inputs = entries.map((code) => {
          const id = ids[code % 4]!
          return code < 4 ? literal(ref(id)) : code < 8 ? pending(id) : ref(id, "field")
        })
        const references = entries.filter((code) => code >= 4).map((code) => ids[code % 4]!)
        const expected = references.filter((name, i) => references.indexOf(name) === i)
        expect(KeyMaterial.dependencies(node("use", 1, { inputs }).material)).toEqual(expected)
      }),
      params
    )
  })

  it("changing literal slots reports all and only the differing positions", () => {
    const values = fc.array(fc.integer({ min: -2, max: 2 }), { maxLength: 20 })
    fc.assert(
      fc.property(values, values, (a, b) => {
        const left = node("work", 1, { inputs: a.map(literal) })
        const right = node("work", 2, { inputs: b.map(literal) })
        const expected: string[] = []
        for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) expected.push("input[" + i + "]")
        expect(diff(plan(left), plan(right)).rekeyed[0]?.changed).toEqual(expected)
      }),
      params
    )
  })

  it("nested planned projections remain inert paths after JSON transport", () => {
    const paths = fc.array(fc.constantFrom("nested", "0", "a.b", "名", "", "items"), { maxLength: 24 })
    fc.assert(
      fc.property(paths, (path) => {
        let projected: unknown = Planned.make("origin")
        for (const segment of path) projected = (projected as Record<string, unknown>)[segment]
        const ast = Node.succeed({ projected }).ast
        expect(JSON.parse(JSON.stringify(ast))).toEqual({
          _tag: "Succeed",
          value: { projected: { _tag: "PlannedReference", node: "origin", path } }
        })
      }),
      params
    )
  })
})
