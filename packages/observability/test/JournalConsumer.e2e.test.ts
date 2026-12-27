import { expect, it } from "@effect/vitest"
import { Journal, JournalEvent } from "@smthrs/journal"
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import { Effect, Logger } from "effect"
import { JournalLogger } from "../src/index.ts"

const a = JournalEvent.RunId.make("consumer/a")
const b = JournalEvent.RunId.make("consumer/b")
const write = (runId: JournalEvent.RunId, program: Effect.Effect<void>, options: Partial<JournalLogger.Options> = {}) =>
  program.pipe(Effect.provide(JournalLogger.layerJournalForwarding({ ...options, runId })))
const read = (journal: Journal.Service, runId = a) =>
  Effect.gen(function*() {
    yield* journal.flush
    const page = yield* journal.entries({ runId, limit: 100 })
    return page.entries.map(e => ({ ...e, payload: e.payload as JournalLogger.TelemetryLog }))
  })
const journey = <E>(name: string, body: (j: Journal.Service) => Effect.Effect<void, E, Journal.Journal>) =>
  it.effect(name, () => Effect.flatMap(Journal.Journal, body).pipe(Effect.provide(TestJournal.layer())))
const tell = (x: string) => Effect.logInfo(x)

journey("independent pipelines sharing one database resume their own source cursors", j =>
  Effect.gen(function*() {
    yield* write(a, tell("one"))
    yield* write(b, tell("other"))
    yield* write(a, tell("two"))
    const first = yield* read(j)
    const second = yield* read(j, b)
    expect(first.map(r => [r.seq, r.sourceSeq, r.payload.message])).toEqual([[0, 0, ["one"]], [1, 1, ["two"]]])
    expect(second.map(r => [r.seq, r.sourceSeq, r.payload.message])).toEqual([[0, 0, ["other"]]])
  }))
journey("a producer switch advances the run cursor without consuming a logger sequence", j =>
  Effect.gen(function*() {
    yield* write(a, tell("start"))
    yield* j.flush
    yield* j.emitDurableUnfenced({
      runId: a,
      sourceId: JournalEvent.SourceId.make("worker"),
      eventType: "milestone",
      payload: {}
    })
    yield* write(a, tell("finish"))
    const rows = yield* read(j)
    expect(rows.map(r => [r.seq, r.sourceSeq, r.eventType])).toEqual([[0, 0, "telemetry.log"], [1, 0, "milestone"], [
      2,
      1,
      "telemetry.log"
    ]])
  }))
journey("an existing logger event sets the next automatic delivery coordinate", j =>
  Effect.gen(function*() {
    yield* j.emitDurableUnfenced({
      runId: a,
      sourceId: JournalEvent.SourceId.make("flows/observability/logger"),
      eventType: "telemetry.log",
      sourceSeq: JournalEvent.SourceSeq.make(42),
      payload: {}
    })
    yield* write(a, tell("resume"))
    expect((yield* read(j)).map(e => e.sourceSeq)).toEqual([42, 43])
  }))
journey("an error-only sink can hand off to a detailed sink without leaving gaps", j =>
  Effect.gen(function*() {
    yield* write(
      a,
      Effect.gen(function*() {
        yield* tell("ignored")
        yield* Effect.logError("bad")
      }),
      { minimumLogLevel: "Error" }
    )
    yield* write(a, Effect.logDebug("analysis"), { minimumLogLevel: "Debug" })
    expect((yield* read(j)).map(r => [r.sourceSeq, r.payload.message])).toEqual([[0, ["bad"]], [1, ["analysis"]]])
  }))
journey("an escaped multi-line record can be replayed as one structured entry", j =>
  Effect.gen(function*() {
    const message = ["first\nnext", { items: ["λ", "🧭", null], ok: false }]
    yield* write(a, Effect.logInfo(...message))
    expect((yield* read(j)).map(r => r.payload.message)).toEqual([message])
  }))
journey("a paged reader sees precisely the records beyond its stored cursor", j =>
  Effect.gen(function*() {
    yield* write(a, Effect.forEach(["zero", "one", "two"], x => tell(x), { discard: true }))
    yield* j.flush
    const first = yield* j.entries({ runId: a, limit: 2 })
    expect(first.hasMore).toBe(true)
    yield* write(a, tell("three"))
    yield* j.flush
    const next = yield* j.entries({ runId: a, limit: 2, after: first.entries[1]!.seq })
    expect(next.entries.map(e => e.payload)).toMatchObject([{ message: ["two"] }, { message: ["three"] }])
    expect(next.hasMore).toBe(false)
  }))
journey("the journal and an ambient consumer observe identical ordered records", j =>
  Effect.gen(function*() {
    const values: unknown[] = []
    const ambient = Logger.make<unknown, void>(o => {
      values.push(o.message)
    })
    yield* write(a, Effect.forEach(["one", "two"], x => tell(x), { discard: true }), { mergeWithExisting: true })
      .pipe(Effect.provide(Logger.layer([ambient], { mergeWithExisting: false })))
    expect(values).toEqual([["one"], ["two"]])
    expect((yield* read(j)).map(e => e.payload.message)).toEqual(values)
  }))
journey("each concurrently scoped writer drains its own complete run", j =>
  Effect.gen(function*() {
    yield* Effect.forEach([a, b], run =>
      write(run, Effect.forEach([1, 2, 3], n => Effect.logInfo(run, n), { discard: true })), {
      concurrency: "unbounded"
    })
    for (const run of [a, b]) {
      expect((yield* read(j, run)).map(r =>
        r.payload.message
      )).toEqual([[run, 1], [run, 2], [run, 3]])
    }
  }))
