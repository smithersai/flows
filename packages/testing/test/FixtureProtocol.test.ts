import { Effect, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { decode, type RecordedCall } from "../src/Fixture.ts"
import type { ModelRequestLike } from "../src/ModelLike.ts"
import { make, type Replay, scripted } from "../src/RecordedModel.ts"
import { UnscriptedModelError } from "../src/TestingError.ts"

const request: ModelRequestLike = { modelId: "local", system: [], messages: [], params: {}, tools: [] }
const call: RecordedCall = { model: "local", request, events: [{ type: "text-delta", id: "1", text: "hello" }] }
const tool = { name: "find", description: "Lookup", parameters: { type: "object" } }
const accept = (patch: Record<string, unknown>) => {
  const fixture = { calls: [{ ...call, ...patch }] }
  expect(Effect.runSync(decode(fixture))).toEqual(fixture)
}
const reject = (patch: Record<string, unknown>) => {
  const error = Effect.runSync(Effect.flip(decode({ calls: [call, { ...call, ...patch }] })))
  expect(error._tag).toBe("SchemaError")
}
const invalidRequest = (patch: Record<string, unknown>) => reject({ request: { ...request, ...patch } })
const read = (replay: Replay, input = request) => Stream.runCollect(replay.model.stream(input))
const run = Effect.runPromise

describe("Recorded fixture protocol", () => {
  it("decodes an empty recording", () => {
    expect(Effect.runSync(decode({ calls: [] }))).toEqual({ calls: [] })
  })
  it("requires system instructions as text parts", () => {
    invalidRequest({ system: ["Be concise"] })
  })
  it("does not accept assistant content in user messages", () => {
    invalidRequest({ messages: [{ role: "user", content: [{ type: "thinking", text: "draft" }] }] })
  })
  it("requires a stop reason on completed assistant history", () => {
    invalidRequest({ messages: [{ role: "assistant", content: [] }] })
  })
  it("retains response and item references on an assistant tool turn", () => {
    accept({
      request: {
        ...request,
        messages: [{
          role: "assistant",
          content: [{ type: "tool-call", name: "find", arguments: "{}", id: "call" }],
          stopReason: "tool-calls",
          responseId: "response",
          itemIds: ["one", "two"]
        }]
      }
    })
  })
  it("requires stringified arguments for historical calls", () => {
    invalidRequest({
      messages: [{
        role: "assistant",
        content: [{ type: "tool-call", name: "find", arguments: {}, id: "call" }],
        stopReason: "tool-calls"
      }]
    })
  })
  it("preserves newly available tool names on a tool result", () => {
    accept({
      request: {
        ...request,
        messages: [{
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call", content: "ready", addedToolNames: ["find", "list"] }]
        }]
      }
    })
  })
  it("requires a reference to the originating call for each tool result", () => {
    invalidRequest({
      messages: [{ role: "tool", content: [{ type: "tool-result", content: "ready", addedToolNames: [] }] }]
    })
  })
  it("keeps loader flags and nested parameter schemas", () => {
    accept({
      request: {
        ...request,
        tools: [{
          ...tool,
          deferred: false,
          loader: true,
          parameters: { properties: { name: { enum: ["a", "b", null] } } }
        }]
      }
    })
  })
  it("rejects tools without an object parameter schema", () => {
    invalidRequest({ tools: [{ ...tool, parameters: "{}" }] })
  })
  it("preserves zero sampling controls and explicit reasoning settings", () => {
    accept({
      request: {
        ...request,
        params: {
          temperature: 0,
          topK: 0,
          topP: 0,
          maxTokens: 64,
          thinkingBudget: 0,
          stopSequences: ["end"],
          reasoningEffort: "xhigh"
        }
      }
    })
  })
  it("rejects unsupported reasoning effort values", () => {
    invalidRequest({ params: { reasoningEffort: "automatic" } })
  })
  it("validates each stop sequence independently", () => {
    invalidRequest({ params: { stopSequences: ["end", 1] } })
  })
  it("retains streaming reasoning boundaries", () => {
    accept({
      events: [
        { type: "thinking-start", id: "a", signature: "s" },
        { type: "thinking-delta", id: "a", text: "check" },
        { type: "thinking-end", id: "a" }
      ]
    })
  })
  it("permits a tool stream to end with or without a final argument bundle", () => {
    accept({
      events: [
        { type: "tool-call-start", id: "a", name: "find" },
        { type: "tool-call-delta", id: "a", arguments: "{}" },
        { type: "tool-call-end", id: "a" },
        { type: "tool-call-start", id: "b", name: "list" },
        { type: "tool-call-end", id: "b", arguments: "{}" }
      ]
    })
  })
  it("retains cache and reasoning accounting independently of token totals", () => {
    accept({
      events: [{
        type: "usage",
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 18,
        reasoningTokens: 3,
        cachedInputTokens: 8,
        cacheWriteTokens: 2
      }]
    })
  })
  it("rejects text deltas with no stream identifier", () => {
    reject({ events: [{ type: "text-delta", text: "hello" }] })
  })
  it("rejects unknown settlement categories", () => {
    reject({ events: [{ type: "settle", stopReason: "done" }] })
  })
  it("preserves rate-limit retry metadata with a partial response", () => {
    accept({
      failure: {
        code: "rate_limited",
        message: "wait",
        retryAfterMillis: 2000,
        resetAtEpochMillis: 3000,
        resetSource: "header",
        providerCode: "busy",
        requestId: "r",
        httpStatus: 429
      }
    })
  })
  it("requires failures to use the model error vocabulary", () => {
    reject({ failure: { message: "oops", code: "not_a_provider_code" } })
  })
})

describe("Offline response consumption", () => {
  it("does not claim a response until stream evaluation", async () => {
    const replay = await run(scripted(call))
    const task = read(replay)
    expect(await run(replay.controller.unconsumed())).toEqual([call])
    expect(await run(task)).toEqual(call.events)
  })
  it("selects consecutive replies for repeated execution of one stream", async () => {
    const second: RecordedCall = { ...call, events: [{ type: "settle", stopReason: "stop" }] }
    const task = read(await run(scripted(call, second)))
    expect(await run(task)).toEqual(call.events)
    expect(await run(task)).toEqual(second.events)
  })
  it("consumes a successful recording without any events", async () => {
    const replay = await run(scripted({ ...call, events: [] }))
    expect(await run(read(replay))).toEqual([])
    expect(await run(replay.controller.unconsumed())).toEqual([])
  })
  it("claims the entire recording even when the subscriber stops early", async () => {
    const replay = await run(scripted({ ...call, events: [...call.events, { type: "settle", stopReason: "stop" }] }))
    expect(await run(Stream.runCollect(Stream.take(replay.model.stream(request), 1)))).toEqual(call.events)
    expect(await run(replay.controller.unconsumed())).toEqual([])
  })
  it("keeps separately created controllers independent over the same fixture", async () => {
    const build = make({ calls: [call] })
    const first = await run(build)
    const second = await run(build)
    await run(read(first))
    expect(await run(second.controller.unconsumed())).toEqual([call])
  })
  it("preserves the original request in an unscripted failure without consuming nearby calls", async () => {
    const replay = await run(scripted(call))
    const other = { ...request, params: { temperature: 0 } }
    const error = await run(Effect.flip(read(replay, other)))
    expect(error).toBeInstanceOf(UnscriptedModelError)
    expect(error).toMatchObject({ request: other })
    expect(await run(replay.controller.unconsumed())).toEqual([call])
  })
  it("keeps unconsumed calls in fixture order across out-of-order selections", async () => {
    const withLimit = (maxTokens: number) => ({ ...call, request: { ...request, params: { maxTokens } } })
    const replay = await run(scripted(withLimit(1), withLimit(2), withLimit(3)))
    const snapshot = await run(replay.controller.unconsumed())
    await run(read(replay, withLimit(2).request))
    expect(await run(replay.controller.unconsumed())).toEqual([withLimit(1), withLimit(3)])
    expect(snapshot).toHaveLength(3)
  })
  it("advances strict order past an immediate provider failure", async () => {
    const failure = { code: "transport", message: "retry" } as const
    const replay = await run(make({ calls: [{ ...call, events: [], failure }, call] }, { strictRequestOrder: true }))
    expect(await run(Effect.flip(read(replay)))).toEqual(failure)
    expect(await run(read(replay))).toEqual(call.events)
  })
})
