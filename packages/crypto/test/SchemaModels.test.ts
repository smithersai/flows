import { Effect, Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import { expect, it } from "vitest"
import { Sha256 } from "../src/index.ts"
import { read, recorder, sample } from "./SchemaFixture.ts"

const isStored = Schema.is(Sha256.Digest)
const alphabet = "0123456789abcdef"
const params = {
  numRuns: Number(process.env["FC_NUM_RUNS"] ?? 80),
  seed: Number(process.env["FC_SEED"] ?? 20261227)
}
const bytePage = fc.uint8Array({ minLength: 32, maxLength: 32 })

it("bounded model: every single ASCII substitution at every storage position follows the lowercase alphabet", () => {
  const disagreements: Array<[number, number]> = []
  for (let index = 0; index < 64; index++) {
    for (let code = 0; code < 128; code++) {
      const symbol = String.fromCharCode(code)
      const value = sample.slice(0, index) + symbol + sample.slice(index + 1)
      if (isStored(value) !== alphabet.includes(symbol)) disagreements.push([index, code])
    }
  }
  expect(disagreements).toEqual([])
})
it("bounded model: all provider reply lengths up to twice the expected width select the correct schema outcome", () => {
  const accepted: number[] = []
  for (let size = 0; size <= 64; size++) {
    const r = recorder(new Uint8Array(size))
    const outcome = Effect.runSync(Effect.match(r.decode("doc"), {
      onSuccess: (value) => isStored(value) ? "stored" : "invalid",
      onFailure: (error) => error._tag
    }))
    if (outcome === "stored") accepted.push(size)
    else expect(outcome).toBe("SchemaError")
  }
  expect(accepted).toEqual([32])
})
it("bounded model: every subset of three optional source fields delegates exactly the present fields", () => {
  const field = Schema.optionalKey(Sha256)
  const parse = Schema.decodeUnknownEffect(Schema.Struct({ a: field, b: field, c: field }))
  for (let mask = 0; mask < 8; mask++) {
    const r = recorder()
    const keys = ["a", "b", "c"].filter((_, index) => (mask & (1 << index)) !== 0)
    const input = Object.fromEntries(keys.map((key) => [key, key]))
    const result = Effect.runSync(Effect.provide(parse(input), r.layer))
    expect(Object.keys(result).sort()).toEqual(keys)
    expect(r.calls.map((c) => new TextDecoder().decode(c.input)).sort()).toEqual(keys)
  }
})

it("property: all well-formed identities round trip through a stored JSON batch", () => {
  const wire = Schema.fromJsonString(Schema.Array(Sha256.Digest))
  const write = Schema.encodeSync(wire)
  const load = Schema.decodeUnknownSync(wire)
  fc.assert(
    fc.property(fc.array(bytePage, { maxLength: 12 }), (pages) => {
      const values = pages.map((page) => read(Buffer.from(page).toString("hex")))
      expect(load(write(values))).toEqual(values)
    }),
    params
  )
})
it("property: arbitrary padded provider replies serialize only their selected region", () => {
  fc.assert(
    fc.property(bytePage, fc.uint8Array({ maxLength: 32 }), fc.uint8Array({ maxLength: 32 }), (page, left, right) => {
      const all = Uint8Array.from([...left, ...page, ...right])
      const r = recorder(all.subarray(left.length, left.length + page.length))
      expect(Effect.runSync(r.decode("source"))).toBe(Buffer.from(page).toString("hex"))
    }),
    params
  )
})
it("property: validation agrees with a character-by-character storage model after arbitrary edits", () => {
  const edit = fc.tuple(
    fc.integer({ min: 0, max: 64 }),
    fc.integer({ min: 0, max: 6 }),
    fc.string({ unit: "binary", maxLength: 6 })
  )
  fc.assert(
    fc.property(bytePage, fc.array(edit, { maxLength: 4 }), (page, edits) => {
      let value = Buffer.from(page).toString("hex")
      for (const [at, count, replacement] of edits) value = value.slice(0, at) + replacement + value.slice(at + count)
      expect(isStored(value)).toBe(value.length === 64 && [...value].every((c) => alphabet.includes(c)))
    }),
    params
  )
})
it("property: arbitrary mixed batches preserve provider call order and source representation", () => {
  const input = fc.oneof(fc.string({ unit: "binary" }), fc.uint8Array())
  const parse = Schema.decodeUnknownEffect(Schema.Array(Sha256))
  fc.assert(
    fc.property(fc.array(input, { maxLength: 12 }), (values) => {
      const r = recorder()
      const result = Effect.runSync(Effect.provide(parse(values), r.layer))
      expect(result).toHaveLength(values.length)
      expect(r.calls.map((c) => [...c.input])).toEqual(
        values.map((value) => typeof value === "string" ? [...Buffer.from(value, "utf8")] : [...value])
      )
    }),
    params
  )
})
