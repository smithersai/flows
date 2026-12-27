import type { Entry, RunId, Seq, SourceId, SourceSeq } from "@smthrs/journal/JournalEvent"
import type { LineageEdge } from "../src/Frame.ts"
import type { JournalRecord } from "../src/MemoryTimeTravelStore.ts"

export const owner = { hostId: "offline", pid: 1, nonce: "local" }
export const frame = (seq: number, lineageId = "root") => ({ lineageId, seq })
export const anchor = (seq: number, changeId = "c" + seq, lineageId = "root", runId = "r") => ({
  runId,
  frame: frame(seq, lineageId),
  changeId
})
export const edge = (parentRunId: string, parentSeq: number, childRunId: string, attached = true): LineageEdge => ({
  parentRunId,
  parentSeq,
  childRunId,
  attached,
  kind: attached ? "child" : "fork"
})
export const row = (
  seq: number,
  payload: unknown,
  eventType = "flows.engine.run-decision",
  lineageId = "root",
  runId = "r"
): JournalRecord => ({ seq, eventType, lineageId, payload, runId, eventId: runId + "-" + seq })
export const decision = (seq: number, state: unknown, lineageId = "root", runId = "r") =>
  row(seq, { state }, "flows.engine.run-decision", lineageId, runId)
export const started = (seq: number, stepKeyDigest: string, attempt: number) =>
  row(seq, { stepKeyDigest, attempt }, "flows.engine.attempt-started")
export const entry = (
  seq: number,
  eventType: string,
  payload: unknown,
  meta: Entry["meta"] = { lineageId: "root" }
): Entry => ({
  runId: "r" as RunId,
  seq: seq as Seq,
  eventId: "e-" + seq,
  sourceId: "offline" as SourceId,
  sourceSeq: seq as SourceSeq,
  emittedAtMs: seq,
  eventType,
  payload,
  meta
})
