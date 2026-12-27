import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { assertNoDivergence, firstDivergence } from "../src/Divergence.ts"
import type { JournalEntryLike } from "../src/EngineSubject.ts"
import { expectJournal } from "../src/JournalAssertions.ts"

const entry = (index: number, stepKey = "save", value: unknown = { idempotencyKey: "record" }): JournalEntryLike => ({
  index,
  stepKey,
  value,
  kind: "effect",
  outcome: "completed"
})
const first = entry(5)
const history = [first, entry(7, "read"), entry(10)]
const run = Effect.runSync
const fail = <E>(effect: Effect.Effect<void, E>) => run(Effect.flip(effect))

describe("Journal history assertions", () => {
  it("requires a separate observation for each requested repetition", () => {
    const error = fail(expectJournal([first]).executedInOrder(["save", "save"]))
    expect(error).toMatchObject({ code: "execution_order_mismatch", expected: ["save", "save"], actual: ["save"] })
  })
  it("matches repeated keys around unrelated work", () => {
    expect(run(expectJournal(history).executedInOrder(["save", "save"]))).toBeUndefined()
  })
  it("accepts an empty required sequence on an empty history", () => {
    expect(run(expectJournal([]).executedInOrder([]))).toBeUndefined()
  })
  it("does not infer completion from an empty history", () => {
    expect(fail(expectJournal([]).terminal("completed"))).toMatchObject({
      code: "terminal_status_mismatch",
      expected: "completed"
    })
  })
  it("reports the terminal retry outcome even after an earlier completed step", () => {
    const journal = expectJournal([first, { ...entry(9), outcome: "suspended" }])
    expect(fail(journal.terminal("completed"))).toMatchObject({ expected: "completed", actual: "suspended" })
  })
  it("counts failed observations as execution attempts", () => {
    const journal = expectJournal([{ ...first, outcome: "failed" }])
    expect(run(journal.effect("save").atLeastOnce())).toBeUndefined()
  })
  it("accepts no records for an at-most-once claim", () => {
    expect(run(expectJournal(history).effect("other").journaledAtMostOnce())).toBeUndefined()
  })
  it("reports only the number of matching entries for duplicate records", () => {
    expect(fail(expectJournal(history).effect("save").journaledAtMostOnce())).toMatchObject({
      code: "effect_journaled_more_than_once",
      expected: 1,
      actual: 2
    })
  })
  it("allows repeated observations carrying the same idempotency key", () => {
    expect(run(expectJournal(history).effect("save").idempotencyKey("record"))).toBeUndefined()
  })
  it("distinguishes missing steps from missing key fields", () => {
    const journal = expectJournal([entry(0, "save", null)])
    expect(fail(journal.effect("other").idempotencyKey("record")).code).toBe("missing_idempotency_key")
    expect(fail(journal.effect("save").idempotencyKey("record")).code).toBe("idempotency_key_mismatch")
  })
  it("finds the first changed idempotency key after a matching attempt", () => {
    const journal = expectJournal([
      first,
      entry(7, "save", { idempotencyKey: "v2" }),
      entry(8, "save", { idempotencyKey: "v3" })
    ])
    expect(fail(journal.effect("save").idempotencyKey("record"))).toMatchObject({ expected: "record", actual: "v2" })
  })
  it("uses index bounds even when records are supplied out of order", () => {
    const later = entry(20)
    expect(expectJournal([later, first, entry(4)]).prefix(5)).toEqual([first, entry(4)])
  })
})

describe("Replay differences", () => {
  const compare = (left: unknown, right: unknown) =>
    firstDivergence([entry(5, "save", left)], [entry(5, "save", right)])
  it("attributes a truncated run to the missing expected entry", () => {
    expect(Option.getOrThrow(firstDivergence(history, history.slice(0, 2)))).toEqual({
      index: 10,
      field: "entry",
      expected: history[2],
      actual: undefined
    })
  })
  it("attributes an unexpected extra entry to its actual index", () => {
    expect(Option.getOrThrow(firstDivergence([], [first]))).toEqual({
      index: 5,
      field: "entry",
      expected: undefined,
      actual: first
    })
  })
  it("uses the expected index and first differing field when multiple fields change", () => {
    const other = { ...entry(20, "publish", 1), kind: "step", outcome: "failed" as const }
    expect(Option.getOrThrow(firstDivergence([first], [other]))).toEqual({
      index: 5,
      field: "stepKey",
      expected: "save",
      actual: "publish"
    })
  })
  it("compares kind before outcome and reports it through the assertion error", () => {
    const error = fail(assertNoDivergence([first], [{ ...first, kind: "step", outcome: "failed" }]))
    expect(error).toMatchObject({ index: 5, field: "kind", expected: "effect", actual: "step" })
  })
  it("compares entries by position independently of index offsets", () => {
    expect(run(assertNoDivergence(history, history.map((e) => ({ ...e, index: e.index + 10 }))))).toBeUndefined()
  })
  it("returns the first differing position even if a later difference has a smaller index", () => {
    expect(Option.getOrThrow(firstDivergence([entry(8), first], [entry(8, "other"), entry(5, "other")])).index).toBe(8)
  })
  it("compares nested object keys independently of construction order", () => {
    expect(compare([{ a: 1, b: 2 }], [{ b: 2, a: 1 }])).toEqual(Option.none())
  })
  it("retains explicit undefined properties in observed objects", () => {
    expect(Option.isSome(compare({ a: undefined }, {}))).toBe(true)
  })
  it("distinguishes map observations from arrays of entries", () => {
    expect(Option.isSome(compare(new Map([["a", 1]]), [["a", 1]]))).toBe(true)
  })
  it("includes hidden causes while comparing error values", () => {
    expect(Option.isSome(compare(new Error("same", { cause: "a" }), new Error("same", { cause: "b" })))).toBe(true)
  })
  it("ignores stack text even if made enumerable", () => {
    const error = (stack: string) =>
      Object.defineProperty(new Error("same"), "stack", { enumerable: true, value: stack })
    expect(compare(error("a"), error("b"))).toEqual(Option.none())
  })
  it("compares repeated noncyclic references by value", () => {
    const shared = { item: 2 }
    expect(compare([shared, shared], [{ item: 2 }, { item: 2 }])).toEqual(Option.none())
  })
  it("distinguishes back references to different ancestors", () => {
    const cycle = (self: boolean) => {
      const root: { child: { ref?: unknown } } = { child: {} }
      root.child.ref = self ? root.child : root
      return root
    }
    expect(compare(cycle(true), cycle(true))).toEqual(Option.none())
    expect(Option.isSome(compare(cycle(true), cycle(false)))).toBe(true)
  })
})
