# @smthrs/flows

Import the durable workflow SDK from one package. Infrastructure services
use namespaces such as `Engine` and `Journal`. Authoring tools such as
`Flow` and `Action` are available directly.

## Check the workspace API

Follow the [workspace setup](../../README.md#development). From the repository
root, run the [export tests](test/index.test.ts) against the checked-out SDK.

```sh
pnpm --dir packages/flows exec vitest run test/index.test.ts --coverage.enabled=false
```

The tests compare the barrel with the workspace package groups and the
exports of `@smthrs/flow`. If a namespace is missing, check the package's
`smthrs.group` and [barrel exports](src/index.ts) together.

```ts
import { namespaces } from "@smthrs/flows"

console.log(namespaces.includes("Journal")) // true
```

## Public API

| Export                                                                                                                                                        | Source                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `Artifacts`                                                                                                                                                   | `@smthrs/artifacts`               |
| `Canonical`                                                                                                                                                   | `@smthrs/canonical`               |
| `Capability`                                                                                                                                                  | `@smthrs/capability`              |
| `Crypto`                                                                                                                                                      | `@smthrs/crypto`                  |
| `Database`                                                                                                                                                    | `@smthrs/database`                |
| `Engine`                                                                                                                                                      | `@smthrs/engine`                  |
| `EngineStore`                                                                                                                                                 | `@smthrs/engine-store`            |
| `Jj`                                                                                                                                                          | `@smthrs/jj`                      |
| `Journal`                                                                                                                                                     | `@smthrs/journal`                 |
| `Kernel`                                                                                                                                                      | `@smthrs/kernel`                  |
| `Keys`                                                                                                                                                        | `@smthrs/keys`                    |
| `Observability`                                                                                                                                               | `@smthrs/observability`           |
| `Plan`                                                                                                                                                        | `@smthrs/plan`                    |
| `RunStore`                                                                                                                                                    | `@smthrs/run-store`               |
| `Sandbox`                                                                                                                                                     | `@smthrs/sandbox`                 |
| `StepCache`                                                                                                                                                   | `@smthrs/step-cache`              |
| `Sync`                                                                                                                                                        | `@smthrs/sync`                    |
| `Action`, `DurableClock`, `DurableDeferred`, `DurableQueue`, `Flow`, `FlowRuntime`, `Graph`, `Interpreter`, `RetryPolicy`, `Sleep`, `StepIdentity`, `WaitFor` | `@smthrs/flow`                    |
| `TimeTravel`                                                                                                                                                  | `@smthrs/time-travel` service key |

Namespacing preserves APIs such as `Kernel.ChildProcessSpawner.layerNoop` and
`RunStore.RunStore.layer`. Depend on an individual package when a narrower
dependency surface is preferable.

Use `Journal.JournalMetrics.losses` to inspect SQL journal losses and
`Observability.JournalLogger.losses` to inspect forwarding losses.
The [telemetry guide](../../docs/pages/telemetry.md) describes overlapping counts.

The `@smthrs/platform-*` bundles are deliberately absent, for the same reason
`effect`'s index does not re-export `@effect/platform-node`: a platform bundle
is chosen by the program that runs, not by the library it depends on.

## The barrel is a browser entry point

Run `pnpm run browser` at the workspace root to check that the barrel and
its browser dependencies bundle. Import [`NodeRuntime`](src/NodeRuntime.ts)
only in Node applications. Importing the subpath loads the SQLite driver.
Building the storage layer creates the parent directory and opens the
database. Closing the scope releases the connection.

Bundling is a weaker claim than running. The durable composition still needs a
SQL client behind the `DurableWriter` contract, and the only ones shipped here
are `node:sqlite`-backed, so a browser deployment must supply its own.

Platform implementations are never re-exported through the namespaces here
either. Import `@smthrs/platform-node`, `@smthrs/platform-bun`,
`@smthrs/kernel/test/TestHost`, `@smthrs/database/node/NodeDatabase`, or
`@smthrs/journal/test/TestJournal` directly. See [browser support](../../docs/architecture/browser-support.md).

See the [documentation index](../../docs/pages/index.mdx) and
[flows reference](../../docs/pages/api/flows.md).
