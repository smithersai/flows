import type { Flow } from "@smthrs/flow"
import { Context, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as FlowProxy from "../src/FlowProxy.ts"

// The projection only needs declaration data. Give both application schemas a
// required field named like the optional transport id, but a different value.
const declaration = <Name extends string, Payload extends Flow.AnyStructSchema>(name: Name, payload: Payload) =>
  ({
    _tag: name,
    payloadSchema: payload,
    successSchema: Schema.Void,
    errorSchema: Schema.Never,
    annotations: Context.empty()
  }) as Flow.Flow<Name, Payload, typeof Schema.Void, typeof Schema.Never, never>

const flows = [
  declaration("Meter/Read", Schema.Struct({ executionId: Schema.String, value: Schema.FiniteFromString })),
  declaration("Meter/Enable", Schema.Struct({ executionId: Schema.String, value: Schema.Boolean }))
] as const

const rpc = FlowProxy.toRpcGroup(flows, { prefix: "v2/" })
const http = FlowProxy.toHttpApiGroup("meters", flows)
const operations = ["", "Discard", "Resume"] as const
type Operation = typeof operations[number]
type Tag = typeof flows[number]["_tag"]

const codecs = (name: `${Tag}${Operation}`) => {
  const request = rpc.requests.get(`v2/${name}`)!
  const schemas = http.endpoints[name].payload.get("application/json")!.schemas
  expect(schemas).toHaveLength(1)
  return {
    RPC: Schema.toCodecJson(request.payloadSchema),
    HTTP: schemas[0] as Schema.Codec<unknown, unknown>
  }
}

// Undefined in a domain denotes an omitted JSON key. Exercise every combination
// of the two ids and value, plus missing, null and scalar payloads.
const ids = [undefined, "", "outer", 0, null, false]
const payloads = [
  undefined,
  null,
  "bare",
  ...[undefined, "", "inner", 0, null].flatMap((executionId) =>
    [undefined, "0", "-3.5", "bad", 0, false, true, null].map((value) => ({
      ...(executionId === undefined ? {} : { executionId }),
      ...(value === undefined ? {} : { value })
    }))
  )
]

const requests = ids.flatMap((id) =>
  payloads.map((payload) => ({
    id,
    payload,
    input: {
      ...(id === undefined ? {} : { executionId: id }),
      ...(payload === undefined ? {} : { payload })
    }
  }))
)

// Independent wire model. Only a string id matters on resume. On execute
// and discard JSON null represents an explicit undefined optional id.
const readings = new Map<unknown, number>([["0", 0], ["-3.5", -3.5]])
const model = (tag: Tag, operation: Operation, id: unknown, payload: typeof payloads[number]) => {
  if (operation === "Resume") return typeof id === "string" ? { executionId: id } : undefined
  if (id !== null && id !== undefined && typeof id !== "string") return undefined
  if (!payload || typeof payload !== "object" || typeof payload.executionId !== "string") return undefined
  const value = tag === "Meter/Read"
    ? readings.get(payload.value)
    : typeof payload.value === "boolean" ? payload.value : undefined
  if (value === undefined) return undefined
  const body = { executionId: payload.executionId, value }
  return id === undefined ? { payload: body } : { payload: body, executionId: id ?? undefined }
}

describe("FlowProxy JSON request envelopes", () => {
  for (const { _tag } of flows) {
    for (const operation of operations) {
      const name = `${_tag}${operation}` as const
      it(`matches the wire model over RPC and HTTP for ${name}`, () => {
        for (const [transport, codec] of Object.entries(codecs(name))) {
          const decode = Schema.decodeUnknownOption(codec)
          const encode = Schema.encodeUnknownSync(codec)
          for (const { id, input, payload } of requests) {
            const message = `${transport} ${JSON.stringify(input)}`
            const expected = model(_tag, operation, id, payload)
            const decoded = decode(input)
            expect(decoded, message).toStrictEqual(Option.fromNullishOr(expected))
            if (Option.isSome(decoded)) {
              const canonical = operation === "Resume" ? { executionId: id } : input
              expect(encode(decoded.value), message).toStrictEqual(canonical)
            }
          }
        }
      })
    }
  }

  it("round-trips a transformed reading across transports without conflating the two ids", () => {
    const { RPC, HTTP } = codecs("Meter/ReadDiscard")
    const request = { executionId: "", payload: { executionId: "meter/α", value: -0.25 } }
    const wire = { executionId: "", payload: { executionId: "meter/α", value: "-0.25" } }
    const encoded = Schema.encodeUnknownSync(RPC)(request)
    expect(encoded).toStrictEqual(wire)
    const decoded = Schema.decodeUnknownSync(HTTP)(encoded)
    expect(decoded).toStrictEqual(request)
    expect(Schema.decodeUnknownSync(RPC)(Schema.encodeUnknownSync(HTTP)(decoded))).toStrictEqual(request)
  })
})
