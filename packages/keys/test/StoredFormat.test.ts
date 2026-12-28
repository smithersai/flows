import { Schema } from "effect"
import { expect, it } from "vitest"
import { sample, stored, wire } from "./serviceFixture.ts"

const read = Schema.decodeUnknownSync(stored)
const accepts = Schema.is(stored)

it("preserves version text past JavaScript's exact integer range", () => {
  const future = "key900719925474099312345_" + sample
  expect(read(future)).toBe(future)
})

it("requires the literal lowercase namespace", () => {
  for (const prefix of ["Key1_", "KEY1_", "job1_", "1_"]) expect(accepts(prefix + sample)).toBe(false)
})

it("does not interpret signed, decimal or exponent notation as version labels", () => {
  for (const version of ["+1", "-1", "1.0", "1e2"]) expect(accepts("key" + version + "_" + sample)).toBe(false)
})

it("a version and its payload require a single underscore separator", () => {
  for (const join of ["", "-", "__", " "]) expect(accepts("key1" + join + sample)).toBe(false)
})

it("accepts a full-width text value with significant leading zeros", () => {
  const value = "key1_" + "0".repeat(63) + "1"
  expect(read(value)).toBe(value)
})

it("enforces the exact payload width even for future versions", () => {
  for (const value of [sample.slice(1), sample + "0"]) expect(accepts("key82_" + value)).toBe(false)
})

it("does not silently lowercase a mixed-case stored representation", () => {
  expect(accepts("key1_" + sample.slice(0, -1) + "F")).toBe(false)
})

it("rejects a full-width field containing a non-hex letter", () => {
  expect(accepts("key1_" + sample.slice(0, 32) + "g" + sample.slice(33))).toBe(false)
})

it("does not trim or unwrap surrounding text from stored values", () => {
  for (const value of [" " + wire, wire + " ", JSON.stringify(wire)]) expect(accepts(value)).toBe(false)
})

it("never coerces a non-string field into the storage format", () => {
  for (const value of [null, undefined, 1, [wire], { toString: () => wire }]) expect(accepts(value)).toBe(false)
})

it("the storage-only encoder validates untyped input before writing", () => {
  const encode = Schema.encodeUnknownSync(stored)
  expect(encode(wire)).toBe(wire)
  expect(() => encode("key1_bad")).toThrow()
})

it("persisted array diagnostics identify the invalid row rather than the adjacent valid versions", () => {
  const rows = Schema.Array(Schema.Struct({ address: stored }))
  const error = Schema.decodeUnknownResult(rows)([{ address: wire }, { address: "broken" }, {
    address: "key2_" + sample
  }])
  if (error._tag !== "Failure") throw new Error("invalid address was accepted")
  expect(error.failure.message).toContain("[1]")
  expect(error.failure.message).toContain("address")
})

it("collecting errors retains both invalid references in a single record", () => {
  const record = Schema.Struct({ source: stored, target: stored })
  const result = Schema.decodeUnknownResult(record)({ source: "bad", target: "invalid" }, { errors: "all" })
  if (result._tag !== "Failure") throw new Error("invalid record was accepted")
  expect(result.failure.message).toContain("source")
  expect(result.failure.message).toContain("target")
})

it("a storage-only JSON codec rejects an unquoted key outside JSON", () => {
  const parse = Schema.decodeUnknownSync(Schema.fromJsonString(stored))
  expect(() => parse(wire)).toThrow()
  expect(parse(JSON.stringify(wire))).toBe(wire)
})
