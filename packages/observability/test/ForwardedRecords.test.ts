import { expect, it } from "@effect/vitest"
import { Journal, JournalEvent } from "@smthrs/journal"
import { Cause, Effect, Layer, Logger } from "effect"
import { layerJournalForwarding, type Options, type TelemetryLog } from "../src/JournalLogger.ts"

const runId = "forward/a"
const send = Effect.logInfo("sample")
const capture = (program: Effect.Effect<void> = send, options: Partial<Options> = {}, rejectAt = -1) =>
  Effect.gen(function*() {
    const records: JournalEvent.Input[] = []
    const sink = Journal.layerNoop({
      emitLossy: input =>
        Effect.suspend(() => {
          records.push(input)
          if (records.length === rejectAt) return Effect.die("unavailable")
          return Journal.makeNoop().emitLossy(input)
        })
    })
    yield* program.pipe(Effect.provide(Layer.provide(layerJournalForwarding({ runId, ...options }), sink)))
    return records.map(r => ({ ...r, payload: r.payload as TelemetryLog }))
  })
const log = (program = send) => Effect.map(capture(program), rows => rows[0]!.payload)

it.effect("leaves source allocation to the journal when multiple emitters share a run", () =>
  Effect.gen(function*() {
    const [row] = yield* capture()
    expect(row?.sourceSeq).toBeUndefined()
    expect(row?.sourceId).toBe("flows/observability/logger")
  }))
it.effect("routes by the bound run even when a log carries a different run annotation", () =>
  Effect.gen(function*() {
    const [row] = yield* capture(send.pipe(Effect.annotateLogs("runId", "external")))
    expect(row?.runId).toBe(runId)
    expect(row?.payload.annotations).toMatchObject({ runId: "external" })
  }))
it.effect("tags the event envelope independently from the payload version", () =>
  Effect.gen(function*() {
    const [row] = yield* capture(Effect.logInfo({ source: "custom", version: 99 }))
    expect(row?.meta).toEqual({ source: "/observability", version: 1 })
    expect(row?.payload.version).toBe(1)
  }))
it.effect("stores a UTC timestamp that round-trips without losing precision", () =>
  Effect.gen(function*() {
    const { timestamp } = yield* log()
    expect(new Date(timestamp).toISOString()).toBe(timestamp)
  }))
it.effect("does not fabricate trace coordinates when no span is active", () =>
  Effect.gen(function*() {
    const row = yield* log()
    expect([row.spanId, row.traceId]).toEqual([undefined, undefined])
  }))
it.effect("records the producer span instead of the delivery worker's span", () =>
  Effect.gen(function*() {
    const rows = yield* capture(
      Effect.gen(function*() {
        const span = yield* Effect.currentSpan
        yield* Effect.logInfo(span.traceId, span.spanId)
      }).pipe(Effect.withSpan("caller"), Effect.orDie)
    )
    const payload = rows[0]!.payload
    expect(payload.message).toEqual([payload.traceId, payload.spanId])
    expect(payload.traceId).toBeTruthy()
  }))
it.effect("a nested operation retains the trace and restores the parent span on return", () =>
  Effect.gen(function*() {
    const rows = yield* capture(
      Effect.gen(function*() {
        yield* send
        yield* send.pipe(Effect.withSpan("inner"))
        yield* send
      }).pipe(Effect.withSpan("outer"))
    )
    const [a, b, c] = rows.map(r => r.payload)
    expect(new Set(rows.map(r => r.payload.traceId)).size).toBe(1)
    expect(a!.spanId).not.toBe(b!.spanId)
    expect(c!.spanId).toBe(a!.spanId)
  }))
it.effect("associates sequential log records with a stable producer fiber", () =>
  Effect.gen(function*() {
    const rows = yield* capture(send.pipe(Effect.andThen(send)))
    expect(rows.map(r => r.payload.fiberId)).toEqual([expect.any(Number), rows[0]!.payload.fiberId])
  }))
it.effect("separates concurrent producers even when they share a worker", () =>
  Effect.gen(function*() {
    const rows = yield* capture(Effect.all([send, send], { concurrency: "unbounded", discard: true }))
    expect(new Set(rows.map(r => r.payload.fiberId)).size).toBe(2)
  }))
it.effect("a structured object is not flattened into the record", () =>
  Effect.gen(function*() {
    const value = { level: "Fatal", cause: "literal", annotations: { n: 0 } }
    const r = yield* log(Effect.logInfo(value))
    expect(r.message).toEqual([value])
    expect(r.level).toBe("Info")
    expect(r.cause).toBeUndefined()
  }))
it.effect("retains falsy variadic arguments in order", () =>
  Effect.gen(function*() {
    expect((yield* log(Effect.logInfo(0, null, false, ""))).message).toStrictEqual([0, null, false, ""])
  }))
it.effect("retains the boundary between a single array argument and several arguments", () =>
  Effect.gen(function*() {
    expect((yield* log(Effect.logInfo(["one", "two"]))).message).toEqual([["one", "two"]])
  }))
it.effect("does not coerce a numeric annotation to a string", () =>
  Effect.gen(function*() {
    expect((yield* log(send.pipe(Effect.annotateLogs("size", 0)))).annotations).toEqual({ size: 0 })
  }))
it.effect("records annotation values at enqueue time as nested scopes unwind", () =>
  Effect.gen(function*() {
    const rows = yield* capture(
      Effect.gen(function*() {
        yield* send.pipe(Effect.annotateLogs("id", "first"))
        yield* send
      }).pipe(Effect.annotateLogs("id", "last"))
    )
    expect(rows.map(r => r.payload.annotations)).toEqual([{ id: "first" }, { id: "last" }])
  }))
it.effect("distinguishes a reported defect from a failed business value", () =>
  Effect.gen(function*() {
    const r = yield* log(Effect.logError(Cause.die(new Error("driver stopped"))))
    expect(r.cause).toContain("driver stopped")
    expect(r.message).toEqual([])
  }))
it.effect("does not add a cause to the next healthy event", () =>
  Effect.gen(function*() {
    const rows = yield* capture(Effect.logError(Cause.fail("old")).pipe(Effect.andThen(send)))
    expect(rows[0]!.payload.cause).toContain("old")
    expect(rows[1]!.payload).not.toHaveProperty("cause")
  }))
it.effect("default admission filters debug before consuming bounded capacity", () =>
  Effect.gen(function*() {
    const rows = yield* capture(Effect.logDebug("filtered").pipe(Effect.andThen(send)), { capacity: 1 })
    expect(rows.map(r => r.payload.message)).toEqual([["sample"]])
  }))
it.effect("explicitly disabling forwarding suppresses even errors", () =>
  Effect.gen(function*() {
    expect(yield* capture(Effect.logError("skip"), { minimumLogLevel: "None" })).toEqual([])
  }))
it.effect("a lowered threshold forwards debug records with their original severity", () =>
  Effect.gen(function*() {
    const rows = yield* capture(Effect.logDebug("details"), { minimumLogLevel: "Debug" })
    expect(rows.map(r => r.payload.level)).toEqual(["Debug"])
  }))
it.effect("the default sink replaces ambient handlers only inside the logger lifetime", () =>
  Effect.gen(function*() {
    const seen: unknown[] = []
    const ambient = Logger.make<unknown, void>(o => {
      seen.push(o.message)
    })
    yield* Effect.gen(function*() {
      yield* capture()
      yield* Effect.logInfo("after")
    }).pipe(Effect.provide(Logger.layer([ambient], { mergeWithExisting: false })))
    expect(seen).toEqual([["after"]])
  }))
it.effect("a sink defect does not stop the worker before the next record", () =>
  Effect.gen(function*() {
    const records = yield* capture(send.pipe(Effect.andThen(Effect.logInfo("resumed"))), {}, 1)
    expect(records.map(r => r.payload.message)).toEqual([["sample"], ["resumed"]])
  }))
it.effect("a late failure during shutdown cannot discard the rest of the queue", () =>
  Effect.gen(function*() {
    const records = yield* capture(Effect.forEach([1, 2, 3, 4], n => Effect.logInfo(n), { discard: true }), {}, 3)
    expect(records.map(r => r.payload.message)).toEqual([[1], [2], [3], [4]])
  }))
it.effect("logging the same message twice does not deduplicate two emissions", () =>
  Effect.gen(function*() {
    const rows = yield* capture(send.pipe(Effect.andThen(send)))
    expect(rows.map(r => r.payload.message)).toEqual([["sample"], ["sample"]])
    expect(rows[0]!.payload).not.toBe(rows[1]!.payload)
  }))
it.effect("an idle logger closes without synthesizing a terminal event", () =>
  Effect.gen(function*() {
    expect(yield* capture(Effect.void)).toEqual([])
  }))
it.effect("captures cleanup logs during unwinding of a failing action", () =>
  Effect.gen(function*() {
    const rows = yield* capture(Effect.fail("lost").pipe(Effect.ensuring(send), Effect.ignore))
    expect(rows.map(r => r.payload.message)).toEqual([["sample"]])
  }))
