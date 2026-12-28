import { Crypto, Effect, Layer, Schema } from "effect"
import { expect, it } from "vitest"
import { Sha256 } from "../src/index.ts"
import { octets, recorder, sample, source, unavailable } from "./SchemaFixture.ts"

it("each source arm asks for the same standard algorithm exactly once", () => {
  const r = recorder()
  Effect.runSync(r.decode("hi"))
  Effect.runSync(r.decode(Uint8Array.of(2)))
  expect(r.calls.map((call) => call.algorithm)).toEqual(["SHA-256", "SHA-256"])
})
it("a string that looks like a stored digest is still treated as source text", () => {
  const r = recorder()
  expect(Effect.runSync(r.decode(sample))).toBe("ab".repeat(32))
  expect(r.calls[0]!.input).toEqual(new TextEncoder().encode(sample))
})
it("a textual byte-order mark is passed through as part of the document", () => {
  const r = recorder()
  Effect.runSync(r.decode("\ufeffa"))
  expect([...r.calls[0]!.input]).toEqual([239, 187, 191, 97])
})
it("the adapter leaves decomposed Unicode in its original form", () => {
  const r = recorder()
  Effect.runSync(r.decode("e\u0301"))
  expect([...r.calls[0]!.input]).toEqual([101, 204, 129])
})
it("line endings, blank padding and NUL are delivered verbatim", () => {
  const r = recorder()
  Effect.runSync(r.decode(" \r\n\u0000\t "))
  expect([...r.calls[0]!.input]).toEqual([32, 13, 10, 0, 9, 32])
})
it("binary input does not pass through a text decoder", () => {
  const r = recorder()
  Effect.runSync(r.decode(Uint8Array.of(0xc0, 0xaf, 0xfe, 0)))
  expect([...r.calls[0]!.input]).toEqual([192, 175, 254, 0])
})
it("an empty view inside a nonempty page delegates zero bytes", () => {
  const r = recorder()
  Effect.runSync(r.decode(Uint8Array.of(8, 9).subarray(1, 1)))
  expect(r.calls).toHaveLength(1)
  expect(r.calls[0]!.input.byteLength).toBe(0)
})
it("the provider sees an entire long document in one call", () => {
  const r = recorder()
  const doc = "λ".repeat(32769)
  Effect.runSync(r.decode(doc))
  expect(r.calls.map((c) => c.input.length)).toEqual([65538])
  expect([...r.calls[0]!.input.slice(-2)]).toEqual([206, 187])
})
it("reply formatting preserves byte order and pads each low-valued octet", () => {
  const reply = octets(0)
  reply.set([1, 10, 16, 127, 128, 255])
  expect(Effect.runSync(recorder(reply).decode("x"))).toBe("010a107f80ff" + "00".repeat(26))
})
it("the host may return a nonzero-offset reply without exposing its padding", () => {
  const padded = new Uint8Array(42).fill(255)
  padded.fill(0x42, 5, 37)
  expect(Effect.runSync(recorder(padded.subarray(5, 37)).decode("doc"))).toBe("42".repeat(32))
})
it("an already returned string survives reuse of the host reply buffer", () => {
  const page = octets(0x12)
  const r = recorder(page)
  const first = Effect.runSync(r.decode("first"))
  page.fill(0x34)
  expect(Effect.runSync(r.decode("second"))).toBe("34".repeat(32))
  expect(first).toBe("12".repeat(32))
})
it("the output schema rejects a truncated host response rather than padding it", () => {
  const r = recorder(new Uint8Array(31))
  const error = Effect.runSync(Effect.flip(r.decode("x")))
  expect(error.message).toContain("^[0-9a-f]{64}$")
  expect(r.calls).toHaveLength(1)
})
it("a response containing a second field cannot be silently truncated", () => {
  const r = recorder(new Uint8Array(33))
  expect(Effect.runSync(Effect.flip(r.decode("x")))._tag).toBe("SchemaError")
})
it("creating a decode effect dispatches no service request", () => {
  const r = recorder()
  const task = r.decode("pending")
  expect(r.calls).toEqual([])
  Effect.runSync(task)
  expect(r.calls).toHaveLength(1)
})
it("running the same decode again does not reuse a cached service result", () => {
  const r = recorder()
  const task = r.decode("same input")
  Effect.runSync(task)
  Effect.runSync(task)
  expect(r.calls).toHaveLength(2)
})
it("one prepared decode can use two different provider layers", () => {
  const task = source("title")
  const a = recorder(octets(0x30)), b = recorder(octets(0x41))
  expect(Effect.runSync(Effect.provide(task, a.layer))).toBe("30".repeat(32))
  expect(Effect.runSync(Effect.provide(task, b.layer))).toBe("41".repeat(32))
})
it("a nested service substitution restores the outer provider after success", () => {
  const outer = recorder(octets(0)), inner = recorder(octets(1))
  const program = Effect.gen(function*() {
    const a = yield* source("before")
    const b = yield* inner.decode("during")
    const c = yield* source("after")
    return [a, b, c]
  })
  expect(Effect.runSync(Effect.provide(program, outer.layer))).toEqual([
    "00".repeat(32),
    "01".repeat(32),
    "00".repeat(32)
  ])
  expect(outer.calls).toHaveLength(2)
})
it("a nested failing service never falls back to the surrounding provider", () => {
  const outer = recorder(), inner = recorder("unavailable")
  const program = Effect.gen(function*() {
    const failure = yield* Effect.flip(inner.decode("bad"))
    expect(failure._tag).toBe("SchemaError")
    expect(outer.calls).toHaveLength(0)
    return yield* source("good")
  })
  expect(Effect.runSync(Effect.provide(program, outer.layer))).toBe("ab".repeat(32))
})
it("the same prepared source can recover from an invalid response with a new layer", () => {
  const task = source("report")
  const invalid = recorder(new Uint8Array(0)), valid = recorder()
  Effect.runSync(Effect.flip(Effect.provide(task, invalid.layer)))
  expect(Effect.runSync(Effect.provide(task, valid.layer))).toBe("ab".repeat(32))
})
it("a failed request retains the original provider diagnostic in the schema issue", () => {
  const r = recorder("unavailable")
  const failure = Effect.runSync(Effect.flip(r.decode(Uint8Array.of(1, 2))))
  expect(failure.message).toContain(String(unavailable))
  expect(r.calls).toHaveLength(1)
})
it("a single layer acquisition serves an entire array and releases on success", async () => {
  const r = recorder()
  const events: string[] = []
  const layer = Layer.effect(
    Crypto.Crypto,
    Effect.acquireRelease(
      Effect.sync(() => {
        events.push("open")
        return r.service
      }),
      () =>
        Effect.sync(() => {
          events.push("close")
        })
    )
  )
  const run = Schema.decodeUnknownEffect(Schema.Array(Sha256))(["one", "two", Uint8Array.of(0)])
  const result = await Effect.runPromise(Effect.provide(run, layer))
  expect(events).toEqual(["open", "close"])
  expect(result).toEqual(Array(3).fill("ab".repeat(32)))
  expect(r.calls).toHaveLength(3)
})
it("a layer release runs even when validation of the returned bytes fails", async () => {
  const r = recorder(new Uint8Array(2))
  let released = 0
  const layer = Layer.effect(
    Crypto.Crypto,
    Effect.acquireRelease(
      Effect.succeed(r.service),
      () =>
        Effect.sync(() => {
          released++
        })
    )
  )
  const failure = await Effect.runPromise(Effect.flip(Effect.provide(source("report"), layer)))
  expect(failure._tag).toBe("SchemaError")
  expect(released).toBe(1)
})
it("concurrent consumers can choose different replies without sharing a service binding", async () => {
  const left = recorder(octets(0x05)), right = recorder(octets(0x60))
  const task = source("report")
  const results = await Effect.runPromise(
    Effect.all([Effect.provide(task, left.layer), Effect.provide(task, right.layer)], { concurrency: 2 })
  )
  expect(results).toEqual(["05".repeat(32), "60".repeat(32)])
  expect([left.calls.length, right.calls.length]).toEqual([1, 1])
})
it("asynchronous service completion is awaited before reply validation", async () => {
  const r = recorder()
  const service = Crypto.make({
    randomBytes: () => {
      throw new Error("unused")
    },
    digest: (algorithm, input) => Effect.yieldNow.pipe(Effect.andThen(r.service.digest(algorithm, input)))
  })
  const result = await Effect.runPromise(source("title").pipe(Effect.provideService(Crypto.Crypto, service)))
  expect(result).toBe("ab".repeat(32))
  expect(r.calls).toHaveLength(1)
})
