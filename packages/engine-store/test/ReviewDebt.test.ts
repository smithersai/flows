import { Journal } from "@smthrs/journal"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { debt } from "../src/Selection.ts"
import { close, owe, row, stub } from "./ReviewDebtJournal.ts"
import { deferred, rule } from "./ReviewFixtures.ts"

const outstanding = (...rows: Parameters<typeof stub>[0]) => Effect.runSync(stub(rows).query())
const keys = (...rows: Parameters<typeof stub>[0]) => outstanding(...rows).map((e) => e.planKey)

it("an empty journal leaves no debt and requests no continuation", () => {
  const { requests, query } = stub([])
  expect(Effect.runSync(query())).toEqual([])
  expect(requests).toEqual([{ runId: "review", limit: 512 }])
})
it("a repeated deferral replaces the stored explanation, likelihood and sequence", () => {
  const last = deferred("a", { likelihood: 0.3, edge: rule({ evidence: ["updated"] }) })
  expect(outstanding(owe(0, "a"), owe(8, "a", last))).toEqual([{ ...last, seq: 8 }])
})
it("distinct keys for the same node are accounted independently", () => {
  expect(keys(owe(0, "v1"), owe(1, "v2"), close(2, "v1"))).toEqual(["v2"])
})
it("a renamed node still settles the matching plan key", () => {
  const settled = row(2, "flows.engine.node-settled", { nodeId: "renamed", planKey: "x", outcome: "clean" })
  expect(keys(owe(1, "x"), settled)).toEqual([])
})
it("an earlier settlement cannot prepay a later deferral", () => {
  expect(keys(close(0, "x"), owe(2, "x"))).toEqual(["x"])
})
it("a previously discharged key can open a new debt at a later sequence", () => {
  expect(outstanding(owe(0, "x"), close(1, "x"), owe(7, "x"))).toEqual([{ ...deferred("x"), seq: 7 }])
})
it("a failed execution repays the obligation to check a node", () => {
  expect(keys(owe(0, "x"), close(1, "x", "failed"))).toEqual([])
})
it("a settlement that is itself deferred cannot discharge the original debt", () => {
  expect(keys(owe(0, "x"), close(1, "x", "deferred"))).toEqual(["x"])
})
it("an unfamiliar outcome cannot accidentally repay a debt", () => {
  expect(keys(owe(0, "x"), close(1, "x", "queued"))).toEqual(["x"])
})
it("a broken later explanation leaves the valid debt unchanged", () => {
  expect(outstanding(owe(0, "x"), owe(1, "x", { edge: rule({ confidence: 1.1 }) })))
    .toEqual([{ ...deferred("x"), seq: 0 }])
})
it("an otherwise valid deferral payload under a proposal event is ignored", () => {
  expect(keys(row(1, "flows.engine.selection-proposed", deferred("x")))).toEqual([])
})
it("a payload's own seq cannot replace its journal coordinate", () => {
  expect(outstanding(row(7, "flows.engine.selection-deferred", { ...deferred("x"), seq: 99 }))[0]!.seq).toBe(7)
})
it("an additive settlement with unrelated keys still settles by plan key", () => {
  const settled = row(1, "flows.engine.node-settled", { planKey: "x", outcome: "built", report: { ok: true } })
  expect(keys(owe(0, "x"), settled)).toEqual([])
})
it("malformed settlement evidence does not drop the unresolved entry", () => {
  expect(keys(owe(0, "x"), row(1, "flows.engine.node-settled", { planKey: "x", outcome: false }))).toEqual(["x"])
})
it("a repayer cannot introduce a new debt", () => {
  const { query } = stub([owe(0, "x")], { other: [owe(1, "y")] })
  expect(Effect.runSync(query(["other"]))).toEqual([{ ...deferred("x"), seq: 0 }])
})
it("deferrals in a repayer cannot reopen the obligations it discharged", () => {
  const { query } = stub([owe(0, "x")], { other: [close(0, "x"), owe(1, "x")] })
  expect(Effect.runSync(query(["other"]))).toEqual([])
})
it("disjoint repayments combine independently of run order", () => {
  const { query } = stub([owe(0, "x"), owe(1, "y"), owe(2, "z")], { r1: [close(3, "x")], r2: [close(1, "y")] })
  for (const runs of [["r1", "r2"], ["r2", "r1"]]) {
    expect(Effect.runSync(query(runs))).toEqual([{ ...deferred("z"), seq: 2 }])
  }
})
it("listing one repayment journal twice is idempotent", () => {
  const { query } = stub([owe(0, "x"), owe(1, "y")], { r: [close(1, "x")] })
  expect(Effect.runSync(query(["r", "r"]))).toEqual(Effect.runSync(query(["r"])))
})
it("each repayer starts with a fresh cursor even after sparse multi-page history", () => {
  const { query, requests } = stub([owe(0, "x"), owe(8, "y"), owe(27, "z")], { r: [close(0, "x"), close(5, "y")] }, 1)
  expect(Effect.runSync(query(["r"]))).toEqual([{ ...deferred("z"), seq: 27 }])
  expect(requests.map((r) => [r.runId, r.after])).toEqual([
    ["review", undefined],
    ["review", 0],
    ["review", 8],
    ["r", undefined],
    ["r", 0]
  ])
})
it("a repayment query cannot mutate the result of a later primary-only fold", () => {
  const { query } = stub([owe(3, "x")], { other: [close(0, "x")] })
  Effect.runSync(query(["other"]))
  expect(Effect.runSync(query())).toEqual([{ ...deferred("x"), seq: 3 }])
})
it("a primary read failure aborts before consulting any repayer", () => {
  const failure = new Journal.JournalError({ code: "unknown", message: "unavailable" })
  const runs: string[] = []
  const journal = Journal.makeNoop({
    entries: (request) => {
      runs.push(request.runId)
      return Effect.fail(failure)
    }
  })
  const query = debt("review", { repaidBy: ["other"] }).pipe(Effect.provideService(Journal.Journal, journal))
  expect(Effect.runSync(Effect.flip(query))).toBe(failure)
  expect(runs).toEqual(["review"])
})
it("a failed repayment read returns the error rather than partial results", () => {
  const failure = new Journal.JournalError({ code: "compacted", message: "resume" })
  const journal = Journal.makeNoop({
    entries: (request) =>
      request.runId === "review"
        ? Effect.succeed({ entries: [owe(1, "x")], hasMore: false }) :
        Effect.fail(failure)
  })
  const query = debt("review", { repaidBy: ["other"] }).pipe(Effect.provideService(Journal.Journal, journal))
  expect(Effect.runSync(Effect.flip(query))).toBe(failure)
})
