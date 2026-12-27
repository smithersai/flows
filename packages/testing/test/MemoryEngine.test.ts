import * as Effect from "effect/Effect"
import type { StepSpec } from "../src/EngineSubject.ts"
import * as MemoryEngine from "../src/MemoryEngine.ts"
import { expect, it } from "../src/Vitest.ts"

const step = (run: () => Effect.Effect<unknown>): StepSpec => ({ key: "same", kind: "step", sealed: false, run })
const race = (key: string, ...branches: Array<StepSpec>): StepSpec => ({ key, kind: "race", sealed: false, branches })

it.scoped("settles a synchronous step throw as a journaled failure", () =>
  Effect.gen(function*() {
    const engine = yield* MemoryEngine.make(yield* MemoryEngine.makeStore())
    const error = new Error("construction failed")
    const broken = step(() => {
      throw error
    })
    const result = yield* engine.run({ flow: { name: "throws", steps: [broken] }, payload: undefined })
    expect(result).toMatchObject({ status: "failed", value: error })
    expect(yield* engine.result(result.executionId)).toEqual(result)
    expect(yield* engine.journal(result.executionId)).toMatchObject([
      { stepKey: "same", outcome: "failed", value: error }
    ])
  }))

it.scoped("isolates a throwing branch so another branch can win", () =>
  Effect.gen(function*() {
    const engine = yield* MemoryEngine.make(yield* MemoryEngine.makeStore())
    const broken = step(() => {
      throw new Error("branch failed")
    })
    const winner = { ...step(() => Effect.succeed("ok")), key: "winner" }
    const result = yield* engine.run({ flow: { name: "race", steps: [race("r", broken, winner)] }, payload: null })
    expect(result).toMatchObject({ status: "completed", value: "ok" })
    expect(yield* engine.journal(result.executionId)).toContainEqual(
      expect.objectContaining({ stepKey: "same", outcome: "failed" })
    )
  }))

it.scoped("replays each unsealed race independently of matching step and branch names", () =>
  Effect.gen(function*() {
    const engine = yield* MemoryEngine.make(yield* MemoryEngine.makeStore())
    let runs = 0
    let resume = false
    const next = step(() => Effect.sync(() => ++runs))
    const pause: StepSpec = {
      key: "pause",
      kind: "step",
      sealed: false,
      run: (input) => resume ? Effect.succeed(input) : Effect.interrupt
    }
    const steps = [next, race("r1", next), race("r2", next), race("r2", next), next, pause]
    const result = yield* engine.run({ flow: { name: "same-keys", steps }, payload: null })
    expect(result.status).toBe("suspended")
    expect(runs).toBe(5)
    resume = true
    expect(yield* engine.resume(result.executionId)).toMatchObject({ status: "completed", value: 5 })
    expect(runs).toBe(5)
  }))

it.scoped("indexes an idempotency key first supplied when joining by execution id", () =>
  Effect.gen(function*() {
    const engine = yield* MemoryEngine.make(yield* MemoryEngine.makeStore())
    const flow = { name: "aliases", steps: [] }
    const first = yield* engine.run({ flow, payload: "original", executionId: "explicit" })
    const alias = { flow, payload: "other", idempotencyKey: "late" }
    expect(yield* engine.run({ ...alias, executionId: "explicit" })).toEqual(first)
    expect(yield* engine.run(alias)).toEqual(first)
  }))
