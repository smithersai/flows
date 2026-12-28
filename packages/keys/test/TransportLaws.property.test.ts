import { Effect, Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import { expect, it } from "vitest"
import { Key } from "../src/index.ts"
import { documentOf, recorder, stored } from "./serviceFixture.ts"

const params = { seed: Number(process.env.FC_SEED ?? 20261227), numRuns: Number(process.env.FC_NUM_RUNS ?? 64) }
const digits = fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 40 })
const version = fc.tuple(fc.integer({ min: 1, max: 9 }), digits).map(([first, rest]) => String(first) + rest.join(""))
const bytes = fc.uint8Array({ minLength: 32, maxLength: 32 })
const hex = (data: Uint8Array) => Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("")
const address = fc.tuple(version, bytes).map(([v, data]) => "key" + v + "_" + hex(data))

it("generated versions and payloads retain their exact spelling in persisted JSON arrays", () => {
  const codec = Schema.fromJsonString(Schema.Array(stored))
  fc.assert(
    fc.property(fc.array(address, { maxLength: 12 }), (values) => {
      const decoded = Schema.decodeUnknownSync(codec)(JSON.stringify(values))
      expect(Schema.encodeSync(codec)(decoded)).toBe(JSON.stringify(values))
    }),
    params
  )
})

it("truncations of a generated stored address are never complete records", () => {
  fc.assert(
    fc.property(address, fc.nat(), (value, index) => {
      expect(Schema.is(stored)(value.slice(0, index % value.length))).toBe(false)
    }),
    params
  )
})

it("host response bytes retain their order and width through the current wire schema", () => {
  fc.assert(
    fc.property(bytes, (data) => {
      const host = recorder(data)
      const key = Effect.runSync(host.decode({ task: "build" }))
      expect(Schema.encodeSync(stored)(key)).toBe("key1_" + hex(data))
    }),
    params
  )
})

it("random arrays of JSON scalars retain order, escaping and delimiters in the service request", () => {
  const scalar = fc.oneof(fc.constant(null), fc.boolean(), fc.integer(), fc.string())
  fc.assert(
    fc.property(fc.array(scalar, { maxLength: 40 }), (values) => {
      expect(documentOf(values)).toBe(JSON.stringify(values))
    }),
    params
  )
})

it("generated numeric field names use string sort order at the service boundary", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.nat({ max: 99999 }), { maxLength: 24 }), (ids) => {
      const payload = Object.fromEntries(ids.map((n) => [String(n), n]))
      const expected = ids.map(String).sort().map((key) => JSON.stringify(key) + ":" + key)
      expect(documentOf(payload)).toBe("{" + expected.join(",") + "}")
    }),
    params
  )
})

it("a nested batch sends one complete canonical document for every valid input before a failed row", () => {
  fc.assert(
    fc.property(fc.array(fc.integer(), { maxLength: 12 }), (values) => {
      const host = recorder()
      const request = Schema.decodeUnknownEffect(Schema.Array(Key))([...values, 1n, 0])
      const error = Effect.runSync(Effect.flip(request.pipe(Effect.provide(host.layer))))
      expect(error.message).toContain("[" + values.length + "]")
      expect(host.documents()).toEqual(values.map(String))
    }),
    params
  )
})

it("arbitrary finite numbers are submitted using ECMAScript JSON formatting", () => {
  fc.assert(
    fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (n) => {
      expect(documentOf(n)).toBe(JSON.stringify(n))
    }),
    params
  )
})
