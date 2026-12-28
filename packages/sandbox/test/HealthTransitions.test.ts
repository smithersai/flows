import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { ProviderError, ProviderErrorCode } from "../src/RemoteChildProcessSpawner/index.ts"
import * as H from "../src/SandboxHealth/index.ts"

const error = new ProviderError({ message: "offline", code: "unavailable" })
const fail = Effect.fail(error)
const deadline = "10 millis"
const advance = (check: Effect.Effect<H.HealthState>) =>
  Effect.gen(function*() {
    const f = yield* Effect.forkChild(check, { startImmediately: true })
    yield* TestClock.adjust("20 millis")
    return yield* Fiber.join(f)
  })
const offline = { _tag: "Unhealthy", reason: "ping_failed", message: "offline", component: "sandbox" }
const timeout = { _tag: "Unhealthy", reason: "unresponsive", component: "sandbox" }

it.effect("constructing a check is lazy and checking twice runs two pings", () =>
  Effect.gen(function*() {
    let calls = 0
    const service = H.make({
      ping: Effect.sync(() => {
        calls++
      })
    })
    expect(calls).toBe(0)
    yield* service.check
    yield* service.check
    expect(calls).toBe(2)
  }))
it.effect("a health service recovers after a refusal", () =>
  Effect.gen(function*() {
    let attempts = 0
    const service = H.make({ ping: Effect.suspend(() => ++attempts === 1 ? fail : Effect.void) })
    expect(yield* service.check).toMatchObject(offline)
    expect(yield* service.check).toBeInstanceOf(H.Healthy)
  }))
it.effect("a successful check does not mask a later outage", () =>
  Effect.gen(function*() {
    let online = true
    const check = H.make({ ping: Effect.suspend(() => online ? Effect.void : fail) }).check
    expect(yield* check).toBeInstanceOf(H.Healthy)
    online = false
    expect(yield* check).toMatchObject(offline)
  }))
it.effect("a provider-reported timeout is a refusal even if no local time has elapsed", () =>
  Effect.gen(function*() {
    const ping = Effect.fail(new ProviderError({ code: "timeout", message: "provider timeout" }))
    expect(yield* H.probe({ ping })).toMatchObject({ reason: "ping_failed", message: "provider timeout" })
  }))
it.effect("ping errors do not expose provider details in the recorded health state", () =>
  Effect.gen(function*() {
    const ping = Effect.fail(new ProviderError({ code: "aborted", cause: { detail: "opaque" }, message: "closed" }))
    const state = yield* H.probe({ ping })
    expect(Schema.encodeSync(H.HealthState)(state)).toEqual({ ...offline, message: "closed" })
  }))
it.effect("an empty refusal message remains distinguishable from an omitted message", () =>
  Effect.gen(function*() {
    const ping = Effect.fail(new ProviderError({ code: "unknown", message: "" }))
    expect(yield* H.probe({ ping })).toMatchObject({ ...offline, message: "" })
  }))
it.effect("a provider defect remains a defect", () =>
  Effect.gen(function*() {
    const result = yield* Effect.exit(H.probe({ ping: Effect.die("provider defect") }))
    expect(Exit.isFailure(result) && result.cause.toString()).toContain("provider defect")
  }))
it.effect("a refused ping is not retried by the probe", () =>
  Effect.gen(function*() {
    let calls = 0
    const ping = Effect.suspend(() => {
      calls++
      return fail
    })
    expect(yield* H.probe({ ping })).toMatchObject(offline)
    expect(calls).toBe(1)
  }))
it.effect("refusal just before a custom deadline wins over timeout", () =>
  Effect.gen(function*() {
    const ping = Effect.sleep("9 millis").pipe(Effect.andThen(fail))
    expect(yield* advance(H.probe({ ping }, { deadline }))).toMatchObject(offline)
  }))
it.effect("a late refusal cannot replace the deadline outcome", () =>
  Effect.gen(function*() {
    const ping = Effect.sleep("11 millis").pipe(Effect.andThen(fail))
    expect(yield* advance(H.probe({ ping }, { deadline }))).toMatchObject(timeout)
  }))
it.effect("timeout waits for the interrupted ping's finalizer", () =>
  Effect.gen(function*() {
    let released = 0
    const ping = Effect.never.pipe(Effect.ensuring(Effect.sync(() => {
      released++
    })))
    expect(yield* advance(H.probe({ ping }, { deadline }))).toMatchObject(timeout)
    expect(released).toBe(1)
  }))
it.effect("interrupting a caller cancels an in-flight ping without waiting for its deadline", () =>
  Effect.gen(function*() {
    const began = yield* Deferred.make<void>()
    let closed = false
    const ping = Deferred.succeed(began, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Effect.sync(() => {
        closed = true
      }))
    )
    const fiber = yield* Effect.forkChild(H.probe({ ping }))
    yield* Deferred.await(began)
    yield* Fiber.interrupt(fiber)
    expect(closed).toBe(true)
  }))
it.effect("a response after a timed-out probe cannot run its success continuation", () =>
  Effect.gen(function*() {
    let finished = false
    const ping = Effect.sleep("12 millis").pipe(Effect.andThen(Effect.sync(() => {
      finished = true
    })))
    yield* advance(H.probe({ ping }, { deadline }))
    expect(finished).toBe(false)
  }))
it.effect("the deadline starts at evaluation time", () =>
  Effect.gen(function*() {
    const check = H.probe({ ping: Effect.sleep("8 millis") }, { deadline })
    yield* TestClock.adjust("5 seconds")
    expect(yield* advance(check)).toBeInstanceOf(H.Healthy)
  }))
it.effect("a timed-out service check can recover on its next invocation", () =>
  Effect.gen(function*() {
    let n = 0
    const service = H.make({ ping: Effect.suspend(() => ++n === 1 ? Effect.never : Effect.void) }, { deadline })
    expect(yield* advance(service.check)).toMatchObject(timeout)
    expect(yield* service.check).toBeInstanceOf(H.Healthy)
  }))
it.effect("one ping effect can be probed with independent concurrent deadlines", () =>
  Effect.gen(function*() {
    const provider = { ping: Effect.sleep("8 millis") }
    const fast = yield* Effect.forkChild(H.probe(provider, { deadline: "5 millis" }))
    const slow = yield* Effect.forkChild(H.probe(provider, { deadline }))
    yield* TestClock.adjust("10 millis")
    expect(yield* Fiber.join(fast)).toMatchObject(timeout)
    expect(yield* Fiber.join(slow)).toBeInstanceOf(H.Healthy)
  }))
it.effect("concurrent service checks each allocate and release their own ping", () =>
  Effect.gen(function*() {
    let opens = 0
    let closes = 0
    const ping = Effect.sync(() => {
      opens++
    }).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Effect.sync(() => {
        closes++
      }))
    )
    const service = H.make({ ping }, { deadline })
    const fiber = yield* Effect.forkChild(
      Effect.all([service.check, service.check, service.check], { concurrency: "unbounded" })
    )
    yield* TestClock.adjust(deadline)
    expect((yield* Fiber.join(fiber)).map((s) => s._tag)).toEqual(["Unhealthy", "Unhealthy", "Unhealthy"])
    expect([opens, closes]).toEqual([3, 3])
  }))
it.effect("layer-provided deadline overrides the default", () =>
  Effect.gen(function*() {
    const check = Effect.flatMap(H.SandboxHealth, (s) => s.check).pipe(
      Effect.provide(H.layer({ ping: Effect.sleep("15 millis") }, { deadline }))
    )
    expect(yield* advance(check)).toMatchObject(timeout)
  }))
it.effect("temporarily substituting the noop layer leaves the real service intact", () =>
  Effect.gen(function*() {
    const service = yield* H.SandboxHealth
    expect(yield* service.check).toMatchObject(offline)
    const inside = yield* Effect.flatMap(H.SandboxHealth, (s) => s.check).pipe(Effect.provide(H.layerNoop))
    expect(inside).toBeInstanceOf(H.Healthy)
    expect(yield* (yield* H.SandboxHealth).check).toMatchObject(offline)
  }).pipe(Effect.provide(H.layer({ ping: fail }))))
it.effect("a second refusal carries only the latest message", () =>
  Effect.gen(function*() {
    let cause = error
    const check = H.make({ ping: Effect.suspend(() => Effect.fail(cause)) }).check
    const prior = yield* check
    cause = new ProviderError({ code: "unknown", message: "connection ended" })
    expect(yield* check).toMatchObject({ message: "connection ended" })
    expect(prior).toMatchObject(offline)
  }))

const decode = Schema.decodeUnknownSync(H.HealthState)
it("rejects an untagged health observation", () => {
  const { _tag, ...missing } = offline
  expect(() => decode(missing)).toThrow()
})
it("rejects an unknown state even if it has a valid reason", () => {
  expect(() => decode({ ...offline, _tag: "Paused" })).toThrow()
})
it("refuses an outage attributed to an unrelated component", () => {
  expect(() => decode({ ...offline, component: "database" })).toThrow()
})
it("requires a reason on unhealthy observations", () => {
  const { reason, ...missing } = offline
  expect(() => decode(missing)).toThrow()
})
it("does not conflate a provider error code with a health reason", () => {
  expect(() => decode({ ...offline, reason: "timeout" })).toThrow()
})
it("does not coerce a diagnostic object into health text", () => {
  expect(() => decode({ ...offline, message: { detail: "busy" } })).toThrow()
})
it("healthy records strip obsolete failure fields", () => {
  expect(Schema.encodeSync(H.HealthState)(decode({ ...offline, _tag: "Healthy" }))).toEqual({ _tag: "Healthy" })
})
it("preserves multiline Unicode diagnostic text in stored health JSON", () => {
  const message = "worker 1\n连接断开 🚪"
  const record = decode({ ...offline, message })
  expect(decode(JSON.parse(JSON.stringify(record)))).toMatchObject({ message })
})
it("a future error code is rejected at the provider boundary", () => {
  expect(() => Schema.decodeUnknownSync(ProviderErrorCode)("pending")).toThrow()
})
it("provider diagnostics may contain structured retry metadata in their cause", () => {
  const cause = { delay: 3, hosts: ["one", "two"] }
  const data = Schema.encodeSync(ProviderError)(new ProviderError({ code: "timeout", message: "late", cause }))
  expect(Schema.decodeUnknownSync(ProviderError)(JSON.parse(JSON.stringify(data))).cause).toEqual(cause)
})
