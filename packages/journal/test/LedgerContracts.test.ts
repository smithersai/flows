import { Schema } from "effect"
import { expect, it } from "vitest"
import * as J from "../src/Journal.ts"
import * as Event from "../src/JournalEvent.ts"

const coords = { seq: 0, sourceSeq: 2 }
const accepted = { _tag: "Accepted", ...coords }
const duplicate = { _tag: "Duplicate", ...coords, status: "committed" }
const dropped = { _tag: "Dropped", ...coords, policy: "drop-newest" }
const runId = "r"
const row = {
  runId,
  ...coords,
  sourceId: "p",
  eventType: "note",
  payload: null,
  meta: {},
  eventId: "e",
  emittedAtMs: 0
}
const checkpoint = { runId, seq: 0, state: null, createdAtMs: 1, compactedAtMs: null }

it("a drop is representable only on the telemetry channel", () => {
  expect(Schema.is(J.EmitReceipt)(dropped)).toBe(true)
  expect(Schema.is(J.DurableReceipt)(dropped)).toBe(false)
})
it("an eviction is an accepted receipt with a positive count", () => {
  const evicted = { policy: "drop-oldest", count: 2 }
  expect(Schema.is(J.EmitReceipt)({ ...accepted, evicted })).toBe(true)
  expect(Schema.is(J.EmitReceipt)({ ...accepted, evicted: { ...evicted, count: 0 } })).toBe(false)
})
it("drop-newest cannot claim a previous entry was evicted", () => {
  expect(Schema.is(J.Accepted)({ ...accepted, evicted: { policy: "drop-newest", count: 1 } })).toBe(false)
})
it("drop-oldest cannot be reported as a discarded incoming entry", () => {
  expect(Schema.is(J.Dropped)({ ...dropped, policy: "drop-oldest" })).toBe(false)
})
it("a duplicate must disclose pending or committed status", () => {
  expect(Schema.is(J.Duplicate)({ ...duplicate, status: "pending" })).toBe(true)
  expect(Schema.is(J.Duplicate)({ ...duplicate, status: "accepted" })).toBe(false)
  expect(Schema.is(J.Duplicate)({ _tag: "Duplicate", ...coords })).toBe(false)
})
it("durable acceptance and committed duplicates retain both coordinate domains", () => {
  for (const receipt of [accepted, duplicate]) {
    expect(Schema.decodeUnknownSync(J.DurableReceipt)(receipt)).toStrictEqual(receipt)
  }
})
it("unknown receipt tags do not decode as successful acknowledgements", () => {
  expect(Schema.is(J.EmitReceipt)({ ...accepted, _tag: "Received" })).toBe(false)
})
it("an automatic producer position is available on input only", () => {
  const input = { runId, sourceId: "p", eventType: "created", payload: false }
  expect(Schema.decodeUnknownSync(Event.Input)(input).sourceSeq).toBeUndefined()
  expect(() => Schema.decodeUnknownSync(Event.Entry)({ ...row, sourceSeq: undefined })).toThrow()
})
it("producer sequence numbers cannot be fractional", () => {
  expect(() => Schema.decodeUnknownSync(Event.Input)({ ...row, sourceSeq: 0.5 })).toThrow()
})
it("an invalid canonical coordinate invalidates the entire page", () => {
  expect(() => Schema.decodeUnknownSync(J.EntriesPage)({ entries: [row, { ...row, seq: -1 }], hasMore: false }))
    .toThrow()
})
it("a committed entry requires an event identity even with source coordinates", () => {
  expect(() => Schema.decodeUnknownSync(Event.Entry)({ ...row, eventId: undefined })).toThrow()
})
it("timestamps on committed records must be nonnegative whole milliseconds", () => {
  const read = Schema.decodeUnknownSync(Event.Entry)
  expect(read(row).emittedAtMs).toBe(0)
  for (const emittedAtMs of [-1, 0.5]) expect(() => read({ ...row, emittedAtMs })).toThrow()
})
it("page decoding reconstructs committed entries from a JSON envelope", () => {
  const decoded = Schema.decodeUnknownSync(J.EntriesPage)({ entries: [row], hasMore: true })
  expect(decoded.entries[0]).toBeInstanceOf(Event.Entry)
  expect(decoded.entries[0]).toMatchObject(row)
})
it("continuation indicators cannot be numeric flags", () => {
  expect(() => Schema.decodeUnknownSync(J.EntriesPage)({ entries: [], hasMore: 0 })).toThrow()
})
it("a page must request at least one whole entry", () => {
  expect([0, 0.5, 1].map((limit) => Schema.is(J.EntriesOptions)({ runId, limit }))).toEqual([false, false, true])
})
it("stream cursors distinguish the beginning from sequence zero", () => {
  const read = Schema.decodeUnknownSync(J.StreamOptions)
  expect(read({ runId })).not.toHaveProperty("afterSequence")
  expect(read({ runId, afterSequence: 0 }).afterSequence).toBe(0)
  expect(() => read({ runId, afterSequence: -1 })).toThrow()
})
it("a checkpoint wire value differentiates pending compaction from epoch zero", () => {
  const decode = Schema.decodeUnknownSync(J.Checkpoint)
  expect(decode(checkpoint).compactedAtMs).toBeNull()
  expect(decode({ ...checkpoint, compactedAtMs: 0 }).compactedAtMs).toBe(0)
})
it("a checkpoint record cannot omit its compaction marker", () => {
  expect(() => Schema.decodeUnknownSync(J.Checkpoint)({ ...checkpoint, compactedAtMs: undefined })).toThrow()
})
it("writing a checkpoint requires a concrete canonical offset", () => {
  expect(Schema.is(J.CheckpointOptions)({ runId, state: { offset: 1 } })).toBe(false)
  expect(Schema.is(J.CheckpointOptions)({ runId, state: { offset: 1 }, seq: 0 })).toBe(true)
})
it("default compaction is represented by omission, not a negative sentinel", () => {
  expect(Schema.is(J.CompactOptions)({ runId })).toBe(true)
  expect(Schema.is(J.CompactOptions)({ runId, upTo: -1 })).toBe(false)
})
it("compaction receipts allow idempotent zero deletes and reject negative counts", () => {
  const result = { runId, checkpointSeq: 2, deleted: 0 }
  expect(Schema.is(J.Compacted)(result)).toBe(true)
  expect(Schema.is(J.Compacted)({ ...result, deleted: -1 })).toBe(false)
})
it("typed compaction errors retain their resync coordinates through serialization", () => {
  const failure = new J.JournalError({ code: "compacted", message: "resume", checkpointSeq: 3 as Event.Seq })
  const encoded = Schema.encodeSync(J.JournalError)(failure)
  expect(Schema.decodeUnknownSync(J.JournalError)(encoded)).toMatchObject({ code: "compacted", checkpointSeq: 3 })
})
it("a legacy unrecognized failure code cannot masquerade as a known journal failure", () => {
  expect(Schema.is(J.JournalErrorCode)("closed")).toBe(false)
  expect(Schema.is(J.JournalErrorCode)("journal_closed")).toBe(true)
})
it("queue configuration separates rejection from loss policies", () => {
  expect(["reject", "drop-newest", "drop-oldest", "drop"].filter(Schema.is(J.OverflowPolicy))).toEqual([
    "reject",
    "drop-newest",
    "drop-oldest"
  ])
})
