import { Effect, Schema } from "effect"
import { bench } from "vitest"
import * as P from "../src/BranchProjection.ts"
import { encodedByteLength } from "../src/SyncProtocol.ts"
import { a, b, branch, change, entry, serverFor, workspace } from "./replayFixtures.ts"

const options = { time: 200, warmupTime: 50, throws: true }
const history = Array.from(
  { length: 128 },
  (_, i) => i % 3 === 0 ? change(i) : change(i, { name: "edit", target: "field" + i % 16 })
)
const reversed = [...history].reverse()
const snapshot = P.project(branch, history)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(P.State))
const saved = JSON.stringify(snapshot)
const next = change(128, { name: "edit", target: "field3" })
const tail = history.slice(-16)
const rows = Array.from({ length: 256 }, (_, i) => entry(i, i % 2 === 0 ? a : b, { text: "Edited λ " + i }))
const server = await Effect.runPromise(serverFor(rows))

bench("Project a 128-entry collaborative history", () => {
  P.project(branch, history)
}, options)
bench("Backfill a draft from reverse-ordered edits", () => {
  P.project(branch, reversed)
}, options)
bench("Apply a single replacement to a populated branch", () => {
  P.apply(snapshot, next)
}, options)
bench("Suppress a 16-entry retry window", () => {
  tail.reduce(P.apply, snapshot)
}, options)
bench("Restore a serialized branch snapshot", () => {
  decode(saved)
}, options)
bench("Account for UTF-8 bytes across 256 entries", () => {
  rows.reduce((total, row) => total + encodedByteLength(row), 0)
}, options)
bench("Read and size a full workspace page across two runs", async () => {
  await Effect.runPromise(server.read({ scope: workspace, cursors: [], limit: 256 }))
}, options)
