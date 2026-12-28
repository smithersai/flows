import { Effect, Schema, Stream } from "effect"
import { ChildProcess as C } from "effect/unstable/process"
import { bench } from "vitest"
import * as R from "../src/RemoteChildProcessSpawner/index.ts"
import * as H from "../src/SandboxHealth/index.ts"
import { bytes, custom, ok, run, text } from "./RemoteFixture.ts"

const options = { time: 200, warmupTime: 50, throws: true }
const check = (ok: boolean) => {
  if (!ok) throw new Error("remote adapter benchmark produced the wrong result")
}
const sample = <A, E>(name: string, program: Effect.Effect<A, E>, valid: (a: A) => boolean) => {
  bench(name, async () => {
    check(valid(await Effect.runPromise(program)))
  }, options)
}
const repeat = Array.from({ length: 32 }, (_, i) => i)
const stages = repeat.reduce<C.Command>((cmd, n) => C.pipeTo(cmd, C.make("transform", [String(n), "a file"])), ok)
const provider = custom()
sample("open, read, and close one provider session", run(provider, (s) => s.string(ok)), (value) => value === "abc")
sample("validate and render a 33-stage pipeline", run(provider, (s) => s.exitCode(stages)), (n) => n === 4)
sample(
  "allocate and settle 32 handles in one scope",
  run(provider, (s) => Effect.forEach(repeat, () => s.exitCode(ok), { concurrency: 4 })),
  (ns) => ns.length === 32 && ns.every((n) => n === 4)
)
sample(
  "share one completion with 32 concurrent observers",
  run(provider, (s) =>
    Effect.gen(function*() {
      const h = yield* s.spawn(ok)
      return yield* Effect.forEach(repeat, () => h.exitCode, { concurrency: "unbounded" })
    })),
  (ns) => ns.length === 32 && ns.every((n) => n === 4)
)
const chunk = "x".repeat(2048)
const large = custom({ stdout: bytes(...repeat.map(() => chunk)) })
sample("collect a fragmented 64 KiB response", run(large, (s) => s.string(ok)), (value) => value.length === 65536)
sample(
  "merge stdout and stderr for a noisy process",
  run(large, (s) => Effect.flatMap(s.spawn(ok), (h) => text(h.all))),
  (value) => value.length === 65539
)
sample(
  "suppress stderr before consuming a merged stream",
  run(
    custom({ stderr: Stream.never }),
    (s) => Effect.flatMap(s.spawn(C.make("quiet", [], { stderr: "ignore" })), (h) => text(h.all))
  ),
  (value) => value === "abc"
)
const refusal = new R.ProviderError({ code: "unavailable", message: "closed" })
sample(
  "collect 32 successful health observations",
  Effect.forEach(repeat, () => H.probe({ ping: Effect.void })),
  (states) => states.length === 32 && states.every((s) => s._tag === "Healthy")
)
sample(
  "normalize a provider refusal and serialize the result",
  H.probe({ ping: Effect.fail(refusal) }).pipe(Effect.map(Schema.encodeSync(H.HealthState))),
  (s) => s._tag === "Unhealthy" && s.reason === "ping_failed"
)
const state = new H.Unhealthy({ component: "sandbox", reason: "ping_failed", message: "unavailable" })
const encoded = Schema.encodeSync(H.HealthState)(state)
const decode = Schema.decodeSync(H.HealthState)
bench("restore 32 stored health states", () => {
  for (const _ of repeat) check(decode(encoded)._tag === "Unhealthy")
}, options)
