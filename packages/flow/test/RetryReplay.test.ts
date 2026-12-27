import { RetryPolicy as R } from "@smthrs/flow"
import { Effect, Option, Schema } from "effect"
import { expect, it } from "vitest"

const policy = R.make({
  initialMs: 8,
  factor: 2,
  maxMs: 50,
  maxAttempts: 5,
  expirationMs: 100,
  nonRetryable: ["Final"]
})
const judge = (attempt: number, elapsedMs: number, error: unknown = "transient") =>
  R.decide(policy, { attempt, elapsedMs, error })

it("attempt exhaustion explains a stop even after the deadline", () => {
  expect(judge(5, 101)).toEqual(R.giveUp("exhausted"))
})
it("the last available attempt can consume exactly the remaining initial interval", () => {
  expect(judge(4, 92)).toEqual(R.retryAfter(8))
})
it("a one-millisecond deficit expires an otherwise available attempt", () => {
  expect(judge(4, 93)).toEqual(R.giveUp("expired"))
})
it("meeting the deadline leaves no positive retry window", () => {
  expect(judge(1, 100)).toEqual(R.giveUp("expired"))
})
it("an omitted elapsed time keeps a persisted policy independent of host time", () => {
  expect(R.decide(policy, { attempt: 4, error: null })).toEqual(R.retryAfter(50))
})
it("the backoff cap wins when the time budget is larger", () => {
  expect(judge(4, 25)).toEqual(R.retryAfter(50))
})
it("the remaining budget wins if it is one tick below the cap", () => {
  expect(judge(4, 51)).toEqual(R.retryAfter(49))
})
it("a fractional remainder is not rounded up to a schedulable interval", () => {
  expect(judge(3, 92.001)).toEqual(R.giveUp("expired"))
})
it("fractional jitter survives an expiration cap without integer rounding", () => {
  expect(R.nextDelay({ ...policy, jitterRatio: 0.5 }, 4, { elapsedMs: 81, random: 0.25 })).toEqual(Option.some(11.875))
})
it("full jitter may deliberately yield a zero delay while retaining a retry", () => {
  expect(R.decide({ ...policy, jitterRatio: 1 }, { attempt: 2, random: 0, error: null })).toEqual(R.retryAfter(0))
})
it("jitter cannot rescue an attempt whose full interval no longer fits", () => {
  expect(R.nextDelay({ ...policy, jitterRatio: 1 }, 1, { elapsedMs: 93, random: 0 })).toEqual(Option.none())
})
it("a missing jitter sample uses the unshortened delay", () => {
  expect(R.nextDelay({ ...policy, jitterRatio: 0.25 }, 3)).toEqual(Option.some(32))
})
it("an explicit zero jitter ratio leaves the elapsed-time cap intact", () => {
  expect(R.nextDelay({ ...policy, jitterRatio: 0 }, 3, { random: 0, elapsedMs: 78 })).toEqual(Option.some(22))
})
it("a zero factor still permits its first delay before the multiplier applies", () => {
  const p = { ...policy, factor: 0 }
  expect(R.nextDelay(p, 1)).toEqual(Option.some(8))
  expect(R.nextDelay(p, 2)).toEqual(Option.none())
})
it("a malformed nonpositive interval remains exhaustion even with an elapsed deadline", () => {
  expect(R.decide({ ...policy, initialMs: 0 }, { attempt: 1, elapsedMs: 101, error: null })).toEqual(
    R.giveUp("exhausted")
  )
})
it("a terminal tag wins when both time and attempts have run out", () => {
  expect(judge(5, 200, { _tag: "Final" })).toEqual(R.giveUp("nonRetryable"))
})
it("a terminal tag on a real error takes priority over a transient name", () => {
  expect(judge(1, 0, Object.assign(new Error("busy"), { _tag: "Final" }))).toEqual(R.giveUp("nonRetryable"))
})
it("a transient tag takes priority over a matching terminal error name", () => {
  const error = Object.assign(new Error("temporary"), { _tag: "Busy", name: "Final" })
  expect(judge(1, 0, error)).toEqual(R.retryAfter(8))
})
it("a non-string tag leaves the actual Error name available", () => {
  expect(R.errorTag(Object.assign(new RangeError(), { _tag: 5 }))).toBe("RangeError")
})
it("a JSON object with only a name does not acquire native error semantics", () => {
  expect(judge(1, 0, { name: "Final" })).toEqual(R.retryAfter(8))
})
it("a string matching a configured terminal tag is still an untagged failure", () => {
  expect(judge(1, 0, "Final")).toEqual(R.retryAfter(8))
})
it("the terminal list uses whole tags without namespace-prefix matching", () => {
  expect(judge(1, 0, { _tag: "Final/temporary" })).toEqual(R.retryAfter(8))
})
it("quarantined evidence cannot be re-enabled with a custom terminal list", () => {
  expect(judge(2, 0, { _tag: "@smthrs/engine-store/AttemptEvidenceQuarantined" })).toEqual(R.giveUp("nonRetryable"))
})
it("explicit absence does not create optional keys in a stored policy", () => {
  const value = R.make({ initialMs: 1, factor: 1, maxMs: 1, maxAttempts: undefined, jitterRatio: undefined })
  expect(Object.keys(value).sort()).toEqual(["factor", "initialMs", "maxMs"])
})
it("a policy preserves explicit zeros and an empty terminal list through schema decoding", () => {
  const value = R.make({ ...policy, expirationMs: 0, maxAttempts: 0, jitterRatio: 0, nonRetryable: [] })
  expect(Schema.decodeUnknownSync(R.RetryPolicy)(JSON.parse(JSON.stringify(value)))).toStrictEqual(value)
})

// A reference using repeated integer growth and an explicit priority table.
// Exhaust both budget axes, including past-the-end states and a terminal error.
it("the retry decision agrees with the bounded two-budget model", () => {
  let checked = 0
  for (let attempt = 1; attempt <= 8; attempt++) {
    let interval = 8
    for (let step = 1; step < attempt; step++) interval = Math.min(interval + interval, 50)
    for (let elapsed = 0; elapsed <= 120; elapsed++) {
      for (const error of [{ _tag: "Final" }, { _tag: "Other" }, null]) {
        const expected = error?._tag === "Final" ?
          R.giveUp("nonRetryable")
          : attempt > 4 ?
          R.giveUp("exhausted")
          : elapsed > 92 ?
          R.giveUp("expired")
          : R.retryAfter(Math.min(100 - elapsed, interval))
        expect(judge(attempt, elapsed, error)).toStrictEqual(expected)
        checked++
      }
    }
  }
  expect(checked).toBe(2904)
})

it("the full finite jitter grid interpolates only after both caps", () => {
  let checked = 0
  for (let elapsedMs = 0; elapsedMs <= 92; elapsedMs++) {
    const top = Math.min(50, 100 - elapsedMs)
    for (let ratio = 0; ratio <= 8; ratio++) {
      for (let sample = 0; sample <= 8; sample++) {
        const delay = R.nextDelay({ ...policy, jitterRatio: ratio / 8 }, 4, { elapsedMs, random: sample / 8 })
        expect(delay).toEqual(Option.some(top - top * ratio * (8 - sample) / 64))
        checked++
      }
    }
  }
  expect(checked).toBe(7533)
})

it("a serialized retry history gives the same engine decisions after worker restart", () => {
  const decode = Schema.decodeUnknownSync(R.RetryPolicy)
  let entry = { policy, attempt: 1, elapsedMs: 0 }
  const delays: number[] = []
  while (entry.attempt <= 5) {
    const saved = JSON.parse(JSON.stringify(entry)) as typeof entry
    const decision = Effect.runSync(R.decideEffect(decode(saved.policy), { ...saved, error: { _tag: "Busy" } }))
    if (decision._tag === "GiveUp") {
      expect(decision.reason).toBe("exhausted")
      break
    }
    delays.push(decision.delayMs)
    entry = { policy, attempt: saved.attempt + 1, elapsedMs: saved.elapsedMs + decision.delayMs }
  }
  expect(delays).toEqual([8, 16, 32, 44])
})
