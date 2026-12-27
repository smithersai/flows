# @smthrs/step-cache

The flows step result cache: which sealed action results may be reused.
Split out of `@smthrs/journal` — see
[how the journal and stores divide responsibility](../../docs/pages/architecture.md#what-is-authoritative).

`CacheStore` is a keyed memoization of sealed step results, addressed by the
step key digest of [Step Keys](../../docs/pages/data-structures.md#step-keys). It is
deliberately called a _cache_: entries may be evicted, a stale entry is a miss
rather than a corruption, and admission is gated the same way for normal
execution, replay, and speculation validation alike.

It shares nothing with the journal or the run store beyond the database
underneath, which is why it is its own package and depends only on
`@smthrs/database`.

```sh
pnpm add @smthrs/step-cache
```

## Public API

The root exports these namespaces, also available from matching
`@smthrs/step-cache/*` subpaths.

| Namespace            | Public exports                                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CacheStore`         | `CacheStoreErrorCode`, `CacheStoreError`, `CacheEntry`, and `PutResult`; `Service` / `CacheStore` operations `get`, `put`, and `evict`; `make`, `makeNoop`, `layerNoop`, and SQL `layer`. |
| `Migrations`         | `set` (the namespaced migration set for `flows_step_cache`), `run`, and prerequisite `layer`.                                                                                             |
| `CacheStoreMetrics`  | Lookup and publication counters, including `hit` and `miss`.                                                                                                                              |
| `CombinedCacheStore` | `make` and `layer` for local-first lookups and remote publication.                                                                                                                        |
| `RemoteCacheStore`   | `make` and `layer` for HTTP-backed entries.                                                                                                                                               |

A combined lookup checks the local store first. On a miss, an exact remote
match for `recordedBy` is saved in the local SQL ledger without replacing the
head. A custom tier can implement `Service.record` to provide the same
first-writer-wins history. Without it, exact hits are returned directly.
A fallback hit can populate the head. The store rechecks the selector after
write-back in case a sibling recorded the requested event during the lookup.

The root is written against the driver-neutral `@smthrs/database` contract and
bundles for the browser. The test double binds a Node SQLite database, so it
lives under an explicit subpath:

| Import                                   | Public exports                                                |
| ---------------------------------------- | ------------------------------------------------------------- |
| `@smthrs/step-cache/test/TestCacheStore` | **Node only.** `layer`, providing a migrated in-memory cache. |

An engine needs this package, `@smthrs/journal`, and `@smthrs/run-store` over
one database; `@smthrs/engine-store/Migrations` composes all four migration
sets, and `@smthrs/engine-store/test/TestStores` is the in-memory bundle.

```ts
import { DurableWriter } from "@smthrs/database"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { CacheStore, Migrations } from "@smthrs/step-cache"
import { Effect, Layer } from "effect"

const database = Layer.provideMerge(
  DurableWriter.layer(),
  NodeDatabase.layer({ filename: "flows.db" })
)
const cache = CacheStore.layer.pipe(
  Layer.provide(Layer.provideMerge(Migrations.layer, database))
)

const program = Effect.gen(function*() {
  const store = yield* CacheStore.CacheStore
  return yield* store.get("digest")
}).pipe(Effect.provide(cache))
```

See the [step keys concept](../../docs/pages/data-structures.md#step-keys).

## Verify the Node entry points

From the workspace root, after installing dependencies, run the artifact test.

```sh
pnpm --dir packages/step-cache exec vitest run test/Artifacts.test.ts --coverage.enabled=false
```

The test builds the package and loads the ESM and CommonJS files in separate
Node processes. Both should preserve the same service and error constructors
across entry points and encode `{ b: 2, a: 1 }` as `{"a":1,"b":2}`.

Node cannot load TypeScript from `node_modules`. The workspace uses a
[pnpm patch](../../patches/@smthrs__canonical@0.1.0.patch) for the pinned
serializer source archive. If the artifact test reports a missing JavaScript
entry, reinstall from the repository root with `pnpm install --frozen-lockfile
--ignore-scripts`. The patch applies to this checkout. An application that
consumes the source archive separately needs a compiled serializer too.
