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
import * as Metric from "effect/Metric"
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

const lost = Metric.counter("flows_journal_logger_losses", {
  description: "Log records that did not reach journal admission"
})

/**
 * Forwarding losses by reason. Shutdown counts records still awaiting a
 * receipt when the worker stops. Journal persistence happens separately.
 *
 * @category metrics
 * @since 0.1.0
 */
export const losses = {
  Admission: Metric.withAttributes(lost, { reason: "admission" }),
  Dropped: Metric.withAttributes(lost, { reason: "dropped" }),
  Failure: Metric.withAttributes(lost, { reason: "failure" }),
  Shutdown: Metric.withAttributes(lost, { reason: "shutdown" })
} as const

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
 * journal delivery and counts missed admissions without logging recursively.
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
        // Include any in-flight record when the drain deadline interrupts delivery.
        let pending = 0
        const forward = Effect.fn("JournalLogger.forward")((input: JournalEvent.Input) =>
          Effect.suspend(() => journal.emitLossy(input)).pipe(
            Effect.matchCauseEffect({
              onFailure: () => {
                pending--
                return Metric.update(losses.Failure, 1)
              },
              onSuccess: (receipt) => {
                pending--
                return receipt._tag === "Dropped" ? Metric.update(losses.Dropped, 1) : Effect.void
              }
            })
          )
        )
        const worker = yield* Effect.forever(
          Queue.take(queue).pipe(
            Effect.flatMap(forward)
          )
        ).pipe(
          Effect.ignore,
          Effect.ensuring(Effect.suspend(() => pending > 0 ? Metric.update(losses.Shutdown, pending) : Effect.void)),
          Effect.forkScoped
        )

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
          if (Queue.offerUnsafe(queue, input)) {
            pending++
          } else {
            losses.Admission.updateUnsafe(1, logOptions.fiber.context)
          }
        })
        const current = yield* Effect.withFiber((fiber) => Effect.sync(() => fiber.getRef(Logger.CurrentLoggers)))
        return new Set(options.mergeWithExisting === true ? current : []).add(logger)
      })
    ),
    Layer.succeed(References.MinimumLogLevel, options.minimumLogLevel ?? "Info")
  )
