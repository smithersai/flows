import { Action, Flow, RetryPolicy as R } from "@smthrs/flow"
import { Exit, Schema } from "effect"
import { bench } from "vitest"

const options = { time: 200, warmupTime: 50, throws: true }
const policy = R.make({
  initialMs: 1,
  factor: 2,
  maxMs: 500,
  expirationMs: 2000,
  nonRetryable: Array.from({ length: 128 }, (_, i) => "final/" + i)
})
const error = { _tag: "final/127" }
const codec = Schema.toCodecJson(Flow.Result({ success: Schema.Number, error: Schema.String }))
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeUnknownSync(codec)
const exit = new Flow.Complete({ exit: Exit.succeed(42) })
const handoff = encode(
  new Flow.Handoff({ flow: "next", payload: Array.from({ length: 128 }, (_, i) => ({ ordinal: i })) })
)
const boundary = {
  readSet: [],
  writeSet: Array.from({ length: 128 }, (_, i) => "build/" + i),
  removes: ["build/old"],
  boundaryMode: "hard"
}
const parse = Schema.decodeUnknownSync(Action.FileBoundary)
const parseCache = Schema.decodeUnknownSync(Action.CacheEnvironment)
const environment = {
  layers: ["compiler@2"],
  capabilities: Object.fromEntries(Array.from({ length: 64 }, (_, i) => ["group" + i, ["a", "b", "c"]]))
}

bench("cap a late attempt against expiration", () => {
  R.nextDelay(policy, 25, { elapsedMs: 1900 })
}, options)
bench("classify the last of 128 terminal tags", () => {
  R.decide(policy, { error, attempt: 2 })
}, options)
bench("encode a successful flow exit", () => {
  encode(exit)
}, options)
bench("restore a handoff of 128 records", () => {
  decode(handoff)
}, options)
bench("check one removal against 128 output declarations", () => {
  parse(boundary)
}, options)
bench("restore 64 capability groups", () => {
  parseCache(environment)
}, options)
