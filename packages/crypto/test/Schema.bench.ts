import { Effect, Schema } from "effect"
import { bench } from "vitest"
import { Sha256 } from "../src/index.ts"
import { read, recorder, sample } from "./SchemaFixture.ts"

// Measure only the codec and its service boundary, never a provider implementation.
const budget = { time: 100, iterations: 5, warmupTime: 15, warmupIterations: 1 }
const values = Array.from({ length: 128 }, (_, i) => read(i.toString(16).padStart(2, "0") + sample.slice(2)))
const codec = Schema.fromJsonString(Schema.Array(Sha256.Digest))
const load = Schema.decodeUnknownSync(codec)
const save = Schema.encodeSync(codec)
const text = save(values)
const accept = Schema.is(Sha256.Digest)
const candidates = values.map((value, i) => i % 2 === 0 ? value : value.slice(0, -1) + "!")
bench("classify 128 mixed persisted identifiers", () => {
  if (candidates.filter(accept).length !== 64) throw new Error("incorrect acceptance")
}, budget)
bench("load 128 persisted identifiers from a JSON array", () => {
  const result = load(text)
  if (result.length !== 128 || result[127] !== values[127]) throw new Error("incomplete batch")
}, budget)
bench("encode 128 validated identifiers for persistence", () => {
  if (save(values) !== text) throw new Error("incorrect encoding")
}, budget)

const document = "Aλ🌲".repeat(4096)
const sourceBytes = new TextEncoder().encode(document)
const decode = Schema.decodeUnknownEffect(Schema.Array(Sha256))
const mixed = Array.from({ length: 32 }, (_, i) => i % 2 ? "note" : Uint8Array.of(i))
bench("convert a Unicode document and validate a fixed service reply", () => {
  const r = recorder()
  const value = Effect.runSync(r.decode(document))
  if (r.calls[0]?.input.length !== sourceBytes.length || value !== "ab".repeat(32)) {
    throw new Error("incorrect conversion")
  }
}, budget)
bench("decode a mixed source batch through a single injected layer", () => {
  const r = recorder()
  const batch = Effect.runSync(Effect.provide(decode(mixed), r.layer))
  if (batch.length !== mixed.length || r.calls.length !== mixed.length) throw new Error("missing dispatch")
}, budget)
bench("project a provider failure into a schema diagnostic", () => {
  const r = recorder("unavailable")
  const error = Effect.runSync(Effect.flip(r.decode("report")))
  if (error._tag !== "SchemaError" || !error.message.includes("adapter unavailable")) {
    throw new Error("missing diagnostic")
  }
}, budget)
