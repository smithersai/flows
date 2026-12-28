import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { Sha256 } from "../src/index.ts"
import { read, recorder, sample } from "./SchemaFixture.ts"

const draft = Schema.Struct({ title: Schema.String, body: Schema.optionalKey(Sha256) })
const decodeDraft = Schema.decodeUnknownEffect(draft)
const variants = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reference"), value: Sha256.Digest }),
  Schema.Struct({ kind: Schema.Literal("source"), value: Sha256 })
])
const parseVariant = Schema.decodeUnknownEffect(variants)

it("omitting an optional source leaves the field absent and performs no work", () => {
  const r = recorder("unavailable")
  const result = Effect.runSync(Effect.provide(decodeDraft({ title: "draft" }), r.layer))
  expect(result).toStrictEqual({ title: "draft" })
  expect(r.calls).toHaveLength(0)
})
it("an explicitly empty document still uses the optional source transformation", () => {
  const r = recorder()
  const result = Effect.runSync(Effect.provide(decodeDraft({ title: "draft", body: "" }), r.layer))
  expect(result.body).toBe("ab".repeat(32))
  expect(r.calls[0]!.input).toHaveLength(0)
})
it("the stored type encodes a draft with or without a completed body", () => {
  const save = Schema.encodeSync(Schema.toType(draft))
  expect(save({ title: "empty" })).toEqual({ title: "empty" })
  expect(save({ title: "ready", body: read(sample) })).toEqual({ title: "ready", body: sample })
})
it("a stored reference bypasses an unavailable source provider", () => {
  const r = recorder("unavailable")
  const ref = { kind: "reference", value: sample }
  expect(Effect.runSync(Effect.provide(parseVariant(ref), r.layer))).toEqual(ref)
  expect(r.calls).toEqual([])
})
it("a malformed reference cannot silently select a source branch", () => {
  const r = recorder()
  const result = Effect.runSync(
    Effect.flip(Effect.provide(parseVariant({ kind: "reference", value: "draft" }), r.layer))
  )
  expect(result.message).toContain("value")
  expect(r.calls).toEqual([])
})
it("a reference remains encodable alongside a one-way source alternative", () => {
  const value = { kind: "reference" as const, value: read(sample) }
  expect(Effect.runSync(Schema.encodeEffect(variants)(value))).toEqual(value)
})
it("a mixed record transforms only its source field", () => {
  const r = recorder()
  const schema = Schema.Struct({ prior: Sha256.Digest, next: Sha256 })
  const task = Schema.decodeUnknownEffect(schema)({ prior: sample, next: Uint8Array.of(5) })
  expect(Effect.runSync(Effect.provide(task, r.layer))).toEqual({ prior: sample, next: "ab".repeat(32) })
  expect(r.calls).toEqual([{ algorithm: "SHA-256", input: Uint8Array.of(5) }])
})
it("empty batches succeed with an unavailable provider", () => {
  const r = recorder("unavailable")
  const task = Schema.decodeUnknownEffect(Schema.Array(Sha256))([])
  expect(Effect.runSync(Effect.provide(task, r.layer))).toEqual([])
  expect(r.calls).toEqual([])
})
it("a batch of mixed text and binary sources delegates one request per position in order", () => {
  const r = recorder()
  const task = Schema.decodeUnknownEffect(Schema.Array(Sha256))(["a", Uint8Array.of(0, 1), "a"])
  Effect.runSync(Effect.provide(task, r.layer))
  expect(r.calls.map((c) => [...c.input])).toEqual([[97], [0, 1], [97]])
})
it("a nested provider failure is reported against the document field", () => {
  const r = recorder("unavailable")
  const task = decodeDraft({ title: "title", body: "text" })
  const failure = Effect.runSync(Effect.flip(Effect.provide(task, r.layer)))
  expect(failure.message).toContain("body")
  expect(failure.message).toContain("adapter unavailable")
})
it("a bad reply in a document batch retains both the field and item index", () => {
  const r = recorder(new Uint8Array())
  const task = Schema.decodeUnknownEffect(Schema.Array(draft))([{ title: "empty" }, { title: "docs", body: "test" }])
  const failure = Effect.runSync(Effect.flip(Effect.provide(task, r.layer)))
  expect(failure.message).toContain("[1]")
  expect(failure.message).toContain("body")
})
it("a dictionary of stored document references rejects a malformed digest value", () => {
  const dictionary = Schema.Record(Schema.String, Sha256.Digest)
  const parse = Schema.decodeUnknownSync(dictionary)
  expect(parse({ title: sample })).toEqual({ title: sample })
  expect(() => parse({ title: sample, revision: "draft" })).toThrow()
})
