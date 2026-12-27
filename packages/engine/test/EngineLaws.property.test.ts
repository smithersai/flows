import { Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Exit, Option, Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import { describe, expect, it } from "vitest"
import { FlowEngine, FlowProxy } from "../src/index.ts"
import { finish, gate, memory, root } from "./memoryCases.ts"

const params = { seed: Number(process.env.FC_SEED ?? 20261227), numRuns: Number(process.env.FC_NUM_RUNS ?? 64) }
const text = fc.string({ maxLength: 32 })
const inputs = fc.array(fc.record({ id: fc.integer({ min: 0, max: 5 }), value: text }), { maxLength: 16 })
const echo = Flow.make("generated/echo", {
  payload: { text: Schema.String },
  success: Schema.String,
  body: (p) => Node.succeed(p.text)
})

describe("Generated execution histories", () => {
  it("shares one registered handler result per execution id across arbitrary payload updates", async () => {
    await fc.assert(
      fc.asyncProperty(inputs, async (rows) => {
        await Effect.runPromise(memory(Effect.gen(function*() {
          const rt = yield* FlowRuntime.FlowRuntime
          const expected = new Map<string, string>()
          let calls = 0
          yield* rt.register(echo, (p) => {
            calls++
            return Effect.succeed(p.text)
          })
          for (const row of rows) {
            const id = "run/" + row.id
            if (!expected.has(id)) expected.set(id, row.value)
            expect(yield* rt.execute(echo, { executionId: id, payload: { text: row.value } })).toBe(expected.get(id))
          }
          expect(calls).toBe(expected.size)
        })))
      }),
      params
    )
  })
  it("preserves the first completion independently for each generated execution", async () => {
    await fc.assert(
      fc.asyncProperty(inputs, async (rows) => {
        await Effect.runPromise(memory(Effect.gen(function*() {
          const rt = yield* FlowRuntime.FlowRuntime
          for (const row of rows) yield* finish(rt, "run/" + row.id, gate, row.value)
          for (let id = 0; id < 6; id++) {
            const expected = rows.find((r) => r.id === id)?.value
            const instance = FlowEngine.makeInstance(root, "run/" + id)
            const result = yield* rt.deferredResult(gate).pipe(
              Effect.provideService(FlowRuntime.FlowInstance, instance)
            )
            expect(Option.isSome(result)).toBe(expected !== undefined)
            if (Option.isSome(result)) expect(Exit.isSuccess(result.value) && result.value.value).toBe(expected)
          }
        })))
      }),
      params
    )
  })
  it("round-trips user text and caller ids through RPC request codecs", () => {
    const rpc = FlowProxy.toRpcGroup([echo]).requests.get(echo._tag)!
    const codec = Schema.fromJsonString(rpc.payloadSchema)
    const encode = Schema.encodeUnknownSync(codec)
    const decode = Schema.decodeUnknownSync(codec)
    fc.assert(
      fc.property(text, text, (value, executionId) => {
        const data = { payload: { text: value }, executionId }
        expect(decode(encode(data))).toEqual(data)
      }),
      params
    )
  })
  it("keeps HTTP operation routing aligned with each generated declaration", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 999999 }), fc.boolean(), (id, upper) => {
        const name = (upper ? "Records/V" : "records/v") + id + "/Add-Entry"
        const flow = Flow.make(name, { payload: {}, success: Schema.String, body: () => Node.succeed("ok") })
        const api = FlowProxy.toHttpApiGroup("records", [flow])
        const routes = Object.values(api.endpoints).map((endpoint) => endpoint.path)
        const base = "/records/v" + id + "/add-entry"
        expect(routes.sort()).toEqual([base, base + "/discard", base + "/resume"])
      }),
      params
    )
  })
  it("allocates the same per-site positions after replay with independent background dispatches", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(text, fc.nat({ max: 3 })), { maxLength: 40 }), (rows) => {
        const first = FlowEngine.makeInstance(root, "warm")
        const replay = FlowEngine.makeInstance(root, "warm")
        for (const [name, noise] of rows) {
          const site = "work/" + name
          for (let i = 0; i < noise; i++) replay.actionState.nextOrdinal("background/" + name)
          expect(replay.actionState.nextOrdinal(site)).toBe(first.actionState.nextOrdinal(site))
        }
      }),
      params
    )
  })
})
