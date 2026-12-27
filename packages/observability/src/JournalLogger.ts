/**
 * Non-blocking forwarding of operational logs to the durable journal queue.
 *
 * @since 0.1.0
 */
import * as Journal from "@smthrs/journal/Journal"
import * as JournalEvent from "@smthrs/journal/JournalEvent"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import type * as LogLevel from "effect/LogLevel"
import * as Queue from "effect/Queue"
import * as References from "effect/References"

/**
 * Options for the journal forwarding logger.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface Options {
  readonly runId: string
  readonly capacity?: number | undefined
  readonly minimumLogLevel?: LogLevel.LogLevel | undefined
  readonly mergeWithExisting?: boolean | undefined
}

/**
 * Versioned operational log payload written to the journal.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface TelemetryLog {
  readonly version: 1
  readonly level: LogLevel.LogLevel
  readonly message: unknown
  readonly cause?: string
  readonly annotations: Readonly<Record<string, unknown>>
  readonly fiberId: number
  readonly traceId?: string | undefined
  readonly spanId?: string | undefined
  readonly timestamp: string
}

const sourceId = "flows/observability/logger" as JournalEvent.SourceId

const makeLog = (options: Logger.Options<unknown>, runId: JournalEvent.RunId): JournalEvent.Input => {
  const span = options.fiber.currentSpan
  const payload: TelemetryLog = {
    version: 1,
    level: options.logLevel,
    message: options.message,
    ...(options.cause.reasons.length === 0 ? {} : { cause: Cause.pretty(options.cause) }),
    annotations: options.fiber.getRef(References.CurrentLogAnnotations),
    fiberId: options.fiber.id,
    traceId: span?.traceId,
    spanId: span?.spanId,
    timestamp: options.date.toISOString()
  }
  // Let the journal allocate sourceSeq so a new logger can resume the run.
  return new JournalEvent.Input({
    runId,
    sourceId,
    eventType: "telemetry.log",
    payload,
    meta: {
      version: 1,
      source: "/observability"
    }
  })
}

/**
 * Installs a bounded, drop-on-overflow logger forwarder for one explicit run.
 * The callback only performs synchronous queue admission. A scoped worker owns
 * journal delivery and swallows both dropped receipts and journal failures.
 * On shutdown the worker gets up to three seconds to forward pending records.
 *
 * @category layers
 * @since 0.1.0
 * @slop
 */
export const layerJournalForwarding = (options: Options): Layer.Layer<never, never, Journal.Journal> =>
  Layer.merge(
    Layer.effect(
      Logger.CurrentLoggers,
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const queue = yield* Queue.bounded<JournalEvent.Input, Cause.Done>(options.capacity ?? 256)
        const forward = Effect.fn("JournalLogger.forward")((input: JournalEvent.Input) =>
          journal.emitLossy(input).pipe(Effect.catchCause(() => Effect.void))
        )
        const worker = yield* Effect.forever(
          Queue.take(queue).pipe(
            Effect.flatMap(forward)
          )
        ).pipe(Effect.ignore, Effect.forkScoped)

        // End admission and let the worker drain before forkScoped interrupts it.
        yield* Effect.addFinalizer(() =>
          Queue.end(queue).pipe(
            Effect.andThen(Fiber.await(worker)),
            Effect.timeoutOption("3 seconds"),
            Effect.asVoid
          )
        )

        const logger = Logger.make<unknown, void>((logOptions) => {
          const input = makeLog(logOptions, options.runId as JournalEvent.RunId)
          Queue.offerUnsafe(queue, input)
        })
        const current = yield* Effect.withFiber((fiber) => Effect.sync(() => fiber.getRef(Logger.CurrentLoggers)))
        return new Set(options.mergeWithExisting === true ? current : []).add(logger)
      })
    ),
    Layer.succeed(References.MinimumLogLevel, options.minimumLogLevel ?? "Info")
  )
