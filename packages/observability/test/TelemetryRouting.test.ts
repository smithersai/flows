import { expect, it } from "@effect/vitest"
import { Cause, Effect, Logger, References } from "effect"
import * as Log from "../src/Logger.ts"
import * as Otlp from "../src/Otlp.ts"

type Record = { level: string; value: unknown; tags: unknown; failure: string; id: number }
function capture(options?: Log.Options) {
  const rows: Record[] = []
  const logger = Logger.make<unknown, void>(o => {
    rows.push({
      level: o.logLevel,
      value: o.message,
      tags: o.fiber.getRef(References.CurrentLogAnnotations),
      failure: Cause.pretty(o.cause),
      id: o.fiber.id
    })
  })
  return { rows, logger, layer: Log.layer(logger, options), values: () => rows.map(r => r.value) }
}

const tell = Effect.logInfo("note")
const level = (layer: ReturnType<typeof Log.layer>) =>
  Effect.runPromise(Effect.provide(References.MinimumLogLevel, layer))
const loggers = (layer: ReturnType<typeof Log.layer>) => Effect.runPromise(Effect.provide(Logger.CurrentLoggers, layer))

it("selects the development threshold without enabling verbose logs", async () => {
  expect(await level(Log.layerPrettyDev())).toBe("Info")
})
it("publishes the JSON threshold even for a silent outer environment", async () => {
  expect(
    await Effect.runPromise(
      References.MinimumLogLevel.pipe(
        Effect.provide(Log.layerStructuredJson({ minimumLogLevel: "Error" })),
        Effect.provide(Log.layerNoop())
      )
    )
  ).toBe("Error")
})
it("a disabled logger reports None", async () => {
  expect(await level(Log.layerNoop())).toBe("None")
})
it("allows an inspection threshold with no handlers", async () => {
  const layer = Log.layerNoop({ minimumLogLevel: "Debug" })
  expect(await level(layer)).toBe("Debug")
  expect((await loggers(layer)).size).toBe(0)
})
it("does not emit to the ambient sink when the noop threshold admits a record", async () => {
  const c = capture()
  await Effect.runPromise(
    tell.pipe(Effect.provide(Log.layerNoop({ minimumLogLevel: "Info" })), Effect.provide(c.layer))
  )
  expect(c.rows).toEqual([])
})
it("turning off OTLP does not disable the caller's logger", async () => {
  const c = capture()
  await Effect.runPromise(tell.pipe(Effect.provide(Otlp.layerNoop), Effect.provide(c.layer)))
  expect(c.values()).toEqual([["note"]])
})
it("the JSON logger replaces the outer logger by default", async () => {
  const c = capture()
  const current = await Effect.runPromise(
    Logger.CurrentLoggers.pipe(Effect.provide(Log.layerStructuredJson()), Effect.provide(c.layer))
  )
  expect([...current]).toEqual([Logger.consoleJson])
})
it("merging pretty logs preserves exactly one ambient handler", async () => {
  const c = capture()
  const current = await Effect.runPromise(
    Logger.CurrentLoggers.pipe(Effect.provide(Log.layerPrettyDev({ mergeWithExisting: true })), Effect.provide(c.layer))
  )
  expect(current.has(c.logger)).toBe(true)
  expect(current.size).toBe(2)
})
it("a logger supplied twice is called once per event", async () => {
  const c = capture()
  await Effect.runPromise(
    tell.pipe(Effect.provide(Log.layer(c.logger, { mergeWithExisting: true })), Effect.provide(c.layer))
  )
  expect(c.values()).toEqual([["note"]])
})
it("two merged callers both observe the inner level", async () => {
  const outer = capture({ minimumLogLevel: "Error" })
  const inner = capture({ mergeWithExisting: true, minimumLogLevel: "Debug" })
  await Effect.runPromise(Effect.logDebug("diagnostic").pipe(Effect.provide(inner.layer), Effect.provide(outer.layer)))
  expect(outer.values()).toEqual([["diagnostic"]])
  expect(inner.values()).toEqual(outer.values())
})
it("replacement never removes the parent handler permanently", async () => {
  const outer = capture(), inner = capture()
  await Effect.runPromise(
    Effect.gen(function*() {
      yield* Effect.logInfo("before")
      yield* tell.pipe(Effect.provide(inner.layer))
      yield* Effect.logInfo("after")
    }).pipe(Effect.provide(outer.layer))
  )
  expect(inner.values()).toEqual([["note"]])
  expect(outer.values()).toEqual([["before"], ["after"]])
})
it("recovers the previous minimum after a nested failure", async () => {
  const c = capture({ minimumLogLevel: "Debug" })
  await Effect.runPromise(
    Effect.gen(function*() {
      yield* Effect.flip(Effect.fail("no").pipe(Effect.provide(Log.layerNoop())))
      yield* Effect.logDebug("saved")
    }).pipe(Effect.provide(c.layer))
  )
  expect(c.values()).toEqual([["saved"]])
})
it("restores the enclosing logger after a defect is observed", async () => {
  const c = capture()
  await Effect.runPromise(
    Effect.gen(function*() {
      yield* Effect.exit(Effect.die("broken").pipe(Effect.provide(Log.layerNoop())))
      yield* tell
    }).pipe(Effect.provide(c.layer))
  )
  expect(c.rows).toHaveLength(1)
})
it("a merged child cannot inherit a logger suppressed by an intervening layer", async () => {
  const outer = capture(), inner = capture({ mergeWithExisting: true })
  await Effect.runPromise(
    tell.pipe(Effect.provide(inner.layer), Effect.provide(Log.layerNoop()), Effect.provide(outer.layer))
  )
  expect(inner.values()).toEqual([["note"]])
  expect(outer.values()).toEqual([])
})
it("parallel sibling layers never observe each other's messages", async () => {
  const a = capture(), b = capture()
  await Effect.runPromise(
    Effect.all([Effect.logInfo("a").pipe(Effect.provide(a.layer)), Effect.logInfo("b").pipe(Effect.provide(b.layer))], {
      concurrency: "unbounded"
    })
  )
  expect([a.values(), b.values()]).toEqual([[["a"]], [["b"]]])
})
it("propagates the caller's annotation to parallel child fibers", async () => {
  const c = capture()
  await Effect.runPromise(
    Effect.all([tell, tell], { concurrency: "unbounded" }).pipe(
      Effect.annotateLogs("flow", "deploy"),
      Effect.provide(c.layer)
    )
  )
  expect(c.rows.map(r => r.tags)).toEqual([{ flow: "deploy" }, { flow: "deploy" }])
  expect(new Set(c.rows.map(r => r.id)).size).toBe(2)
})
it("does not leak a shadowed annotation past its scope", async () => {
  const c = capture()
  await Effect.runPromise(
    Effect.gen(function*() {
      yield* tell.pipe(Effect.annotateLogs("run", "child"))
      yield* tell
    }).pipe(Effect.annotateLogs("run", "parent"), Effect.provide(c.layer))
  )
  expect(c.rows.map(r => r.tags)).toEqual([{ run: "child" }, { run: "parent" }])
})
it("retains ordered arguments without forcing object stringification", async () => {
  const c = capture()
  const obj = { count: 0 }
  await Effect.runPromise(Effect.logInfo("progress", obj, false).pipe(Effect.provide(c.layer)))
  expect(c.values()).toEqual([["progress", obj, false]])
})
it("a failure reason is separate from the human-readable message", async () => {
  const c = capture()
  await Effect.runPromise(Effect.logError("halt", Cause.fail("unavailable")).pipe(Effect.provide(c.layer)))
  expect(c.rows).toMatchObject([{ value: ["halt"], failure: expect.stringContaining("unavailable") }])
})
it("reusing a layer does not retain a previous invocation's labels", async () => {
  const c = capture()
  await Effect.runPromise(tell.pipe(Effect.annotateLogs("shard", 1), Effect.provide(c.layer)))
  await Effect.runPromise(tell.pipe(Effect.provide(c.layer)))
  expect(c.rows.map(r => r.tags)).toEqual([{ shard: 1 }, {}])
})
it("an undefined threshold falls back to Info in a Debug environment", async () => {
  const c = capture({ minimumLogLevel: undefined })
  await Effect.runPromise(
    Effect.logDebug("filtered").pipe(
      Effect.provide(c.layer),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    )
  )
  expect(c.rows).toEqual([])
})
it("filtering an event does not evaluate an inactive logger", async () => {
  let calls = 0
  const logger = Logger.make<unknown, void>(() => {
    calls++
  })
  await Effect.runPromise(
    Effect.logError("hidden").pipe(Effect.provide(Log.layer(logger, { minimumLogLevel: "None" })))
  )
  expect(calls).toBe(0)
})
it("a merged sink can be scoped to one record in a longer program", async () => {
  const base = capture(), extra = capture({ mergeWithExisting: true })
  await Effect.runPromise(
    Effect.gen(function*() {
      yield* tell
      yield* Effect.logError("report").pipe(Effect.provide(extra.layer))
      yield* tell
    }).pipe(Effect.provide(base.layer))
  )
  expect(base.rows.map(r => r.level)).toEqual(["Info", "Error", "Info"])
  expect(extra.values()).toEqual([["report"]])
})
it("does not run a disabled logger for finalizer messages", async () => {
  const outer = capture()
  await Effect.runPromise(
    Effect.void.pipe(Effect.ensuring(tell), Effect.provide(Log.layerNoop()), Effect.provide(outer.layer))
  )
  expect(outer.rows).toEqual([])
})
it("runs the scoped sink for cleanup after an application failure", async () => {
  const c = capture()
  const exit = await Effect.runPromise(
    Effect.fail("original").pipe(Effect.ensuring(tell), Effect.provide(c.layer), Effect.flip)
  )
  expect(exit).toBe("original")
  expect(c.values()).toEqual([["note"]])
})
