import { it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type * as Scope from "effect/Scope"
import { ChildProcess as C } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as R from "../src/RemoteChildProcessSpawner/index.ts"

export const run = <A, E>(
  provider: R.Provider,
  body: (s: ChildProcessSpawner["Service"]) => Effect.Effect<A, E, Scope.Scope>
) => Effect.flatMap(ChildProcessSpawner, body).pipe(Effect.scoped, Effect.provide(R.layer(provider)))

export const scripted = <E>(
  title: string,
  body: (s: ChildProcessSpawner["Service"], provider: R.TestRemoteProvider) => Effect.Effect<void, E, Scope.Scope>
) =>
  it.effect(title, () => {
    const provider = R.TestRemote.make({
      scripts: {
        ok: { stdout: "ok" },
        slow: { pending: true },
        both: { stdout: "abc", stderr: "def", exitCode: 4 },
        fail: { failure: new R.ProviderError({ code: "unavailable", message: "offline" }) }
      }
    })
    return run(provider, (s) => body(s, provider))
  })
export const custom = (
  process: Partial<R.RemoteProcess> = {},
  spawned?: (cmd: string, options: R.RemoteOptions) => void
) =>
  R.Provider.of({
    session: "fixture",
    open: () => Effect.void,
    spawn: (command, options) =>
      Effect.sync(() => {
        spawned?.(command, options)
        return { stdout: bytes("abc"), stderr: bytes("def"), exitCode: Effect.succeed(4), ...process }
      })
  })
export const bytes = (...parts: string[]) => Stream.fromArray(parts.map((p) => new TextEncoder().encode(p)))
export const text = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream))
export const both = C.make("both")
export const ok = C.make("ok")
export const failure = C.make("fail")
export const slow = C.make("slow")
