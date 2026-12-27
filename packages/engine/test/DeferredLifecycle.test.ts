import { describe, expect, it } from "@effect/vitest"
import { DurableClock, DurableDeferred, FlowRuntime } from "@smthrs/flow"
import { Effect, Exit, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { FlowEngine } from "../src/index.ts"
import { answer, finish, gate, memory, root, type Runtime, second, start, waitFor } from "./memoryCases.ts"

const decision = DurableDeferred.make("decision", { success: Schema.String, error: Schema.String })
const record = (rt: Runtime, exit: Exit.Exit<string, string>) =>
  rt.deferredDone(decision, {
    flowName: root._tag,
    executionId: "review",
    deferredName: decision.name,
    exit
  })
const read = <A, E>(id: string, effect: Effect.Effect<A, E, FlowRuntime.FlowInstance>) =>
  Effect.provideService(effect, FlowRuntime.FlowInstance, FlowEngine.makeInstance(root, id))
const observed = (rt: Runtime, id: string, d = gate) => read(id, rt.deferredResult(d))
const completed = (rt: Runtime, id: string, d = gate) =>
  Effect.gen(function*() {
    const result = Option.getOrThrow(yield* observed(rt, id, d))
    return yield* result
  })

describe("Recorded completions", () => {
  it.effect("accepts completion before registration without inventing an execution", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* finish(rt, "early")
      expect((yield* Effect.flip(rt.poll(root, "early"))).code).toBe("execution_not_found")
      yield* rt.register(root, () => DurableDeferred.await(gate))
      expect(yield* rt.execute(root, { executionId: "early", payload: {} })).toBe("ready")
    })))
  it.effect("separates multiple named waits in the same execution", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* finish(rt, "shared", gate, "a")
      expect(Option.isNone(yield* observed(rt, "shared", second))).toBe(true)
      yield* finish(rt, "shared", second, "b")
      expect(yield* completed(rt, "shared")).toBe("a")
      expect(yield* completed(rt, "shared", second)).toBe("b")
    })))
  it.effect("resolves a fresh declaration with the same stable name", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* finish(rt, "same")
      const recreated = DurableDeferred.make(gate.name, { success: Schema.String })
      expect(yield* completed(rt, "same", recreated)).toBe("ready")
    })))
  it.effect("keeps the original typed failure after a later success", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* record(rt, Exit.fail("denied"))
      yield* record(rt, Exit.succeed("late"))
      const exit = Option.getOrThrow(yield* read("review", rt.deferredResult(decision)))
      expect(yield* Effect.flip(exit)).toBe("denied")
    })))
  it.effect("keeps the original success after a late refusal", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* record(rt, Exit.succeed("accepted"))
      yield* record(rt, Exit.fail("late"))
      expect(yield* Option.getOrThrow(yield* read("review", rt.deferredResult(decision)))).toBe("accepted")
    })))
  it.effect("replays structured completion data including falsy values", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const d = DurableDeferred.make("data", {
        success: Schema.Struct({ done: Schema.Boolean, count: Schema.Number, label: Schema.String })
      })
      const value = { done: false, count: 0, label: "" }
      yield* rt.deferredDone(d, {
        flowName: root._tag,
        executionId: "data",
        deferredName: d.name,
        exit: Exit.succeed(value)
      })
      expect(yield* Option.getOrThrow(yield* read("data", rt.deferredResult(d)))).toEqual(value)
    })))
  it.effect("distinguishes a recorded null result from an unresolved wait", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const d = DurableDeferred.make("nothing", { success: Schema.Null })
      yield* rt.deferredDone(d, {
        flowName: root._tag,
        executionId: "data",
        deferredName: d.name,
        exit: Exit.succeed(null)
      })
      expect(yield* Option.getOrThrow(yield* read("data", rt.deferredResult(d)))).toBeNull()
    })))
  it.effect("surfaces schema drift when reading an old completion", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* finish(rt, "version")
      const changed = DurableDeferred.make(gate.name, { success: Schema.Number })
      expect(Exit.isFailure(yield* Effect.exit(read("version", rt.deferredResult(changed))))).toBe(true)
    })))
  it.effect("keeps waiting metadata intact on a miss", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const instance = FlowEngine.makeInstance(root, "missing")
      instance.waiting = { reason: "approval", token: "request" }
      yield* rt.deferredResult(gate).pipe(Effect.provideService(FlowRuntime.FlowInstance, instance))
      expect(instance.waiting).toEqual({ reason: "approval", token: "request" })
    })))
  it.effect("consumes the active wait annotation even for a recorded failure", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* record(rt, Exit.fail("no"))
      const instance = FlowEngine.makeInstance(root, "review")
      instance.waiting = { reason: "approval", token: "request" }
      yield* rt.deferredResult(decision).pipe(Effect.provideService(FlowRuntime.FlowInstance, instance))
      expect(instance.waiting).toBeUndefined()
    })))
  it.effect("retains the winning value when multiple completions race", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const values = ["a", "b", "c"]
      yield* Effect.all(values.map((value) => finish(rt, "race", gate, value)), { concurrency: "unbounded" })
      const winner = yield* completed(rt, "race")
      expect(values).toContain(winner)
      yield* finish(rt, "race", gate, "last")
      expect(yield* completed(rt, "race")).toBe(winner)
    })))
  it.effect("drops recorded values at the memory layer lifetime boundary", () =>
    Effect.gen(function*() {
      yield* memory(Effect.flatMap(FlowRuntime.FlowRuntime, (rt) => finish(rt, "old")))
      const later = yield* memory(Effect.flatMap(FlowRuntime.FlowRuntime, (rt) => observed(rt, "old")))
      expect(Option.isNone(later)).toBe(true)
    }))
  it.effect("continues at the second wait by replaying the first result", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const values: string[] = []
      yield* rt.register(root, () =>
        Effect.gen(function*() {
          const first = yield* DurableDeferred.await(gate)
          values.push(first)
          return first + (yield* DurableDeferred.await(second))
        }))
      yield* start(rt, "chain")
      yield* waitFor(rt, "chain", "Suspended")
      yield* finish(rt, "chain", gate, "one")
      yield* waitFor(rt, "chain", "Suspended")
      expect(values).toEqual(["one"])
      yield* finish(rt, "chain", second, "two")
      expect(answer(yield* waitFor(rt, "chain", "Complete"))).toBe("onetwo")
      expect(values).toEqual(["one", "one"])
    })))
  it.effect("does not awaken another parked execution with the same wait name", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const calls: string[] = []
      yield* rt.register(root, (_, id) => {
        calls.push(id)
        return DurableDeferred.await(gate)
      })
      for (const id of ["a", "b"]) {
        yield* start(rt, id)
        yield* waitFor(rt, id, "Suspended")
      }
      yield* finish(rt, "b")
      yield* waitFor(rt, "b", "Complete")
      expect(calls).toEqual(["a", "b", "b"])
      expect((yield* waitFor(rt, "a", "Suspended"))._tag).toBe("Suspended")
    })))
})

describe("Scheduled wakeups", () => {
  const timer = (name: string, duration: number) => DurableClock.make({ name, duration })
  const fired = (rt: Runtime, id: string, clock: ReturnType<typeof timer>) =>
    Effect.map(read(id, rt.deferredResult(clock.deferred)), Option.isSome)
  it.effect("does not move a pending deadline forward when a later schedule repeats the name", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const clock = timer("deadline", 100)
      yield* rt.scheduleClock(root, { executionId: "a", clock })
      yield* TestClock.adjust(50)
      yield* rt.scheduleClock(root, { executionId: "a", clock })
      yield* TestClock.adjust(50)
      expect(yield* fired(rt, "a", clock)).toBe(true)
    })))
  it.effect("does not shorten a pending timer on a second schedule", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const clock = timer("deadline", 100)
      yield* rt.scheduleClock(root, { executionId: "a", clock })
      yield* rt.scheduleClock(root, { executionId: "a", clock: timer("deadline", 1) })
      yield* TestClock.adjust(2)
      expect(yield* fired(rt, "a", clock)).toBe(false)
    })))
  it.effect("fires independent names in deadline order within one execution", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const first = timer("first", 100)
      const second = timer("second", 50)
      for (const clock of [first, second]) yield* rt.scheduleClock(root, { executionId: "a", clock })
      yield* TestClock.adjust(50)
      expect(yield* fired(rt, "a", first)).toBe(false)
      expect(yield* fired(rt, "a", second)).toBe(true)
    })))
  it.effect("keeps the recorded wake visible after scheduling its name again", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const clock = timer("settled", 100)
      yield* rt.scheduleClock(root, { executionId: "a", clock })
      yield* TestClock.adjust(100)
      yield* rt.scheduleClock(root, { executionId: "a", clock })
      expect(yield* fired(rt, "a", clock)).toBe(true)
    })))
  it.effect("drives a detached body to completion when its named clock settles", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const clock = timer("body", 100)
      yield* rt.register(root, () => DurableDeferred.await(clock.deferred).pipe(Effect.as("woke")))
      yield* start(rt, "body")
      yield* waitFor(rt, "body", "Suspended")
      yield* rt.scheduleClock(root, { executionId: "body", clock })
      yield* TestClock.adjust(100)
      expect(answer(yield* waitFor(rt, "body", "Complete"))).toBe("woke")
    })))
})
