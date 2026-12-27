import { describe, expect, it } from "@effect/vitest"
import { Cause, Clock, Duration, Effect, Exit } from "effect"
import { TestClock } from "effect/testing"
import { heartbeatLoop, heartbeatWriteTolerance } from "../src/Ownership.ts"
import { layerNoop, RunStoreError, type Service } from "../src/RunStore.ts"

const owner = { hostId: "host", pid: 1, nonce: "owner" }
const failure = new RunStoreError({
  code: "persistence_failed",
  method: "heartbeat",
  message: "write failed",
  cause: new Error("not available")
})

const expectDeadline = (heartbeat: Service["heartbeat"], deadlineMs: number) =>
  Effect.gen(function*() {
    const fiber = yield* heartbeatLoop("run", owner).pipe(
      Effect.provide(layerNoop({ heartbeat })),
      Effect.forkChild({ startImmediately: true })
    )
    yield* TestClock.adjust(Duration.millis(deadlineMs - 1))
    expect(fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust(Duration.millis(1))
    yield* Effect.yieldNow
    const exit = fiber.pollUnsafe()
    expect(exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  })

const budget = Duration.toMillis(heartbeatWriteTolerance)

describe("heartbeat write budget", () => {
  it.effect("interrupts a stalled write at the deadline", () => expectDeadline(() => Effect.never, budget))

  it.effect("counts the latency of repeated failures and cuts the next write short", () =>
    expectDeadline(() => Effect.sleep("15 seconds").pipe(Effect.andThen(Effect.fail(failure))), budget))

  it.effect("counts the last fraction of an interval after a slow failure", () =>
    expectDeadline(() => Effect.sleep(17_500).pipe(Effect.andThen(Effect.fail(failure))), budget))

  it.effect("renews from the timestamp sent to the store, including time spent writing", () =>
    expectDeadline(
      (_runId, _owner, at) =>
        at === 1_000 ? Effect.sleep(4_000).pipe(Effect.as({ _tag: "Updated" as const })) : Effect.never,
      budget + 1_000
    ))

  for (const when of ["sleep", "write"] as const) {
    it.effect("does not renew after the deadline passes during " + when, () =>
      Effect.gen(function*() {
        const clock = yield* Clock.Clock
        let jump = 0
        let writes = 0
        const heartbeat: Service["heartbeat"] = () =>
          Effect.sync(() => {
            writes++
            if (when === "write") jump = budget
            return { _tag: "Updated" as const }
          })
        const fiber = yield* heartbeatLoop("run", owner).pipe(
          Effect.provide(layerNoop({ heartbeat })),
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) => clock.sleep(duration),
            currentTimeMillis: Effect.map(clock.currentTimeMillis, (time) => time + jump)
          }),
          Effect.forkChild({ startImmediately: true })
        )
        if (when === "sleep") jump = budget
        yield* TestClock.adjust(Duration.seconds(1))
        yield* Effect.yieldNow
        const exit = fiber.pollUnsafe()
        expect(exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(writes).toBe(when === "sleep" ? 0 : 1)
      }))
  }
})
