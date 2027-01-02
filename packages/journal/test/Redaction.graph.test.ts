import { describe, expect, it } from "vitest"
import * as Redaction from "../src/Redaction.ts"

type NodeId = 0 | 1 | 2
type Target = NodeId | null
type Pair = readonly [Target, Target]
type Graph = readonly [Pair, Pair, Pair]

// Expose every node at the root so that even disconnected components are observed.
const payload = (graph: Graph) => {
  const nodes = [{}, {}, new Array<unknown>()] as const
  const link = (target: Target) => target === null ? null : nodes[target]
  for (const id of [0, 1] as const) {
    const [left, right] = graph[id]
    // A field replaced wholesale takes precedence over its self-reference.
    Object.assign(nodes[id], { id, left: link(left), right: link(right), token: nodes[id] })
  }
  nodes[2].push(...graph[2].map(link))
  nodes.forEach(Object.freeze)
  return Object.freeze(nodes)
}

// Model the output as simple paths in the adjacency table. Each path ends
// at null or its first repeated vertex, independently of all sibling paths.
const expected = (graph: Graph) => {
  const expand = (id: Target, path: ReadonlyArray<NodeId>): unknown => {
    if (id === null) return null
    if (path.includes(id)) return "[Circular]"
    const children = graph[id].map((child) => expand(child, [...path, id]))
    if (id === 2) return children
    return { id, left: children[0], right: children[1], token: "[REDACTED]" }
  }
  return [expand(0, []), expand(1, []), expand(2, [])]
}

describe("Redaction of shared payloads", () => {
  it("cuts only ancestor references across every pair of links on two records and an array", () => {
    const targets: ReadonlyArray<Target> = [null, 0, 1, 2]
    const pairs = targets.flatMap((left) => targets.map((right) => [left, right] as const))
    let checked = 0
    for (const a of pairs) {
      for (const b of pairs) {
        for (const c of pairs) {
          const graph: Graph = [a, b, c]
          expect(Redaction.redact(payload(graph)), JSON.stringify(graph)).toStrictEqual(expected(graph))
          checked++
        }
      }
    }
    expect(checked).toBe(4 ** 6)
  })

  it("does not read descendants of a shared value when every path is masked", () => {
    const opaque = {
      get details() {
        throw new Error("This branch should be replaced wholesale")
      }
    }
    expect(Redaction.redact({ sessionCookie: opaque, history: [{ "old-pass_word": opaque }] })).toStrictEqual({
      sessionCookie: "[REDACTED]",
      history: [{ "old-pass_word": "[REDACTED]" }]
    })
  })

  it("applies field and text rules independently when one value is reused across export paths", () => {
    const redact = Redaction.make({ rules: [{ id: "job", pattern: /job-\d+/g, replace: "[JOB]" }] })
    const shared = { note: "job-4 + job-25", tokenCount: 0, active: false }
    const input = { "X-Api_Key": shared, items: [shared, null], summary: shared }
    const visible = { note: "[JOB] + [JOB]", tokenCount: 0, active: false }
    const output = { "X-Api_Key": "[REDACTED]", items: [visible, null], summary: visible }

    const json = JSON.stringify(input)
    expect(redact(input)).toStrictEqual(output)
    expect(JSON.stringify(input)).toBe(json)
    expect(JSON.parse(Redaction.redactJsonString(json, redact))).toStrictEqual(output)
  })
})
