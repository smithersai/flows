import { expect, it } from "@effect/vitest"
import { CacheStore } from "@smthrs/step-cache"
import { Effect, Exit, Fiber, Option } from "effect"
import * as Sync from "../src/CacheSync.ts"
import * as Bus from "../src/WakeBus.ts"

const park = (bus: Bus.Service) => bus.awaitWake("review").pipe(Effect.forkChild({ startImmediately: true }))

it.effect("interrupting one of several consumers keeps the other registered", () =>
  Effect.gen(function*() {
    const bus = yield* Bus.make
    const a = yield* park(bus), b = yield* park(bus)
    yield* Fiber.interrupt(a)
    expect(yield* bus.waiters("review")).toBe(1)
    yield* bus.wake("review")
    yield* Fiber.join(b)
    expect(yield* bus.waiters("review")).toBe(0)
  }))
it.effect("independently constructed buses isolate identical execution names", () =>
  Effect.gen(function*() {
    const first = yield* Bus.make, second = yield* Bus.make
    const a = yield* park(first), b = yield* park(second)
    yield* first.wake("review")
    yield* Fiber.join(a)
    expect(yield* second.waiters("review")).toBe(1)
    yield* Fiber.interrupt(b)
  }))
it.effect("a wake effect created before subscription finds waiters at execution", () =>
  Effect.gen(function*() {
    const bus = yield* Bus.make
    const wake = bus.wake("review")
    const f = yield* park(bus)
    yield* wake
    yield* Fiber.join(f)
    expect(yield* bus.waiters("review")).toBe(0)
  }))
it.effect("reusing a wait effect creates a fresh subscription for each cycle", () =>
  Effect.gen(function*() {
    const bus = yield* Bus.make
    const wait = bus.awaitWake("review")
    for (let i = 0; i < 3; i++) {
      const f = yield* wait.pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* bus.waiters("review")).toBe(1)
      yield* bus.wake("review")
      yield* Fiber.join(f)
      expect(yield* bus.waiters("review")).toBe(0)
    }
  }))
it.effect("two consecutive wakes settle a waiting continuation only once", () =>
  Effect.gen(function*() {
    const bus = yield* Bus.make
    let count = 0
    const f = yield* bus.awaitWake("review").pipe(
      Effect.tap(() => Effect.sync(() => count++)),
      Effect.forkChild({ startImmediately: true })
    )
    yield* bus.wake("review")
    yield* bus.wake("review")
    yield* Fiber.join(f)
    expect(count).toBe(1)
  }))

const entry: CacheStore.CacheEntry = {
  keyDigest: "layout",
  result: 3,
  meta: { revision: 1 },
  recordedRunId: "r",
  recordedEventSeq: 0,
  createdAtMs: 1
}
const publisher = (put: CacheStore.Service["put"]) => Sync.make({ remote: CacheStore.makeNoop({ put }) })

it.effect("a remote same-result acknowledgement completes publication without a warning", () =>
  Effect.gen(function*() {
    const service = publisher(() => Effect.succeed({ _tag: "ExistingSame" }))
    expect(Option.isNone(yield* service.publishEntry(entry))).toBe(true)
  }))
it.effect("an advisory publisher does not classify a shared result conflict as an outage", () =>
  Effect.gen(function*() {
    const service = publisher(() => Effect.succeed({ _tag: "Conflict" }))
    expect(Option.isNone(yield* service.publishEntry(entry))).toBe(true)
  }))
it.effect("publication warnings preserve the remote typed failure instance", () =>
  Effect.gen(function*() {
    const failure = new CacheStore.CacheStoreError({ code: "constraint", message: "refused", cause: { reason: "row" } })
    const service = publisher(() => Effect.fail(failure))
    expect(Option.getOrThrow(yield* service.publishEntry(entry))).toBe(failure)
  }))
it.effect("a failed publication can be retried using the original operation", () =>
  Effect.gen(function*() {
    const attempts: CacheStore.CacheEntry[] = []
    const service = publisher((value) =>
      Effect.suspend(() => {
        attempts.push(value)
        return attempts.length === 1
          ? Effect.fail(new CacheStore.CacheStoreError({ code: "persistence_failed", message: "offline" }))
          : Effect.succeed({ _tag: "Inserted" } as const)
      })
    )
    const op = service.publishEntry(entry)
    expect(Option.isSome(yield* op)).toBe(true)
    expect(Option.isNone(yield* op)).toBe(true)
    expect(attempts).toEqual([entry, entry])
  }))
it.effect("a publisher defect cannot be mistaken for a completed shared write", () =>
  Effect.gen(function*() {
    const service = publisher(() => Effect.die(new Error("unexpected")))
    expect(Exit.isFailure(yield* Effect.exit(service.publishEntry(entry)))).toBe(true)
  }))
