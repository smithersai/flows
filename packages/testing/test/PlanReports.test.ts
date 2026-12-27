import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { make, render } from "../src/Plan.ts"
import { expectPlan, expectPlans } from "../src/PlanAssertions.ts"
import type { PlanLike, PlanNodeLike } from "../src/PlanLike.ts"

const empty: PlanLike = { nodes: [], edges: [] }
const node = (id: string): PlanNodeLike => ({ id, key: id, kind: "step", effects: [], sealed: true })
const site = { tag: "sandbox", options: { profile: "docs", image: "base" } }
const placed = { ...node("build"), placement: site, effects: ["z", "a"] }
const plan: PlanLike = { nodes: [placed, node("audit")], edges: [{ from: "build", to: "audit" }] }
const check = expectPlan(plan)
const run = Effect.runSync
const failure = <E>(test: Effect.Effect<void, E>) => run(Effect.flip(test))

describe("Snapshot rendering", () => {
  it("does not emit placeholder headers or a trailing line for an empty plan", () => {
    expect(render(empty)).toBe("")
  })
  it("sorts a copy of both the node list and nested effect arrays", () => {
    const ordered = make(plan)
    expect(ordered.nodes.map((n) => n.id)).toEqual(["audit", "build"])
    expect(ordered.nodes[1]?.effects).toEqual(["a", "z"])
    expect(plan.nodes.map((n) => n.id)).toEqual(["build", "audit"])
    expect(placed.effects).toEqual(["z", "a"])
  })
  it("uses destination as the tie breaker when ordering outgoing edges", () => {
    expect(render({ ...empty, edges: [{ from: "a", to: "z" }, { from: "a", to: "b" }] })).toBe(
      "edge a -> b\nedge a -> z"
    )
  })
  it("omits empty option braces on tag-only placement", () => {
    const local = { ...node("x"), placement: { tag: "local", options: {} } }
    expect(render({ ...empty, nodes: [local] })).toBe("node x key=x kind=step placement=local sealed=true effects=[]")
  })
  it("orders option keys in the inline placement payload", () => {
    expect(render(plan)).toContain("placement=sandbox{\"image\":\"base\",\"profile\":\"docs\"}")
  })
  it("drops undefined fields while retaining array positions", () => {
    expect(render({ ...empty, envelope: { optional: undefined, items: [1, undefined, 2] } })).toBe(
      "envelope {\"items\":[1,null,2]}"
    )
  })
  it("distinguishes large integers from text in an envelope", () => {
    expect(render({ ...empty, envelope: { budget: 9007199254740993n } })).toBe(
      "envelope {\"budget\":{\"_tag\":\"BigInt\",\"value\":\"9007199254740993\"}}"
    )
  })
  it("renders circular references without losing their parent fields", () => {
    const envelope: Record<string, unknown> = { name: "outer" }
    envelope.self = envelope
    expect(render({ ...empty, envelope })).toBe("envelope {\"name\":\"outer\",\"self\":{\"_tag\":\"Circular\"}}")
  })
  it("does not classify shared sibling references as circular", () => {
    const shared = { id: 1 }
    expect(render({ ...empty, envelope: { a: shared, b: shared } })).toBe(
      "envelope {\"a\":{\"id\":1},\"b\":{\"id\":1}}"
    )
  })
  it("projects callable metadata without invoking it", () => {
    const callback = () => {
      throw new Error("not a runner")
    }
    expect(render({ ...empty, envelope: { callback } })).toBe("envelope {\"callback\":{\"_tag\":\"Function\"}}")
  })
})

describe("Scoped plan diagnostics", () => {
  it("returns sorted alternatives for an absent scoped node", () => {
    expect(failure(check.node("review").tier(undefined))).toMatchObject({
      code: "missing_node",
      expected: "review",
      actual: ["audit", "build"]
    })
  })
  it("accepts an object containing just the tag without requiring exact options", () => {
    expect(run(check.placement("build", { tag: site.tag }))).toBeUndefined()
  })
  it("compares explicitly empty placement options exactly", () => {
    expect(failure(check.placement("build", { tag: site.tag, options: {} }))).toMatchObject({
      code: "placement_mismatch",
      actual: site
    })
  })
  it("distinguishes absent placement from an explicit local site", () => {
    expect(run(check.placement("audit", undefined))).toBeUndefined()
    expect(failure(check.placement("audit", "local"))).toMatchObject({ expected: "local" })
  })
  it("does not silently deduplicate expected effect labels", () => {
    expect(failure(check.declaresEffects("build", ["z", "a", "a"]))).toMatchObject({
      expected: ["a", "a", "z"],
      actual: ["a", "z"]
    })
  })
  it("treats nested envelope object order as irrelevant but keeps array order", () => {
    const scoped = expectPlan({ ...empty, envelope: { rules: { enabled: true, paths: ["a", "b"] } } })
    expect(run(scoped.envelope({ rules: { paths: ["a", "b"], enabled: true } }))).toBeUndefined()
    expect(failure(scoped.envelope({ rules: { enabled: true, paths: ["b", "a"] } })).code).toBe("envelope_mismatch")
  })
  it("distinguishes missing required edges before extra edges in exact mode", () => {
    expect(failure(check.edges([["audit", "build"]], { exact: true }))).toMatchObject({
      code: "missing_edge",
      actual: [["build", "audit"]]
    })
  })
  it("shows unchanged context and deleted trailing lines in snapshot diagnostics", () => {
    const snapshot = render(plan)
    const error = failure(check.matchesSnapshot(snapshot + "\nedge stale -> audit"))
    expect(error.message).toContain("  edge build -> audit\n- edge stale -> audit")
    expect(error.actual).toBe(snapshot)
  })
})

describe("Coverage exceptions", () => {
  it("matches literal punctuation in patterns", () => {
    const options = { allowUnreached: ["root.[draft]*"] }
    expect(run(expectPlans([]).covers(["root.[draft].one"], options))).toBeUndefined()
    expect(failure(expectPlans([]).covers(["rootXa"], options)).code).toBe("coverage_mismatch")
  })
  it("anchors both ends of coverage patterns", () => {
    const error = failure(expectPlans([]).covers(["xstage.end", "stage.ending"], { allowUnreached: ["stage*end"] }))
    expect(error.message).toContain("xstage.end, stage.ending")
  })
  it("permits multiple wildcards with empty spans", () => {
    expect(run(expectPlans([]).covers(["step.final", "step1.branch.final"], { allowUnreached: ["step*.*final"] })))
      .toBeUndefined()
  })
  it("deduplicates actual coverage from overlapping plans and names only unexcused gaps", () => {
    const error = failure(
      expectPlans([plan, plan]).covers(["audit", "optional", "review"], { allowUnreached: ["optional"] })
    )
    expect(error.actual).toEqual(["audit", "build"])
    expect(error.message).toContain("Unreached node: review.")
  })
})
