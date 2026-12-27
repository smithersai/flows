/**
 * Production engine conformance application.
 *
 * Source parity:
 * `docs/specs/Research/Smithers Test Parity 2026-07-28.md` and
 * `docs/reference/test-parity.md`.
 */
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import * as Conformance from "../../src/Conformance.ts"
import * as EngineSubject from "../../src/EngineSubject.ts"
import * as FlowEngineLike from "../../src/FlowEngineLike.ts"
import { describe, expect, it } from "../../src/Vitest.ts"

describe("FlowEngineLike.layerMemory conformance", () => {
  for (const conformanceCase of Conformance.coreSuite()) {
    it.scoped(conformanceCase.name, () =>
      Effect.flatMap(EngineSubject.EngineSubject, conformanceCase.run).pipe(
        Effect.provide(FlowEngineLike.layerMemory)
      ))
  }

  it.scoped("does not allocate a generated id already claimed explicitly", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const flow = { name: "testing/ids", steps: [] }
      const first = yield* engine.run({ flow, payload: "first", executionId: "engine-0" })
      const second = yield* engine.run({ flow, payload: "second" })
      expect(second.executionId).not.toBe(first.executionId)
      expect(second.value).toBe("second")
      yield* engine.interrupt(first.executionId)
      expect(yield* engine.result(first.executionId)).toEqual(first)
    }).pipe(Effect.provide(FlowEngineLike.layerMemory)))

  it.scoped("does not resume an explicitly interrupted suspension", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      let runs = 0
      const flow: EngineSubject.FlowSpec = {
        name: "testing/abort-after-suspension",
        steps: [{
          kind: "step",
          key: "pause",
          sealed: false,
          run: () => ++runs === 1 ? Effect.interrupt : Effect.succeed("restarted")
        }]
      }
      const first = yield* engine.run({ flow, payload: null })
      expect(first.status).toBe("suspended")
      yield* engine.interrupt(first.executionId)
      const aborted = { executionId: first.executionId, status: "aborted" }
      expect(yield* engine.result(first.executionId)).toEqual(aborted)
      expect(yield* engine.resume(first.executionId)).toEqual(aborted)
      expect(yield* engine.run({ flow, payload: null, executionId: first.executionId })).toEqual(aborted)
      expect(runs).toBe(1)
    }).pipe(Effect.provide(FlowEngineLike.layerMemory)))

  // Pins delayed settlement: an execution whose only step settles far in the
  // future is still reported with its own outcome and value, and the waiting
  // fiber never holds the virtual clock back. This asserts the observable
  // contract of `awaitResult`; it does not on its own distinguish a suspending
  // waiter from a spinning one.
  it.scoped("reports a delayed completion once the step settles", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const running = yield* Effect.forkChild(
        engine.run({
          flow: {
            name: "testing/engine-like/delayed-completion",
            steps: [{
              key: "delayed-completion",
              sealed: false,
              kind: "step",
              run: () => Effect.as(Effect.sleep("1 hour"), "settled")
            }]
          },
          payload: undefined
        }),
        { startImmediately: true }
      )

      // The engine crosses real async hops before the step's sleep registers
      // with the TestClock, so a single adjust can fire into an empty clock
      // under load and strand the sleep forever. Pump instead: flush a few
      // real milliseconds, advance a virtual hour, repeat — whichever pass
      // finds the sleep registered releases it, deterministically.
      const pump = Effect.forever(
        TestClock.withLive(Effect.sleep("5 millis")).pipe(
          Effect.andThen(TestClock.adjust("1 hour"))
        )
      )

      expect(yield* Effect.raceFirst(Fiber.join(running), pump)).toMatchObject({
        status: "completed",
        value: "settled"
      })
    }).pipe(Effect.provide(FlowEngineLike.layerMemory)))
})
