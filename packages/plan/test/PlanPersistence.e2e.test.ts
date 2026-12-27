import { describe, expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as Migrations from "../src/Migrations.ts"
import * as Plan from "../src/Plan.ts"
import { diff } from "../src/PlanDiff.ts"
import * as PlanStore from "../src/PlanStore.ts"
import { grow, key, literal, node, pending, plan, ref } from "./PlanCases.ts"

const database = Layer.provideMerge(PlanStore.layer, Layer.provideMerge(Migrations.layer, TestDatabase.layer))
const scenario = <A, E>(run: (store: PlanStore.Service) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.flatMap(PlanStore.PlanStore, run).pipe(Effect.provide(database))

const read = (store: PlanStore.Service, id = "fixture") =>
  Effect.map(store.get(id), (found) => Option.getOrThrow(found))

describe("plan consumers across SQLite transactions", () => {
  it.effect("an initially empty plan can receive its first graph later", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const initial = plan()
        yield* store.record(initial, 0)
        expect((yield* read(store)).nodes).toEqual([])
        const first = grow(initial, node("first"))
        yield* store.append(first)
        expect(yield* read(store)).toEqual(first)
      })
    ))

  it.effect("records the same node and edge names independently in two runs", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const one = plan(node("root"), node("consumer", 2, { inputs: [pending("root")] }))
        const two = { ...one, planId: "other", digest: key(51), baseDigest: key(51) }
        yield* store.record(one, 1)
        yield* store.record(two, 2)
        const extended = grow(two, node("last"))
        yield* store.append(extended)
        expect(yield* read(store)).toEqual(one)
        expect(yield* read(store, "other")).toEqual(extended)
      })
    ))

  it.effect("a replayed initial registration reports the current digest after append", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const initial = plan(node("base"))
        const extended = grow(initial, node("extra"))
        yield* store.record(initial, 1)
        yield* store.append(extended)
        expect(yield* store.record(initial, 2)).toEqual({ _tag: "Conflict", digest: extended.digest })
        expect(yield* read(store)).toEqual(extended)
      })
    ))

  it.effect("a stale competing append leaves its new node id available for the next generation", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const initial = plan(node("base"))
        const winner = grow(initial, node("winner"))
        const loser = node("loser", 2, { inputs: [pending("base")] })
        yield* store.record(initial, 0)
        yield* store.append(winner)
        const stale = { ...grow(initial, loser), digest: key(50) }
        expect(yield* Effect.flip(store.append(stale))).toMatchObject({ code: "constraint" })
        expect(yield* read(store)).toEqual(winner)
        const retried = grow(winner, loser)
        yield* store.append(retried)
        expect(yield* read(store)).toEqual(retried)
      })
    ))

  it.effect("a duplicate edge rolls back the initial header and all node rows", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const dependent = node("build", 2, { inputs: [pending("base")] })
        const invalid = plan(node("base"), { ...dependent, dependsOn: ["base", "base"] })
        expect(yield* Effect.flip(store.record(invalid, 1))).toMatchObject({ code: "constraint" })
        expect(Option.isNone(yield* store.get(invalid.planId))).toBe(true)
        const corrected = plan(node("base"), dependent)
        expect(yield* store.record(corrected, 2)).toEqual({ _tag: "Recorded" })
        expect(yield* read(store)).toEqual(corrected)
      })
    ))

  it.effect("an unsupported creation timestamp does not reserve the plan id", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const initial = plan(node("base"))
        expect(yield* Effect.flip(store.record(initial, -1))).toMatchObject({ code: "constraint" })
        expect(yield* store.record(initial, 0)).toEqual({ _tag: "Recorded" })
      })
    ))

  it.effect("an idempotent retry preserves the original creation time", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const initial = plan(node("base"))
        yield* store.record(initial, 100)
        yield* store.record(initial, 200)
        const rows = yield* sql<
          { created_at_ms: number }
        >`SELECT created_at_ms FROM flows_plans WHERE plan_id = ${initial.planId}`
        expect(rows[0]?.created_at_ms).toBe(100)
      })
    ))

  it.effect("stored edges point from prerequisite to consumer and collapse repeated projections", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const initial = plan(node("root"), node("second"))
        yield* store.record(initial, 1)
        yield* store.append(grow(
          initial,
          node("consumer", 3, {
            inputs: [ref("root", "a"), ref("root", "b"), literal("ignored"), pending("second")]
          })
        ))
        const edges = yield* sql<{ from_node: string; to_node: string }>`
        SELECT from_node, to_node FROM flows_plan_edges WHERE plan_id = ${initial.planId} ORDER BY from_node
      `
        expect(edges.map((e) => [e.from_node, e.to_node])).toEqual([["root", "consumer"], ["second", "consumer"]])
      })
    ))

  it.effect("multiple nodes per generation retain ordinal order through a fresh read", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const initial = plan(node("z"), node("a"))
        const second = grow(initial, node("m"), node("b"))
        const third = grow(second, node("x"), node("c"))
        yield* store.record(initial, 1)
        yield* store.append(second)
        yield* store.append(third)
        const found = yield* read(store)
        expect(found.nodes.map((n) => n.id)).toEqual(["z", "a", "m", "b", "x", "c"])
        expect(Plan.generationNodes(found).map((n) => n.id)).toEqual(["x", "c"])
        expect(diff(initial, found).added).toEqual(["m", "b", "x", "c"])
      })
    ))

  it.effect("a new snapshot cannot overwrite metadata for an older generation", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const base = plan(node("root"))
        yield* store.record(base, 1)
        const next = grow(base, node("next"))
        yield* store.append({ ...next, nodes: [{ ...base.nodes[0]!, priority: 7 }, next.nodes[1]!] })
        expect(yield* read(store)).toEqual(next)
      })
    ))

  it.effect("persists conflict policy and complex output declarations in the same node", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const agent: Plan.PlanNode = {
          ...node("agent", 3, { nondeterministic: true, placement: { pool: "editor" } }),
          kind: "agent",
          runtime: "stop-merge",
          strategy: "lane",
          conflicts: [{ with: "writer", strategy: "lane", runtime: "stop-merge", paths: ["generated"] }],
          effects: {
            reads: [{ _tag: "Glob", include: ["src/**"], exclude: ["src/old/**"] }],
            writes: [{ _tag: "TreeArtifact", path: "generated" }],
            removes: ["last.txt"],
            boundaryMode: "expected"
          }
        }
        const initial = plan(node("writer"), agent)
        yield* store.record(initial, 1)
        expect(yield* read(store)).toEqual(initial)
      })
    ))

  it.effect("a persisted comparison keeps upstream and local explanations separate", () =>
    scenario((store) =>
      Effect.gen(function*() {
        const inputs = [ref("upstream", "data")]
        const before = plan(node("upstream", 1, { body: "v1" }), node("build", 2, { inputs }))
        const after = {
          ...plan(node("upstream", 3, { body: "v2" }), node("build", 4, { inputs, layers: ["extra"] })),
          planId: "revised",
          baseDigest: key(33),
          digest: key(33)
        }
        yield* store.record(before, 0)
        yield* store.record(after, 1)
        const report = diff(yield* read(store), yield* read(store, "revised"))
        expect(report.rekeyed.map((row) => [row.id, row.changed])).toEqual([
          ["upstream", ["body"]],
          ["build", ["layers", "input[0]"]]
        ])
      })
    ))
})
