import { describe, expect, it } from "@effect/vitest"
import { Journal, JournalEvent } from "@smthrs/journal"
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import { Cause, Deferred, Effect, Fiber, Layer, Logger, Metric } from "effect"
import { TestClock } from "effect/testing"
import { layerJournalForwarding, losses } from "../src/JournalLogger.ts"

const lossCounts = Effect.gen(function*() {
  return {
    admission: (yield* Metric.value(losses.Admission)).count,
    dropped: (yield* Metric.value(losses.Dropped)).count,
    failure: (yield* Metric.value(losses.Failure)).count,
    shutdown: (yield* Metric.value(losses.Shutdown)).count
  }
})

const runId = JournalEvent.RunId.make("obs-run")

// Wait for a single delivery attempt, even if the journal rejects the record.
// Each call builds a fresh logger against the same journal.
const logOnce = Effect.fn(function*(log: Effect.Effect<void>) {
  const journal = yield* Journal.Journal
  const attempted = yield* Deferred.make<void>()
  const sink = Journal.layerNoop({
    emitLossy: (input) => journal.emitLossy(input).pipe(Effect.ensuring(Deferred.succeed(attempted, undefined)))
  })
  yield* log.pipe(
    Effect.andThen(Deferred.await(attempted)),
    Effect.provide(Layer.provide(layerJournalForwarding({ runId }), sink))
  )
})

const entriesAfter = (program: Effect.Effect<void, never, Journal.Journal>) =>
  Effect.gen(function*() {
    const journal = yield* Journal.Journal
    yield* program
    yield* journal.flush
    return (yield* journal.entries({ runId, limit: 10 })).entries
  }).pipe(Effect.provide(TestJournal.layer()))

describe("JournalLogger", () => {
  it.effect("forwards versioned records in order on immediate scope close", () =>
    Effect.gen(function*() {
      const entries = yield* entriesAfter(
        Effect.gen(function*() {
          yield* Effect.logInfo("first")
          yield* Effect.logInfo("second")
          yield* Effect.logInfo("last")
        }).pipe(Effect.provide(layerJournalForwarding({ runId })))
      )
      expect(entries.map((entry) => entry.eventType)).toEqual(["telemetry.log", "telemetry.log", "telemetry.log"])
      expect(entries.map((entry) => entry.payload)).toMatchObject([
        { version: 1, level: "Info", message: ["first"] },
        { message: ["second"] },
        { message: ["last"] }
      ])
      expect(entries[0]?.payload).not.toHaveProperty("cause")
    }))

  it.effect("continues the source sequence when a logger is rebuilt for the run", () =>
    Effect.gen(function*() {
      const entries = yield* entriesAfter(Effect.gen(function*() {
        yield* logOnce(Effect.logInfo("original"))
        yield* logOnce(Effect.logInfo("resumed"))
      }))
      expect(entries.map((entry) => entry.sourceSeq)).toEqual([0, 1])
      expect(entries[1]?.payload).toMatchObject({ message: ["resumed"] })
    }))

  it.effect("forwards failure details with and without a log message", () =>
    Effect.gen(function*() {
      const entries = yield* entriesAfter(logOnce(Effect.logError("step failed", Cause.fail(new Error("boom")))))
      expect(entries[0]?.payload).toMatchObject({
        message: ["step failed"],
        cause: expect.stringContaining("boom")
      })
      const alone = yield* entriesAfter(logOnce(Effect.logError(Cause.fail(new Error("only cause")))))
      expect(alone[0]?.payload).toMatchObject({ cause: expect.stringContaining("only cause") })
    }))

  it.effect("drops overflow without blocking the caller and continues after journal failure", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const seen: Array<unknown> = []
      const sink = Journal.layerNoop({
        emitLossy: (input) =>
          Effect.gen(function*() {
            seen.push(input.payload)
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            return yield* Journal.makeNoop().emitLossy(input)
          })
      })
      yield* Effect.gen(function*() {
        yield* Effect.logInfo("in flight")
        yield* Deferred.await(entered)
        yield* Effect.logInfo("queued")
        yield* Effect.logInfo("overflow")
        yield* Deferred.succeed(release, undefined)
      }).pipe(Effect.provide(Layer.provide(layerJournalForwarding({ runId, capacity: 1 }), sink)))
      expect(seen).toMatchObject([{ message: ["in flight"] }, { message: ["queued"] }])
      // The closed journal rejects both admitted records.
      expect(yield* lossCounts).toEqual({ admission: 1, dropped: 0, failure: 2, shutdown: 0 })
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())))

  it.effect("counts dropped receipts and sink defects separately and keeps forwarding", () =>
    Effect.gen(function*() {
      let attempts = 0
      const sink = Journal.layerNoop({
        emitLossy: () => {
          attempts++
          if (attempts === 1) return Effect.die("sink defect")
          const seq = JournalEvent.Seq.make(attempts)
          const sourceSeq = JournalEvent.SourceSeq.make(attempts)
          if (attempts === 2) return Effect.succeed({ _tag: "Dropped", seq, sourceSeq, policy: "drop-newest" } as const)
          return Effect.succeed({ _tag: "Accepted", seq, sourceSeq } as const)
        }
      })
      yield* Effect.forEach(["defect", "drop", "ok"], (message) => Effect.logInfo(message)).pipe(
        Effect.provide(Layer.provide(layerJournalForwarding({ runId }), sink))
      )
      expect(attempts).toBe(3)
      expect(yield* lossCounts).toEqual({ admission: 0, dropped: 1, failure: 1, shutdown: 0 })
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())))

  it.effect("interrupts a stalled delivery after a bounded drain", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const attempts: Array<unknown> = []
      const sink = Journal.layerNoop({
        emitLossy: (input) => {
          attempts.push(input.payload)
          return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
        }
      })
      const logging = yield* Effect.logInfo("stalled").pipe(
        Effect.andThen(Deferred.await(entered)),
        Effect.andThen(Effect.logInfo("pending")),
        Effect.provide(Layer.provide(layerJournalForwarding({ runId }), sink)),
        Effect.forkChild
      )
      yield* Deferred.await(entered)
      yield* TestClock.adjust("2 seconds")
      expect(logging.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(logging)
      expect(attempts).toMatchObject([{ message: ["stalled"] }])
      expect(yield* lossCounts).toEqual({ admission: 0, dropped: 0, failure: 0, shutdown: 2 })
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())))

  it.effect("keeps the ambient loggers when asked to merge with them", () =>
    Effect.gen(function*() {
      const seen: Array<unknown> = []
      const ambient = Logger.make<unknown, void>((options) => {
        seen.push(options.message)
      })
      const entries = yield* entriesAfter(
        Effect.logInfo("merged").pipe(
          Effect.provide(
            Layer.provide(
              layerJournalForwarding({ runId, mergeWithExisting: true }),
              Logger.layer([ambient], { mergeWithExisting: false })
            )
          )
        )
      )
      expect(entries[0]?.payload).toMatchObject({ message: ["merged"] })
      expect(seen).toEqual([["merged"]])
    }))
})
