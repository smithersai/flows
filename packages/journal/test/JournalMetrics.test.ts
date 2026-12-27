/**
 * The journal write counters: durable and lossy emission receipts land in the
 * registry the caller provided, keyed by channel and receipt.
 */
import { describe, expect, it } from "@effect/vitest"
import { DurableWriter, type Service as WriterService } from "@smthrs/database/DurableWriter"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Deferred, Effect, Layer, Metric } from "effect"
import { TestClock } from "effect/testing"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { Journal } from "../src/Journal.ts"
import { Input, type RunId, type SourceId, type SourceSeq } from "../src/JournalEvent.ts"
import * as JournalMetrics from "../src/JournalMetrics.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"

const runId = (value: string): RunId => value as RunId
const sourceId = (value: string): SourceId => value as SourceId
const sourceSeq = (value: number): SourceSeq => value as SourceSeq

const input = (sequence: number, payload: unknown = { n: 1 }): Input =>
  new Input({
    runId: runId("run-metrics"),
    sourceId: sourceId("source-metrics"),
    sourceSeq: sourceSeq(sequence),
    eventType: "counted",
    payload
  }, { disableChecks: true })

/** Holds the queued writer inside its transaction so the queue can fill. */
const gatedDatabase = (
  gate: Deferred.Deferred<void>,
  entered: Deferred.Deferred<void>
): Layer.Layer<DurableWriter | SqlClient.SqlClient> =>
  Layer.provideMerge(
    Layer.effect(
      DurableWriter,
      Effect.map(Effect.service(DurableWriter), (writer) => {
        const write: WriterService["write"] = (effect) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(writer.write(effect))
          )
        return DurableWriter.of({ write })
      })
    ),
    TestDatabase.layer
  )

const journalLayer = (
  overrides: Partial<SqlJournal.SqlJournalOptions> = {},
  database: Layer.Layer<DurableWriter | SqlClient.SqlClient> = TestDatabase.layer
) =>
  SqlJournal.layer({ capacity: 8, overflow: "reject", ...overrides }).pipe(
    Layer.provideMerge(Layer.provideMerge(Migrations.layer, database))
  )

const withJournal = <A, E>(
  body: Effect.Effect<A, E, Journal | DurableWriter | SqlClient.SqlClient>,
  overrides: Partial<SqlJournal.SqlJournalOptions> = {},
  database: Layer.Layer<DurableWriter | SqlClient.SqlClient> = TestDatabase.layer
) =>
  Effect.scoped(body.pipe(Effect.provide(journalLayer(overrides, database)))).pipe(
    Effect.provide(TestClock.layer()),
    Effect.provideService(Metric.MetricRegistry, new Map())
  )

const count = (metric: Metric.Metric<number, Metric.CounterState<number>>) =>
  Effect.map(Metric.value(metric), (state) => state.count)

describe("JournalMetrics", () => {
  it.effect("counts durable and lossy receipts through the provided registry", () =>
    Effect.gen(function*() {
      yield* withJournal(Effect.gen(function*() {
        const journal = yield* Journal

        expect((yield* journal.emitDurableUnfenced(input(0)))._tag).toBe("Accepted")
        expect((yield* journal.emitDurableUnfenced(input(0)))._tag).toBe("Duplicate")
        expect((yield* journal.emitLossy(input(1)))._tag).toBe("Accepted")
        expect((yield* journal.emitLossy(input(1)))._tag).toBe("Duplicate")
        yield* journal.flush

        expect(yield* count(JournalMetrics.durable.Accepted)).toBe(1)
        expect(yield* count(JournalMetrics.durable.Duplicate)).toBe(1)
        expect(yield* count(JournalMetrics.lossy.Accepted)).toBe(1)
        expect(yield* count(JournalMetrics.lossy.Duplicate)).toBe(1)
        // A dropped receipt lands in the same table; `Journal.test.ts` proves
        // the drop policies themselves.
        expect(yield* count(JournalMetrics.lossy.Dropped)).toBe(0)
      }))
    }))

  it.effect("counts a drop-newest overflow as lossy.Dropped in the registry", () =>
    Effect.gen(function*() {
      // The cell above leaves `Dropped` at zero, so the overflow receipt could
      // stop reaching the registry without any test noticing. A gated writer
      // holds the first event inside its transaction, which is what lets the
      // one-slot queue fill and the third admission overflow deterministically.
      const gate = Deferred.makeUnsafe<void>()
      const entered = Deferred.makeUnsafe<void>()
      yield* withJournal(
        Effect.gen(function*() {
          const journal = yield* Journal

          expect((yield* journal.emitLossy(input(0)))._tag).toBe("Accepted")
          yield* Deferred.await(entered)
          expect((yield* journal.emitLossy(input(1)))._tag).toBe("Accepted")
          const dropped = yield* journal.emitLossy(input(2))
          expect(dropped).toMatchObject({ _tag: "Dropped", policy: "drop-newest" })

          expect(yield* count(JournalMetrics.lossy.Dropped)).toBe(1)
          expect(yield* count(JournalMetrics.losses.DropNewest)).toBe(1)
          expect(yield* count(JournalMetrics.losses.DropOldest)).toBe(0)
          // The drop is counted as a drop, never as an admission.
          expect(yield* count(JournalMetrics.lossy.Accepted)).toBe(2)

          yield* Deferred.succeed(gate, undefined)
          yield* journal.flush
        }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
        { capacity: 1, overflow: "drop-newest", batchSize: 1 },
        gatedDatabase(gate, entered)
      )
    }))

  it.effect("counts an eviction separately from the accepted replacement", () =>
    Effect.gen(function*() {
      const gate = Deferred.makeUnsafe<void>()
      const entered = Deferred.makeUnsafe<void>()
      yield* withJournal(
        Effect.gen(function*() {
          const journal = yield* Journal
          yield* journal.emitLossy(input(0))
          yield* Deferred.await(entered)
          yield* journal.emitLossy(input(1))
          expect(yield* journal.emitLossy(input(2))).toMatchObject({
            _tag: "Accepted",
            evicted: { policy: "drop-oldest", count: 1 }
          })
          yield* Deferred.succeed(gate, undefined)
          yield* journal.flush
          const page = yield* journal.entries({ runId: runId("run-metrics"), limit: 10 })
          expect(page.entries.map((entry) => entry.sourceSeq)).toEqual([0, 2])
          expect(yield* count(JournalMetrics.lossy.Accepted)).toBe(3)
          expect(yield* count(JournalMetrics.lossy.Dropped)).toBe(0)
          expect(yield* count(JournalMetrics.losses.DropNewest)).toBe(0)
          expect(yield* count(JournalMetrics.losses.DropOldest)).toBe(1)
        }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
        { capacity: 1, overflow: "drop-oldest", batchSize: 1 },
        gatedDatabase(gate, entered)
      )
    }))

  it.effect("counts each record in a failed SQL batch and resumes after recovery", () =>
    Effect.gen(function*() {
      const gate = Deferred.makeUnsafe<void>()
      const entered = Deferred.makeUnsafe<void>()
      yield* withJournal(
        Effect.gen(function*() {
          const sql = yield* SqlClient.SqlClient
          const journal = yield* Journal
          yield* sql`CREATE TRIGGER fail_insert BEFORE INSERT ON flows_journal_events
            WHEN NEW.source_seq = 2 BEGIN SELECT RAISE(ABORT, 'sink unavailable'); END`
          // Block the first batch until the second contains exactly two rows.
          yield* journal.emitLossy(input(0))
          yield* Deferred.await(entered)
          yield* journal.emitLossy(input(1))
          yield* journal.emitLossy(input(2))
          yield* Deferred.succeed(gate, undefined)
          expect((yield* Effect.flip(journal.flush)).code).toBe("sink_failed")
          yield* sql`DROP TRIGGER fail_insert`
          yield* journal.emitLossy(input(3))
          yield* journal.flush
          const page = yield* journal.entries({ runId: runId("run-metrics"), limit: 10 })
          expect(page.entries.map((entry) => entry.sourceSeq)).toEqual([0, 3])
          expect(yield* count(JournalMetrics.lossy.Accepted)).toBe(4)
          expect(yield* count(JournalMetrics.losses.SinkFailure)).toBe(2)
        }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined))),
        { batchSize: 2 },
        gatedDatabase(gate, entered)
      )
    }))
})
