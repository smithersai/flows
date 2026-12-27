import { Action, Flow, RetryPolicy as R } from "@smthrs/flow"
import { Effect, Exit, Option, Schema } from "effect"
import { expect, it } from "vitest"

const seed = Number(process.env.FUZZ_SEED ?? 731927) >>> 0
const runs = Number(process.env.FUZZ_RUNS ?? 256)
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("invalid FUZZ_RUNS")

function property(label: string, offset: number, check: (random: (max: number) => number) => void) {
  it(label, () => {
    let state = (seed + offset) >>> 0
    const random = (max: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return Math.floor((state / 4294967296) * max)
    }
    for (let i = 0; i < runs; i++) {
      try {
        check(random)
      } catch (cause) {
        throw new Error("FUZZ_SEED=" + seed + " case " + i, { cause })
      }
    }
  })
}

property("an unjittered backoff grows until it reaches its cap and stays there", 1, (random) => {
  const p = R.make({ initialMs: 1 + random(50), factor: 1 + random(4), maxMs: 100 + random(5000) })
  let expected = p.initialMs
  for (let n = 1; n <= 16; n++) {
    expect(R.nextDelay(p, n)).toEqual(Option.some(expected))
    expected = Math.min(p.maxMs, expected * p.factor)
  }
})

property("reducing the remaining deadline cannot increase a scheduled delay", 2, (random) => {
  const p = R.make({ initialMs: 5, factor: 2, maxMs: 250, expirationMs: 1000, jitterRatio: random(17) / 16 })
  const start = random(1000)
  const n = 1 + random(16)
  const sample = random(33) / 32
  const at = (elapsedMs: number) => Option.getOrElse(R.nextDelay(p, n, { elapsedMs, random: sample }), () => 0)
  expect(at(start + random(250))).toBeLessThanOrEqual(at(start))
})

property("a decoded retry policy agrees with its asynchronous engine decision", 3, (random) => {
  const p = R.make({
    initialMs: 3,
    factor: 1.5,
    maxMs: random(100),
    maxAttempts: 1 + random(7),
    expirationMs: random(300),
    nonRetryable: ["Final"]
  })
  const restored = Schema.decodeUnknownSync(R.RetryPolicy)(JSON.parse(JSON.stringify(p)))
  const state = { attempt: 1 + random(10), elapsedMs: random(400), error: { _tag: random(3) ? "Busy" : "Final" } }
  expect(Effect.runSync(R.decideEffect(restored, state))).toEqual(R.decide(p, state))
})

property("permuting declaration order never changes boundary acceptance", 4, (random) => {
  const selected = () => Array.from({ length: random(7) }, () => "out/" + random(16))
  const writes = selected()
  const removes = selected()
  const valid = Schema.is(Action.FileBoundary)
  const fields = { boundaryMode: "expected", readSet: [], writeSet: writes, removes }
  expect(valid(fields)).toBe(valid({ ...fields, writeSet: [...writes].reverse(), removes: [...removes].reverse() }))
})

const codec = Schema.toCodecJson(Flow.Result({ success: Schema.Number, error: Schema.String }))
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeUnknownSync(codec)
const transfer = (value: Parameters<typeof encode>[0]) => decode(JSON.parse(JSON.stringify(encode(value))))

property("nested handoff payloads are preserved even when their inner tags resemble flow results", 5, (random) => {
  const payload = Array.from({ length: random(9) }, () => ({
    _tag: ["Handoff", "Suspended", "Complete"][random(3)]!,
    values: [null, random(1000), false]
  }))
  const result = transfer(new Flow.Handoff({ flow: "next/" + random(7), payload }))
  expect(result._tag === "Handoff" && result.payload).toStrictEqual(payload)
})

property("a complete round preserves all generated signed integers through the JSON codec", 6, (random) => {
  const n = random(2 ** 32) - 2 ** 31
  const recovered = transfer(new Flow.Complete({ exit: Exit.succeed(n) }))
  expect(recovered._tag === "Complete" && recovered.exit).toEqual(Exit.succeed(n))
})

it("a raised action failure survives the complete round, storage and driver readback", () => {
  const result = transfer(new Flow.Complete({ exit: Exit.fail("offline") }))
  expect(result._tag).toBe("Complete")
  if (result._tag !== "Complete") throw new Error("unexpected settlement")
  expect(Exit.isFailure(result.exit)).toBe(true)
  expect(String(result.exit)).toContain("offline")
})

it("a parked round can be restored and followed by a handoff and a successful result", () => {
  const responses = [
    transfer(new Flow.Suspended()),
    transfer(new Flow.Handoff({ flow: "second", payload: { previous: 13 } })),
    transfer(new Flow.Complete({ exit: Exit.succeed(21) }))
  ]
  expect(responses.map((r) => r._tag)).toEqual(["Suspended", "Handoff", "Complete"])
  expect(responses.every((r) => Flow.isResult(r))).toBe(true)
})

it("a retrying action observes successive attempts and restores the enclosing attempt", () => {
  const observed: number[] = []
  const task = Effect.gen(function*() {
    const n = yield* Action.CurrentAttempt
    observed.push(n)
    if (n < 3) return yield* Effect.fail("busy")
    return n
  })
  const result = Effect.runSync(Effect.gen(function*() {
    const success = yield* Action.retry(task, { times: 2 })
    return [success, yield* Action.CurrentAttempt]
  }))
  expect(observed).toEqual([1, 2, 3])
  expect(result).toEqual([3, 1])
})

it("cache metadata remains scoped through a failed action and its retry", () => {
  const decoded = Schema.decodeUnknownSync(Action.CacheEnvironment)({
    layers: ["worker@1"],
    capabilities: { docs: ["read"] }
  })
  const seen: unknown[] = []
  const action = Effect.gen(function*() {
    seen.push(yield* Action.CurrentCacheEnvironment)
    if ((yield* Action.CurrentAttempt) === 1) return yield* Effect.fail("busy")
    return "ready"
  })
  const result = Effect.runSync(
    Action.retry(action, { times: 1 }).pipe(Effect.provide(Action.layerCacheEnvironment(decoded)))
  )
  expect(result).toBe("ready")
  expect(seen).toEqual([decoded, decoded])
  expect(Effect.runSync(Action.CurrentCacheEnvironment)).toBeUndefined()
})
