import * as KeyMaterial from "../src/KeyMaterial.ts"
import type * as Plan from "../src/Plan.ts"

// Persisted identifiers are opaque to the reader, store, and diff.
export const key = (revision: number): string => "key1_" + revision.toString(16).padStart(64, "0")

export const literal = (value: unknown): KeyMaterial.InputRef => ({ _tag: "Literal", value })
export const ref = (from: string, ...path: string[]): KeyMaterial.InputRef => ({ _tag: "Ref", from, path })
export const pending = (from: string): KeyMaterial.InputRef => ({ _tag: "Pending", from })

export const node = (
  id: string,
  revision = 1,
  changes: Partial<KeyMaterial.KeyMaterial> = {}
): Plan.PlanNode => {
  const material: KeyMaterial.KeyMaterial = {
    version: KeyMaterial.version,
    kind: "sealed",
    body: { action: id },
    inputs: [],
    layers: [],
    capabilities: [],
    ...changes
  }
  return {
    id,
    material,
    key: key(revision),
    kind: "step",
    effects: { reads: [], writes: [], boundaryMode: "hard" },
    strategy: "serialize",
    runtime: "delay-rebase",
    priority: 0,
    generation: 0,
    dependsOn: KeyMaterial.dependencies(material),
    conflicts: []
  }
}

export const plan = (...nodes: Plan.PlanNode[]): Plan.Plan => ({
  planId: "fixture",
  flow: "example/Publish",
  generation: 0,
  digest: key(10),
  baseDigest: key(10),
  nodes
})

export const grow = (base: Plan.Plan, ...nodes: Plan.PlanNode[]): Plan.Plan => {
  const generation = base.generation + 1
  return {
    ...base,
    generation,
    digest: key(10 + generation),
    nodes: [...base.nodes, ...nodes.map((item) => ({ ...item, generation }))]
  }
}
