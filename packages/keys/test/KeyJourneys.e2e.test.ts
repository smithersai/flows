import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Crypto, Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { Key } from "../src/index.ts"
import { sample, stored } from "./serviceFixture.ts"

const run = <A, E>(effect: Effect.Effect<A, E, Crypto.Crypto>) =>
  Effect.runSync(effect.pipe(Effect.provide(NodeCrypto.layer)))
const derive = (input: unknown) => run(Schema.decodeUnknownEffect(Key)(input))

it("derives a cache address and retrieves its saved record from a reordered request", () => {
  const cache = Schema.fromJsonString(Schema.Struct({ address: stored, output: Schema.String }))
  const line = Schema.encodeSync(cache)({ address: derive({ command: "build", args: ["a", "b"] }), output: "dist" })
  const record = Schema.decodeUnknownSync(cache)(line)
  const lookup = new Map([[record.address, record.output]])
  expect(lookup.get(derive({ args: ["a", "b"], command: "build" }))).toBe("dist")
})

it("a new run can reference a stored parent from another version without deriving it again", () => {
  const create = Schema.Struct({ parent: stored, current: Key })
  const parent = "key27_" + sample
  const record = run(Schema.decodeUnknownEffect(create)({ parent, current: { job: "render" } }))
  expect(record.parent).toBe(parent)
  expect(record.current).toBe(derive({ job: "render" }))
  const transport = Schema.fromJsonString(Schema.toType(create))
  expect(Schema.decodeUnknownSync(transport)(Schema.encodeSync(transport)(record))).toEqual(record)
})

it("a JSON request batch is converted field by field and keeps its original source labels", () => {
  const tasks = Schema.Array(Schema.Struct({ name: Schema.String, parameters: Key }))
  const request = JSON.stringify([{ name: "compile", parameters: [2, 1] }, { name: "test", parameters: null }])
  const result = run(Schema.decodeUnknownEffect(Schema.fromJsonString(tasks))(request))
  expect(result).toEqual([{ name: "compile", parameters: derive([2, 1]) }, { name: "test", parameters: derive(null) }])
})

it("independent readers can round-trip queue entries with an optional prior attempt", () => {
  const codec = Schema.fromJsonString(
    Schema.Array(Schema.Struct({ current: stored, previous: Schema.optionalKey(stored) }))
  )
  const first = derive({ round: 1 })
  const second = derive({ round: 2 })
  const rows = [{ current: first }, { current: second, previous: first }]
  const read = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(rows))
  expect(read).toEqual(rows)
  expect(read[0]).not.toHaveProperty("previous")
  expect(read[1]?.previous).toBe(read[0]?.current)
})

it("an archive import can report a malformed line while retaining both surrounding versions", () => {
  const parse = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({ key: stored })))
  const rows = [derive({ name: "startup" }), "key2_incomplete", "key3_" + sample]
  const lines = rows.map((key) => JSON.stringify({ key })).join("\n")
  const recovered = lines.split("\n").map((line, i) => {
    const result = parse(line)
    return result._tag === "Failure" ? { line: i + 1, error: result.failure._tag } : result.success
  })
  expect(recovered).toEqual([{ key: rows[0] }, { line: 2, error: "SchemaError" }, { key: rows[2] }])
})

it("a stored composite job reopens with the same addresses for all its input documents", () => {
  const inputs = [{ account: "é", count: 1 }, { account: "雪", count: 2 }]
  const refs = run(Schema.decodeUnknownEffect(Schema.Array(Key))(inputs))
  const batch = derive({ refs })
  const transport = Schema.fromJsonString(Schema.Struct({ batch: stored, refs: Schema.Array(stored) }))
  const reopened = Schema.decodeUnknownSync(transport)(Schema.encodeSync(transport)({ batch, refs }))
  expect(derive({ refs: reopened.refs })).toBe(reopened.batch)
  expect(reopened.refs).toEqual(inputs.map(derive))
})

it("a form can correct an invalid nested source and persist a valid record on the second attempt", () => {
  const schema = Schema.Struct({ source: Key, output: Schema.String })
  const submit = Schema.decodeUnknownEffect(schema)
  const rejected = run(Effect.flip(submit({ source: { size: 3n }, output: "ok" })))
  expect(rejected.message).toContain("source")
  const accepted = run(submit({ source: { size: "3" }, output: "ok" }))
  const persisted = Schema.encodeSync(Schema.toType(schema))(accepted)
  expect(persisted).toEqual({ source: derive({ size: "3" }), output: "ok" })
})

it("a host can process separate entries concurrently and restore the same ordered manifest", async () => {
  const entries = [true, 42, "a", { b: [1, 2] }]
  const keys = await Effect.runPromise(
    Effect.forEach(entries, (value) => Schema.decodeUnknownEffect(Key)(value), { concurrency: 2 }).pipe(
      Effect.provide(NodeCrypto.layer)
    )
  )
  const manifest = Schema.fromJsonString(Schema.Array(stored))
  const read = Schema.decodeUnknownSync(manifest)(Schema.encodeSync(manifest)(keys))
  expect(read).toEqual(entries.map(derive))
})
