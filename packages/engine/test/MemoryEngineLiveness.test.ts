import { describe, expect, it } from "@effect/vitest"
import { Action, DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Cause, Deferred, Effect, Exit, Schema } from "effect"
import { withCrypto } from "./Crypto.ts"
import { child, finish, gate, handoff, memory, root, start, waitFor } from "./memoryCases.ts"

const interrupted = (result: Flow.Result<unknown, unknown>) =>
  result._tag === "Complete" && Exit.isFailure(result.exit) && Cause.hasInterruptsOnly(result.exit.cause)

describe("memory engine liveness", () => {
  it.effect("wakes a discarded parent when a resumed child propagates a defect", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const failing = child.annotate(Flow.CaptureDefects, false)
      const defect = new Error("child failed")
      yield* rt.register(failing, () => Effect.andThen(DurableDeferred.await(gate), Effect.die(defect)))
      yield* rt.register(root, () => Effect.orDie(failing.execute({}, { executionId: "child" })))
      yield* start(rt, "parent")
      yield* waitFor(rt, "parent", "Suspended")
      yield* finish(rt, "child", gate, "ready", failing)
      const done = yield* waitFor(rt, "parent", "Complete")
      expect(
        done._tag === "Complete" && Exit.isFailure(done.exit) && done.exit.cause.reasons.find(Cause.isDieReason)?.defect
      ).toBe(defect)
    }))))

  it.effect("settles a parked run on interruptUnsafe without restarting its body", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let runs = 0
      yield* rt.register(root, () => {
        runs++
        return DurableDeferred.await(gate)
      })
      yield* start(rt, "parked")
      yield* waitFor(rt, "parked", "Suspended")
      yield* rt.interruptUnsafe(root, "parked")
      expect(interrupted(yield* waitFor(rt, "parked", "Complete"))).toBe(true)
      yield* finish(rt, "parked")
      expect(interrupted(yield* waitFor(rt, "parked", "Complete"))).toBe(true)
      expect(runs).toBe(1)
    }))))

  it.effect("targets a discarded handoff's parked descendant on interruptUnsafe", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const id = yield* Deferred.make<string>()
      yield* rt.register(root, () => handoff)
      yield* rt.register(
        child,
        (_, executionId) => Deferred.succeed(id, executionId).pipe(Effect.andThen(DurableDeferred.await(gate)))
      )
      yield* start(rt, "origin")
      const next = yield* Deferred.await(id)
      yield* waitFor(rt, next, "Suspended", child)
      yield* rt.interruptUnsafe(root, "origin")
      expect(interrupted(yield* waitFor(rt, next, "Complete", child))).toBe(true)
      expect(yield* waitFor(rt, "origin", "Handoff")).toMatchObject({ flow: child._tag })
    }))))

  it.effect("closes the parked scope on cancellation even with SuspendOnFailure", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const parked = root.annotate(Flow.SuspendOnFailure, true)
      const exits: boolean[] = []
      yield* rt.register(parked, () =>
        Effect.gen(function*() {
          yield* Flow.addFinalizer((exit) =>
            Effect.sync(() => {
              exits.push(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
            })
          )
          return yield* DurableDeferred.await(gate)
        }))
      yield* start(rt, "sensitive", parked)
      yield* waitFor(rt, "sensitive", "Suspended", parked)
      yield* rt.interrupt(parked, "sensitive")
      expect(interrupted(yield* waitFor(rt, "sensitive", "Complete", parked))).toBe(true)
      expect(exits).toEqual([true])
    }))))

  it.effect("retries an interrupted keyed dispatch and replays its successful result", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const started = yield* Deferred.make<void>()
      const calls: Array<readonly [string | undefined, number]> = []
      const action = Action.make({
        name: "liveness/dispatch",
        success: Schema.String,
        idempotencyKey: "same-key",
        execute: Effect.gen(function*() {
          calls.push([yield* Action.CurrentInvocationKey, yield* Action.CurrentAttempt])
          if (calls.length === 1) {
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }
          return "recovered"
        })
      })
      yield* rt.register(root, () =>
        Effect.gen(function*() {
          yield* Effect.raceFirst(Effect.asVoid(action), Deferred.await(started))
          yield* action
          return yield* action
        }))
      expect(yield* root.execute({}, { executionId: "dispatch" })).toBe("recovered")
      expect(calls).toEqual([[expect.any(String), 1], [calls[0]?.[0], 1]])
    }))))
})
