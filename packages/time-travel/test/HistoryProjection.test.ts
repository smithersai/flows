import * as Journal from "@smthrs/journal/Journal"
import type { Entry } from "@smthrs/journal/JournalEvent"
import * as Cache from "@smthrs/step-cache/CacheStore"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import * as Replay from "../src/internal/Replay.ts"
import * as Projector from "../src/internal/SnapshotProjector.ts"
import { make } from "../src/MemoryTimeTravelStore.ts"
import { TimeTravelStore } from "../src/TimeTravelStore.ts"
import { anchor, entry, frame } from "./HistoryFixtures.ts"

const run = Effect.runSync
const keyed = (seq: number, cacheKey = "shared", lineageId = "root") =>
  entry(seq, "result", seq, { cacheKey, lineageId })

function reader(pages: Entry[][], seq = 10, result: unknown = "cached") {
  const requests: unknown[] = []
  const reads: unknown[] = []
  const calls: number[] = []
  const journal = Journal.makeNoop({
    entries: (options) =>
      Effect.sync(() => {
        const rows = pages[requests.length] ?? []
        requests.push(options)
        return { entries: rows, hasMore: requests.length < pages.length }
      })
  })
  const cache = Cache.makeNoop({
    get: (key, options) =>
      Effect.sync(() => {
        reads.push([key, options])
        return Option.some({
          keyDigest: key,
          result,
          meta: {},
          createdAtMs: 1,
          recordedRunId: "r",
          recordedEventSeq: 1
        })
      })
  })
  const replay = Replay.rederive(frame(seq), {
    initial: [] as unknown[],
    reduce: (acc, e, sealed) => {
      calls.push(e.seq)
      return [...acc, [e.payload, sealed]]
    }
  }, { runId: "r", pageSize: 3 }).pipe(
    Effect.provideService(Journal.Journal, journal),
    Effect.provideService(Cache.CacheStore, cache)
  )
  return { requests, reads, calls, replay }
}

describe("journal prefix normalization", () => {
  it("shared keys request separate recorded versions at distinct coordinates", () => {
    const r = reader([[keyed(0), keyed(5)]])
    run(r.replay)
    expect(r.reads).toEqual([["shared", { recordedBy: { runId: "r", eventSeq: 0 } }], ["shared", {
      recordedBy: { runId: "r", eventSeq: 5 }
    }]])
  })
  it("duplicate rows provoke just one cache read across page boundaries", () => {
    const r = reader([[keyed(1)], [keyed(1), keyed(2)]])
    run(r.replay)
    expect(r.reads).toHaveLength(2)
  })
  it("a future cache key is never consulted for an earlier frame", () => {
    const r = reader([[entry(0, "start", 0), keyed(4)]], 3)
    run(r.replay)
    expect(r.reads).toEqual([])
  })
  it("a sibling cache key is skipped even inside a valid prefix", () => {
    const r = reader([[entry(0, "start", 0), keyed(1, "k", "s")]])
    run(r.replay)
    expect(r.reads).toEqual([])
  })
  it("a lineage-free prelude is included before the first matching event", () => {
    const r = reader([[entry(0, "plan", "common", {}), entry(2, "step", 2)]])
    expect(run(r.replay)).toEqual([["common", undefined], [2, undefined]])
  })
  it("a generic prelude alone does not establish lineage presence", () => {
    const r = reader([[entry(0, "plan", 0, {}), keyed(2)]], 1)
    expect(run(Effect.flip(r.replay)).code).toBe("not_found")
  })
  it("the next request advances to the largest coordinate in a shuffled page", () => {
    const r = reader([[keyed(5), keyed(1)], [keyed(8)]])
    run(r.replay)
    expect(r.requests).toEqual([{ runId: "r", limit: 3 }, { runId: "r", limit: 3, after: 5 }])
  })
  it("a page starting beyond the frame can be followed by an eligible late row", () => {
    const r = reader([[keyed(7)], [keyed(2)]], 2)
    expect(run(r.replay)).toEqual([[2, "cached"]])
  })
  it("a zero-coordinate continuation is distinguishable from no cursor", () => {
    const r = reader([[keyed(0)], [keyed(1)]])
    run(r.replay)
    expect(r.requests[1]).toMatchObject({ after: 0 })
  })
  it("regressing pagination aborts before projection or cache lookup", () => {
    const r = reader([[keyed(4)], [keyed(2)], [keyed(5)]])
    expect(run(Effect.flip(r.replay)).code).toBe("invalid")
    expect([r.reads, r.calls]).toEqual([[], []])
  })
  it("a terminal empty page still folds the preceding evidence", () => {
    const r = reader([[keyed(1)], []])
    expect(run(r.replay)).toEqual([[1, "cached"]])
  })
  it("false is a present cache result", () => {
    expect(run(reader([[keyed(1)]], 1, false).replay)).toEqual([[1, false]])
  })
  it("a null cache value is distinct from absent evidence in the same page", () => {
    const r = reader([[keyed(0), entry(1, "other", 1)]], 1, null)
    expect(run(r.replay)).toEqual([[0, null], [1, undefined]])
  })
  it("cache keys can accompany shared entries without lineage metadata", () => {
    const r = reader([[entry(0, "common", 0, { cacheKey: "x" }), entry(1, "start", 1)]])
    expect(run(r.replay)).toEqual([[0, "cached"], [1, undefined]])
  })
})

const snapshot = (seq: number, payload: unknown) => entry(seq, "flows.engine.snapshot-identified", payload)
const plan = (seq: number, digest: string) => entry(seq, "flows.engine.plan-recorded", { digest })
function projector(rows: Entry[], store = make()) {
  const journal = Journal.makeNoop({ entries: () => Effect.succeed({ entries: rows, hasMore: false }) })
  const project = Projector.project("r").pipe(
    Effect.provideService(Journal.Journal, journal),
    Effect.provideService(TimeTravelStore, store)
  )
  return { store, project }
}

describe("anchor projection", () => {
  it("a plan-only journal carries its revision without materializing an anchor", () => {
    const p = projector([plan(0, "p")])
    expect(run(p.project)).toEqual({ anchors: 0, planDigest: "p", changeId: undefined })
    expect(p.store.state().snapshots).toEqual([])
  })
  it("a planless initial pointer is persisted without a digest property", () => {
    const p = projector([snapshot(0, { snapshotId: "s" })])
    run(p.project)
    expect(p.store.state().snapshots).toStrictEqual([anchor(0, "s")])
  })
  it("a new plan alone cannot retroactively restamp an existing anchor", () => {
    const p = projector([plan(0, "p"), snapshot(1, { snapshotId: "s" }), plan(2, "q")])
    expect(run(p.project).planDigest).toBe("q")
    expect(p.store.state().snapshots).toEqual([{ ...anchor(1, "s"), planDigest: "p" }])
  })
  it("subgraph changes apply to the next carried pointer", () => {
    const p = projector([
      snapshot(1, { snapshotId: "s" }),
      entry(2, "flows.engine.subgraph-appended", { digest: "sub" }),
      snapshot(3, { carried: true })
    ])
    run(p.project)
    expect(p.store.state().snapshots.at(-1)).toEqual({ ...anchor(3, "s"), planDigest: "sub" })
  })
  it("an old persisted pointer cannot seed the next rebuild", () => {
    const p = projector([snapshot(2, { carried: true })], make({ snapshots: [anchor(0)] }))
    expect(run(p.project).anchors).toBe(0)
    expect(p.store.state().snapshots).toEqual([anchor(0)])
  })
  it("a future plan version stops the fold before the next anchor", () => {
    const p = projector([
      entry(1, "flows.engine.plan-recorded", { version: 2, digest: "new" }),
      snapshot(2, { snapshotId: "s" })
    ])
    expect(run(Effect.flip(p.project)).code).toBe("invalid")
    expect(p.store.state().snapshots).toEqual([])
  })
  it("a bad carried marker leaves only the already confirmed prefix", () => {
    const p = projector([
      snapshot(1, { snapshotId: "s" }),
      snapshot(2, { carried: "yes" }),
      snapshot(3, { snapshotId: "t" })
    ])
    expect(run(Effect.flip(p.project)).message).toContain("e-2")
    expect(p.store.state().snapshots).toEqual([anchor(1, "s")])
  })
  it("a rejected write fails the projection rather than counting a phantom anchor", () => {
    const p = projector([snapshot(1, { snapshotId: "s" })], make({ failAt: "recordSnapshot" }))
    expect(run(Effect.flip(p.project)).message).toContain("recordSnapshot")
    expect(p.store.state().snapshots).toEqual([])
  })
  it("each pointer is indexed under its own lineage", () => {
    const p = projector([
      snapshot(1, { snapshotId: "s" }),
      entry(2, "flows.engine.snapshot-identified", { snapshotId: "t" }, { lineageId: "other" })
    ])
    run(p.project)
    expect(run(p.store.snapshotAt("r", frame(2)))).toEqual(anchor(1, "s"))
    expect(run(p.store.snapshotAt("r", frame(2, "other")))).toEqual(anchor(2, "t", "other"))
  })
  it("a snapshot row attributes its pointer to the journal's run", () => {
    const p = projector([snapshot(2, { snapshotId: "s", runId: "stale" })])
    run(p.project)
    expect(p.store.state().snapshots).toStrictEqual([anchor(2, "s")])
  })
})
