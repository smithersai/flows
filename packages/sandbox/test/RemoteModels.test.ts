import { expect, it } from "@effect/vitest"
import { Effect, Exit, Schema, Stream } from "effect"
import { FastCheck as fc } from "effect/testing"
import { ChildProcess as C } from "effect/unstable/process"
import * as R from "../src/RemoteChildProcessSpawner/index.ts"
import * as H from "../src/SandboxHealth/index.ts"
import { both, bytes, custom, ok, run, text } from "./RemoteFixture.ts"

const modes = ["pipe", "overlapped", "inherit", "ignore"] as const
const visible = (mode: string) => mode === "pipe" || mode === "overlapped"
const kinds: R.ProviderErrorCode[] = ["timeout", "aborted", "unavailable", "spawn_error", "unknown"]
const opts = { seed: Number(process.env.FC_SEED ?? 712733), numRuns: 48 }

it.effect("all pairs of output dispositions filter each stream independently", () =>
  run(custom(), (s) =>
    Effect.gen(function*() {
      for (const stdout of modes) {
        for (const stderr of modes) {
          const h = yield* s.spawn(C.make("test", [], { stdout, stderr }))
          const expected = [visible(stdout) ? "abc" : "", visible(stderr) ? "def" : ""]
          expect([yield* text(h.stdout), yield* text(h.stderr)]).toEqual(expected)
          expect((yield* text(h.all)).split("").sort().join("")).toBe(expected.join(""))
        }
      }
    })))

it.effect("for every three-stage disposition tuple only the terminal stdout choice matters", () =>
  run(custom(), (s) =>
    Effect.gen(function*() {
      const stage = (name: string, stdout: typeof modes[number]) => C.make(name, [], { stdout })
      for (const a of modes) {
        for (const b of modes) {
          for (const c of modes) {
            const command = C.pipeTo(C.pipeTo(stage("x", a), stage("y", b)), stage("z", c))
            expect(yield* s.string(command)).toBe(visible(c) ? "abc" : "")
          }
        }
      }
    })))

it.effect("every three-stage validity mask rejects before dispatch unless all stages are valid", () =>
  Effect.gen(function*() {
    for (let mask = 0; mask < 8; mask++) {
      const p = R.TestRemote.make()
      const stage = (n: number) => C.make("job" + n, [], { detached: (mask & (1 << n)) !== 0 })
      const cmd = C.pipeTo(stage(0), C.pipeTo(stage(1), stage(2)))
      const result = yield* run(p, (s) => Effect.exit(s.spawn(cmd)))
      expect(Exit.isSuccess(result)).toBe(mask === 0)
      expect(p.state.commands).toHaveLength(mask === 0 ? 1 : 0)
      expect(p.state.cancellations).toBe(1)
    }
  }))

it.effect("all provider codes have the same reason mapping across open, spawn, streams and exit", () =>
  Effect.gen(function*() {
    for (const code of kinds) {
      const source = new R.ProviderError({ code, message: "reported" })
      const expected = code === "timeout" ? "TimedOut" : code === "unavailable" ? "NotFound" : "Unknown"
      const open = yield* run(R.TestRemote.make({ openFailure: source }), (s) => Effect.flip(s.spawn(ok)))
      const spawn = yield* run(
        R.TestRemote.make({ scripts: { ok: { failure: source } } }),
        (s) => Effect.flip(s.spawn(ok))
      )
      const streams = yield* run(
        custom({ stdout: Stream.fail(source), stderr: Stream.fail(source), exitCode: Effect.fail(source) }),
        (s) =>
          Effect.gen(function*() {
            const h = yield* s.spawn(ok)
            return [
              yield* Effect.flip(text(h.stdout)),
              yield* Effect.flip(text(h.stderr)),
              yield* Effect.flip(h.exitCode)
            ]
          })
      )
      expect([open, spawn, ...streams].map((e) => [e.reason.method, e.reason._tag])).toEqual(
        ["open", "spawn", "stdout", "stderr", "exitCode"].map((m) => [m, expected])
      )
    }
  }))

it.effect("every sequence of three spawn outcomes agrees with a monotonic process-id model", () =>
  Effect.gen(function*() {
    for (let code = 0; code < 27; code++) {
      const refused = new R.ProviderError({ code: "unavailable", message: "busy" })
      const p = R.TestRemote.make({ scripts: { ok: {}, failed: { failure: refused } } })
      let issued = 0
      const requests: string[] = []
      yield* run(p, (s) =>
        Effect.gen(function*() {
          for (let i = 0; i < 3; i++) {
            const action = Math.floor(code / (3 ** i)) % 3
            const cmd = action === 0 ? ok : action === 1 ? C.make("failed") : C.make("invalid", [], { detached: true })
            if (action !== 2) requests.push(action === 0 ? "ok" : "failed")
            const result = yield* Effect.exit(s.spawn(cmd))
            expect(Exit.isSuccess(result)).toBe(action === 0)
            if (Exit.isSuccess(result)) expect(result.value.pid).toBe(++issued)
            expect(p.state.commands).toEqual(requests)
          }
        }))
      expect(p.state.cancellations).toBe(1)
    }
  }))

it.effect("all five-check success and refusal traces agree with an uncached health service", () =>
  Effect.gen(function*() {
    for (let mask = 0; mask < 32; mask++) {
      let n = 0
      const ping = Effect.suspend(() =>
        mask & (1 << n++) ? Effect.void : Effect.fail(new R.ProviderError({ code: "unavailable", message: "offline" }))
      )
      const check = H.make({ ping }).check
      for (let i = 0; i < 5; i++) expect((yield* check)._tag).toBe(mask & (1 << i) ? "Healthy" : "Unhealthy")
      expect(n).toBe(5)
    }
  }))

it.effect("arbitrary text split into chunks is reproduced by the buffered helper", () =>
  Effect.gen(function*() {
    for (const parts of fc.sample(fc.array(fc.string({ maxLength: 35 }), { maxLength: 12 }), opts)) {
      expect(yield* run(custom({ stdout: bytes(...parts) }), (s) => s.string(ok))).toBe(parts.join(""))
    }
  }))
it.effect("arbitrary binary payloads retain exact bytes through the raw handle", () =>
  Effect.gen(function*() {
    for (const data of fc.sample(fc.uint8Array({ maxLength: 512 }), opts)) {
      const split = Math.floor(data.length / 3)
      const stdout = Stream.fromArray([data.slice(0, split), data.slice(split)])
      const result = yield* run(custom({ stdout }), (s) =>
        Effect.flatMap(s.spawn(ok), (h) => Stream.runCollect(h.stdout)))
      expect(
        Array.from(result).flatMap((chunk) =>
          Array.from(chunk)
        )
      ).toEqual(Array.from(data))
    }
  }))
it.effect("zero and nonzero exit codes remain independent of output data", () =>
  Effect.gen(function*() {
    for (
      const [code, out, err] of fc.sample(fc.tuple(fc.integer({ min: 0, max: 255 }), fc.string(), fc.string()), opts)
    ) {
      const p = R.TestRemote.make({ scripts: { both: { stdout: out, stderr: err, exitCode: code } } })
      yield* run(p, (s) =>
        Effect.gen(function*() {
          const h = yield* s.spawn(both)
          expect([yield* h.exitCode, yield* text(h.stdout), yield* text(h.stderr)]).toEqual([code, out, err])
        }))
    }
  }))
it.effect("independent providers see exactly their own generated command traces", () =>
  Effect.gen(function*() {
    const programs = fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 20 })), { maxLength: 18 })
    for (const requests of fc.sample(programs, opts)) {
      const p = R.TestRemote.make(), q = R.TestRemote.make()
      yield* run(p, (a) =>
        run(q, (b) =>
          Effect.gen(function*() {
            for (const [first, n] of requests) yield* (first ? a : b).exitCode(C.make("job" + n))
          })))
      for (const [first, provider] of [[true, p], [false, q]] as const) {
        expect(provider.state.commands).toEqual(requests.filter(([side]) => side === first).map(([, n]) => "job" + n))
      }
    }
  }))
it.effect("generated timeout and refusal messages survive durable health encoding", () =>
  Effect.gen(function*() {
    for (
      const [code, message] of fc.sample(
        fc.tuple(fc.constantFrom(...kinds), fc.string({ unit: "binary", maxLength: 80 })),
        opts
      )
    ) {
      const state = yield* H.probe({ ping: Effect.fail(new R.ProviderError({ code, message })) })
      const serialized = JSON.stringify(Schema.encodeSync(H.HealthState)(state))
      expect(Schema.decodeUnknownSync(H.HealthState)(JSON.parse(serialized))).toMatchObject({
        reason: "ping_failed",
        message
      })
    }
  }))
