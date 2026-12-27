import { Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import { bench } from "vitest"
import { FlowEngine, FlowProxy } from "../src/index.ts"
import { finish, gate, memory, root } from "./memoryCases.ts"

const budget = { time: 200, warmupTime: 50, throws: true }
const flows = [
  root,
  ...Array.from({ length: 15 }, (_, i) =>
    Flow.make("bench/item-" + i, {
      payload: { name: Schema.String },
      success: Schema.String,
      body: (input) => Node.succeed(input.name)
    }))
] as const
const ids = Array.from({ length: 24 }, (_, i) => "report-" + i)
const single = memory(Effect.gen(function*() {
  const rt = yield* FlowRuntime.FlowRuntime
  yield* rt.register(root, (_, id) => Effect.succeed(id))
  yield* rt.execute(root, { executionId: "one", payload: {} })
}))
const joined = memory(Effect.gen(function*() {
  const rt = yield* FlowRuntime.FlowRuntime
  yield* rt.register(root, (_, id) => Effect.succeed(id))
  const execute = rt.execute(root, { executionId: "shared", payload: {} })
  yield* execute
  for (const _id of ids) yield* execute
}))
const concurrent = memory(Effect.gen(function*() {
  const rt = yield* FlowRuntime.FlowRuntime
  yield* rt.register(root, (_, id) => Effect.succeed(id))
  yield* Effect.forEach(ids, (executionId) => rt.execute(root, { executionId, payload: {} }), {
    concurrency: 4,
    discard: true
  })
}))
const recorded = memory(Effect.gen(function*() {
  const rt = yield* FlowRuntime.FlowRuntime
  for (const id of ids) {
    yield* finish(rt, id)
    yield* rt.deferredResult(gate).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, FlowEngine.makeInstance(root, id))
    )
  }
}))

bench("Build RPC operations for 16 declarations", () => {
  FlowProxy.toRpcGroup(flows)
}, budget)
bench("Build HTTP projections for 16 declarations", () => {
  FlowProxy.toHttpApiGroup("bench", flows)
}, budget)
bench("Open a memory layer and run one registered flow", async () => {
  await Effect.runPromise(single)
}, budget)
bench("Join 24 calls to a settled run", async () => {
  await Effect.runPromise(joined)
}, budget)
bench("Execute 24 independent runs with four workers", async () => {
  await Effect.runPromise(concurrent)
}, budget)
bench("Record and decode 24 durable completions in memory", async () => {
  await Effect.runPromise(recorded)
}, budget)
