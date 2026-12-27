import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { type JournalRecord, make } from "../src/MemoryTimeTravelStore.ts"
import { anchor, decision, frame, row, started } from "./HistoryFixtures.ts"

const run = Effect.runSync
const state = (records: JournalRecord[], seq = 10) => run(make({ records }).stateAt("r", frame(seq)))
const attempts = (records: JournalRecord[], seq = 10) => run(make({ records }).attemptsAt("r", frame(seq)))
const ref = (stepKeyDigest: string, attempt: number) => ({ stepKeyDigest, attempt })

describe("decision history", () => {
  it("resolves the greatest sequence even when rows arrive backwards", () => {
    expect(state([decision(3, 30), decision(1, 10), decision(2, 20)])).toBe("30")
  })
  it("a JSON null clears a previous object", () => {
    expect(state([decision(0, { x: 1 }), decision(1, null)])).toBe("null")
  })
  it("a false state survives a later decision without state", () => {
    expect(state([decision(0, false), row(1, { status: "suspended" })])).toBe("false")
  })
  it("null and missing payloads leave the last state intact", () => {
    expect(state([decision(0, 0), row(1, null), row(2, undefined)])).toBe("0")
  })
  it("an absent first decision has no encoded state", () => {
    expect(state([decision(3, "waiting")], 2)).toBeUndefined()
  })
  it("a frame in a gap inherits the previous decision", () => {
    expect(state([decision(2, "left"), decision(9, "right")], 8)).toBe("\"left\"")
  })
  it("a state-shaped payload on a different event cannot replace a decision", () => {
    expect(state([decision(0, 1), row(1, { state: 2 }, "annotation")])).toBe("1")
  })
  it("a sibling run sharing a lineage cannot fill the frame", () => {
    expect(state([decision(0, 1, "root", "other")])).toBeUndefined()
  })
  it("strings containing JSON remain strings", () => {
    expect(JSON.parse(state([decision(0, "{\"ok\":true}")])!)).toBe("{\"ok\":true}")
  })
  it("a deferred decision read sees the suffix removed before execution", () => {
    const store = make({ records: [decision(1, 1), decision(3, 3)] })
    const read = store.stateAt("r", frame(3))
    expect(run(read)).toBe("3")
    run(store.archiveAndTruncate("r", frame(1), [], { hostId: "host", pid: 1, nonce: "n" }))
    expect(run(read)).toBe("1")
  })
})

describe("attempt admission", () => {
  it("keeps multiple tries for a step even when a number is skipped", () => {
    expect(attempts([started(0, "a", 0), started(3, "a", 2)])).toEqual([ref("a", 0), ref("a", 2)])
  })
  it("distinguishes equal attempt numbers across steps", () => {
    expect(attempts([started(1, "a", 1), started(2, "b", 1)])).toEqual([ref("a", 1), ref("b", 1)])
  })
  it("orders results by first admission despite duplicate and unordered rows", () => {
    expect(attempts([started(3, "z", 1), started(2, "a", 0), started(1, "z", 1)])).toEqual([ref("z", 1), ref("a", 0)])
  })
  it("does not infer a start from a completion", () => {
    expect(attempts([row(1, ref("a", 1), "flows.engine.attempt-completed")])).toEqual([])
  })
  it("ignores a numeric string until a numeric attempt is recorded", () => {
    const malformed = row(0, { stepKeyDigest: "z", attempt: "0" }, "flows.engine.attempt-started")
    expect(attempts([malformed, started(1, "a", 0)])).toEqual([ref("a", 0)])
  })
  it("discards row-local metadata from an admitted reference", () => {
    expect(attempts([row(0, { ...ref("a", 0), note: 1 }, "flows.engine.attempt-started")])).toStrictEqual([ref("a", 0)])
  })
  it("filters another run with the same step identity", () => {
    expect(attempts([{ ...started(1, "a", 0), runId: "other" }, started(2, "a", 1)])).toEqual([ref("a", 1)])
  })
  it("admits the very first attempt at coordinate zero", () => {
    expect(attempts([started(0, "a", 0), started(1, "b", 0)], 0)).toEqual([ref("a", 0)])
  })
})

describe("anchor index", () => {
  it("does not fall forward when only later anchors exist", () => {
    expect(run(make({ snapshots: [anchor(2)] }).snapshotAt("r", frame(1)))).toBeUndefined()
  })
  it("chooses the latest eligible anchor independently of insertion order", () => {
    const store = make({ snapshots: [anchor(8), anchor(4), anchor(1)] })
    expect(run(store.snapshotAt("r", frame(7)))).toEqual(anchor(4))
    expect(store.state().snapshots).toEqual([anchor(8), anchor(4), anchor(1)])
  })
  it("upserting a coordinate preserves siblings in the other run and lineage", () => {
    const sibling = anchor(1, "s", "sibling"), other = anchor(1, "o", "root", "other")
    const store = make({ snapshots: [anchor(1), sibling, other] })
    run(store.recordSnapshot(anchor(1, "new")))
    expect(run(store.snapshotAt("r", frame(1, "sibling")))).toEqual(sibling)
    expect(run(store.snapshotAt("other", frame(1)))).toEqual(other)
  })
  it("replacing an anchor with a planless record clears its old plan", () => {
    const store = make({ snapshots: [{ ...anchor(1), planDigest: "p" }] })
    run(store.recordSnapshot(anchor(1, "next")))
    expect(run(store.snapshotAt("r", frame(1)))).toStrictEqual(anchor(1, "next"))
  })
  it("a backfilled older anchor affects the gap but leaves the head alone", () => {
    const store = make({ snapshots: [anchor(9)] })
    run(store.recordSnapshot(anchor(3)))
    expect(run(store.snapshotAt("r", frame(4)))).toEqual(anchor(3))
    expect(run(store.snapshotAt("r", frame(10)))).toEqual(anchor(9))
  })
  it("an anchor correction does not rewrite a previously read inspection", () => {
    const store = make({ snapshots: [anchor(0)] })
    const before = store.state()
    run(store.recordSnapshot(anchor(0, "new")))
    expect(before.snapshots).toEqual([anchor(0)])
  })
})
