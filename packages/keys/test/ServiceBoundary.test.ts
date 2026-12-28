import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { Key } from "../src/index.ts"
import { recorder, wire } from "./serviceFixture.ts"

it("submits one document per decode even for a deeply structured input", () => {
  const host = recorder()
  Effect.runSync(host.decode({ subtasks: [{ x: [1, 2, 3] }, { y: { z: false } }] }))
  expect(host.calls.map((c) => c.algorithm)).toEqual(["SHA-256"])
})

it("submits UTF-8 without a byte order mark, version prefix, terminator or newline", () => {
  const host = recorder()
  Effect.runSync(host.decode("€😀"))
  expect(Array.from(host.calls[0]!.bytes)).toEqual([34, 226, 130, 172, 240, 159, 152, 128, 34])
})

it("wraps the supplied bytes in version one with lowercase, zero-padded pairs", () => {
  const bytes = Uint8Array.from([0, 1, 15, 16, 127, 128, 171, 255])
  const host = recorder(Uint8Array.from([...bytes, ...bytes, ...bytes, ...bytes]))
  expect(Effect.runSync(host.decode({}))).toBe("key1_" + "00010f107f80abff".repeat(4))
})

it("uses only the supplied view of a host buffer", () => {
  const buffer = new Uint8Array(40).fill(255)
  buffer.fill(1, 4, 36)
  expect(Effect.runSync(recorder(buffer.subarray(4, 36)).decode(1))).toBe("key1_" + "01".repeat(32))
})

it("checks a service response for the exact wire width before handing it to the caller", () => {
  for (const length of [31, 33]) {
    const host = recorder(new Uint8Array(length))
    const error = Effect.runSync(Effect.flip(host.decode({ id: 1 })))
    expect(error._tag).toBe("SchemaError")
    expect(host.calls).toHaveLength(1)
  }
})

it("defers service access until the decoding effect runs", () => {
  const host = recorder()
  const program = host.decode("job")
  expect(host.calls).toEqual([])
  Effect.runSync(program)
  expect(host.documents()).toEqual(["\"job\""])
})

it("resolves the service independently for each execution of the same program", () => {
  const program = Schema.decodeUnknownEffect(Key)({ job: 1 })
  const first = recorder()
  const second = recorder(new Uint8Array(32).fill(34))
  expect(Effect.runSync(program.pipe(Effect.provide(first.layer)))).toBe("key1_" + "00".repeat(32))
  expect(Effect.runSync(program.pipe(Effect.provide(second.layer)))).toBe("key1_" + "22".repeat(32))
  expect(first.documents()).toEqual(second.documents())
})

it("a local service override ends with its effect scope", () => {
  const outer = recorder(), inner = recorder()
  const decode = Schema.decodeUnknownEffect(Key)
  Effect.runSync(
    Effect.gen(function*() {
      yield* decode(1)
      yield* decode(2).pipe(Effect.provide(inner.layer))
      yield* decode(3)
    }).pipe(Effect.provide(outer.layer))
  )
  expect(outer.documents()).toEqual(["1", "3"])
  expect(inner.documents()).toEqual(["2"])
})

it("a canonicalization failure never submits a partial document", () => {
  const host = recorder()
  const error = Effect.runSync(Effect.flip(host.decode([1, { amount: 2n }])))
  expect(error._tag).toBe("SchemaError")
  expect(host.calls).toEqual([])
})

it("a failed service request is not retried implicitly", () => {
  const host = recorder("unavailable")
  const error = Effect.runSync(Effect.flip(host.decode({ batch: 5 })))
  expect(error._tag).toBe("SchemaError")
  expect(host.documents()).toEqual(["{\"batch\":5}"])
})

it("a failed service binding does not invalidate the reusable decoder", () => {
  const program = Schema.decodeUnknownEffect(Key)("batch")
  const unavailable = recorder("unavailable")
  const healthy = recorder()
  Effect.runSync(Effect.flip(program.pipe(Effect.provide(unavailable.layer))))
  expect(Effect.runSync(program.pipe(Effect.provide(healthy.layer)))).toBe("key1_" + "00".repeat(32))
  expect(healthy.documents()).toEqual(["\"batch\""])
})

it("a structured decoder retains the field and index of an invalid canonical document", () => {
  const host = recorder()
  const batch = Schema.Struct({ items: Schema.Array(Key) })
  const program = Schema.decodeUnknownEffect(batch)({ items: [1, { invalid: 2n }, 3] }).pipe(Effect.provide(host.layer))
  const error = Effect.runSync(Effect.flip(program))
  expect(error.message).toContain("items")
  expect(error.message).toContain("[1]")
  expect(host.documents()).toEqual(["1"])
})

it("a service failure retains the enclosing record field", () => {
  const host = recorder("unavailable")
  const decode = Schema.decodeUnknownEffect(Schema.Struct({ cacheAddress: Key }))
  const error = Effect.runSync(Effect.flip(decode({ cacheAddress: "job" }).pipe(Effect.provide(host.layer))))
  expect(error.message).toContain("cacheAddress")
})

it("reverse conversion reports the one-way rule at the enclosing field", () => {
  const encode = Schema.encodeUnknownEffect(Schema.Struct({ cacheAddress: Key }))
  const error = Effect.runSync(Effect.flip(encode({ cacheAddress: wire })))
  expect(error.message).toContain("cacheAddress")
  expect(error.message).toContain("A key cannot be converted back into its input")
})

it("malformed stored values are rejected before the forbidden reverse conversion", () => {
  const error = Effect.runSync(Effect.flip(Schema.encodeUnknownEffect(Key)("wrong")))
  expect(error._tag).toBe("SchemaError")
  expect(error.message).not.toContain("A key cannot be converted back into its input")
})
