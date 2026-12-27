import { expect } from "@effect/vitest"
import { Effect, Option, PubSub, Stream } from "effect"
import { Projection } from "../src/index.ts"
import { append, check, event, owner, page, run, save, seq, trim, withHistory } from "./LedgerFixtures.ts"

const sum = (initial: number) =>
  Projection.make({
    name: "total",
    initial,
    reduce: (n: number, e) => Effect.succeed(n + (e.payload as { amount: number }).amount)
  })

withHistory(
  "a lagging consumer resynchronizes from the checkpoint and catches up to the original projection",
  (j) =>
    Effect.gen(function*() {
      const baseline = yield* j.project(sum(0), { runId: run }).pipe(Stream.take(7), Stream.runCollect)
      yield* save(j, 3, baseline[4])
      yield* trim(j, 3)
      expect((yield* Effect.flip(page(j))).code).toBe("compacted")
      const saved = Option.getOrThrow(yield* j.latestCheckpoint(run))
      const replay = yield* j.project(sum(Number(saved.state)), { runId: run, afterSequence: saved.seq }).pipe(
        Stream.take(3),
        Stream.runCollect
      )
      expect(replay).toEqual([6, 10, 15])
      expect(replay).toEqual(baseline.slice(4))
    })
)

check(
  "a consumer sees each committed order once across retries and an aborted checkout",
  (j) =>
    Effect.gen(function*() {
      const changes = yield* j.changes
      yield* j.transact(append(j, 2))
      yield* Effect.flip(j.transact(j.emitDurableUnfenced(event(2)).pipe(Effect.andThen(Effect.fail("cancel")))))
      yield* j.emitDurableUnfenced(event(1))
      yield* j.emitDurableUnfenced(event(2))
      expect(yield* PubSub.remaining(changes)).toBe(3)
      const observed = yield* Effect.forEach([1, 2, 3], () => PubSub.take(changes))
      const stored = (yield* page(j)).entries
      expect(observed.map((e) => e.eventId)).toEqual(stored.map((e) => e.eventId))
      expect(stored.map((e) => e.sourceSeq)).toEqual([0, 1, 2])
    })
)

withHistory(
  "a writer rolls back a failed snapshot transition, then publishes a replacement and compacts",
  (j) =>
    Effect.gen(function*() {
      const prior = yield* save(j, 5, "before")
      const changes = yield* j.changes
      const transition = j.transact(Effect.gen(function*() {
        const current = yield* j.emitDurable(event(6), owner)
        return yield* save(j, current.seq, "after")
      }))
      yield* Effect.flip(j.transact(transition.pipe(Effect.andThen(Effect.fail("retry")))))
      expect(Option.getOrThrow(yield* j.latestCheckpoint(run))).toEqual(prior)
      expect(yield* PubSub.remaining(changes)).toBe(0)
      const next = yield* transition
      expect((yield* j.compact({ runId: run }, owner)).deleted).toBe(6)
      expect(yield* PubSub.remaining(changes)).toBe(1)
      const surviving = yield* j.entries({ runId: run, after: seq(next.seq - 1), limit: 2 })
      expect(surviving.entries).toMatchObject([{ seq: next.seq, sourceSeq: 6 }])
    })
)

check(
  "a telemetry batch and a durable marker reconstruct one ordered stream after a paged handoff",
  (j) =>
    Effect.gen(function*() {
      yield* j.emitLossy(event(4, "telemetry"))
      yield* j.emitLossy(event(5, "telemetry"))
      yield* j.flush
      const first = yield* j.entries({ runId: run, limit: 1 })
      expect(first.hasMore).toBe(true)
      yield* j.emitDurableUnfenced(event(1, "marker"))
      const rest = yield* j.stream({ runId: run, afterSequence: first.entries[0]!.seq }).pipe(
        Stream.take(2),
        Stream.runCollect
      )
      const timeline = [...first.entries, ...rest]
      expect(timeline.map((e) => [e.sourceId, e.sourceSeq])).toEqual([["telemetry", 4], ["telemetry", 5], [
        "marker",
        1
      ]])
      expect(timeline).toEqual((yield* page(j)).entries)
    })
)
