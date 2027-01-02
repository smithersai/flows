import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { describe, expect, it } from "vitest"
import { type Hook, wrap } from "../src/test/Notifying.ts"

const stages = ["outer/before", "inner/before", "body", "inner/after", "outer/after"] as const

describe("Notifying interruption", () => {
  for (const operation of ["write", "flush"] as const) {
    for (const stop of stages) {
      it(`interrupts ${operation} at ${stop} and allows the same effect to run again`, () =>
        Effect.runPromise(Effect.gen(function*() {
          const reached = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const trace: Array<string> = []
          let pause = true
          let completed = 0
          const visit = (stage: string) =>
            Effect.suspend(() => {
              trace.push(stage)
              if (!pause || stage !== stop) return Effect.void
              pause = false
              return Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.die("Interrupted stage resumed"))
              )
            })
          const listener = (name: string): Hook => (_, phase) => visit(`${name}/${phase}`)
          const body = visit("body").pipe(Effect.map(() => ++completed))
          const service = wrap(wrap({ write: () => body, flush: body }, listener("inner")), listener("outer"))
          const request = operation === "write" ? service.write() : service.flush

          const fiber = yield* request.pipe(
            // If a wrapper skips the target, let the exit assertion report that instead of timing out.
            Effect.ensuring(Deferred.succeed(reached, undefined)),
            Effect.forkChild({ startImmediately: true })
          )
          yield* Deferred.await(reached)
          // Start cancellation before opening the gate. An uninterruptible hook
          // will resume and fail explicitly instead of blocking the test forever.
          const cancel = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(cancel)
          const exit = yield* Fiber.await(fiber)
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          expect(trace).toEqual(stages.slice(0, stages.indexOf(stop) + 1))

          // Cancellation in an after hook loses the response to an already completed operation.
          const prior = stop.endsWith("/after") ? 1 : 0
          expect(completed).toBe(prior)
          trace.length = 0
          expect(yield* request).toBe(prior + 1)
          expect(trace).toEqual(stages)
        })))
    }
  }
})
