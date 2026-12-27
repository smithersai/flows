import { describe, expect, it } from "@effect/vitest"
import { DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Context, Deferred, Effect, Exit, Option, Schema, Scope } from "effect"
import { answer, child, finish, gate, memory, root, type Runtime, start, waitFor } from "./memoryCases.ts"

const call = (rt: Runtime, executionId: string) => rt.execute(root, { executionId, payload: {} })
const failing = Flow.make("registration/failure", {
  payload: {},
  success: Schema.String,
  error: Schema.String,
  body: () => Node.succeed("ok")
})
const label = Context.Service<{ readonly _: "Label" }, string>("registration/label")

describe("Scoped handlers", () => {
  it.effect("selects the innermost open registration for fresh executions", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => Effect.succeed("outer"))
      const answer = yield* Effect.scoped(Effect.gen(function*() {
        yield* rt.register(root, () => Effect.succeed("middle"))
        yield* rt.register(root, () => Effect.succeed("inner"))
        return yield* call(rt, "nested")
      }))
      expect(answer).toBe("inner")
    })))
  it.effect("closing an earlier scope leaves a later registration in place", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const earlier = yield* Scope.make()
      yield* rt.register(root, () => Effect.succeed("old")).pipe(Effect.provideService(Scope.Scope, earlier))
      yield* rt.register(root, () => Effect.succeed("new"))
      yield* Scope.close(earlier, Exit.void)
      expect(yield* call(rt, "active")).toBe("new")
    })))
  it.effect("closing the last registration stops new runs without hiding completed results", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* Effect.scoped(Effect.gen(function*() {
        yield* rt.register(root, () => Effect.succeed("saved"))
        yield* call(rt, "old")
      }))
      expect(answer(yield* waitFor(rt, "old", "Complete"))).toBe("saved")
      expect(Exit.isFailure(yield* Effect.exit(call(rt, "new")))).toBe(true)
    })))
  it.effect("a fresh registration reuses a completed result without rerunning its handler", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* Effect.scoped(Effect.gen(function*() {
        yield* rt.register(root, () => Effect.succeed("v1"))
        yield* call(rt, "cached")
      }))
      yield* rt.register(root, () => Effect.succeed("v2"))
      expect(yield* call(rt, "cached")).toBe("v1")
      expect(yield* call(rt, "fresh")).toBe("v2")
    })))
  it.effect("resumes a parked inner registration through the still-open outer body", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => Effect.succeed("outer"))
      yield* Effect.scoped(Effect.gen(function*() {
        yield* rt.register(root, () => DurableDeferred.await(gate))
        yield* start(rt, "parked")
        yield* waitFor(rt, "parked", "Suspended")
      }))
      yield* rt.resume(root, "parked")
      expect(answer(yield* waitFor(rt, "parked", "Complete"))).toBe("outer")
    })))
  it.effect("delivers a completion recorded while no registration served the execution", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* Effect.scoped(Effect.gen(function*() {
        yield* rt.register(root, () => DurableDeferred.await(gate))
        yield* start(rt, "orphan")
        yield* waitFor(rt, "orphan", "Suspended")
      }))
      yield* finish(rt, "orphan")
      yield* rt.register(root, () => DurableDeferred.await(gate))
      yield* rt.resume(root, "orphan")
      expect(answer(yield* waitFor(rt, "orphan", "Complete"))).toBe("ready")
    })))
  it.effect("captures registration-local dependencies for a later execution", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => Effect.map(label, (s) => s.toUpperCase())).pipe(
        Effect.provideService(label, "registered")
      )
      expect(yield* call(rt, "service")).toBe("REGISTERED")
    })))
  it.effect("serves different declarations independently within a registration stack", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => Effect.succeed("parent"))
      yield* rt.register(child, () => Effect.succeed("child"))
      yield* rt.register(root, () => Effect.succeed("replacement"))
      expect(yield* rt.execute(child, { executionId: "child", payload: {} })).toBe("child")
    })))
})

describe("Live and settled executions", () => {
  it.effect("poll distinguishes a live blocked handler from a suspended one", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const signal = yield* Deferred.make<string>()
      yield* rt.register(root, () => Deferred.await(signal))
      yield* start(rt, "running")
      expect(Option.isNone(yield* rt.poll(root, "running"))).toBe(true)
      yield* Deferred.succeed(signal, "done")
      expect(answer(yield* waitFor(rt, "running", "Complete"))).toBe("done")
    })))
  it.effect("serves concurrent discard and attached callers from the same drive", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const release = yield* Deferred.make<string>()
      let calls = 0
      yield* rt.register(root, () => {
        calls++
        return Deferred.await(release)
      })
      yield* start(rt, "shared")
      yield* start(rt, "shared")
      yield* Deferred.succeed(release, "done")
      expect(yield* Effect.all([call(rt, "shared"), call(rt, "shared")], { concurrency: 2 })).toEqual(["done", "done"])
      expect(calls).toBe(1)
    })))
  it.effect("manual resume does not rerun an active body", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const release = yield* Deferred.make<string>()
      let calls = 0
      yield* rt.register(root, () => {
        calls++
        return Deferred.await(release)
      })
      yield* start(rt, "live")
      yield* rt.resume(root, "live")
      yield* Deferred.succeed(release, "finished")
      yield* waitFor(rt, "live", "Complete")
      expect(calls).toBe(1)
    })))
  it.effect("retains typed failures across both attached and discarded joins", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let attempts = 0
      yield* rt.register(failing, () => Effect.fail("problem-" + (++attempts)))
      const options = { executionId: "failed", payload: {} }
      expect(yield* Effect.flip(rt.execute(failing, options))).toBe("problem-1")
      yield* rt.execute(failing, { ...options, discard: true })
      expect(yield* Effect.flip(rt.execute(failing, options))).toBe("problem-1")
      expect(attempts).toBe(1)
    })))
  it.effect("records a synchronous handler throw as a terminal defect", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, (): Effect.Effect<string> => {
        throw new Error("handler construction")
      })
      yield* start(rt, "throw")
      const done = yield* waitFor(rt, "throw", "Complete")
      expect(done._tag === "Complete" && Exit.isFailure(done.exit) && done.exit.cause.toString()).toContain(
        "handler construction"
      )
    })))
  it.effect("a late interrupt preserves a successful result", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => Effect.succeed("done"))
      yield* call(rt, "late")
      yield* rt.interrupt(root, "late")
      expect(yield* call(rt, "late")).toBe("done")
    })))
  it.effect("a late interrupt preserves a typed failure", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(failing, () => Effect.fail("stopped"))
      const operation = rt.execute(failing, { executionId: "failure", payload: {} })
      yield* Effect.flip(operation)
      yield* rt.interrupt(failing, "failure")
      expect(yield* Effect.flip(operation)).toBe("stopped")
    })))
  it.effect("canceling a parked wait prevents later completion from reviving it", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let attempts = 0
      yield* rt.register(root, () => {
        attempts++
        return DurableDeferred.await(gate)
      })
      yield* start(rt, "cancel")
      yield* waitFor(rt, "cancel", "Suspended")
      yield* rt.interrupt(root, "cancel")
      yield* waitFor(rt, "cancel", "Complete")
      yield* finish(rt, "cancel")
      yield* rt.resume(root, "cancel")
      const end = yield* waitFor(rt, "cancel", "Complete")
      expect(end._tag === "Complete" && Exit.isFailure(end.exit)).toBe(true)
      expect(attempts).toBe(1)
    })))
  it.effect("keeps an unrelated run live when a sibling is cancelled", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => DurableDeferred.await(gate))
      for (const id of ["x", "y"]) {
        yield* start(rt, id)
        yield* waitFor(rt, id, "Suspended")
      }
      yield* rt.interrupt(root, "x")
      yield* finish(rt, "y")
      expect(answer(yield* waitFor(rt, "y", "Complete"))).toBe("ready")
      const cancelled = yield* waitFor(rt, "x", "Complete")
      expect(cancelled._tag === "Complete" && Exit.isFailure(cancelled.exit)).toBe(true)
    })))
  it.effect("does not reserve an unknown id after an early cancellation request", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.interrupt(root, "future")
      yield* rt.register(root, () => Effect.succeed("started"))
      expect(yield* call(rt, "future")).toBe("started")
    })))
  it.effect("keeps execution ids local to each memory layer", () =>
    Effect.gen(function*() {
      const run = (value: string) =>
        memory(Effect.gen(function*() {
          const rt = yield* FlowRuntime.FlowRuntime
          yield* rt.register(root, () => Effect.succeed(value))
          return yield* call(rt, "same")
        }))
      expect(yield* run("first")).toBe("first")
      expect(yield* run("second")).toBe("second")
    }))
  it.effect("preserves the original caller's payload across suspension", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const message = Flow.make("registration/input", {
        payload: { name: Schema.String },
        success: Schema.String,
        body: () => Node.succeed("")
      })
      const seen: string[] = []
      yield* rt.register(message, ({ name }) =>
        Effect.gen(function*() {
          seen.push(name)
          if (seen.length === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          return name
        }))
      const original = { executionId: "input", payload: { name: "one" } }
      yield* rt.execute(message, { ...original, discard: true })
      for (let i = 0; i < 100 && Option.isNone(yield* rt.poll(message, "input")); i++) yield* Effect.yieldNow
      yield* rt.execute(message, { executionId: "input", payload: { name: "two" }, discard: true })
      yield* rt.resume(message, "input")
      expect(yield* rt.execute(message, original)).toBe("one")
      expect(seen).toEqual(["one", "one"])
    })))
})
