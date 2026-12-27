/**
 * Drive in-memory suspensions directly so polling by an attached caller
 * cannot hide a lost wake or a stalled handoff.
 *
 * @since 0.1.0
 */
import { describe, expect, it } from "@effect/vitest"
import { Action, DurableClock, DurableDeferred, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { FlowEngine } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"

const flow = (tag: string) =>
  Flow.make(tag, { payload: {}, success: Schema.String, body: () => Node.succeed("unused") })
const Child = flow("wake/child")
const Parent = flow("wake/parent")
const Gate = DurableDeferred.make("wake/gate", { success: Schema.String })
const until = (executionId: string, target: "Complete" | "Suspended", declaration = Parent) =>
  Effect.gen(function*() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const polled = yield* declaration.poll(executionId)
      if (Option.isSome(polled) && polled.value._tag === target) return polled.value
      yield* Effect.yieldNow
    }
    throw new Error(`${executionId} did not reach ${target}`)
  })

describe("memory wakeups", () => {
  it.effect("replays a deferred completed while suspension is unwinding", () =>
    withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        const unwinding = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let runs = 0
        yield* runtime.register(Parent, () =>
          Effect.gen(function*() {
            runs++
            return yield* DurableDeferred.await(Gate).pipe(
              Effect.ensuring(Deferred.succeed(unwinding, undefined).pipe(Effect.andThen(Deferred.await(release))))
            )
          }))
        const executionId = yield* Parent.execute({}, { discard: true, executionId: "late" })
        yield* Deferred.await(unwinding)
        const token = DurableDeferred.tokenFromExecutionId(Gate, { flow: Parent, executionId })
        yield* DurableDeferred.succeed(Gate, { token, value: "ok" })
        yield* Deferred.succeed(release, undefined)
        yield* until(executionId, "Complete")
        expect(runs).toBe(2)
      }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
    ))

  it.effect("wakes all parents that joined a suspended child", () =>
    withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        yield* runtime.register(Child, () => DurableDeferred.await(Gate))
        yield* runtime.register(Parent, () => Effect.orDie(Child.execute({}, { executionId: "shared" })))
        for (const executionId of ["parent-a", "parent-b"]) {
          yield* Parent.execute({}, { discard: true, executionId })
          yield* until(executionId, "Suspended")
        }
        const token = DurableDeferred.tokenFromExecutionId(Gate, { flow: Child, executionId: "shared" })
        yield* DurableDeferred.succeed(Gate, { token, value: "ok" })
        for (const id of ["parent-a", "parent-b"]) {
          const result = yield* until(id, "Complete")
          expect(result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value).toBe("ok")
        }
      }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
    ))

  it.effect("keeps clocks independent across slash-separated identifiers", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const a = DurableClock.make({ name: "x/y", duration: "1 minute" })
      const b = DurableClock.make({ name: "y", duration: "2 minutes" })
      yield* runtime.scheduleClock(Parent, { executionId: "run", clock: a })
      yield* runtime.scheduleClock(Parent, { executionId: "run/x", clock: b })
      const read = runtime.deferredResult(b.deferred).pipe(
        Effect.provideService(FlowRuntime.FlowInstance, FlowEngine.makeInstance(Parent, "run/x"))
      )
      yield* TestClock.adjust("1 minute")
      expect(Option.isNone(yield* read)).toBe(true)
      yield* TestClock.adjust("1 minute")
      expect(Option.isSome(yield* read)).toBe(true)
    }).pipe(Effect.provide(FlowEngine.layerMemory)))

  it.effect("separates deferred results containing slash delimiters", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      const a = DurableDeferred.make("x/y", { success: Schema.String })
      const b = DurableDeferred.make("y", { success: Schema.String })
      yield* runtime.deferredDone(a, {
        flowName: Parent._tag,
        executionId: "run",
        deferredName: a.name,
        exit: Exit.succeed("a")
      })
      const result = yield* runtime.deferredResult(b).pipe(
        Effect.provideService(FlowRuntime.FlowInstance, FlowEngine.makeInstance(Parent, "run/x"))
      )
      expect(Option.isNone(result)).toBe(true)
    }).pipe(Effect.provide(FlowEngine.layerMemory)))

  it.effect("wakes a parent after the child's next round suspends", () => {
    const Start = Flow.make("wake/first", { payload: {}, success: Schema.String, body: () => Child.to({}) })
    return withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        let lastId = ""
        yield* runtime.register(Child, (_, id) => {
          lastId = id
          return DurableDeferred.await(Gate)
        })
        yield* runtime.register(Parent, () => Effect.orDie(Start.execute({}, { executionId: "first" })))
        yield* Parent.execute({}, { executionId: "waiting", discard: true })
        yield* until("waiting", "Suspended")
        const token = DurableDeferred.tokenFromExecutionId(Gate, { flow: Child, executionId: lastId })
        yield* DurableDeferred.succeed(Gate, { token, value: "ok" })
        const settled = yield* until("waiting", "Complete")
        expect(settled._tag === "Complete" && Exit.isSuccess(settled.exit) && settled.exit.value).toBe("ok")
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Interpreter.layer(Start).pipe(
            Layer.provide(Action.layerImplementations),
            Layer.provideMerge(FlowEngine.layerMemory)
          )
        )
      )
    )
  })

  it.effect("continues a discarded handoff without an attached caller", () => {
    const Start = Flow.make("wake/start", { payload: {}, success: Schema.String, body: () => Child.to({}) })
    return withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        let runs = 0
        yield* runtime.register(Child, () =>
          Effect.sync(() => {
            runs++
            return "done"
          }))
        expect(yield* Start.execute({}, { discard: true, executionId: "discard" })).toBe("discard")
        for (let i = 0; i < 100 && runs === 0; i++) yield* Effect.yieldNow
        expect(runs).toBe(1)
        expect(yield* Start.execute({}, { executionId: "discard" })).toBe("done")
        expect(runs).toBe(1)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Interpreter.layer(Start).pipe(
            Layer.provide(Action.layerImplementations),
            Layer.provideMerge(FlowEngine.layerMemory)
          )
        )
      )
    )
  })
  it.effect("opens a discarded handoff after an external wake with a different context", () =>
    Effect.gen(function*() {
      const runtime = yield* FlowRuntime.FlowRuntime
      let runs = 0
      yield* runtime.register(Child, () =>
        Effect.sync(() => {
          runs++
          return "done"
        }))
      yield* runtime.register(Parent, () =>
        Effect.gen(function*() {
          yield* DurableDeferred.await(Gate)
          const instance = yield* FlowRuntime.FlowInstance
          instance.handoff = new Flow.Handoff({ flow: Child._tag, payload: {} })
          return "unused"
        }))
      const executionId = yield* withCrypto(
        Parent.execute({}, { discard: true, executionId: "parked" }).pipe(
          Effect.provideService(FlowRuntime.FlowRuntime, runtime)
        )
      )
      yield* until(executionId, "Suspended")
      yield* runtime.deferredDone(Gate, {
        flowName: Parent._tag,
        executionId,
        deferredName: Gate.name,
        exit: Exit.succeed("ok")
      })
      for (let i = 0; i < 100 && runs === 0; i++) yield* Effect.yieldNow
      expect(runs).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory)))

  it.effect("records a missing target as a failure of the discarded handoff", () =>
    withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        yield* runtime.register(Parent, () =>
          Effect.gen(function*() {
            const instance = yield* FlowRuntime.FlowInstance
            instance.handoff = new Flow.Handoff({ flow: Child._tag, payload: {} })
            return "unused"
          }))
        const id = yield* Parent.execute({}, { discard: true, executionId: "missing-target" })
        const result = yield* until(id, "Complete")
        expect(result._tag === "Complete" && Exit.isFailure(result.exit) && result.exit.cause.toString())
          .toContain(`Flow ${Child._tag} is not registered`)
      }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
    ))

  it.effect("refuses to join a separate run occupying a discarded continuation's id", () =>
    withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        const executionId = "occupied"
        const occupied = yield* FlowEngine.Round.executionId({ lineageId: executionId, ordinal: 1 })
        let runs = 0
        yield* runtime.register(Child, () => Effect.sync(() => `run-${++runs}`))
        yield* runtime.register(Parent, () =>
          Effect.gen(function*() {
            const instance = yield* FlowRuntime.FlowInstance
            instance.handoff = new Flow.Handoff({ flow: Child._tag, payload: {} })
            return "unused"
          }))

        // The same declaration already owns that id as round zero of another lineage.
        expect(yield* Child.execute({}, { executionId: occupied })).toBe("run-1")
        yield* Parent.execute({}, { executionId, discard: true })
        const result = yield* until(executionId, "Complete")
        expect(result._tag === "Complete" && Exit.isFailure(result.exit) && result.exit.cause.toString())
          .toContain("already belongs to another round")
        expect(yield* Child.execute({}, { executionId: occupied })).toBe("run-1")
        expect(runs).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
    ))

  it.effect("enforces the origin's round budget on a discarded handoff", () => {
    const Start = Flow.make("wake/bounded", {
      payload: {},
      success: Schema.String,
      maxRounds: 1,
      body: () => Child.to({})
    })
    return withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        let attempts = 0
        yield* runtime.register(Child, () =>
          Effect.sync(() => {
            attempts++
            return "unexpected"
          }))
        yield* Start.execute({}, { executionId: "limited", discard: true })
        const exit = yield* Effect.exit(Start.execute({}, { executionId: "limited" }))
        expect(Exit.isFailure(exit) && exit.cause.toString()).toContain("MaxRoundsExceeded")
        expect(attempts).toBe(0)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Interpreter.layer(Start).pipe(
            Layer.provide(Action.layerImplementations),
            Layer.provideMerge(FlowEngine.layerMemory)
          )
        )
      )
    )
  })

  it.effect("resumes the suspended round of a discarded lineage by the original id", () => {
    const Start = Flow.make("wake/resume", { payload: {}, success: Schema.String, body: () => Child.to({}) })
    return withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        let attempts = 0
        let childId = ""
        yield* runtime.register(Child, (_, id) =>
          Effect.gen(function*() {
            childId = id
            attempts++
            if (attempts === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
            return "done"
          }))
        const id = yield* Start.execute({}, { executionId: "resume", discard: true })
        for (let i = 0; i < 100 && childId === ""; i++) yield* Effect.yieldNow
        yield* until(childId, "Suspended", Child)
        yield* Start.resume(id)
        yield* until(childId, "Complete", Child)
        expect(attempts).toBe(2)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Interpreter.layer(Start).pipe(
            Layer.provide(Action.layerImplementations),
            Layer.provideMerge(FlowEngine.layerMemory)
          )
        )
      )
    )
  })

  it.effect("wakes a waiting parent when a suspended child hands off", () =>
    withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        const First = flow("wake/park-before-handoff")
        yield* runtime.register(Child, () => Effect.succeed("answer"))
        yield* runtime.register(First, () =>
          Effect.gen(function*() {
            yield* DurableDeferred.await(Gate)
            const instance = yield* FlowRuntime.FlowInstance
            instance.handoff = new Flow.Handoff({ flow: Child._tag, payload: {} })
            return "unused"
          }))
        yield* runtime.register(Parent, () => Effect.orDie(First.execute({}, { executionId: "gate" })))
        yield* Parent.execute({}, { discard: true, executionId: "caller" })
        yield* until("caller", "Suspended")
        yield* runtime.deferredDone(Gate, {
          flowName: First._tag,
          executionId: "gate",
          deferredName: Gate.name,
          exit: Exit.succeed("ok")
        })
        const settled = yield* until("caller", "Complete")
        expect(settled._tag === "Complete" && Exit.isSuccess(settled.exit) && settled.exit.value).toBe("answer")
      }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
    ))

  it.effect("shares a discarded continuation with concurrent callers", () =>
    withCrypto(
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        const release = yield* Deferred.make<void>()
        let runs = 0
        yield* runtime.register(Parent, () =>
          Effect.gen(function*() {
            yield* Deferred.await(release)
            const instance = yield* FlowRuntime.FlowInstance
            instance.handoff = new Flow.Handoff({ flow: Child._tag, payload: {} })
            return "unused"
          }))
        yield* runtime.register(Child, () =>
          Effect.sync(() => {
            runs++
            return "answer"
          }))
        const executionId = yield* Parent.execute({}, { discard: true, executionId: "join" })
        const join = Parent.execute({}, { executionId })
        const callers = yield* Effect.all([join, join], { concurrency: 2 }).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(callers)).toEqual(["answer", "answer"])
        expect(runs).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
    ))
})
