/**
 * Standard metric definitions for the journal write path.
 *
 * `SqlJournal` counts receipts at admission and records discarded events
 * when an overflow or a failed batch causes loss. Provide an exporter such
 * as `@smthrs/observability` to send these counters to a collector.
 *
 * @since 0.1.0
 */
import * as Metric from "effect/Metric"

/**
 * Counter over journal emissions, dimensioned by `channel` (`durable` or
 * `lossy`) and `receipt` (`accepted`, `duplicate`, or `dropped`).
 *
 * **Details**
 *
 * A `durable` emission counts when its receipt is produced, which is after the
 * write transaction returned; under `Journal.transact` that is still inside
 * the caller's transaction, so a receipt that later rolls back with the
 * enclosing transaction has already counted. The counter is throughput
 * evidence, not commit evidence — the journal rows themselves are the latter.
 *
 * @category metrics
 * @since 0.1.0
 * @slop
 */
export const writes = Metric.counter("flows_journal_writes", {
  description: "Journal emissions by channel and receipt"
})

/**
 * `writes` views for the durable channel, keyed by the receipt tag
 * `Journal.emitDurable` resolves to.
 *
 * @category metrics
 * @since 0.1.0
 * @slop
 */
export const durable: {
  readonly [Tag in "Accepted" | "Duplicate"]: Metric.Metric<number, Metric.CounterState<number>>
} = {
  Accepted: Metric.withAttributes(writes, { channel: "durable", receipt: "accepted" }),
  Duplicate: Metric.withAttributes(writes, { channel: "durable", receipt: "duplicate" })
}

/**
 * `writes` views for the lossy channel, keyed by the receipt tag
 * `Journal.emitLossy` resolves to.
 *
 * @category metrics
 * @since 0.1.0
 * @slop
 */
export const lossy: {
  readonly [Tag in "Accepted" | "Duplicate" | "Dropped"]: Metric.Metric<number, Metric.CounterState<number>>
} = {
  Accepted: Metric.withAttributes(writes, { channel: "lossy", receipt: "accepted" }),
  Duplicate: Metric.withAttributes(writes, { channel: "lossy", receipt: "duplicate" }),
  Dropped: Metric.withAttributes(writes, { channel: "lossy", receipt: "dropped" })
}

const lost = Metric.counter("flows_journal_losses", {
  description: "Lossy journal records discarded by overflow or writer failure"
})

/**
 * Records lost by policy or failed batch. A replacement still has an
 * Accepted receipt, while the displaced record counts under DropOldest.
 *
 * @category metrics
 * @since 0.1.0
 */
export const losses = {
  DropNewest: Metric.withAttributes(lost, { reason: "drop_newest" }),
  DropOldest: Metric.withAttributes(lost, { reason: "drop_oldest" }),
  SinkFailure: Metric.withAttributes(lost, { reason: "sink_failure" })
} as const
