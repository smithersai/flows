# @smthrs/engine

The runtime that executes `@smthrs/flow` flows, plus the transport
projections that expose them. It implements `FlowRuntime` — the port
`@smthrs/flow` declares — over a low-level encoded contract, and ships a
volatile in-memory implementation of it; `@smthrs/engine-store` supplies
durable persistence over the same seam.

```sh
pnpm add @smthrs/engine @smthrs/flow
```

## Mental model

A `Flow` is the durable program and `Action` values are its recorded
operations — both defined in `@smthrs/flow`. This package is what runs them.

```text
@smthrs/flow                    @smthrs/engine
  Flow, Action,   ── port ──▶   FlowEngine
  DurableDeferred,  FlowRuntime   records, suspends, resumes
  DurableClock,                        │
  DurableQueue,                        ▼
  RetryPolicy                    Encoded seam
                                 (in-memory here,
                                  durable in engine-store)
```

| Source               | Role                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlowEngine/`        | Interprets flows, executes actions, stores outcomes, and resumes suspended executions. `Encoded.ts` is the low-level seam, `make.ts` adapts it to the typed port, `layerMemory.ts` is the in-memory implementation, `FlowInstance.ts` builds per-execution state, and `SnapshotBoundary.ts` is the compensable host hook. |
| `FlowProxy.ts`       | Derives HTTP and RPC definitions for remotely invoking flows.                                                                                                                                                                                                                                                             |
| `FlowProxyServer.ts` | Connects those definitions to the actual flows and engine.                                                                                                                                                                                                                                                                |
| `index.ts`           | Exposes the public namespaces.                                                                                                                                                                                                                                                                                            |

## Public API

The root exports these namespaces, also available from matching
`@smthrs/engine/*` subpaths. The flow-authoring namespaces live in
[`@smthrs/flow`](../flow/README.md).

| Namespace         | Public exports                                                                                                                                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlowEngine`      | Implementation boundary `Encoded` and `ActionExecuteOptions`; `makeUnsafe`, which adapts an `Encoded` implementation into `@smthrs/flow`'s `FlowRuntime`; in-memory `layerMemory`; per-run state constructor `makeInstance`; compensable-step `SnapshotBoundaryOptions` and `SnapshotBoundary`. |
| `FlowProxy`       | `toRpcGroup` / `ConvertRpcs` and `toHttpApiGroup` / `ConvertHttpApi` derive execute, discard, and resume transports from flows.                                                                                                                                                                 |
| `FlowProxyServer` | `layerRpcHandlers`, `layerHttpApi`, and `RpcHandlers` implement the derived transports.                                                                                                                                                                                                         |

## Reference implementation

The walkthrough below exercises the entire public API, namespace by
namespace.

### FlowEngine — the engine contract

```ts
import { FlowEngine } from "@smthrs/engine"
import { FlowRuntime } from "@smthrs/flow"
import { Effect } from "effect"

// FlowRuntime is the service the flow/action/deferred/clock/queue APIs
// talk to. layerMemory is the in-memory implementation;
// @smthrs/engine-store provides the durable one. makeUnsafe builds a
// FlowRuntime from an Encoded implementation (the persistence boundary).
const program = Effect.gen(function*() {
  const engine = yield* FlowRuntime.FlowRuntime
  // register, execute, poll, interrupt, interruptUnsafe, resume,
  // actionExecute (ActionExecuteOptions), deferredResult,
  // deferredDone, scheduleClock
}).pipe(Effect.provide(FlowEngine.layerMemory))

// Per-execution state lives in FlowInstance (FlowEngine.makeInstance builds
// one). Compensable actions need a SnapshotBoundary
// (SnapshotBoundaryOptions) in context. Executing a child flow that
// would create a cycle fails with FlowCycleDetected.
```

In memory, `discard: true` returns the original execution ID while the
engine follows handoffs. Polling an individual round still reports that
round’s result. A deferred that completes during suspension wakes the
parked run. A child that finishes, hands off, or propagates a defect
wakes each waiting parent. Both `interrupt` and `interruptUnsafe` follow
discarded handoffs to the active round. Cancelling a parked round closes
its flow scope and records a `Complete` result with an interrupt cause.
An interrupted action dispatch leaves its key and attempt available for
a subsequent invocation.

### FlowProxy / FlowProxyServer — derived transports

```ts
import { FlowProxy, FlowProxyServer } from "@smthrs/engine"
import { Layer } from "effect"
import { HttpApi } from "effect/unstable/httpapi"
import { RpcServer } from "effect/unstable/rpc"

declare const Review: import("@smthrs/flow").Flow.Any

// Each flow derives Execute / Discard / Resume endpoints
// (ConvertRpcs / ConvertHttpApi describe the derived types).
const ReviewRpcs = FlowProxy.toRpcGroup([Review], { prefix: "flows_" })
const ReviewApi = HttpApi.make("api").add(
  FlowProxy.toHttpApiGroup("flows", [Review])
)

// FlowProxyServer implements them against the running engine
// (RpcHandlers names the handler set).
const RpcLayer = RpcServer.layer(ReviewRpcs).pipe(
  Layer.provide(FlowProxyServer.layerRpcHandlers([Review], { prefix: "flows_" }))
)
const HttpLayer = FlowProxyServer.layerHttpApi(ReviewApi, "flows", [Review])
```

Both server layers drive the served bodies, so both require what those bodies
require: `Flow.Requirements` of every flow, on top of the schema services
`Flow.RequirementsHandler` names. Serving a flow is executing it, and a
forgotten `Action.toLayer` is a compile error on this side of the boundary
too. The client side is unaffected — it encodes a payload and decodes a result,
and requires no implementation at all.
