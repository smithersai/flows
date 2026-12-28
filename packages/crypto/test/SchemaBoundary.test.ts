import { Effect, Option, Schema } from "effect"
import { expect, it } from "vitest"
import { Sha256 } from "../src/index.ts"
import { read, recorder, sample } from "./SchemaFixture.ts"

const stored = Schema.toType(Sha256)
const input = Schema.toEncoded(Sha256)
const accept = Schema.is(Sha256.Digest)
const encode = Schema.encodeUnknownSync(Sha256.Digest)

it("the encoded projection accepts source text and binary views without a host", () => {
  const acceptInput = Schema.is(input)
  expect(acceptInput("draft")).toBe(true)
  expect(acceptInput(Uint8Array.of(0xff))).toBe(true)
})
it("the output predicate recognizes stored identities rather than source documents", () => {
  const isResult = Schema.is(Sha256)
  expect(isResult(sample)).toBe(true)
  expect(isResult("draft")).toBe(false)
  expect(isResult(new Uint8Array(32))).toBe(false)
})
it("the type projection supports synchronous persistence without invoking the transformation", () => {
  const id = Schema.decodeUnknownSync(stored)(sample)
  expect(Schema.encodeSync(stored)(id)).toBe(sample)
  expect(() => Schema.decodeUnknownSync(stored)("source")).toThrow()
})
it("plain digest encoding preserves leading zeroes and all hexadecimal digits", () => {
  const id = read(sample)
  expect(encode(id)).toBe(sample)
  expect(typeof encode(id)).toBe("string")
})
it("the digest encoder checks unknown values before serialization", () => {
  expect(() => encode(sample.slice(0, 63) + "X")).toThrow()
})
it("raw provider output is not a persisted identifier", () => {
  const bytes = new Uint8Array(32)
  expect(accept(bytes)).toBe(false)
  expect(Schema.is(input)(bytes)).toBe(true)
})
it("stored identities do not acquire an algorithm prefix during JSON serialization", () => {
  const codec = Schema.fromJsonString(Sha256.Digest)
  const json = Schema.encodeSync(codec)(read(sample))
  expect(json).toBe(JSON.stringify(sample))
  expect(Schema.decodeUnknownSync(codec)(json)).toBe(sample)
})
it("a parsed JSON number cannot be coerced to a stored string", () => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Sha256.Digest))
  expect(Option.isNone(decode("1".repeat(64)))).toBe(true)
})
it("a digest lookup treats null and missing records as absent without throwing", () => {
  const lookup = Schema.decodeUnknownOption(Sha256.Digest)
  expect(Option.isNone(lookup(null))).toBe(true)
  expect(Option.isNone(lookup(undefined))).toBe(true)
  expect(Option.getOrThrow(lookup(sample))).toBe(sample)
})
it("a single upper-case letter prevents a mixed-case identity from entering storage", () => {
  expect(accept(sample.slice(0, 27) + "B" + sample.slice(28))).toBe(false)
})
it("an embedded line break cannot split a persisted value into two fields", () => {
  expect(accept(sample.slice(0, 32) + "\n" + sample.slice(33))).toBe(false)
})
it("a digest copied as a complete line still requires the caller to remove the terminator", () => {
  expect(accept(sample + "\n")).toBe(false)
})
it("full-width digits are not normalized into ASCII identifiers", () => {
  expect(accept("０" + sample.slice(1))).toBe(false)
})
it("the source union rejects binary-shaped JSON before reaching the provider", () => {
  const r = recorder()
  expect(Effect.runSync(Effect.flip(r.decode({ type: "Buffer", data: [1, 2] })))._tag).toBe("SchemaError")
  expect(r.calls).toEqual([])
})
it("an array of valid octets needs explicit Uint8Array conversion", () => {
  const r = recorder()
  const input = [0, 127, 255]
  Effect.runSync(Effect.flip(r.decode(input)))
  expect(r.calls).toHaveLength(0)
  Effect.runSync(r.decode(Uint8Array.from(input)))
  expect(r.calls[0]!.input).toEqual(Uint8Array.of(0, 127, 255))
})
it("a raw ArrayBuffer is accepted only after selecting its byte view", () => {
  const buffer = Uint8Array.of(2, 3).buffer
  expect(Schema.is(input)(buffer)).toBe(false)
  expect(Schema.is(input)(new Uint8Array(buffer))).toBe(true)
})
it("a DataView does not implicitly choose its own binary representation", () => {
  const r = recorder()
  Effect.runSync(Effect.flip(r.decode(new DataView(new ArrayBuffer(8)))))
  expect(r.calls).toHaveLength(0)
})
it("a multibyte typed array is not implicitly converted to machine-order octets", () => {
  const r = recorder()
  Effect.runSync(Effect.flip(r.decode(new Uint16Array([257]))))
  expect(r.calls).toHaveLength(0)
})
it("an object with a display string is not coerced into a document", () => {
  let converted = false
  const value = {
    toString() {
      converted = true
      return sample
    }
  }
  expect(Schema.is(input)(value)).toBe(false)
  expect(converted).toBe(false)
})
it("the Node Buffer representation delegates as raw octets", () => {
  const r = recorder()
  Effect.runSync(r.decode(Buffer.from([0, 255, 192])))
  expect(r.calls[0]!.input).toEqual(Uint8Array.of(0, 255, 192))
})
it("source encoding explains the forbidden direction even for a well-formed result", () => {
  const error = Effect.runSync(Effect.flip(Schema.encodeEffect(Sha256)(read(sample))))
  expect(error.message).toContain("A digest cannot be converted back into its source bytes")
})
it("the reverse transformation remains forbidden when nested in a record", () => {
  const schema = Schema.Struct({ content: Sha256 })
  const error = Effect.runSync(Effect.flip(Schema.encodeEffect(schema)({ content: read(sample) })))
  expect(error.message).toContain("content")
  expect(error.message).toContain("cannot be converted")
})
