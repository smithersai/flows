import { Effect, Schema } from "effect"
import { bench } from "vitest"
import * as J from "../src/Journal.ts"
import * as Event from "../src/JournalEvent.ts"
import * as TestJournal from "../src/test/TestJournal.ts"
import { append, event, run } from "./LedgerFixtures.ts"

const rows = Array.from({ length: 128 }, (_, i) => {
  const input = event(i, "editor:" + (i % 4))
  return {
    ...input,
    seq: i,
    emittedAtMs: i,
    eventId: Event.makeEventId(run, input.sourceId, input.sourceSeq!),
    meta: { lane: "view" }
  }
})
const wire = { entries: rows, hasMore: true }
const read = Schema.decodeUnknownSync(J.EntriesPage)
const encode = Schema.encodeSync(J.EntriesPage)
const page = read(wire)
const admit = Schema.decodeUnknownSync(Event.Input)
const statuses = rows.map((e) => ({
  _tag: e.seq % 2 ? "Duplicate" : "Accepted",
  seq: e.seq,
  sourceSeq: e.sourceSeq,
  status: "committed"
}))
const decodeReceipt = Schema.decodeUnknownSync(J.DurableReceipt)
bench("decode 128 entries with metadata", () => {
  read(wire)
})
bench("encode a 128-entry page", () => {
  encode(page)
})
bench("prepare 128 journal inputs", () => {
  for (const row of rows) admit(row)
})
bench("decode mixed durable receipts", () => {
  for (const status of statuses) decodeReceipt(status)
})
bench("format producer ids across four sources", () => {
  for (const row of page.entries) Event.makeEventId(row.runId, row.sourceId, row.sourceSeq)
})

const cycle = (atomic: boolean) =>
  Effect.gen(function*() {
    const journal = yield* J.Journal
    const write = append(journal, 32)
    if (atomic) yield* journal.transact(write)
    else yield* write
    const result = yield* journal.entries({ runId: run, limit: 32 })
    if (result.entries.length !== 32 || result.hasMore) throw new Error("incomplete journal page")
  }).pipe(Effect.provide(TestJournal.layer()), Effect.scoped)

bench("open SQLite, append 32 entries individually, read and close", async () => {
  await Effect.runPromise(cycle(false))
})
bench("open SQLite, append 32 entries atomically, read and close", async () => {
  await Effect.runPromise(cycle(true))
})
