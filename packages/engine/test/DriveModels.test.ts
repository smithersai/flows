import { describe, expect, it } from "@effect/vitest"
import { DurableDeferred, FlowRuntime } from "@smthrs/flow"
import { Effect, Exit, Option, Scope } from "effect"
import { FlowEngine } from "../src/index.ts"
import { answer, finish, gate, memory, root, second, start, waitFor } from "./memoryCases.ts"

// Enumerate every bounded trace, including repeated actions and all prefixes
// through the assertions made after each transition.
const traces = <A>(alphabet: ReadonlyArray<A>, depth: number): A[][] => {
  let paths: A[][] = [[]]
  for (let i = 0; i < depth; i++) paths = paths.flatMap((path) => alphabet.map((symbol) => [...path, symbol]))
  return paths
}

describe("Bounded memory engine models", () => {
  it.effect("matches the first delivery for every four-event trace across two independent waits", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const choices = [gate, second].flatMap((wait) => ["a", "b"].map((value) => ({ wait, value })))
      for (const [n, trace] of traces(choices, 4).entries()) {
        const id = "delivery-" + n
        const model = new Map<string, string>()
        const instance = FlowEngine.makeInstance(root, id)
        for (const { wait, value } of trace) {
          if (!model.has(wait.name)) model.set(wait.name, value)
          yield* finish(rt, id, wait, value)
        }
        for (const wait of [gate, second]) {
          const result = yield* rt.deferredResult(wait).pipe(Effect.provideService(FlowRuntime.FlowInstance, instance))
          expect(Option.isSome(result)).toBe(model.has(wait.name))
          if (Option.isSome(result)) expect(yield* result.value).toBe(model.get(wait.name))
        }
      }
    })))
  it.effect("keeps a terminal decision stable over all three-step resume, resolve and cancel sequences", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => DurableDeferred.await(gate))
      for (const [n, path] of traces(["resume", "resolve", "cancel"] as const, 3).entries()) {
        const id = "parked-" + n
        yield* start(rt, id)
        yield* waitFor(rt, id, "Suspended")
        let model: "parked" | "resolve" | "cancel" = "parked"
        for (const action of path) {
          if (action === "resume") yield* rt.resume(root, id)
          else if (action === "resolve") yield* finish(rt, id)
          else yield* rt.interrupt(root, id)
          if (model === "parked" && action !== "resume") model = action
          const result = yield* waitFor(rt, id, model === "parked" ? "Suspended" : "Complete")
          if (model === "resolve") expect(answer(result)).toBe("ready")
          if (model === "cancel") expect(result._tag === "Complete" && Exit.isFailure(result.exit)).toBe(true)
        }
      }
    })))
  it.effect("chooses the newest surviving handler for every subset of three registrations", () =>
    memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      for (let mask = 0; mask < 8; mask++) {
        const scopes = [yield* Scope.make(), yield* Scope.make(), yield* Scope.make()]
        try {
          for (const [i, scope] of scopes.entries()) {
            yield* rt.register(root, () => Effect.succeed(String(i))).pipe(Effect.provideService(Scope.Scope, scope))
          }
          for (const [i, scope] of scopes.entries()) if (!(mask & (1 << i))) yield* Scope.close(scope, Exit.void)
          const call = rt.execute(root, { payload: {}, executionId: "mask-" + mask })
          if (!mask) expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true)
          else expect(yield* call).toBe(String(Math.floor(Math.log2(mask))))
        } finally {
          for (const scope of scopes) yield* Scope.close(scope, Exit.void)
        }
      }
    })))
  it("allocates independent ordinals for all six-dispatch sequences on three sites", () => {
    for (const path of traces(["edit", "save", "load"], 6)) {
      const instance = FlowEngine.makeInstance(root, "allocation")
      for (const [index, site] of path.entries()) {
        const rank = path.slice(0, index + 1).filter((name) => name === site).length
        expect(instance.actionState.nextOrdinal(site)).toBe(rank)
      }
    }
  })
})
