import { describe, expect, it } from "vitest"
import * as Lineage from "../src/FlowEngine/Lineage.ts"

// Include prefix-related runs and nodes, a literal root node, and canonically
// equivalent Unicode spellings. Segments contain no slash and no run here is
// another run's /root subtree. Arbitrary strings need not be unambiguous.
const runs = ["job", "job-1", "job/team", "job/rooted", "batch/root/replay", "批次"]
const segments = ["step", "step-1", "root", "é", "e\u0301"]

const paths = (depth: number): Array<ReadonlyArray<string>> =>
  depth === 0 ? [[]] : [[], ...paths(depth - 1).flatMap((path) => segments.map((segment) => [segment, ...path]))]

const nodes = paths(3).flatMap((path) =>
  runs.map((run) => ({
    run,
    path,
    address: path.length === 0 ? Lineage.root(run) : Lineage.make(run, [...path])
  }))
)

describe("journal lineage isolation", () => {
  it("keeps distinct run and node positions separate through depth three", () => {
    expect(nodes).toHaveLength(6 * (1 + 5 + 25 + 125))
    expect(new Set(nodes.map((node) => node.address)).size).toBe(nodes.length)
  })

  it("selects precisely the structural descendants at a slash boundary", () => {
    // Compare every ordered pair. The model uses only the run and path tuples,
    // so it never infers ancestry from the strings under test.
    for (const parent of nodes) {
      const descendants = nodes.filter((child) =>
        child.run === parent.run && child.path.length > parent.path.length &&
        parent.path.every((segment, i) => child.path[i] === segment)
      )
      const prefix = parent.address + "/"
      const selected = nodes.filter((child) => child.address.startsWith(prefix))
      expect(selected, parent.address).toEqual(descendants)
    }
  })
})
