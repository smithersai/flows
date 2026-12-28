import * as Journal from "@smthrs/journal"
import { Clock, Context, Effect, Layer, Ref } from "effect"
import * as TestClock from "effect/testing/TestClock"
import * as ChildProcess from "effect/unstable/process/ChildProcess"
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner"
import * as EngineSubject from "../src/EngineSubject.ts"
import * as TestLayers from "../src/TestLayers.ts"
import { describe, expect, it, testEffect } from "../src/Vitest.ts"

const Counter = Context.Service<{ readonly ref: Ref.Ref<number> }>("flows/testing/Vitest.test/Counter")
const counterLayer = Layer.effect(Counter, Effect.map(Ref.make(0), (ref) => ({ ref })))
const test = testEffect(counterLayer)
const unitTest = testEffect(TestLayers.unit(EngineSubject.layerNoop()))

describe("Vitest", () => {
  it.effect.fails("surfaces failed Effects as test failures", () => Effect.fail(new Error("expected failure")))

  test.effect("adjusts virtual time", () =>
    Effect.gen(function*() {
      const before = yield* Clock.currentTimeMillis
      yield* TestClock.adjust("1 second")
      const after = yield* Clock.currentTimeMillis
      expect(after - before).toBe(1_000)
    }))

  test.scoped("runs finalizers after the test body completes", () => {
    expect.assertions(2)
    return Effect.gen(function*() {
      const { ref } = yield* Counter
      expect(yield* Ref.get(ref)).toBe(0)
      yield* Effect.addFinalizer(() =>
        Effect.gen(function*() {
          expect(yield* Ref.get(ref)).toBe(10)
        })
      )
      yield* Ref.set(ref, 10)
    })
  })

  // Both registrations reuse the same Effect. Either order must start at zero.
  const increment = Effect.gen(function*() {
    const { ref } = yield* Counter
    expect(yield* Ref.updateAndGet(ref, (n) => n + 1)).toBe(1)
  })
  test.effect("accepts a direct Effect body", increment)
  test.effect("builds a fresh layer for a body factory", () => increment)

  unitTest.effect("provides the deterministic Host, Journal, and Engine bundle", () =>
    Effect.gen(function*() {
      const engine = yield* EngineSubject.EngineSubject
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const journal = yield* Journal.Journal.Journal
      expect(engine.name).toBe("unavailable")
      expect(yield* spawner.exitCode(ChildProcess.make("unlisted", { shell: true }))).toBe(127)
      expect(journal.emitDurable).toBeTypeOf("function")
    }))
})
