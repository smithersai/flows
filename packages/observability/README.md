# `@smthrs/observability`

The flows stores record spans and counters. Use `@smthrs/observability/Otlp`
to send them and your Effect logs to an OTLP/HTTP collector. This module
uses Effect's built-in exporters and works in Node and browsers.

## Try it without a collector

In a workspace with dependencies installed, run this TypeScript example from
`packages/observability`. It prints `ready` and sends no telemetry.

```typescript
import * as Otlp from "@smthrs/observability/Otlp"
import { Effect } from "effect"

const program = Effect.succeed("ready")
const result = await Effect.runPromise(program.pipe(Effect.provide(Otlp.layerNoop)))
console.log(result)
```

To export, replace `Otlp.layerNoop` with
`Otlp.layerFetch({ baseUrl: "http://localhost:4318" })` and run your
instrumented program. Supply the collector's base URL. The exporter appends
`/v1/logs`, `/v1/metrics` and `/v1/traces`. The default service name is
`flows`. Set `serviceName` and `serviceVersion` to identify your app.

## Choose an integration

- `Otlp.layerFetch` uses global `fetch`. Use `Otlp.layer` when you supply
  Effect's `HttpClient` instead.
- The package also depends on OpenTelemetry SDKs. Import
  `@smthrs/observability/NodeOtel` for Node exporters or
  `@smthrs/observability/BrowserOtel` to inject browser processors and readers.
  Both modules expose `layerOtel` only through their own subpaths.
- The root entry exports `Otlp`, `Otel`, `Logger`, `JournalLogger`, `Metric`
  and `Resource`. Use `Otel.layerOtel` with existing OpenTelemetry providers.

Both host layers require a nonempty `serviceName` and reject an empty
`serviceVersion`. Omit the version if it is unknown.

## Forward logs to the journal

Provide `JournalLogger.layerJournalForwarding({ runId })` with an open Journal.
It queues up to 256 records by default and drops new records on overflow.
The journal assigns source sequence numbers across logger restarts. A log
with an Effect failure includes its formatted `cause` in the version 1 payload.

Closing the logger stops admission and allows three seconds for pending
records to reach `emitLossy`. Delivery remains best effort. Keep the journal
open until the logger closes and flush it before reading committed records.

Read `JournalLogger.losses.Admission` for refused local queue offers, `Dropped` for journal drop receipts, `Failure` for
failed delivery attempts and `Shutdown` for outstanding records at worker shutdown. These counters share
`flows_journal_logger_losses` and use a fixed `reason` attribute. A dropped log can also appear in the SQL journal's
`flows_journal_losses` counter. See the [telemetry guide](../../docs/pages/telemetry.md) for details.

## Application metrics

Your application supplies values for all six handles in `Metric.registry`. Use `Metric.update` from `effect` to record
`runThroughput`, `activeSeats`, `quotaParks`, `cacheHits`, `cacheMisses` and `cacheHitRate`. The runtime updates store
metrics and `JournalLogger.losses` automatically.

## Check a local change

Use Node 22.19 or later and the pnpm version pinned in the workspace root.
Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir packages/observability exec vitest run
```

The tests record export requests in memory, check that the root bundles for
browsers and scan package sources for direct console calls.

See the [telemetry guide](../../docs/pages/telemetry.md) for configuration
options and the signals each store records.
