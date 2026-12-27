import { expect, it } from "@effect/vitest"
import { DurableDeferred, FlowRuntime } from "@smthrs/flow"
import { Effect } from "effect"
import { vi } from "vitest"
import { withCrypto } from "./Crypto.ts"
import { answer, child, finish, gate, memory, root, start, waitFor } from "./memoryCases.ts"

// Install a one-shot scheduling point immediately after a real child join.
// The child can then complete its new drive before the parent has recorded
// the wait on the previous one. No wall-clock races or synthetic exits.
const schedule = vi.hoisted(() => ({ afterJoin: undefined as Effect.Effect<void> | undefined }))
vi.mock("effect/Fiber", async (importOriginal) => {
  const fiber = await importOriginal<typeof import("effect/Fiber")>()
  return {
    ...fiber,
    join: <A, E>(target: import("effect/Fiber").Fiber<A, E>) =>
      Effect.tap(fiber.join(target), (value) => {
        if (
          typeof value !== "object" || value === null || !("_tag" in value) || value._tag !== "Suspended"
        ) return Effect.void
        const pending = schedule.afterJoin
        schedule.afterJoin = undefined
        return pending ?? Effect.void
      })
  }
})

it.effect("replays a parent if a child completes between its suspended join and wait registration", () =>
  withCrypto(memory(Effect.gen(function*() {
    const rt = yield* FlowRuntime.FlowRuntime
    let parents = 0
    let children = 0
    yield* rt.register(child, () =>
      Effect.gen(function*() {
        children++
        return yield* DurableDeferred.await(gate)
      }))
    yield* rt.register(root, () =>
      Effect.gen(function*() {
        parents++
        return yield* Effect.orDie(child.execute({}, { executionId: "child" }))
      }))
    schedule.afterJoin = Effect.gen(function*() {
      yield* finish(rt, "child", gate, "settled", child)
      yield* waitFor(rt, "child", "Complete", child)
    }).pipe(Effect.orDie)
    try {
      yield* start(rt, "parent")
      expect(answer(yield* waitFor(rt, "parent", "Complete"))).toBe("settled")
      expect(parents).toBe(2)
      expect(children).toBe(2)
    } finally {
      schedule.afterJoin = undefined
    }
  }))))
