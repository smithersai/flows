import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Effect, Schema } from "effect"
import { webcrypto } from "node:crypto"
import { expect, it } from "vitest"
import { Sha256 } from "../src/index.ts"
import { read, recorder, sample, source } from "./SchemaFixture.ts"

const consume = Schema.Struct({ name: Schema.String, content: Sha256 })
const save = Schema.fromJsonString(Schema.toType(consume))
const create = Schema.decodeUnknownEffect(consume)

it("an imported JSON document can be persisted and read without installing a service on the reader", async () => {
  const wire = JSON.stringify({ name: "article", content: "München\n" })
  const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(consume))
  const doc = await Effect.runPromise(Effect.provide(parse(wire), NodeCrypto.layer))
  const json = Schema.encodeSync(save)(doc)
  const restored = Schema.decodeUnknownSync(save)(json)
  expect(restored).toEqual(doc)
  expect(restored.name).toBe("article")
  expect(read(restored.content)).toBe(restored.content)
  expect(json).not.toContain("München")
})
it("binary input through the Node Effect provider interoperates with the standard Web Crypto API", async () => {
  const blob = new Blob([Uint8Array.of(0, 127, 128, 255), "\nend"])
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const standard = await webcrypto.subtle.digest("SHA-256", bytes)
  const result = await Effect.runPromise(Effect.provide(source(bytes), NodeCrypto.layer))
  expect(result).toBe(Buffer.from(standard).toString("hex"))
})
it("a manifest of text, Node buffers and empty documents can be loaded into an identity-keyed index", async () => {
  const inputs = [{ name: "notes", content: "report" }, { name: "bin", content: Buffer.from([3, 8]) }, {
    name: "empty",
    content: ""
  }]
  const batch = Schema.Array(consume)
  const records = await Effect.runPromise(Effect.provide(Schema.decodeUnknownEffect(batch)(inputs), NodeCrypto.layer))
  const archive = Schema.fromJsonString(Schema.toType(batch))
  const saved = Schema.encodeSync(archive)(records)
  const items = Schema.decodeUnknownSync(archive)(saved)
  const index = new Map(items.map((item) => [item.content, item.name]))
  expect(records.map((item) => index.get(item.content))).toEqual(["notes", "bin", "empty"])
})
it("a consumer can retry a rejected import with the platform layer and store only the successful result", async () => {
  const failed = recorder("unavailable")
  const attempt = create({ name: "draft", content: "one" })
  const failure = await Effect.runPromise(Effect.flip(Effect.provide(attempt, failed.layer)))
  expect(failure._tag).toBe("SchemaError")
  const doc = await Effect.runPromise(Effect.provide(attempt, NodeCrypto.layer))
  expect(Schema.decodeUnknownSync(save)(Schema.encodeSync(save)(doc))).toEqual(doc)
  expect(failed.calls).toHaveLength(1)
})
it("stored record validation rejects a malformed field without reinterpreting it as a new source", async () => {
  const doc = await Effect.runPromise(
    Effect.provide(create({ name: "attachment", content: Uint8Array.of(7) }), NodeCrypto.layer)
  )
  const load = Schema.decodeUnknownSync(save)
  expect(() => load(JSON.stringify({ ...doc, content: doc.content.slice(1) }))).toThrow()
  expect(load(JSON.stringify({ ...doc, content: sample }))).toEqual({ name: "attachment", content: sample })
})
