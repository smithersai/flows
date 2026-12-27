import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Context, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { FlowProxy } from "../src/index.ts"

const marker = Context.Service<{ readonly _: "Source" }, string>("proxy-contract/source")
const create = Flow.make("Docs/CreateItem", {
  payload: {
    title: Schema.NonEmptyString,
    priority: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)))
  },
  success: Schema.Struct({ id: Schema.String }),
  error: Schema.Struct({ problem: Schema.Literal("duplicate") }),
  body: () => Node.succeed({ id: "item" })
}).annotate(marker, "create")
const list = Flow.make("Docs/List-Items", {
  payload: { limit: Schema.Int },
  success: Schema.Array(Schema.String),
  body: () => Node.succeed(["item"])
}).annotate(marker, "list")
const flows = [create, list] as const
const group = FlowProxy.toRpcGroup(flows)
const execute = group.requests.get("Docs/CreateItem")!
const discard = group.requests.get("Docs/CreateItemDiscard")!
const resume = group.requests.get("Docs/CreateItemResume")!
const payload = { title: "Draft", priority: 2 }
const decode = Schema.decodeUnknownResult(execute.payloadSchema)
const http = FlowProxy.toHttpApiGroup("docs", flows)
const endpoints = http.endpoints as Record<
  string,
  { readonly method: string; readonly path: string; readonly annotations: Context.Context<never> }
>
const annotation = (ctx: Context.Context<never>) => Context.get(ctx, marker as never)

describe("Generated request contracts", () => {
  it("builds a distinct execute, discard and resume method for both declarations", () => {
    expect([...group.requests.keys()].sort()).toEqual(
      flows.flatMap((f) => [f._tag, f._tag + "Discard", f._tag + "Resume"]).sort()
    )
  })
  it("applies the RPC prefix to all operations without changing the original group", () => {
    const prefixed = FlowProxy.toRpcGroup(flows, { prefix: "v2." })
    expect([...prefixed.requests.keys()].sort()).toEqual([...group.requests.keys()].map((k) => "v2." + k).sort())
    expect(group.requests.has(create._tag)).toBe(true)
  })
  it("lets the server choose an execution id when absent", () => {
    expect(Schema.decodeUnknownSync(execute.payloadSchema)({ payload })).toMatchObject({ payload })
  })
  it("reuses nested decoding defaults in both execution envelopes", () => {
    for (const rpc of [execute, discard]) {
      expect(Schema.decodeUnknownSync(rpc.payloadSchema)({ payload: { title: "Doc" } })).toMatchObject({
        payload: { title: "Doc", priority: 1 }
      })
    }
  })
  it("preserves explicit zero instead of replacing it with the payload default", () => {
    expect(Schema.decodeUnknownSync(discard.payloadSchema)({ payload: { title: "Doc", priority: 0 } })).toMatchObject({
      payload: { priority: 0 }
    })
  })
  it("requires the wire payload envelope even for valid bare input", () => {
    expect(decode(payload)._tag).toBe("Failure")
  })
  it("checks nonempty field constraints in discard mode", () => {
    expect(Schema.decodeUnknownResult(discard.payloadSchema)({ payload: { ...payload, title: "" } })._tag).toBe(
      "Failure"
    )
  })
  it("rejects a non-string caller execution id", () => {
    expect(decode({ payload, executionId: 3 })._tag).toBe("Failure")
  })
  it("accepts a resume without a flow body payload", () => {
    expect(Schema.decodeUnknownSync(resume.payloadSchema)({ executionId: "work" })).toEqual({ executionId: "work" })
  })
  it("does not accept a new execution request as an id-less resume", () => {
    expect(Schema.decodeUnknownResult(resume.payloadSchema)({ payload })._tag).toBe("Failure")
  })
  it("keeps per-flow payload schemas separate in a shared group", () => {
    const rpc = group.requests.get("Docs/List-Items")!
    expect(Schema.decodeUnknownResult(rpc.payloadSchema)({ payload })._tag).toBe("Failure")
    expect(Schema.decodeUnknownResult(rpc.payloadSchema)({ payload: { limit: 2 } })._tag).toBe("Success")
  })
  it("preserves a structured success contract distinct from the sibling response", () => {
    expect(Schema.decodeUnknownSync(execute.successSchema)({ id: "doc" })).toEqual({ id: "doc" })
    expect(Schema.decodeUnknownResult(execute.successSchema)(["doc"])._tag).toBe("Failure")
  })
  it("keeps the declared error discriminator narrow", () => {
    expect(Schema.decodeUnknownResult(execute.errorSchema)({ problem: "missing" })._tag).toBe("Failure")
    expect(Schema.decodeUnknownSync(execute.errorSchema)({ problem: "duplicate" })).toEqual({ problem: "duplicate" })
  })
  it("keeps per-flow annotations on all RPC operations", () => {
    for (const [name, rpc] of group.requests) {
      expect(annotation(rpc.annotations)).toBe(name.startsWith(create._tag) ? "create" : "list")
    }
  })
})

describe("HTTP projections", () => {
  it("uses POST for every control operation", () => {
    expect(Object.values(endpoints).map((e) => e.method)).toEqual(Array(6).fill("POST"))
  })
  it("preserves path boundaries and punctuation when lowering mixed-case tags", () => {
    expect(endpoints[list._tag]?.path).toBe("/docs/list-items")
    expect(endpoints[create._tag]?.path).toBe("/docs/createitem")
  })
  it("routes discard and resume below the correct parent path", () => {
    for (const flow of flows) {
      expect(endpoints[flow._tag + "Discard"]?.path).toBe(endpoints[flow._tag]!.path + "/discard")
      expect(endpoints[flow._tag + "Resume"]?.path).toBe(endpoints[flow._tag]!.path + "/resume")
    }
  })
  it("preserves operation names across HTTP and unprefixed RPC", () => {
    expect(Object.keys(endpoints).sort()).toEqual([...group.requests.keys()].sort())
  })
  it("keeps endpoint annotation sources separate across flows", () => {
    for (const [name, endpoint] of Object.entries(endpoints)) {
      expect(annotation(endpoint.annotations)).toBe(name.startsWith(create._tag) ? "create" : "list")
    }
  })
})
