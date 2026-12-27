import { describe, expect, it } from "@effect/vitest"
import { Action, DurableDeferred, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Exit, Layer, Schema } from "effect"
import { RpcTest } from "effect/unstable/rpc"
import { FlowEngine, FlowProxy, FlowProxyServer } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"
import { answer, child, finish, gate, handoff, memory, root, start, waitFor } from "./memoryCases.ts"

const apiRoot = Flow.make("memory-cases/root", {
  payload: {},
  success: Schema.String,
  body: () => Node.succeed("unused")
})
const flows = [apiRoot] as const
const clients = RpcTest.makeClient(FlowProxy.toRpcGroup(flows))
const methods = FlowProxyServer.layerRpcHandlers(flows)
const serve = <A, E, R>(program: Effect.Effect<A, E, R>) => memory(program.pipe(Effect.provide(methods)))
const request = { payload: {}, executionId: "document" }

describe("RPC to memory engine", () => {
  it.effect("executes a multi-flow handoff through one request", () =>
    withCrypto(serve(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, () => Effect.succeed("published"))
      const client = yield* clients
      expect(yield* client[apiRoot._tag](request)).toBe("published")
      expect(yield* waitFor(rt, "document", "Handoff")).toMatchObject({ flow: child._tag })
    }))))
  it.effect("attaches an RPC caller to an already completed local run", () =>
    withCrypto(serve(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let calls = 0
      yield* rt.register(root, () => Effect.sync(() => String(++calls)))
      expect(yield* rt.execute(root, request)).toBe("1")
      const client = yield* clients
      expect(yield* client[apiRoot._tag](request)).toBe("1")
      expect(calls).toBe(1)
    }))))
  it.effect("joins a detached RPC request after a local approval arrives", () =>
    withCrypto(serve(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => DurableDeferred.await(gate))
      const client = yield* clients
      yield* client["memory-cases/rootDiscard"](request)
      yield* waitFor(rt, "document", "Suspended")
      yield* finish(rt, "document", gate, "approved")
      yield* waitFor(rt, "document", "Complete")
      expect(yield* client[apiRoot._tag](request)).toBe("approved")
    }))))
  it.effect("resumes a locally parked body through the generated RPC endpoint", () =>
    withCrypto(serve(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let tries = 0
      yield* rt.register(root, () =>
        Effect.gen(function*() {
          if (++tries === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          return "second drive"
        }))
      yield* start(rt, "document")
      yield* waitFor(rt, "document", "Suspended")
      const client = yield* clients
      yield* client["memory-cases/rootResume"]({ executionId: "document" })
      expect(answer(yield* waitFor(rt, "document", "Complete"))).toBe("second drive")
    }))))
})

const load = Action.make("journey/load", { payload: { name: Schema.String }, success: Schema.String })
const save = Action.make("journey/save", {
  payload: { text: Schema.String },
  success: Schema.String,
  error: Schema.String
})
const pipeline = Flow.make("journey/edit", {
  payload: { name: Schema.String },
  success: Schema.String,
  error: Schema.String,
  body: ({ name }) =>
    load.call({ name }).pipe(Node.andThen((text) => save.call({ text })), Node.map((value) => value.toUpperCase()))
})
const wire = (saveText: (text: string) => Effect.Effect<string, string>) => {
  const events: string[] = []
  const layer = Layer.mergeAll(
    load.toLayer(({ name }) =>
      Effect.sync(() => {
        events.push("read " + name)
        return "draft " + name
      })
    ),
    save.toLayer(({ text }) =>
      Effect.suspend(() => {
        events.push("write " + text)
        return saveText(text)
      })
    ),
    Interpreter.layer(pipeline)
  ).pipe(Layer.provideMerge(Action.layerImplementations), Layer.provideMerge(FlowEngine.layerMemory))
  return { events, layer: FlowProxyServer.layerRpcHandlers([pipeline]).pipe(Layer.provideMerge(layer)) }
}
const editClient = RpcTest.makeClient(FlowProxy.toRpcGroup([pipeline]))
const edit = { payload: { name: "notes" }, executionId: "edit" }

describe("Interpreted RPC workflows", () => {
  it.effect("feeds one action's output into a second action before mapping the response", () => {
    const { layer, events } = wire((text) => Effect.succeed("saved " + text))
    return withCrypto(
      Effect.gen(function*() {
        const client = yield* editClient
        expect(yield* client["journey/edit"](edit)).toBe("SAVED DRAFT NOTES")
        expect(events).toEqual(["read notes", "write draft notes"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    )
  })
  it.effect("replays a failed second step to an RPC retry without repeating either action", () => {
    const { layer, events } = wire(() => Effect.fail("conflict"))
    return withCrypto(
      Effect.gen(function*() {
        const client = yield* editClient
        for (let i = 0; i < 2; i++) {
          const exit = yield* Effect.exit(client["journey/edit"](edit))
          expect(Exit.isFailure(exit) && exit.cause.toString()).toContain("conflict")
        }
        expect(events).toEqual(["read notes", "write draft notes"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    )
  })
  it.effect("keeps the first request payload for a rejoined RPC execution", () => {
    const { layer, events } = wire((text) => Effect.succeed(text))
    return withCrypto(
      Effect.gen(function*() {
        const client = yield* editClient
        yield* client["journey/edit"](edit)
        const response = yield* client["journey/edit"]({ ...edit, payload: { name: "amended" } })
        expect(response).toBe("DRAFT NOTES")
        expect(events).toEqual(["read notes", "write draft notes"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    )
  })
  it.effect("allows a fresh execution to recover from a previous write error", () => {
    const { layer, events } = wire((text) => text.endsWith("notes") ? Effect.fail("conflict") : Effect.succeed(text))
    return withCrypto(
      Effect.gen(function*() {
        const client = yield* editClient
        expect(Exit.isFailure(yield* Effect.exit(client["journey/edit"](edit)))).toBe(true)
        const response = yield* client["journey/edit"]({ payload: { name: "revised" }, executionId: "new" })
        expect(response).toBe("DRAFT REVISED")
        expect(events).toEqual(["read notes", "write draft notes", "read revised", "write draft revised"])
      }).pipe(Effect.provide(layer), Effect.scoped)
    )
  })
})
