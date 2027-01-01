import { Exit, Schema } from "effect"
import { expect, it } from "vitest"
import { Complete, Result, ResultEncoded, Suspended } from "../src/Flow/Result.ts"

const codec = Schema.toCodecJson(Result({
  success: Schema.NumberFromString,
  error: Schema.Struct({ code: Schema.NumberFromString })
}))
const encode = Schema.encodeSync(codec)
const restore = Schema.decodeUnknownSync(codec)
const load = Schema.decodeUnknownSync(ResultEncoded)
const tryLoad = Schema.decodeUnknownExit(ResultEncoded)
const tryRestore = Schema.decodeUnknownExit(codec)

const alphabet = [
  { _tag: "Fail", error: { code: "-1" } },
  { _tag: "Fail", error: { code: "0" } },
  { _tag: "Interrupt", fiberId: 0 },
  { _tag: "Die", defect: "stopped" }
] as const

type Reason = typeof alphabet[number]

function* histories(prefix: ReadonlyArray<Reason> = []): Generator<ReadonlyArray<Reason>> {
  for (const reason of alphabet) {
    const next = [...prefix, reason]
    yield next
    if (next.length < 3) yield* histories(next)
  }
}

it("a completed failure admits typed errors anywhere in its cause while a suspension admits none", () => {
  // Every nonempty word of length <= 3, including repetitions. Storage
  // retains the wire values. Only the flow's own codec knows the error type.
  let completed = 0
  let suspended = 0
  let refused = 0
  for (const cause of histories()) {
    const expected = cause.map((reason) =>
      reason._tag === "Fail" ? { _tag: "Fail", error: { code: Number(reason.error.code) } } : reason
    )
    const failure = { _tag: "Complete", exit: { _tag: "Failure", cause } }
    const stored = load(JSON.parse(JSON.stringify(failure)))
    expect(stored).toStrictEqual(failure)
    const result = restore(stored)
    if (!(result instanceof Complete && Exit.isFailure(result.exit))) throw new Error("lost failure exit")
    expect(result.exit.cause.reasons).toMatchObject(expected)
    expect(encode(result)).toStrictEqual(failure)
    completed++

    const parked = { _tag: "Suspended", cause }
    if (cause.some((reason) => reason._tag === "Fail")) {
      expect(Exit.isFailure(tryLoad(parked))).toBe(true)
      expect(Exit.isFailure(tryRestore(parked))).toBe(true)
      refused++
    } else {
      const result = restore(load(parked))
      if (!(result instanceof Suspended)) throw new Error("lost suspension")
      expect(result.cause?.reasons).toMatchObject(expected)
      expect(encode(result)).toStrictEqual(parked)
      suspended++
    }
  }
  expect({ completed, suspended, refused }).toEqual({ completed: 84, suspended: 14, refused: 70 })
})

it("the generic journal retains encoded success data until the typed reader restores it", () => {
  const wire = { _tag: "Complete", exit: { _tag: "Success", value: "0" } }
  const stored = load(JSON.parse(JSON.stringify(encode(new Complete({ exit: Exit.succeed(0) })))))
  expect(stored).toStrictEqual(wire)
  expect(restore(stored)).toStrictEqual(new Complete({ exit: Exit.succeed(0) }))
  const unencoded = load({ _tag: "Complete", exit: { _tag: "Success", value: 0 } })
  expect(Exit.isFailure(tryRestore(unencoded))).toBe(true)
})

it("a malformed middle error survives generic storage but invalidates the whole typed exit", () => {
  const cause = [
    { _tag: "Interrupt", fiberId: 2 },
    { _tag: "Fail", error: { code: null } },
    { _tag: "Fail", error: { code: "1" } }
  ]
  const wire = { _tag: "Complete", exit: { _tag: "Failure", cause } }
  const stored = load(wire)
  expect(stored).toStrictEqual(wire)
  expect(Exit.isFailure(tryRestore(stored))).toBe(true)
})
