import { Journal, type JournalEvent } from "@smthrs/journal"
import { Effect } from "effect"
import * as Selection from "../src/Selection.ts"
import { deferred } from "./ReviewFixtures.ts"

export const row = (seq: number, eventType: string, payload: unknown): JournalEvent.Entry => ({
  runId: "review" as JournalEvent.RunId,
  sourceId: "reviewer" as JournalEvent.SourceId,
  sourceSeq: seq as JournalEvent.SourceSeq,
  eventId: "review-" + seq,
  seq: seq as JournalEvent.Seq,
  emittedAtMs: seq,
  eventType,
  payload,
  meta: {}
})
export const owe = (seq: number, key: string, patch: Parameters<typeof deferred>[1] = {}) =>
  row(seq, "flows.engine.selection-deferred", deferred(key, patch))
export const close = (seq: number, planKey: string, outcome = "built") =>
  row(seq, "flows.engine.node-settled", { planKey, outcome })
export const stub = (
  primary: readonly JournalEvent.Entry[],
  others: Readonly<Record<string, readonly JournalEvent.Entry[]>> = {},
  cap = 512
) => {
  const requests: Journal.EntriesOptions[] = []
  const journal = Journal.makeNoop({
    entries: (request) =>
      Effect.sync(() => {
        requests.push(request)
        const run = request.runId
        const rows = (run === "review" ? primary : others[run] ?? []).filter((e) => e.seq > (request.after ?? -1))
        const entries = rows.slice(0, Math.min(cap, request.limit)).map((e) => ({ ...e, runId: run }))
        return { entries, hasMore: entries.length < rows.length }
      })
  })
  const query = (repaidBy: readonly string[] = []) =>
    Selection.debt("review", { repaidBy }).pipe(
      Effect.provideService(Journal.Journal, journal)
    )
  return { requests, query }
}
