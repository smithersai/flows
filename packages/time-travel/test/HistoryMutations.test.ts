import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { make, type Options } from "../src/MemoryTimeTravelStore.ts"
import { anchor, decision, edge, frame, owner, started } from "./HistoryFixtures.ts"

const run = Effect.runSync
const audit = (id: string) => ({ id, runId: "r", frame: frame(1), status: "in_progress" as const })
const receipt = (id: string) => ({ id, auditId: "a", effectId: "e" + id, receipt: { id } })
const history = [decision(0, "initial"), started(2, "x", 1), decision(4, "tail")]
const branch = (options: Options = {}) => make({ records: history, ...options })
const cut = (store: ReturnType<typeof make>, seq = 1) => run(store.archiveAndTruncate("r", frame(seq), [], owner))

describe("archive boundaries", () => {
  it("an edge originating on the retained frame protects its whole subtree", () => {
    const edges = [edge("r", 1, "a"), edge("a", 9, "b")]
    const store = branch({ edges })
    expect(run(store.descendants("r", frame(1)))).toEqual({ attached: [], detached: [] })
    cut(store)
    expect(store.state().edges).toEqual(edges)
  })
  it("a detached child stops traversal even if its own child is attached", () => {
    const fork = edge("r", 4, "fork", false)
    const edges = [fork, edge("fork", 1, "child")]
    const store = branch({ edges, records: [...history, decision(1, "keep", "root", "child")] })
    expect(cut(store).orphaned).toEqual([fork])
    expect(run(store.stateAt("child", frame(1)))).toBe("\"keep\"")
    expect(store.state().edges).toEqual(edges)
  })
  it("reports an orphan even when it is below an attached child", () => {
    const detached = edge("a", 0, "b", false)
    const store = branch({ edges: [detached, edge("r", 2, "a")] })
    expect(cut(store).orphaned).toEqual([detached])
    expect(store.state().edges).toEqual([detached])
  })
  it("an empty intermediate child still connects a populated grandchild", () => {
    const store = branch({ edges: [edge("a", 0, "b"), edge("r", 4, "a")], records: [decision(0, 7, "root", "b")] })
    expect(cut(store).archived).toBe(1)
    expect(run(store.archivedAt("b", 0))).toBe(true)
  })
  it("archives a shared descendant only once across two contributing paths", () => {
    const edges = [edge("r", 4, "a"), edge("r", 3, "b"), edge("a", 0, "c"), edge("b", 1, "c")]
    const store = branch({ edges, records: [decision(0, 9, "root", "c")] })
    expect(run(store.descendants("r", frame(1))).attached.map((e) => e.childRunId)).toEqual(["a", "b", "c"])
    expect(cut(store).archived).toBe(1)
    expect(store.state().edges).toEqual([])
  })
  it("a suffix includes the run's interleaved lineages", () => {
    const store = branch({ records: [decision(0, "left", "other"), decision(2, "right", "other")] })
    expect(cut(store).archived).toBe(1)
    expect(run(store.stateAt("r", frame(3, "other")))).toBe("\"left\"")
  })
  it("preserves unrelated branches sharing a sequence coordinate", () => {
    const other = edge("s", 2, "other")
    const store = branch({ edges: [edge("r", 2, "a"), other] })
    cut(store)
    expect(store.state().edges).toEqual([other])
    expect(run(store.archivedAt("s", 2))).toBe(false)
  })
  it("a repeated cut cannot archive the same rows twice", () => {
    const store = branch()
    cut(store)
    const before = store.state()
    expect(cut(store)).toEqual({ archived: 0, orphaned: [] })
    expect(store.state()).toEqual(before)
  })
  it("successive earlier cuts retain evidence from both commits", () => {
    const store = branch()
    expect(cut(store, 3).archived).toBe(1)
    expect(cut(store, 0).archived).toBe(1)
    expect([2, 4].map((seq) => run(store.archivedAt("r", seq)))).toEqual([true, true])
  })
  it("an empty suffix can still commit compensation evidence", () => {
    const store = branch()
    expect(run(store.archiveAndTruncate("r", frame(4), [receipt("new")], owner)).archived).toBe(0)
    expect(store.state().receipts).toEqual([receipt("new")])
  })
  it("receipts append to earlier evidence in the supplied order", () => {
    const store = branch()
    run(store.recordReceipt(receipt("a")))
    run(store.archiveAndTruncate("r", frame(2), [receipt("c"), receipt("b")], owner))
    expect(store.state().receipts.map((r) => r.id)).toEqual(["a", "c", "b"])
  })
  it("a failed commit restores child edges, suffix, prior receipts and audit state together", () => {
    const store = branch({ edges: [edge("r", 2, "c")], failAt: "archiveAndTruncate:commit" })
    run(store.writeAudit(audit("a")))
    run(store.recordReceipt(receipt("old")))
    const before = store.state()
    const error = run(Effect.flip(store.archiveAndTruncate("r", frame(1), [receipt("new")], owner)))
    expect(error.code).toBe("unknown")
    expect(store.state()).toEqual(before)
  })
  it("archived attempts disappear from subsequent admission reads", () => {
    const store = branch()
    cut(store)
    expect(run(store.attemptsAt("r", frame(10)))).toEqual([])
    expect(run(store.archivedAt("r", 2))).toBe(true)
  })
})

describe("branch isolation", () => {
  it("a fork in a sequence gap records the requested coordinate", () => {
    const store = branch()
    const fork = run(store.createFork("r", frame(3)))
    expect(fork.edge).toEqual(edge("r", 3, fork.runId, false))
    expect(run(store.stateAt(fork.runId, frame(4)))).toBe("\"initial\"")
  })
  it("forked rows have distinct event ids even for sibling forks", () => {
    const store = branch()
    run(store.createFork("r", frame(4)))
    run(store.createFork("r", frame(4)))
    expect(new Set(store.state().records.map((row) => row.eventId)).size).toBe(9)
  })
  it("forking a run with no rows still registers its lineage", () => {
    const store = make()
    const fork = run(store.createFork("r", frame(0)))
    expect(store.state().edges).toEqual([fork.edge])
    expect(run(store.stateAt(fork.runId, frame(0)))).toBeUndefined()
  })
  it("a child retains the prefix of all lineages, including their own pointers", () => {
    const store = branch({ records: [...history, decision(1, 7, "side")], snapshots: [anchor(1, "ptr", "side")] })
    const { runId } = run(store.createFork("r", frame(2)))
    expect(run(store.stateAt(runId, frame(2, "side")))).toBe("7")
    expect(run(store.snapshotAt(runId, frame(2, "side")))).toEqual(anchor(1, "ptr", "side", runId))
  })
  it("correcting the parent's anchor leaves the child's copy fixed", () => {
    const store = branch({ snapshots: [anchor(2)] })
    const { runId } = run(store.createFork("r", frame(2)))
    run(store.recordSnapshot(anchor(2, "changed")))
    expect(run(store.snapshotAt(runId, frame(2)))).toEqual(anchor(2, "c2", "root", runId))
  })
  it("the child does not inherit parent archive evidence", () => {
    const store = branch()
    cut(store)
    const { runId } = run(store.createFork("r", frame(0)))
    expect(run(store.archivedAt(runId, 4))).toBe(false)
    expect(run(store.archivedAt("r", 4))).toBe(true)
  })
  it("a live sibling does not prevent a fork of a quiet branch", () => {
    const store = branch({ edges: [edge("base", 0, "r"), edge("base", 0, "s")], liveRuns: new Set(["s"]) })
    expect(run(store.createFork("r", frame(2))).edge.parentRunId).toBe("r")
  })
  it("a commit failure leaves no copied anchors or journal ids", () => {
    const store = branch({ snapshots: [anchor(0)], failAt: "createFork:commit" })
    const before = store.state()
    expect(run(Effect.flip(store.createFork("r", frame(2)))).code).toBe("unknown")
    expect(store.state()).toEqual(before)
  })
  it("mutating the caller's live-run set after construction cannot change admission", () => {
    const liveRuns = new Set(["r"])
    const store = branch({ liveRuns })
    liveRuns.clear()
    expect(run(Effect.flip(store.createFork("r", frame(2)))).code).toBe("live_parent")
  })
  it("appending to seed collections cannot introduce new records into a fork", () => {
    const records = [...history]
    const store = branch({ records })
    records.push(decision(1, 5))
    const fork = run(store.createFork("r", frame(1)))
    expect(run(store.stateAt(fork.runId, frame(1)))).toBe("\"initial\"")
  })
})

describe("audit journal", () => {
  it("a failed audit leaves only unfinished siblings pending", () => {
    const store = make()
    for (const id of ["a", "b", "c"]) run(store.writeAudit(audit(id)))
    run(store.updateAudit("b", { status: "failed" }))
    expect(run(store.pendingAudits())).toEqual([audit("a"), audit("c")])
  })
  it("status-only updates retain diagnostic payloads", () => {
    const store = make()
    const row = { ...audit("a"), rateLimit: { remaining: 4 }, detail: ["start"] }
    run(store.writeAudit(row))
    run(store.updateAudit("a", { status: "completed" }))
    expect(store.state().audits).toEqual([{ ...row, status: "completed" }])
  })
  it("a detail patch replaces nested data while leaving recovery active", () => {
    const store = make()
    run(store.writeAudit({ ...audit("a"), detail: { prev: 2 } }))
    run(store.updateAudit("a", { detail: { now: 3 } }))
    expect(run(store.pendingAudits())).toEqual([{ ...audit("a"), detail: { now: 3 } }])
  })
  it("an unknown audit cannot silently create a new pending operation", () => {
    const store = make()
    run(store.writeAudit(audit("a")))
    expect(run(Effect.flip(store.updateAudit("missing", { status: "completed" }))).code).toBe("not_found")
    expect(store.state().audits).toEqual([audit("a")])
  })
  it("an earlier pending read is a stable snapshot across completion", () => {
    const store = make()
    run(store.writeAudit(audit("a")))
    const before = run(store.pendingAudits())
    run(store.updateAudit("a", { status: "completed" }))
    expect(before).toEqual([audit("a")])
  })
  it("failed audit updates leave the previous recovery detail visible", () => {
    const store = make({ failAt: "updateAudit" })
    run(store.writeAudit({ ...audit("a"), detail: "recoverable" }))
    run(Effect.flip(store.updateAudit("a", { detail: "lost", status: "completed" })))
    expect(run(store.pendingAudits())).toEqual([{ ...audit("a"), detail: "recoverable" }])
  })
  it("receipt inspection does not expose later writes", () => {
    const store = make()
    run(store.recordReceipt(receipt("one")))
    const before = store.state()
    run(store.recordReceipt(receipt("two")))
    expect(before.receipts).toEqual([receipt("one")])
    expect(store.state().receipts).toHaveLength(2)
  })
})
