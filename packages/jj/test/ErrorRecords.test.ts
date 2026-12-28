import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { isJjError, Jj, JjError, jjError, layerNoop } from "../src/Jj.ts"

const encode = Schema.encodeSync(JjError)
const decode = Schema.decodeUnknownSync(JjError)
const base = jjError({ method: "diff", code: "invalid_ref", description: "missing revision" })

it("durable JSON restores a typed error including its structured host cause", () => {
  const failure = new JjError({
    code: "unknown",
    message: "busy",
    command: "jj status",
    cause: { reason: "busy", attempt: 2 }
  })
  const restored = decode(JSON.parse(JSON.stringify(encode(failure))))
  expect(restored).toBeInstanceOf(JjError)
  expect(restored).toMatchObject({ message: "busy", command: "jj status", cause: { reason: "busy", attempt: 2 } })
})

it("legacy minimal records decode without module or method metadata", () => {
  const failure = decode({ _tag: "@smthrs/jj/JjError", code: "conflict", message: "overlap" })
  expect(isJjError(failure)).toBe(true)
  expect(failure.method).toBeUndefined()
  expect(failure.module).toBeUndefined()
})

it("an unsupported diagnostic code fails durable schema decoding", () => {
  expect(Schema.decodeUnknownResult(JjError)({ ...encode(base), code: "later" })._tag).toBe("Failure")
})

it("a tagged plain journal record is recognized without class identity", () => {
  const raw = JSON.parse(JSON.stringify(encode(base)))
  expect(raw).not.toBeInstanceOf(JjError)
  expect(isJjError(raw)).toBe(true)
})

it("a host error with a similar code and message keeps its own identity", () => {
  expect(isJjError({ _tag: "PlatformError", code: base.code, message: base.message })).toBe(false)
})

it("an empty description leaves the command available without dangling message punctuation", () => {
  const failure = jjError({ code: "unknown", method: "status", command: "jj status", description: "" })
  expect(failure.message).toBe("unknown: Jj.status")
  expect(failure.command).toBe("jj status")
})

it("a nested provider restores the caller's service after a failed operation", async () => {
  const program = Effect.gen(function*() {
    const outer = yield* Jj
    const error = yield* Effect.flip(
      Effect.flatMap(Jj, (j) => j.diff("a", "b")).pipe(Effect.provide(layerNoop({ diff: () => Effect.fail(base) })))
    )
    expect(error).toBe(base)
    expect(yield* Jj).toBe(outer)
    return yield* outer.diff("a", "b")
  })
  expect(await Effect.runPromise(program.pipe(Effect.provide(layerNoop({ diff: () => Effect.succeed("original") })))))
    .toBe("original")
})

it("the no-op layer forwards optional workspace revisions to a partial implementation", async () => {
  const calls: unknown[][] = []
  const layer = layerNoop({
    workspaceAdd: (...args) =>
      Effect.sync(() => {
        calls.push(args)
      })
  })
  await Effect.runPromise(Effect.flatMap(Jj, (j) => j.workspaceAdd("side", "out", "rev")).pipe(Effect.provide(layer)))
  expect(calls).toEqual([["side", "out", "rev"]])
})
