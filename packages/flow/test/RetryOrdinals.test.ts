import { Cause, Effect, Exit, Latch } from "effect"
import { expect, it } from "vitest"
import { CurrentAttempt, CurrentOrdinal, type OrdinalSlot } from "../src/Action/Context.ts"
import { retry } from "../src/Action/retry.ts"

const currentSlot = Effect.gen(function*() {
  const slot = yield* CurrentOrdinal
  if (slot === undefined) throw new Error("missing ordinal slot inside retry")
  return slot
})

type Counts = readonly [number, number]

const positions = ({ cursors }: OrdinalSlot): Counts => [cursors.get("a") ?? 0, cursors.get("b") ?? 0]

// The consumer of CurrentOrdinal advances a cursor once per dispatch.
// Only retry owns the snapshots, rewinds and propagation between blocks.
const advance = ({ cursors }: OrdinalSlot, [a, b]: Counts) => {
  for (const [scope, count] of [["a", a], ["b", b]] as const) {
    for (let i = 0; i < count; i++) cursors.set(scope, (cursors.get(scope) ?? 0) + 1)
  }
}

const observeNested = (prefix: Counts, failed: Counts, final: Counts, exhaust: boolean) => {
  const outer = Effect.gen(function*() {
    const parent = yield* currentSlot
    advance(parent, prefix)
    const starts: Array<Counts> = []
    const attempts: Array<number> = []
    const inner = Effect.gen(function*() {
      const child = yield* currentSlot
      starts.push(positions(child))
      attempts.push(yield* CurrentAttempt)
      if (starts.length === 1) {
        advance(child, failed)
        return yield* Effect.fail("first")
      }
      advance(child, final)
      if (exhaust) return yield* Effect.fail("last")
      return "done"
    })
    const outcome = yield* retry(inner, { times: 1 }).pipe(
      Effect.match({ onSuccess: (value) => ({ value }), onFailure: (error) => ({ error }) })
    )
    return { starts, attempts, outcome, after: positions(parent) }
  })
  return Effect.runSync(retry(outer, { times: 0 }))
}

const counts: Array<Counts> = []
for (let a = 0; a <= 2; a++) {
  for (let b = 0; b <= 2; b++) counts.push([a, b])
}

it("nested attempts restart at entry and only the final pass advances the parent, even on exhaustion", () => {
  // Each of the parent prefix, failed pass and final pass consumes 0..2
  // positions per scope. The model erases the failed pass from the history.
  let checked = 0
  for (const prefix of counts) {
    for (const failed of counts) {
      for (const final of counts) {
        for (const exhaust of [false, true]) {
          const actual = observeNested(prefix, failed, final, exhaust)
          expect(actual, JSON.stringify({ prefix, failed, final, exhaust })).toStrictEqual({
            starts: [prefix, prefix],
            attempts: [1, 2],
            outcome: exhaust ? { error: "last" } : { value: "done" },
            after: [prefix[0] + final[0], prefix[1] + final[1]]
          })
          checked++
        }
      }
    }
  }
  expect(checked).toBe(1458)
})

it("interruption releases the child slot without retrying or reusing the consumed position", () => {
  const outer = Effect.gen(function*() {
    const parent = yield* currentSlot
    advance(parent, [1, 0])
    let calls = 0
    const child = Effect.gen(function*() {
      calls++
      advance(yield* currentSlot, [1, 1])
      return yield* Effect.interrupt
    })
    const exit = yield* Effect.exit(retry(child, { times: 2 }))
    return {
      interrupted: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
      calls,
      resumedAt: positions(yield* currentSlot)
    }
  })
  expect(Effect.runSync(retry(outer, { times: 0 }))).toStrictEqual({
    interrupted: true,
    calls: 1,
    resumedAt: [2, 1]
  })
})

it("a late sibling rewinds to its own entry without undoing a completed sibling's progress", async () => {
  const outer = Effect.gen(function*() {
    const parent = yield* currentSlot
    advance(parent, [1, 1])
    const entered = yield* Latch.make()
    const committed = yield* Latch.make()
    const late = Effect.gen(function*() {
      const slot = yield* currentSlot
      if ((yield* CurrentAttempt) === 1) {
        advance(slot, [0, 3])
        yield* entered.open
        yield* committed.await
        return yield* Effect.fail("again")
      }
      const restart = positions(slot)
      advance(slot, [0, 2])
      return restart
    }).pipe(retry({ times: 1 }))
    const early = Effect.gen(function*() {
      yield* entered.await
      const before = positions(parent)
      yield* retry(Effect.gen(function*() {
        advance(yield* currentSlot, [3, 0])
      }), { times: 0 })
      const after = positions(parent)
      yield* committed.open
      return { before, after }
    })
    const [restart, sibling] = yield* Effect.all([late, early], { concurrency: "unbounded" })
    return { restart, sibling, joined: positions(parent) }
  })
  expect(await Effect.runPromise(retry(outer, { times: 0 }))).toStrictEqual({
    restart: [1, 1],
    sibling: { before: [1, 1], after: [4, 1] },
    joined: [4, 3]
  })
})

it("an inner pin survives outer replay but stays local to one execution of the retry effect", () => {
  let allocations = 0
  const inner = Effect.gen(function*() {
    const slot = yield* currentSlot
    const start = positions(slot)
    if (!slot.values.has("a")) slot.values.set("a", [++allocations])
    advance(slot, [1, 0])
    return { start, attempt: yield* CurrentAttempt }
  }).pipe(retry({ times: 0 }))

  const outer = Effect.gen(function*() {
    const parent = yield* currentSlot
    const child = yield* inner
    const attempt = yield* CurrentAttempt
    if (attempt === 1) return yield* Effect.fail("replay")
    return { child, attempt, pin: parent.values.get("a"), after: positions(parent) }
  }).pipe(retry({ times: 1 }))

  for (const ordinal of [1, 2]) {
    expect(Effect.runSync(outer)).toStrictEqual({
      child: { start: [0, 0], attempt: 1 },
      attempt: 2,
      pin: [ordinal],
      after: [1, 0]
    })
  }
  expect(allocations).toBe(2)
})
