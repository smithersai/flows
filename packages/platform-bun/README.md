# @smthrs/platform-bun

The Bun Host bundle for `flows`.

`BunHost.layer` combines the filesystem, path, child-process, HTTP and
Jujutsu services. It uses the same atomic filesystem adapter as the Node
host. The Jujutsu service comes from `@smthrs/jj`.

The root module imports the Bun HTTP client and child process spawner at load
time. Install the required peer `@effect/platform-bun@4.0.0-rc.108` alongside
`@smthrs/platform-bun`, including when running under Node.

For this revision use Node.js 22.19 or later and pnpm 11.21.0. From the
repository root, install the locked workspace and enter the package.

```sh
pnpm install --frozen-lockfile --ignore-scripts
cd packages/platform-bun
```

The example uses `effect@4.0.0-rc.108` and runs `git status --short`.
Run it inside a Git working tree with Git on your `PATH`. A clean tree
prints no file names.

```ts
import { BunHost } from "@smthrs/platform-bun"
import { Effect } from "effect"
import * as ChildProcess from "effect/unstable/process/ChildProcess"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"

const program = Effect.gen(function*() {
  const spawner = yield* ChildProcessSpawner
  return yield* spawner.string(ChildProcess.make("git", ["status", "--short"]))
})

console.log(await Effect.runPromise(Effect.provide(program, BunHost.layer)))
```

There is no shell service. Running a command is Effect's `ChildProcess` /
`ChildProcessSpawner`; because Bun's spawner _is_ the Node one, there is no
runtime detection here either — the bundle works unchanged under Node, which is
what vitest and CI run.

There is no HTTP service either. An outgoing request is Effect's `HttpClient`,
and the bundle provides `@effect/platform-bun`'s own fetch-backed layer with
`RequestInit { redirect: "manual" }`, so nothing walks to a second origin
behind the capability kernel's back. Bun does **not** depend on
`@smthrs/platform-browser` to reach `fetch`.

## Modules

| Module          | What it provides                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| `BunHost`       | The complete closed Host bundle, plus `layer`; re-exports Effect's `BunChildProcessSpawner` and `BunHttpClient` |
| `BunFileSystem` | Effect filesystem backed by the Node host's atomic adapter                                                      |

[`BunFileSystem.layer`](src/BunFileSystem.ts) delegates to
`@smthrs/platform-node/AtomicFileSystem`. The [host test](test/index.test.ts)
checks that the resulting filesystem exposes the kernel's atomic extension.
Read the [Node host requirements](../platform-node/README.md) for the POSIX
and Python prerequisites and behavior on unsupported hosts.

This bundle resolves Node built-ins. The repository's
[browser check](../../scripts/browser-check.mjs) checks that boundary.
