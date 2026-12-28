import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { ChildProcess as C } from "effect/unstable/process"
import * as R from "../src/RemoteChildProcessSpawner/index.ts"
import { both, custom, failure, ok, run, scripted, slow, text } from "./RemoteFixture.ts"

scripted("session stays open while commands finish", (s, p) =>
  Effect.gen(function*() {
    yield* s.exitCode(ok)
    expect(p.state.cancellations).toBe(0)
    yield* s.exitCode(both)
    expect(p.state.openedSessions).toHaveLength(1)
  }))
scripted("one exit effect can be awaited repeatedly without respawning", (s, p) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(both)
    expect(yield* h.exitCode).toBe(4)
    expect(yield* h.exitCode).toBe(4)
    expect(p.state.commands).toEqual(["both"])
  }))
scripted("parallel exit waiters agree on the same nonzero status", (s) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(both)
    expect(yield* Effect.all([h.exitCode, h.exitCode, h.exitCode], { concurrency: "unbounded" })).toEqual([4, 4, 4])
  }))
scripted("a rejected command cannot consume a process id", (s) =>
  Effect.gen(function*() {
    const a = yield* s.spawn(ok)
    yield* Effect.flip(s.spawn(C.make("bad", [], { detached: true })))
    const b = yield* s.spawn(both)
    expect(b.pid).toBe(a.pid + 1)
  }))
scripted("provider refusal cannot reserve a phantom process id", (s) =>
  Effect.gen(function*() {
    yield* Effect.flip(s.spawn(failure))
    expect((yield* s.spawn(ok)).pid).toBe(1)
  }))
scripted("a failed command leaves the session usable", (s, p) =>
  Effect.gen(function*() {
    yield* Effect.flip(s.spawn(failure))
    expect(yield* s.string(ok)).toBe("ok")
    expect(p.state.commands).toEqual(["fail", "ok"])
    expect(p.state.openedSessions).toHaveLength(1)
  }))
scripted("an unknown program remains a process with a terminal code", (s) =>
  Effect.gen(function*() {
    const missing = yield* s.spawn(C.make("missing"))
    expect(yield* missing.exitCode).toBe(127)
    expect(yield* missing.isRunning).toBe(false)
    expect(yield* text(missing.stderr)).toContain("missing")
  }))
scripted("a pending child does not delay a second process", (s) =>
  Effect.gen(function*() {
    const first = yield* s.spawn(slow)
    expect(yield* s.exitCode(ok)).toBe(0)
    expect(yield* first.isRunning).toBe(true)
  }))
scripted("interrupting one exit waiter leaves the remote process live", (s) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(slow)
    const waiter = yield* Effect.forkChild(h.exitCode, { startImmediately: true })
    yield* Fiber.interrupt(waiter)
    expect(yield* h.isRunning).toBe(true)
  }))
scripted("an unsupported signal does not complete a pending handle", (s) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(slow)
    const rejected = yield* Effect.flip(h.kill())
    expect(rejected.reason).toMatchObject({ _tag: "BadArgument", method: "kill" })
    expect(yield* h.isRunning).toBe(true)
  }))
scripted("a failed kill does not erase the exit code of a finished process", (s) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(both)
    yield* h.exitCode
    yield* Effect.flip(h.kill())
    expect(yield* h.exitCode).toBe(4)
    expect(yield* h.isRunning).toBe(false)
  }))
scripted("writing unsupported stdin does not consume output", (s) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(ok)
    const failure = yield* Effect.flip(Stream.run(Stream.make(new Uint8Array([7])), h.stdin))
    expect(failure.message).toContain("ok")
    expect(yield* text(h.stdout)).toBe("ok")
  }))
scripted("unref and the returned reattach action preserve the running handle", (s) =>
  Effect.gen(function*() {
    const h = yield* s.spawn(slow)
    const restore = yield* h.unref
    yield* restore
    expect(yield* h.isRunning).toBe(true)
  }))
scripted("a buffered helper invocation executes the command afresh each time", (s, p) =>
  Effect.gen(function*() {
    const read = s.string(ok)
    yield* read
    yield* read
    expect(p.state.commands).toEqual(["ok", "ok"])
  }))
scripted("completed handles keep separate output in reverse consumption order", (s) =>
  Effect.gen(function*() {
    const a = yield* s.spawn(ok)
    const b = yield* s.spawn(both)
    expect(yield* text(b.stdout)).toBe("abc")
    expect(yield* text(a.stdout)).toBe("ok")
  }))
scripted("a nonzero status does not suppress buffered stdout", (s) =>
  Effect.gen(function*() {
    expect(yield* s.string(both)).toBe("abc")
  }))
scripted("a failed provider reports both rendered command and message", (s) =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(s.spawn(failure))
    expect(error.reason).toMatchObject({ _tag: "NotFound", method: "spawn", module: "ChildProcess" })
    expect(error.message).toContain("offline")
    expect(error.message).toContain("fail")
  }))
scripted("a rejected spawn leaves no provider command in the transcript", (s, p) =>
  Effect.gen(function*() {
    yield* s.exitCode(ok)
    yield* Effect.flip(s.spawn(C.make("bad", [], { stdin: Stream.empty })))
    yield* s.exitCode(both)
    expect(p.state.commands).toEqual(["ok", "both"])
  }))
scripted("multiple concurrent starts allocate unique contiguous ids", (s) =>
  Effect.gen(function*() {
    const handles = yield* Effect.forEach([ok, both, ok, both, ok, both], (command) => s.spawn(command), {
      concurrency: "unbounded"
    })
    expect(handles.map((h) => h.pid).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
  }))
scripted("the adapter does not reuse an exited handle id", (s) =>
  Effect.gen(function*() {
    const first = yield* s.spawn(ok)
    yield* first.exitCode
    const next = yield* s.spawn(ok)
    expect(next.pid).toBeGreaterThan(first.pid)
  }))

it.effect("acquiring but never spawning still closes the provider", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make({ session: "idle" })
    yield* run(p, () => Effect.void)
    expect(p.state).toEqual({ openedSessions: ["idle"], commands: [], cancellations: 1 })
  }))
it.effect("three pending handles share a single session cancellation", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make({ scripts: { slow: { pending: true } } })
    yield* run(p, (s) => Effect.forEach([slow, slow, slow], (cmd) => s.spawn(cmd)))
    expect(p.state.cancellations).toBe(1)
    expect(p.state.commands).toHaveLength(3)
  }))
it.effect("re-providing the same provider opens and closes a fresh session", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make({ session: "again" })
    const task = run(p, (s) => s.spawn(ok))
    const a = yield* task
    const b = yield* task
    expect(a.pid).toBe(b.pid)
    expect(p.state.openedSessions).toEqual(["again", "again"])
    expect(p.state.cancellations).toBe(2)
  }))
it.effect("a refused session is never cancelled as an acquired resource", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make({ openFailure: new R.ProviderError({ code: "timeout", message: "opening" }) })
    const error = yield* run(p, (s) => Effect.flip(s.spawn(ok)))
    expect(error.reason).toMatchObject({ _tag: "TimedOut", method: "open" })
    expect(p.state).toEqual({ openedSessions: [], commands: [], cancellations: 0 })
  }))
it.effect("a failed open is reported against each command on a shared spawner", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make({ openFailure: new R.ProviderError({ code: "unavailable", message: "no room" }) })
    const errors = yield* run(p, (s) => Effect.all([Effect.flip(s.spawn(ok)), Effect.flip(s.spawn(both))]))
    expect(errors[0].message).toContain("ok")
    expect(errors[1].message).toContain("both")
    expect(p.state.commands).toEqual([])
  }))
it.effect("session teardown interrupts the provider's pending exit observation", () =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    let stopped = 0
    const exitCode = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Effect.sync(() => {
        stopped++
      }))
    )
    yield* run(custom({ exitCode }), (s) => s.spawn(ok).pipe(Effect.andThen(Deferred.await(started))))
    expect(stopped).toBe(1)
  }))
it.effect("exit is observed exactly once even when no consumer asks for status", () =>
  Effect.gen(function*() {
    const done = yield* Deferred.make<void>()
    let calls = 0
    const exitCode = Effect.gen(function*() {
      calls++
      yield* Deferred.succeed(done, undefined)
      return 4
    })
    yield* run(custom({ exitCode }), (s) => s.spawn(ok).pipe(Effect.andThen(Deferred.await(done))))
    expect(calls).toBe(1)
  }))
it.effect("exit observers share a single provider computation", () =>
  Effect.gen(function*() {
    let calls = 0
    const p = custom({ exitCode: Effect.sync(() => ++calls) })
    const result = yield* run(p, (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        return yield* Effect.all([h.exitCode, h.exitCode], { concurrency: "unbounded" })
      }))
    expect(result).toEqual([1, 1])
    expect(calls).toBe(1)
  }))
it.effect("an interrupted waiter does not cancel another observer of the same result", () =>
  Effect.gen(function*() {
    const exit = yield* Deferred.make<number>()
    const p = custom({ exitCode: Deferred.await(exit) })
    yield* run(p, (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        const abandoned = yield* Effect.forkChild(h.exitCode, { startImmediately: true })
        const remaining = yield* Effect.forkChild(h.exitCode, { startImmediately: true })
        yield* Fiber.interrupt(abandoned)
        yield* Deferred.succeed(exit, 6)
        expect(yield* Fiber.join(remaining)).toBe(6)
        expect(yield* h.isRunning).toBe(false)
      }))
  }))
it.effect("an exit error is replayed to every waiter without polling the provider again", () =>
  Effect.gen(function*() {
    let calls = 0
    const exitCode = Effect.suspend(() => {
      calls++
      return Effect.fail(new R.ProviderError({ code: "timeout", message: "poll" }))
    })
    yield* run(custom({ exitCode }), (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        const x = yield* Effect.flip(h.exitCode)
        const y = yield* Effect.flip(h.exitCode)
        expect(x.reason).toMatchObject({ _tag: "TimedOut", method: "exitCode" })
        expect(y.message).toBe(x.message)
        expect(calls).toBe(1)
      }))
  }))
it.effect("the status channel does not discard output on provider exit failure", () =>
  Effect.gen(function*() {
    const exitCode = Effect.fail(new R.ProviderError({ code: "aborted", message: "disconnected" }))
    yield* run(custom({ exitCode }), (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        yield* Effect.flip(h.exitCode)
        expect(yield* text(h.stdout)).toBe("abc")
        expect(yield* text(h.stderr)).toBe("def")
      }))
  }))
it.effect("a spawn failure retains its structured cause", () =>
  Effect.gen(function*() {
    const cause = { component: "fixtures" }
    const p = R.TestRemote.make({
      scripts: { ok: { failure: new R.ProviderError({ code: "spawn_error", message: "bad", cause }) } }
    })
    const error = yield* run(p, (s) => Effect.flip(s.spawn(ok)))
    expect(error.reason).toMatchObject({ cause })
  }))
it.effect("a provider script failure takes precedence over its pending flag", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make({
      scripts: { ok: { pending: true, failure: new R.ProviderError({ code: "timeout", message: "busy" }) } }
    })
    const result = yield* run(p, (s) => Effect.exit(s.spawn(ok)))
    expect(Exit.isFailure(result)).toBe(true)
  }))
it.effect("a scope closes its commands before releasing the session", () =>
  Effect.gen(function*() {
    const events: string[] = []
    const resource = (name: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push("open " + name)
        }),
        () =>
          Effect.sync(() => {
            events.push("close " + name)
          })
      )
    const p = R.Provider.of({
      ...custom(),
      open: () => resource("session"),
      spawn: (name, options) => resource(name).pipe(Effect.andThen(custom().spawn(name, options)))
    })
    yield* run(p, (s) => s.exitCode(ok))
    expect(events).toEqual(["open session", "open ok", "close ok", "close session"])
  }))
it.effect("nested spawner layers release independently", () =>
  Effect.gen(function*() {
    const a = R.TestRemote.make()
    const b = R.TestRemote.make()
    yield* run(a, () =>
      Effect.gen(function*() {
        yield* run(b, () => Effect.void)
        expect(b.state.cancellations).toBe(1)
        expect(a.state.cancellations).toBe(0)
      }))
    expect(a.state.cancellations).toBe(1)
  }))
