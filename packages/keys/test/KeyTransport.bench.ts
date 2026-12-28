import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Effect, Schema } from "effect"
import { bench } from "vitest"
import { Key } from "../src/index.ts"
import { sample, stored } from "./serviceFixture.ts"

const budget = { time: 180, warmupTime: 40, throws: true }
const rows = Array.from({ length: 64 }, (_, i) => ({ version: i + 1, address: "key" + (i + 1) + "_" + sample }))
const archive = Schema.fromJsonString(Schema.Array(Schema.Struct({ address: stored, version: Schema.Number })))
const document = JSON.stringify(rows)
const read = Schema.decodeUnknownSync(archive)
const write = Schema.encodeSync(archive)
const accepted = read(document)
const validate = Schema.is(stored)
const derive = Schema.decodeUnknownEffect(Key)
const task = { op: "compile", source: "src/index.ts", flags: ["--strict", "--noEmit"] }
const manifest = Object.fromEntries(rows.map((row) => [String(65 - row.version), row]))
const batch = Schema.decodeUnknownEffect(Schema.Array(Key))
const host = NodeCrypto.layer

bench("Validate 64 versioned storage fields", () => {
  if (!rows.every((row) => validate(row.address))) throw new Error("bad version")
}, budget)

bench("Read a mixed-version JSON archive", () => {
  const records = read(document)
  if (records.length !== 64 || records[63]?.address !== rows[63]?.address) throw new Error("incomplete import")
}, budget)

bench("Export a validated archive to JSON", () => {
  if (write(accepted).length !== document.length) throw new Error("incomplete export")
}, budget)

bench("Derive a key for a small compiler request via the Node layer", () => {
  const result = Effect.runSync(derive(task).pipe(Effect.provide(host)))
  if (!validate(result)) throw new Error("invalid response")
}, budget)

bench("Serialize a 64-entry manifest and derive its application key", () => {
  const result = Effect.runSync(derive(manifest).pipe(Effect.provide(host)))
  if (!validate(result)) throw new Error("invalid manifest key")
}, budget)

bench("Decode 64 application keys in a single service scope", () => {
  const result = Effect.runSync(batch(rows).pipe(Effect.provide(host)))
  if (result.length !== 64 || !result.every((value) => validate(value))) throw new Error("incomplete batch")
}, budget)
