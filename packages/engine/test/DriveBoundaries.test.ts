import { describe, expect, it } from "@effect/vitest"
import { Flow, FlowRuntime } from "@smthrs/flow"
import { Deferred, Effect, Exit, Option } from "effect"
import { vi } from "vitest"
import * as Adapter from "../src/FlowEngine/make.ts"
import * as Round from "../src/FlowEngine/Round.ts"
import { withCrypto } from "./Crypto.ts"
import { answer, child, finish, gate, handoff, memory, root, second, start, waitFor } from "./memoryCases.ts"

describe("Wake decisions during a drive", () => {
  it.effect("coalesces two observed completions before a single suspension", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let attempts = 0
      yield* rt.register(root, () =>
        Effect.gen(function*() {
          attempts++
          const first = yield* rt.deferredResult(gate)
          const last = yield* rt.deferredResult(second)
          if (Option.isNone(first) || Option.isNone(last)) {
            yield* finish(rt, "both", gate, "a")
            yield* finish(rt, "both", second, "b")
            return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          }
          const one = yield* first.value
          const two = yield* last.value
          return one + two
        }))
      yield* start(rt, "both")
      expect(answer(yield* waitFor(rt, "both", "Complete"))).toBe("ab")
      expect(attempts).toBe(2)
    })))
  it.effect("discards a pending wake when its watched drive finishes normally", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let attempts = 0
      yield* rt.register(root, () =>
        Effect.gen(function*() {
          attempts++
          yield* rt.deferredResult(gate)
          yield* finish(rt, "settled")
          return "already done"
        }))
      yield* start(rt, "settled")
      expect(answer(yield* waitFor(rt, "settled", "Complete"))).toBe("already done")
      yield* Effect.yieldNow
      expect(attempts).toBe(1)
    })))
  it.effect("records a missing round service only when a detached flow needs to advance", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => handoff)
      yield* start(rt, "detached")
      const done = yield* waitFor(rt, "detached", "Complete")
      expect(done._tag === "Complete" && Exit.isFailure(done.exit) && done.exit.cause.toString()).toContain(
        "Missing round identity service"
      )
    })))
})

describe("Encoded round boundary", () => {
  it.effect("supports a direct driver call that omits optional round metadata", () =>
    Effect.gen(function*() {
      // Capture the actual in-memory driver at its typed adapter boundary.
      const factory = vi.spyOn(Adapter, "makeUnsafe")
      try {
        yield* memory(Effect.gen(function*() {
          const rt = yield* FlowRuntime.FlowRuntime
          yield* rt.register(root, (_, id) => Effect.succeed(id))
          const driver = factory.mock.calls[0]![0]
          const result = yield* driver.execute(root, { executionId: "direct", payload: {}, discard: false })
          expect(answer(result)).toBe("direct")
          expect(answer(yield* waitFor(rt, "direct", "Complete"))).toBe("direct")
        }))
      } finally {
        factory.mockRestore()
      }
    }))
  it.effect("does not resume a nonconsecutive successor through the lineage root", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let attempts = 0
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, () =>
        Effect.gen(function*() {
          if (++attempts === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          return "continued"
        }))
      // Fault injection at the successor provider: the adapter skips ordinal 1.
      const next = vi.spyOn(Round, "next").mockReturnValueOnce(Effect.succeed({
        executionId: "skipped",
        round: { lineageId: "origin", ordinal: 2 }
      }))
      try {
        yield* start(rt, "origin")
        yield* waitFor(rt, "origin", "Handoff")
        yield* waitFor(rt, "skipped", "Suspended", child)
        yield* rt.resume(root, "origin")
        yield* Effect.yieldNow
        expect(attempts).toBe(1)
        yield* rt.resume(child, "skipped")
        expect(answer(yield* waitFor(rt, "skipped", "Complete", child))).toBe("continued")
      } finally {
        next.mockRestore()
      }
    }))))
  it.effect("cancels a discarded handoff while the successor is being allocated", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const opening = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let runs = 0
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, () => Effect.sync(() => String(++runs)))
      const next = vi.spyOn(Round, "next").mockReturnValueOnce(Effect.gen(function*() {
        yield* Deferred.succeed(opening, undefined)
        yield* Deferred.await(release)
        return { executionId: "cancelled-next", round: { lineageId: "cancel", ordinal: 1 } }
      }))
      try {
        yield* start(rt, "cancel")
        yield* Deferred.await(opening)
        yield* rt.interrupt(root, "cancel")
        yield* Deferred.succeed(release, undefined)
        const result = yield* waitFor(rt, "cancel", "Complete")
        expect(result._tag === "Complete" && Exit.isFailure(result.exit)).toBe(true)
        expect((yield* Effect.flip(rt.poll(child, "cancelled-next"))).code).toBe("execution_not_found")
        expect(runs).toBe(0)
      } finally {
        next.mockRestore()
      }
    }))))
})
