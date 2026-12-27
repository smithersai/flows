import { DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Exit, Option, Schema } from "effect"
import { FlowEngine } from "../src/index.ts"

export const declaration = (name: string) =>
  Flow.make("memory-cases/" + name, {
    payload: {},
    success: Schema.String,
    body: () => Node.succeed("unused")
  })
export const root = declaration("root")
export const child = declaration("child")
export const gate = DurableDeferred.make("first", { success: Schema.String })
export const second = DurableDeferred.make("second", { success: Schema.String })
export type Runtime = FlowRuntime.FlowRuntime["Service"]
export const start = (rt: Runtime, executionId: string, flow = root) =>
  rt.execute(flow, { executionId, payload: {}, discard: true })
export const finish = (rt: Runtime, executionId: string, d = gate, value = "ready", flow = root) =>
  rt.deferredDone(d, { flowName: flow._tag, executionId, deferredName: d.name, exit: Exit.succeed(value) })
export const waitFor = (rt: Runtime, id: string, tag: "Complete" | "Suspended" | "Handoff", flow = root) =>
  Effect.gen(function*() {
    for (let i = 0; i < 200; i++) {
      const result = yield* rt.poll(flow, id)
      if (Option.isSome(result) && result.value._tag === tag) return result.value
      yield* Effect.yieldNow
    }
    throw new Error(id + " did not reach " + tag)
  })
export const handoff = Effect.gen(function*() {
  const current = yield* FlowRuntime.FlowInstance
  current.handoff = new Flow.Handoff({ flow: child._tag, payload: {} })
  return "unused"
})
export const answer = (result: Flow.Result<unknown, unknown>) =>
  result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value
export const memory = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(Effect.scoped, Effect.provide(FlowEngine.layerMemory))
