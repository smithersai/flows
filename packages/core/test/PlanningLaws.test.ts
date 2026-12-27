import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { Effects, Flow, Graph, Markdown, Node } from "../src/index.ts"

const policies = ["serialize", "lane", "fail"] as const
const declaration = (writes: string[], options: Partial<Effects.MakeOptions> = {}) =>
  Effects.make({
    reads: [],
    writes,
    mode: "hermetic",
    onConflict: "serialize",
    ...options
  })

describe("Finite scheduling domains", () => {
  it("chooses the stricter policy and realizes exactly its remedy for every ordered pair", () => {
    for (const a of policies) {
      for (const b of policies) {
        const graph = Graph.build(Node.all({
          a: Node.dynamic({ effects: declaration(["x"], { onConflict: a }) }),
          b: Node.dynamic({ effects: declaration(["x"], { onConflict: b }) })
        }))
        const expected = policies[Math.max(policies.indexOf(a), policies.indexOf(b))]
        expect(Graph.conflicts(graph).map((c) => c.strategy)).toEqual([expected])
        expect(Graph.diagnostics(graph).length).toBe(Number(expected === "fail"))
        expect(Graph.nodes(graph).filter((n) => n.kind === "LaneMerge").length).toBe(Number(expected === "lane"))
        expect(Graph.edges(graph).filter((e) => e.reason === "conflict").length).toBe(Number(expected === "serialize"))
      }
    }
  })
  it("implements the mode and tier partial order independently of both conflict policies", () => {
    const modes = ["expected", "hermetic"] as const
    const tiers = [undefined, "sealed", "compensable", "irreversible"] as const
    const rank = (tier: Effects.Declaration["tier"]) => tier === "irreversible" ? 2 : tier === "compensable" ? 1 : 0
    const declarations = modes.flatMap((mode) =>
      tiers.flatMap((tier) => policies.map((onConflict) => declaration([], { mode, tier, onConflict })))
    )
    for (const a of declarations) {
      for (const b of declarations) {
        const permitted = (a.mode === "expected" || b.mode === "hermetic") && rank(a.tier) >= rank(b.tier)
        expect(Effects.narrow(a, b).ok).toBe(permitted)
      }
    }
  })
  it("matches exact resource inclusion for every pair of read/write subsets of two files", () => {
    const resources = ["a", "b"]
    const grants = Array.from({ length: 16 }, (_, mask) =>
      declaration(resources.filter((_, i) => mask & (4 << i)), {
        reads: resources.filter((_, i) => mask & (1 << i))
      }))
    grants.forEach((a, i) =>
      grants.forEach((b, j) => {
        const missing = j & ~i
        const paths = resources.filter((_, k) => missing & (5 << k))
        expect(Effects.narrow(a, b)).toEqual(
          missing ? { ok: false, code: "effect_outside_envelope", paths } : { ok: true }
        )
      })
    )
  })
  it("produces dependency-complete acyclic plans for three concurrent writers with all policy combinations", () => {
    const task = (onConflict: Effects.Declaration["onConflict"]) =>
      Node.dynamic({ effects: declaration(["shared"], { onConflict }) })
    for (const a of policies) {
      for (const b of policies) {
        for (const c of policies) {
          const graph = Graph.build(Node.all({ a: task(a), b: task(b), c: task(c) }))
          const pending = new Map(Graph.nodes(graph).map((node) => [node.id, node.dependencies] as const))
          for (const node of Graph.nodes(graph)) {
            const incoming = Graph.edges(graph).filter((e) => e.to === node.id).map((e) => e.from)
            expect([...node.dependencies].sort()).toEqual(incoming.sort())
            expect(incoming.every((id) => pending.has(id))).toBe(true)
          }
          while (pending.size) {
            const ready = [...pending].filter(([, deps]) => deps.every((id) => !pending.has(id)))
            expect(ready.length).toBeGreaterThan(0)
            for (const [id] of ready) pending.delete(id)
          }
        }
      }
    }
  })
})

const seed = Number(process.env.FUZZ_SEED ?? 20261227)
const trials = (check: (pick: (limit: number) => number) => void) => {
  let state = seed >>> 0
  const pick = (limit: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * limit)
  }
  for (let i = 0; i < 64; i++) check(pick)
}

describe("Seeded builder properties, seed " + seed, () => {
  it("keeps capability unions invariant under arbitrary batching", () => {
    trials((pick) => {
      const groups = Array.from({ length: 1 + pick(6) }, () => Array.from({ length: pick(10) }, () => "tool" + pick(8)))
      const result = groups.reduce((f, group) => Flow.withCapabilities(f, group), Flow.make({ model: "agent" }))
      expect(result.capabilities).toEqual([...new Set(groups.flat())].sort())
    })
  })
  it("preserves arbitrary prompt fragments through both packaging and lowering", () => {
    const pieces = ["---", "\n", "\r\n", "λ", "  ", "# Title", "😀", "\t", "name: example"]
    trials((pick) => {
      const prompt = Array.from({ length: pick(30) }, () => pieces[pick(pieces.length)]).join("")
      const eol = pick(2) ? "\r\n" : "\n"
      const source = ["---", "name: report", "description: Draft", "---", prompt].join(eol)
      expect(Result.getOrThrow(Markdown.parseSkill(source)).body).toBe(prompt)
      expect(Result.getOrThrow(Markdown.lowerSkill(source)).implementation).toMatchObject({ prompt })
    })
  })
  it("keeps concrete intersections independent of group order and redundant prefix grants", () => {
    trials((pick) => {
      const files = Array.from({ length: 15 }, () => "dir" + pick(8) + "/" + pick(4))
      const dirs = Array.from({ length: 5 }, () => "dir" + pick(8))
      const expected = [...new Set(files.filter((file) => dirs.some((dir) => file.startsWith(dir + "/"))))].sort()
      const left = declaration(files)
      const right = declaration(dirs.map((dir) => dir + "/**"))
      expect(Effects.overlaps(left, right)).toEqual(expected)
      expect(Effects.overlaps(right, left)).toEqual(expected)
    })
  })
  it("matches every unordered pair of concrete writers against a resource intersection oracle", () => {
    trials((pick) => {
      const rows = Array.from({ length: 2 + pick(7) }, () => Array.from({ length: pick(5) }, () => "file" + pick(6)))
      const tasks = rows.map((row, i) =>
        ["job" + i, Node.dynamic({ effects: declaration(row, { onConflict: "fail" }) })] as const
      )
      const graph = Graph.build(Node.all(Object.fromEntries(tasks)))
      const expected = []
      for (const [i, row] of rows.entries()) {
        for (const [j, other] of rows.entries()) {
          if (i >= j) continue
          const paths = [...new Set(row.filter((path) => other.includes(path)))].sort()
          if (paths.length) expected.push({ nodes: ["root.all.job" + i, "root.all.job" + j], paths, strategy: "fail" })
        }
      }
      expect(Graph.conflicts(graph)).toEqual(expected)
    })
  })
  it("keeps repeated writes sequential across generated static chains", () => {
    trials((pick) => {
      const task = () => Node.dynamic({ effects: declaration(["shared"], { onConflict: policies[pick(3)]! }) })
      const length = 1 + pick(10)
      let chain = task()
      for (let i = 1; i < length; i++) chain = Node.andThen(chain, task())
      const graph = Graph.build(chain)
      expect(Graph.conflicts(graph)).toEqual([])
      expect(Graph.nodes(graph).filter((n) => n.kind === "Dynamic")).toHaveLength(length)
    })
  })
})
