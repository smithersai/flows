import { expect } from "@effect/vitest"
import { Effect, PubSub, Stream } from "effect"
import { append, auto, check, event, other, page, run, seq } from "./LedgerFixtures.ts"

check("an empty transaction returns its value without publishing", (j) =>
  Effect.gen(function*() {
    const sub = yield* j.changes
    expect(yield* j.transact(Effect.succeed({ done: true }))).toEqual({ done: true })
    expect(yield* PubSub.remaining(sub)).toBe(0)
  }))
check("one transaction can atomically update two run histories", (j) =>
  Effect.gen(function*() {
    const sub = yield* j.changes
    yield* j.transact(Effect.gen(function*() {
      yield* j.emitDurableUnfenced(event(7))
      yield* j.emitDurableUnfenced(event(8, "one", other))
      expect(yield* PubSub.remaining(sub)).toBe(0)
    }))
    expect(yield* PubSub.remaining(sub)).toBe(2)
    expect((yield* page(j)).entries[0]!.sourceSeq).toBe(7)
    expect((yield* page(j, other)).entries[0]!.sourceSeq).toBe(8)
  }))
check(
  "a later conflict rolls back new rows on other runs and preserves the existing row",
  (j) =>
    Effect.gen(function*() {
      yield* j.emitDurableUnfenced(event(0))
      const failure = yield* Effect.flip(j.transact(Effect.gen(function*() {
        yield* j.emitDurableUnfenced(event(1, "one", other))
        yield* j.emitDurableUnfenced({ ...event(0), payload: false })
      })))
      expect(failure.code).toBe("idempotency_conflict")
      expect((yield* page(j, other)).entries).toEqual([])
      expect((yield* page(j)).entries).toMatchObject([{ payload: { amount: 0 } }])
    })
)
check("an outer rollback also discards a successful nested write", (j) =>
  Effect.gen(function*() {
    const sub = yield* j.changes
    const failure = yield* Effect.flip(j.transact(Effect.gen(function*() {
      yield* j.transact(j.emitDurableUnfenced(event(9)))
      return yield* Effect.fail("stop")
    })))
    expect(failure).toBe("stop")
    expect(yield* PubSub.remaining(sub)).toBe(0)
    expect((yield* page(j)).entries).toEqual([])
  }))
check("a producer retry inside one transaction resolves to the provisional row once", (j) =>
  Effect.gen(function*() {
    const sub = yield* j.changes
    const duplicate = yield* j.transact(Effect.gen(function*() {
      yield* j.emitDurableUnfenced(event(2))
      return yield* j.emitDurableUnfenced(event(2))
    }))
    expect(duplicate).toMatchObject({ _tag: "Duplicate", seq: 0 })
    expect(yield* PubSub.remaining(sub)).toBe(1)
    expect((yield* page(j)).entries).toHaveLength(1)
  }))
check("a transaction sees its preceding writes through entries", (j) =>
  Effect.gen(function*() {
    const provisional = yield* j.transact(Effect.gen(function*() {
      yield* j.emitDurableUnfenced(event(4))
      return yield* page(j)
    }))
    expect(provisional.entries).toMatchObject([{ sourceSeq: 4 }])
    expect(yield* page(j)).toEqual(provisional)
  }))
check("producer floors advance independently within a multi-producer transaction", (j) =>
  Effect.gen(function*() {
    const receipts = yield* j.transact(Effect.forEach(["a", "b", "b", "a"], (id) => j.emitDurableUnfenced(auto(id))))
    expect(receipts.map((r) => [r.seq, r.sourceSeq])).toEqual([[0, 0], [1, 0], [2, 1], [3, 1]])
  }))
check("abandoned automatic allocations leave a navigable gap", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(auto())
    yield* Effect.flip(j.transact(j.emitDurableUnfenced(auto()).pipe(Effect.andThen(Effect.fail("abort")))))
    const next = yield* j.emitDurableUnfenced(auto())
    expect(next.seq).toBeGreaterThan(1)
    const visible = yield* j.entries({ runId: run, after: seq(1), limit: 1 })
    expect(visible.entries.map((e) => e.seq)).toEqual([next.seq])
    expect(visible.hasMore).toBe(false)
  }))
check(
  "a failed transaction can be retried as one batch without stale duplicate receipts",
  (j) =>
    Effect.gen(function*() {
      const write = append(j, 3)
      yield* Effect.flip(j.transact(write.pipe(Effect.andThen(Effect.fail("cancel")))))
      expect((yield* j.transact(write)).map((r) => r._tag)).toEqual(["Accepted", "Accepted", "Accepted"])
      expect((yield* page(j)).entries.map((e) => e.sourceSeq)).toEqual([0, 1, 2])
    })
)
check("a subscriber added after commit sees only the next transaction", (j) =>
  Effect.gen(function*() {
    const first = yield* j.changes
    yield* j.transact(append(j, 2))
    const second = yield* j.changes
    yield* j.transact(j.emitDurableUnfenced(event(2)))
    expect(yield* PubSub.remaining(first)).toBe(3)
    expect(yield* PubSub.remaining(second)).toBe(1)
  }))
check("an exact-size page does not promise a continuation", (j) =>
  Effect.gen(function*() {
    yield* append(j, 3)
    expect((yield* j.entries({ runId: run, limit: 3 })).hasMore).toBe(false)
  }))
check("a cursor beyond the head yields a terminal empty page", (j) =>
  Effect.gen(function*() {
    yield* append(j, 2)
    expect(yield* j.entries({ runId: run, limit: 1, after: seq(20) })).toEqual({ entries: [], hasMore: false })
  }))
check("a different run's backlog cannot supply lookahead", (j) =>
  Effect.gen(function*() {
    yield* append(j, 1)
    yield* append(j, 4, other)
    expect(yield* j.entries({ runId: run, limit: 1 })).toMatchObject({ entries: [{ seq: 0 }], hasMore: false })
  }))
check("a terminal page is a snapshot and may be followed after new commits", (j) =>
  Effect.gen(function*() {
    yield* append(j, 2)
    const head = yield* page(j)
    yield* j.emitDurableUnfenced(event(8))
    const tail = yield* j.entries({ runId: run, after: head.entries.at(-1)!.seq, limit: 2 })
    expect(head.entries).toHaveLength(2)
    expect(tail).toMatchObject({ entries: [{ sourceSeq: 8 }], hasMore: false })
  }))
check("a canonical cursor works across producers with descending source positions", (j) =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced(event(100))
    yield* j.emitDurableUnfenced(event(2, "b"))
    const entries = yield* j.entries({ runId: run, after: seq(0), limit: 1 })
    expect(entries.entries.map((e) => e.sourceSeq)).toEqual([2])
  }))
check("projection initial state can be read without a committed event", (j) =>
  Effect.gen(function*() {
    const states = yield* j.project({ name: "empty", initial: "ready", reduce: () => Effect.die("unexpected") }, {
      runId: run
    })
      .pipe(Stream.take(1), Stream.runCollect)
    expect(states).toEqual(["ready"])
  }))
check("a replay reducer sees only the requested run's contributions", (j) =>
  Effect.gen(function*() {
    yield* append(j, 2, other)
    yield* append(j, 2)
    const states = yield* j.project({
      name: "trace",
      initial: "",
      reduce: (state: string, e) => Effect.succeed(state + e.runId + e.seq)
    }, { runId: run }).pipe(Stream.take(3), Stream.runCollect)
    expect(states).toEqual(["", "run0", "run0run1"])
  }))
check("an unchanged projection result still represents one visible event", (j) =>
  Effect.gen(function*() {
    yield* append(j, 2)
    const states = yield* j.project({
      name: "constant",
      initial: 0,
      reduce: (n: number) => Effect.succeed(n)
    }, { runId: run }).pipe(Stream.take(3), Stream.runCollect)
    expect(states).toEqual([0, 0, 0])
  }))
check("a synchronously throwing reducer is attributed to the named projection", (j) =>
  Effect.gen(function*() {
    yield* append(j, 1)
    const failure = yield* j.project<number, never, never>({
      name: "render",
      initial: 0,
      reduce: () => {
        throw new Error("unavailable")
      }
    }, { runId: run }).pipe(Stream.runDrain, Effect.flip)
    expect(failure).toMatchObject({ code: "projection_failed", message: expect.stringContaining("render") })
  }))
check(
  "projection states follow commit sequence even when source coordinates go backwards",
  (j) =>
    Effect.gen(function*() {
      for (const n of [7, 0, 4]) yield* j.emitDurableUnfenced(event(n))
      const states = yield* j.project({
        name: "order",
        initial: "",
        reduce: (s: string, e) => Effect.succeed(s + e.sourceSeq)
      }, { runId: run }).pipe(Stream.take(4), Stream.runCollect)
      expect(states).toEqual(["", "7", "70", "704"])
    })
)
