import * as Journal from "@smthrs/journal/Journal"
import type { Entry, Seq, SourceSeq } from "@smthrs/journal/JournalEvent"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { EffectBoundary as Boundary, MemoryTimeTravelStore as Memory, TimeTravelStore as Store } from "../src/index.ts"
import { anchor, decision, entry, frame, owner, started } from "./HistoryFixtures.ts"

const run = Effect.runSync
const description: Boundary.Description = {
  id: "render",
  kind: "layout",
  tier: "compensable",
  sourceId: "editor",
  sourceSeq: 0,
  runId: "r",
  lineageId: "root",
  owner,
  changeId: "before",
  compensation: "undo-layout"
}
function recorder() {
  const log: Entry[] = []
  const journal = Journal.makeNoop({
    emitDurable: (input) =>
      Effect.sync(() => {
        const seq = log.length
        const sourceSeq = input.sourceSeq ?? (seq as SourceSeq)
        log.push({ ...entry(seq, input.eventType, input.payload), ...input, sourceSeq, meta: input.meta ?? {} })
        return { _tag: "Accepted" as const, seq: seq as Seq, sourceSeq }
      })
  })
  const reopen = () => run(Boundary.fromEntries(JSON.parse(JSON.stringify(log)) as Entry[]))
  return { journal, reopen }
}

it("an offline adapter can reopen its serialized completion and map it to a compensation receipt", () => {
  const { journal, reopen } = recorder()
  run(Boundary.guard(description, Effect.succeed({ width: 42 })).pipe(Effect.provideService(Journal.Journal, journal)))
  const [effect] = reopen()
  expect(effect).toMatchObject({ seq: 1, status: "succeeded", compensation: "undo-layout", output: { width: 42 } })
  const store = Memory.make({ records: [decision(0, 1), decision(1, 2)] })
  run(store.writeAudit({ id: "a", runId: "r", frame: frame(0), status: "in_progress" }))
  run(store.archiveAndTruncate("r", frame(0), [
    { id: "receipt", auditId: "a", effectId: effect!.id, receipt: { restore: effect!.changeId } }
  ], owner))
  run(store.updateAudit("a", { status: "completed" }))
  expect(store.state().receipts).toMatchObject([{ effectId: "render", receipt: { restore: "before" } }])
  expect(run(store.pendingAudits())).toEqual([])
  expect(run(store.stateAt("r", frame(1)))).toBe("1")
})

it("a failed attempt and subsequent success reopen as only the fresh terminal result", () => {
  const { journal, reopen } = recorder()
  const provide = Effect.provideService(Journal.Journal, journal)
  expect(run(Effect.flip(Boundary.guard({ ...description, attempt: 0 }, Effect.fail("offline")).pipe(provide)))).toBe(
    "offline"
  )
  expect(reopen()).toMatchObject([{ status: "unknown", attempt: 0 }])
  run(Boundary.guard({ ...description, sourceSeq: 2, attempt: 1 }, Effect.succeed("ready")).pipe(provide))
  expect(reopen()).toMatchObject([{ status: "succeeded", attempt: 1, seq: 3, output: "ready" }])
})

it("a consumer can reopen a detached fork from saved rows after its parent rewinds", () => {
  const store = Memory.make({
    records: [decision(0, "draft"), started(1, "prepare", 0), decision(2, "ready"), started(3, "publish", 0)],
    snapshots: [anchor(0), anchor(2), anchor(3)]
  })
  const child = run(store.createFork("r", frame(2)))
  expect(run(store.archiveAndTruncate("r", frame(0), [], owner)).orphaned).toEqual([child.edge])
  const { records, edges, snapshots } = store.state()
  const restored = Memory.layer(structuredClone({ records, edges, snapshots }))
  const result = run(
    Effect.gen(function*() {
      const service = yield* Store.TimeTravelStore
      const at = frame(3)
      return {
        parent: yield* service.stateAt("r", at),
        child: yield* service.stateAt(child.runId, at),
        attempts: yield* service.attemptsAt(child.runId, at),
        snapshot: yield* service.snapshotAt(child.runId, at)
      }
    }).pipe(Effect.provide(restored))
  )
  expect(result).toEqual({
    parent: "\"draft\"",
    child: "\"ready\"",
    attempts: [{ stepKeyDigest: "prepare", attempt: 0 }],
    snapshot: anchor(2, "c2", "root", child.runId)
  })
})

it("after a failed archive an operator can close the pending audit and retry without double counting", () => {
  const options = { records: [decision(0, "start"), decision(1, "finish")], failAt: "archiveAndTruncate:commit" }
  const store = Memory.make(options)
  const audit = { id: "a", runId: "r", frame: frame(0), status: "in_progress" as const }
  run(store.writeAudit(audit))
  const receipt = { id: "receipt-a", auditId: "a", effectId: "render", receipt: 0 }
  run(Effect.flip(store.archiveAndTruncate("r", frame(0), [receipt], owner)))
  expect(run(store.pendingAudits())).toEqual([audit])
  expect(run(store.archivedAt("r", 1))).toBe(false)
  run(store.updateAudit("a", { status: "failed" }))
  options.failAt = ""
  run(store.writeAudit({ ...audit, id: "b" }))
  const retry = { ...receipt, id: "receipt-b", auditId: "b" }
  expect(run(store.archiveAndTruncate("r", frame(0), [retry], owner)).archived).toBe(1)
  run(store.updateAudit("b", { status: "completed" }))
  expect(store.state().receipts).toEqual([retry])
  expect(store.state().audits.map((a) => a.status)).toEqual(["failed", "completed"])
  expect(run(store.archivedAt("r", 1))).toBe(true)
})
