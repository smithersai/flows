import { Journal } from "@smthrs/journal"
import { Effect, Logger, Metric } from "effect"
import { bench } from "vitest"
import * as Forward from "../src/JournalLogger.ts"
import * as Log from "../src/Logger.ts"
import * as M from "../src/Metric.ts"
import * as Resource from "../src/Resource.ts"

const options = { time: 250, warmupTime: 75, throws: true }
const ids = Array.from({ length: 128 }, (_, i) => i)
const events = Effect.forEach(ids, i => Effect.logInfo("progress", i), { discard: true })
const run = (silent: boolean) =>
  Effect.runPromise(Effect.gen(function*() {
    let received = 0
    const sink = Logger.make<unknown, void>(() => {
      received++
    })
    yield* events.pipe(Effect.provide(Log.layer(sink, { minimumLogLevel: silent ? "Error" : "Info" })))
    if (received !== (silent ? 0 : 128)) throw new Error("unexpected delivery count")
  }))
bench("deliver 128 records to a scoped handler", () => run(false), options)
bench("filter 128 records above the producer level", () => run(true), options)
bench("render service attributes with 32 deployment labels", () => {
  const attrs = Resource.configToAttributes(config)
  if (attrs["service.name"] !== "pipeline") throw new Error("missing service")
}, options)
const config = {
  serviceName: "pipeline",
  serviceVersion: "1.0",
  attributes: Object.fromEntries(ids.slice(0, 32).map(i => ["label." + i, String(i)]))
}
bench(
  "emit and drain 128 annotated records through the journal adapter",
  () =>
    Effect.runPromise(Effect.gen(function*() {
      let received = 0
      const journal = Journal.makeNoop()
      const sink = Journal.layerNoop({
        emitLossy: row => {
          received++
          return journal.emitLossy(row)
        }
      })
      yield* events.pipe(
        Effect.annotateLogs("worker", "local"),
        Effect.provide(Forward.layerJournalForwarding({ runId: "bench" })),
        Effect.provide(sink)
      )
      if (received !== 128) throw new Error("incomplete drain")
    })),
  options
)
const metrics = Effect.forEach(
  ids,
  n => Metric.update(M.activeSeats, n).pipe(Effect.andThen(Metric.update(M.runThroughput, 1))),
  { discard: true }
)
bench("update seat observations and completion totals for 128 batches", () => Effect.runPromise(metrics), options)
bench(
  "install and release eight nested noop layers",
  () =>
    Effect.runPromise(
      ids.slice(0, 8).reduce<Effect.Effect<void>>((body) => body.pipe(Effect.provide(Log.layerNoop())), Effect.void)
    ),
  options
)
