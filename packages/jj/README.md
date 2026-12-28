# @smthrs/jj

Jujutsu version control as a portable Effect host service. `flows` snapshots the
working copy around every step, so jj is host access — it goes through a layer
like the filesystem does, not through an ad-hoc `spawn`.

For this revision use Node.js 22.19 or later and pnpm 11.21.0. From the
repository root, install the locked workspace and enter the package.

```sh
pnpm install --frozen-lockfile --ignore-scripts
cd packages/jj
```

## Entry points

The root is **platform-neutral and browser-bundleable**: the contract, its
error, and the no-op layer only. Every implementation lives under an explicit
subpath, the way `effect` keeps `@effect/platform-node` out of `effect`, so
importing the contract never resolves a `node:` built-in.

| Import                         | Platform                                            |
| ------------------------------ | --------------------------------------------------- |
| `@smthrs/jj`                   | any — contract only; bundles for the browser        |
| `@smthrs/jj/browser/BrowserJj` | browser — jj-lib compiled to WASM over a virtual FS |
| `@smthrs/jj/node/NodeJj`       | Node (`node:child_process`)                         |
| `@smthrs/jj/bun/BunJj`         | Bun, reusing the Node adapter                       |

`pnpm run browser` at the repository root pins that table.

## Public API

| Export                              | Meaning                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `Jj`                                | The service interface and its tag (`@smthrs/jj/Jj`).                     |
| `ChangeId`                          | The durable handle a run uses to name workspace state.                   |
| `JjErrorCode`, `JjError`, `jjError` | The closed failure vocabulary and its constructor.                       |
| `make`, `makeNoop`, `layerNoop`     | Complete, stubbed, and layered service construction.                     |
| `NodeJj.layer`, `BunJj.layer`       | The jj CLI, spawned with argv and never a shell string.                  |
| `BrowserJj.layer`                   | jj-lib compiled to `wasm32-wasip1`, run over a virtual filesystem.       |
| `BrowserJj.layerUnsupported`        | The fallback for hosts that ship no wasm module — fails `not_installed`. |

The Node adapter spawns the `jj` executable. Check `jj --version` on your
`PATH` and start in a Jujutsu working copy. This example prints its status.
The [snapshot implementation](src/node/NodeJj.ts) records the current change
and opens a new one. Calling `snapshot()` preserves the current description
without opening an editor. Pass a message to replace the description.

```ts
import { Jj } from "@smthrs/jj"
import * as NodeJj from "@smthrs/jj/node/NodeJj"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const jj = yield* Jj
  return yield* jj.status()
}).pipe(Effect.provide(NodeJj.layer))

console.log(await Effect.runPromise(program))
```

The tag key and the error `_tag` are durable identity: step keys digest the
resolved service set and `JjError` round-trips through the journal, so
renaming either invalidates recorded runs.

## Browser

`BrowserJj.layer` runs jj-lib v0.44.0 compiled to `wasm32-wasip1`. The WASI
preview1 shim routes filesystem calls to the synchronous filesystem you supply.
The package exports the checked-in module at `@smthrs/jj/wasm/flows_jj.wasm`.
Your page loads the asset and passes the raw bytes or a compiled
`WebAssembly.Module` to the layer.

This Vite example uses `?url` to get the asset URL. With other bundlers, copy
the module to your static assets and use its URL instead. Serve the file as
`application/wasm` for streaming compilation.

```ts
import { Jj } from "@smthrs/jj"
import * as BrowserJj from "@smthrs/jj/browser/BrowserJj"
import wasmUrl from "@smthrs/jj/wasm/flows_jj.wasm?url"
import { configureSingle, fs } from "@zenfs/core"
import { IndexedDB } from "@zenfs/dom"
import { Effect } from "effect"

await configureSingle({ backend: IndexedDB })
const wasm = await WebAssembly.compileStreaming(fetch(wasmUrl))

const program = Effect.gen(function*() {
  const jj = yield* Jj
  return yield* jj.status()
}).pipe(Effect.provide(BrowserJj.layer({ fs, wasm })))

console.log(await Effect.runPromise(program))
```

An empty mount should report `The working copy has no changes.`

**Durability is the mount's job, not this layer's.** ZenFS fronts OPFS or
IndexedDB with a synchronous mirror and writes back asynchronously — that sync
mirror is precisely what lets jj-lib run without threads, but it means an op
returning does not mean bytes hit disk. Call `fs.sync()` (or your mount's
equivalent) after jj operations before assuming reload-survival. The layer
does not own the mount and never syncs for you.

**The divergences from `NodeJj` are real and are not hidden:**

- **Simple backend, no git.** Repos are created with jj's Simple backend
  (`Workspace::init_simple`), not the git backend — `gix` is compiled out.
  There is no fetch/push/clone and no colocated `.git`; browser git interop
  needs a `fetch()`-based smart-HTTP client and is a separate ticket. Native
  jj _can_ open these repos (`jj debug init-simple` creates the same shape).
  Upstream calls the Simple backend a testing backend and does not promise
  on-disk format stability. Test existing repositories before upgrading the module.
- **Auto-init.** `snapshot` initializes a repo at the workspace root if none
  exists. `NodeJj` fails in a directory that is not a workspace.
- **Synchronous and on the calling thread.** Each operation runs the wasm to
  completion — no incremental progress, and interruption waits for the op to
  finish, the same posture as `BrowserChildProcessSpawner`. Hosts that care
  should put the flows runtime in a Worker; this layer does not do it for
  them.
- **Single-threaded.** jj's rayon-parallel working-copy paths degrade to
  serial execution on threadless wasm. Correct, just not parallel.
- **The output text is ours.** `status` and `diff` are rendered by the
  `flows-jj` crate, not by jj-cli — `diff` is git-format unified diff, and
  `status` is a concise change-id + A/M/D listing. Both are stable and
  tested, but not byte-identical to what the CLI prints.
- **`not_installed` now means "no wasm module".** The wasm side only produces
  `conflict`, `invalid_ref`, and `unknown`; `not_installed` comes from the TS
  side — `layerUnsupported`, kept exported for hosts that ship no module.

See the [kernel reference](../../docs/pages/api/kernel.md), which owns the closed
host service list this contract is one slot of.

## Verify the browser module

From `packages/jj`, run `pnpm run check:wasm`. It validates the exported
WebAssembly file and compares its SHA-256 digest with the pinned digest.
Success prints `Verified flows_jj.wasm`. The package build runs the same
check. If the file is missing or damaged, restore `wasm/flows_jj.wasm` from
the same Git revision as the package.

The Rust workspace, `vendor/jj` submodule and
[build script](https://github.com/smithersai/flows-proto/blob/67e52446e85bbf52f425d815b082dcdc096b5125/crates/flows-jj/build-wasm.mjs)
live in `smithersai/flows-proto`. To reproduce the module, use that revision
with the submodule initialized and the pinned Rust toolchain on
`x86_64-unknown-linux-gnu`. Run `node crates/flows-jj/build-wasm.mjs --verify`
from the root of **flows-proto**. When importing an updated module here,
update the source link, digest in `scripts/check-wasm.mjs`, and third-party
notices together.
