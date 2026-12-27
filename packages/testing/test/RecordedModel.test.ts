import { Effect, Stream } from "effect"
import { describe, expect, it } from "vitest"
import * as Fixture from "../src/Fixture.ts"
import { type ModelEventLike, ModelLike, type ModelRequestLike } from "../src/ModelLike.ts"
import * as RecordedModel from "../src/RecordedModel.ts"
import { ReplayHarnessMismatchError, UnscriptedModelError } from "../src/TestingError.ts"

const request = (text: string, parameters: Record<string, unknown> = {}): ModelRequestLike => ({
  modelId: "fixture",
  system: [{ type: "text", text: "Be concise" }],
  messages: [
    { role: "user", content: [{ type: "text", text }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", text: "lookup", signature: "s" },
        { type: "text", text: "Checking" },
        { type: "tool-call", id: "1", name: "search", arguments: "{}" }
      ],
      stopReason: "tool-calls"
    },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "1", content: "ok", addedToolNames: [] }]
    }
  ],
  tools: [{ name: "search", description: "Lookup", parameters }],
  params: { maxTokens: 50 }
})

const call = (text: string): Fixture.RecordedCall => ({
  model: "fixture",
  request: request(text),
  events: [
    { type: "text-start", id: "out" },
    { type: "text-delta", id: "out", text },
    { type: "text-end", id: "out" }
  ]
})

describe("recorded requests", () => {
  it("normalizes nested object order without discarding array order", () => {
    const digest = (parameters: Record<string, unknown>) => Fixture.canonicalRequestDigest(request("query", parameters))
    for (let n = 0; n < 32; n++) {
      const pair = { enabled: n % 2 === 0, n }
      const reversed = { n, enabled: pair.enabled }
      const original = digest({ key: [pair, null], alias: pair })
      expect(digest({ alias: reversed, key: [reversed, null] })).toBe(original)
      expect(digest({ alias: reversed, key: [null, reversed] })).not.toBe(original)
    }
  })

  it("rejects invalid values and cycles without rejecting repeated references", () => {
    const cycle: Array<unknown> = []
    cycle.push(cycle)
    const object: Record<string, unknown> = {}
    object.self = object
    for (const value of [NaN, Infinity, undefined, 1n, new Date(0), { [Symbol()]: 1 }, cycle, object]) {
      expect(() => Fixture.canonicalRequestDigest(request("query", { value }))).toThrow(TypeError)
    }
  })

  it("delivers the recorded prefix before the terminal failure", async () => {
    const failure = { code: "transport", message: "interrupted" } as const
    const first = call("partial")
    const fixture = await Effect.runPromise(Fixture.decode({ calls: [{ ...first, failure }] }))
    const seen: Array<ModelEventLike> = []
    const error = await Effect.runPromise(
      Effect.gen(function*() {
        const model = yield* ModelLike
        const controller = yield* RecordedModel.RecordedModel
        const result = yield* model.stream(first.request).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              seen.push(event)
            })
          ),
          Effect.flip
        )
        expect(yield* controller.unconsumed()).toEqual([])
        return result
      }).pipe(Effect.provide(RecordedModel.layer(fixture)))
    )
    expect(error).toEqual(failure)
    expect(seen).toEqual(first.events)
  })

  it("keeps calls available after a strict order or model mismatch", async () => {
    const first = call("one")
    const second = call("two")
    const replay = await Effect.runPromise(RecordedModel.make({ calls: [first, second] }, { strictRequestOrder: true }))
    const read = (input: ModelRequestLike) => Stream.runCollect(replay.model.stream(input))
    expect(await Effect.runPromise(Effect.flip(read(second.request)))).toBeInstanceOf(UnscriptedModelError)
    expect(await Effect.runPromise(Effect.flip(read({ ...first.request, modelId: "other" })))).toBeInstanceOf(
      ReplayHarnessMismatchError
    )
    expect(await Effect.runPromise(replay.controller.unconsumed())).toEqual([first, second])
    expect(await Effect.runPromise(read(first.request))).toEqual(first.events)
    expect(await Effect.runPromise(read(second.request))).toEqual(second.events)
    expect(await Effect.runPromise(Effect.flip(read(first.request)))).toBeInstanceOf(UnscriptedModelError)
  })

  it("claims the requested model first among identical unordered request shapes", async () => {
    const first = call("same")
    const second = { ...first, model: "second", request: { ...first.request, modelId: "second" } }
    const replay = await Effect.runPromise(RecordedModel.make({ calls: [first, second] }))
    const read = (input: ModelRequestLike) => Stream.runCollect(replay.model.stream(input))
    const mismatch = await Effect.runPromise(Effect.flip(read({ ...first.request, modelId: "missing" })))
    expect(mismatch).toBeInstanceOf(ReplayHarnessMismatchError)
    await Effect.runPromise(read(second.request))
    expect(await Effect.runPromise(replay.controller.unconsumed())).toEqual([first])
    await Effect.runPromise(read(first.request))
    expect(await Effect.runPromise(replay.controller.unconsumed())).toEqual([])
  })

  it("claims each scripted response exactly once when identical requests race", async () => {
    const first = call("same")
    const replay = await Effect.runPromise(RecordedModel.scripted(first))
    const attempts = Array.from(
      { length: 16 },
      () => Effect.exit(Stream.runCollect(replay.model.stream(first.request)))
    )
    const results = await Effect.runPromise(Effect.all(attempts, { concurrency: "unbounded" }))
    expect(results.filter((exit) => exit._tag === "Success")).toHaveLength(1)
    expect(await Effect.runPromise(replay.controller.unconsumed())).toEqual([])
  })
})
