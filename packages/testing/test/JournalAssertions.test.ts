import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import { assertNoDivergence, firstDivergence } from "../src/Divergence.ts"
import type { JournalEntryLike } from "../src/EngineSubject.ts"
import { expectJournal } from "../src/JournalAssertions.ts"
import { ExactlyOnceUnsupportedError, FixtureDivergenceError, JournalAssertionError } from "../src/TestingError.ts"

const entries: ReadonlyArray<JournalEntryLike> = [
  { index: 0, stepKey: "read", kind: "step", outcome: "completed", value: { idempotencyKey: "read-1" } },
  { index: 1, stepKey: "review", kind: "effect", outcome: "completed", value: { idempotencyKey: "review-1" } },
  { index: 2, stepKey: "publish", kind: "effect", outcome: "aborted", value: { idempotencyKey: "publish-1" } }
]

const exit = <E>(effect: Effect.Effect<void, E>) => Effect.runPromiseExit(effect)

describe("JournalAssertions", () => {
  it("accepts every supported assertion", async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const journal = expectJournal(entries)
        yield* journal.executed("read")
        yield* journal.executedInOrder(["read", "publish"])
        yield* journal.terminal("aborted")
        yield* journal.effect("review").atLeastOnce()
        yield* journal.effect("review").journaledAtMostOnce()
        yield* journal.effect("review").idempotencyKey("review-1")
      })
    )
    expect(expectJournal(entries).prefix(1)).toEqual(entries.slice(0, 2))
  })

  it("takes an inclusive prefix by journal index even across gaps", () => {
    const sparse = entries.map((entry, i) => ({ ...entry, index: 3 + 4 * i }))
    const journal = expectJournal(sparse)
    for (let bound = 0; bound <= 12; bound++) {
      const count = bound < 3 ? 0 : bound < 7 ? 1 : bound < 11 ? 2 : 3
      expect(journal.prefix(bound)).toEqual(sparse.slice(0, count))
    }
  })

  it("fails unsupported journal assertions", async () => {
    const journal = expectJournal(entries)
    const missing = await Effect.runPromise(journal.executed("missing").pipe(Effect.flip))
    expect(missing).toBeInstanceOf(JournalAssertionError)
    expect(missing.code).toBe("step_not_executed")
    expect((await exit(journal.executedInOrder(["review", "read"])))._tag).toBe("Failure")
    expect((await exit(journal.terminal("completed")))._tag).toBe("Failure")
    expect((await exit(journal.effect("missing").atLeastOnce()))._tag).toBe("Failure")
    expect((await exit(journal.effect("review").idempotencyKey("wrong")))._tag).toBe("Failure")
    expect((await exit(journal.effect("review").journaledAtMostOnce()))._tag).toBe("Success")
    expect((await exit(expectJournal([...entries, entries[1]!]).effect("review").journaledAtMostOnce()))._tag).toBe(
      "Failure"
    )
  })

  it("refuses exactly-once claims", async () => {
    const result = await exit(expectJournal(entries).effect("review").exactlyOnce())
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.cause.reasons).toEqual([
        expect.objectContaining({ error: expect.any(ExactlyOnceUnsupportedError) })
      ])
    }
  })
})

describe("Divergence", () => {
  it("attributes an outcome difference", () => {
    const actual = [...entries.slice(0, 2), { ...entries[2]!, outcome: "failed" as const }]
    expect(Option.getOrThrow(firstDivergence(entries, actual))).toEqual({
      index: 2,
      field: "outcome",
      expected: "aborted",
      actual: "failed"
    })
  })

  it("attributes a canonical value difference", () => {
    const actual = [
      { ...entries[0]!, value: { idempotencyKey: "read-2", nested: { b: 2, a: 1 } } },
      ...entries.slice(1)
    ]
    expect(Option.getOrThrow(firstDivergence(entries, actual))).toEqual({
      index: 0,
      field: "value",
      expected: { idempotencyKey: "read-1" },
      actual: { idempotencyKey: "read-2", nested: { b: 2, a: 1 } }
    })
  })

  it.each([NaN, Infinity, -Infinity])("distinguishes nested %s from null and its string form", (value) => {
    const journal = (n: unknown) => [{ ...entries[0]!, value: { samples: [n] } }]
    expect(Option.isNone(firstDivergence(journal(value), journal(value)))).toBe(true)
    for (const other of [null, String(value), value === Infinity ? -Infinity : Infinity]) {
      expect(Option.getOrThrow(firstDivergence(journal(value), journal(other)))).toMatchObject({
        index: 0,
        field: "value",
        expected: { samples: [value] },
        actual: { samples: [other] }
      })
    }
  })

  it("compares failure details and non-JSON values without conflating strings", () => {
    const journal = (value: unknown) => [{ ...entries[0]!, outcome: "failed" as const, value }]
    for (
      const [left, right] of [
        [new Error("a"), new Error("b")],
        [new Error("same"), new TypeError("same")],
        [new Date(1), new Date(2)],
        [new Map([["key", 1]]), new Map([["key", 2]])],
        [new Set([1]), new Set([2])],
        [1n, 2n],
        [1n, "1n"]
      ]
    ) {
      expect(Option.getOrThrow(firstDivergence(journal(left), journal(right))).field).toBe("value")
    }
    expect(firstDivergence(journal(new Error("a")), journal(new Error("a")))).toEqual(Option.none())
  })

  it("returns none for equal journals and fails assertions with the typed divergence", async () => {
    expect(firstDivergence(entries, [...entries])).toEqual(Option.none())
    const result = await exit(assertNoDivergence(entries, [{ ...entries[0]!, kind: "other" }, ...entries.slice(1)]))
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.cause.reasons).toEqual([
        expect.objectContaining({ error: expect.any(FixtureDivergenceError) })
      ])
    }
  })
})
