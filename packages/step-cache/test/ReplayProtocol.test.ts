import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import * as Client from "effect/unstable/http/HttpClient"
import * as ClientError from "effect/unstable/http/HttpClientError"
import * as Remote from "../src/RemoteCacheStore.ts"
import { a, b, fence, item, read, replay, selector } from "./ReplayFixtures.ts"
import { offline } from "./ReplayTransport.ts"

const failure = Remote.make({ endpoint: "https://cache.invalid" }).pipe(
  Effect.provideService(
    Client.HttpClient,
    Client.make((request) =>
      Effect.fail(
        new ClientError.HttpClientError({
          reason: new ClientError.TransportError({ request, cause: new Error("unavailable") })
        })
      )
    )
  )
)

it.effect("a versioned endpoint keeps its prefix and removes all trailing separators", () =>
  Effect.gen(function*() {
    const http = offline(() => Response.json(a))
    yield* read(yield* http.store)
    expect(http.calls[0]!.url.pathname).toBe("/artifacts/v2/ac/draw")
  }))
it.effect("all methods address the same single path component for display labels", () =>
  Effect.gen(function*() {
    const value = item({ keyDigest: "résumé / flow #2?" })
    const http = offline(() => Response.json(value))
    const store = yield* http.store
    yield* store.put(value)
    yield* read(store, value)
    yield* store.evict(value.keyDigest)
    expect(http.calls.map((call) => call.url.pathname)).toEqual(
      Array(3).fill("/artifacts/v2/ac/r%C3%A9sum%C3%A9%20%2F%20flow%20%232%3F")
    )
  }))
it.effect("an escaped-looking key and a raw label retain separate names", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 404 }))
    const store = yield* http.store
    yield* store.get("a%20b")
    yield* store.get("a b")
    expect(http.calls.map((x) => x.url.pathname.split("/").at(-1))).toEqual(["a%2520b", "a%20b"])
  }))
it.effect("run labels round-trip through both query strings including a zero event", () =>
  Effect.gen(function*() {
    const e = item({ recordedRunId: "a + b & c/λ" })
    const http = offline(() => Response.json(e))
    const s = yield* http.store
    yield* replay(s, e)
    yield* s.evict(e.keyDigest, fence(e))
    for (const call of http.calls) {
      expect(Object.fromEntries(call.url.searchParams)).toEqual({
        recordedRunId: e.recordedRunId,
        recordedEventSeq: "0"
      })
    }
  }))
it.effect("a replay lookup does not leave query parameters on the next head request", () =>
  Effect.gen(function*() {
    const http = offline(() => Response.json(a))
    const s = yield* http.store
    yield* replay(s, a)
    yield* read(s)
    expect(http.calls.map((x) => x.url.searchParams.size)).toEqual([2, 0])
  }))
it.effect("a response for the right key can supply a fallback head with different provenance", () =>
  Effect.gen(function*() {
    const http = offline(() => Response.json(b))
    expect(yield* replay(yield* http.store, a)).toEqual(b)
  }))
it.effect("a missing key is decided by status even when the body looks like a hit", () =>
  Effect.gen(function*() {
    const http = offline(() => Response.json(a, { status: 404 }))
    expect(Option.isNone(yield* (yield* http.store).get(a.keyDigest, selector(a)))).toBe(true)
  }))
it.effect("a lookup without a body cannot masquerade as a successful cache miss", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 204 }))
    const err = yield* Effect.flip(read(yield* http.store))
    expect(["decode_failed", "persistence_failed"]).toContain(err.code)
  }))
it.effect("numeric strings cannot silently replace event coordinates on a response", () =>
  Effect.gen(function*() {
    const http = offline(() => Response.json({ ...a, recordedEventSeq: "0" }))
    expect((yield* Effect.flip(read(yield* http.store))).code).toBe("decode_failed")
  }))
it.effect("the client ignores additive transport fields when exposing a stored entry", () =>
  Effect.gen(function*() {
    const http = offline(() => Response.json({ ...a, region: "test" }))
    expect(yield* read(yield* http.store)).toStrictEqual(a)
  }))
it.effect("a 304 response cannot be used without a cached representation", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 304 }))
    expect((yield* Effect.flip(read(yield* http.store))).message).toContain("lookup with HTTP 304")
  }))
it.effect("lookup conflict is a failed request, unlike a publication conflict", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 409 }))
    const s = yield* http.store
    expect((yield* Effect.flip(read(s))).code).toBe("persistence_failed")
    expect((yield* s.put(a))._tag).toBe("Conflict")
  }))
it.effect("a missing publication endpoint is an error even though missing rows are normal", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 404 }))
    const s = yield* http.store
    expect((yield* Effect.flip(s.put(a))).message).toContain("publication with HTTP 404")
    expect(yield* s.evict(a.keyDigest)).toBe(false)
  }))
it.effect("PUT sends UTF-8 JSON including null metadata and multiline results", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 201 }))
    const value = item({ result: "line one\n℘ 世界", meta: null })
    yield* (yield* http.store).put(value)
    expect(http.calls[0]!.contentType).toMatch(/^application\/json/)
    expect(JSON.parse(http.calls[0]!.body)).toEqual(value)
  }))
it.effect("PUT emits identical bytes for equivalent nested objects inside arrays", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 201 }))
    const s = yield* http.store
    yield* s.put(item({ result: [{ z: 1, a: 2 }], meta: { n: 0, a: true } }))
    yield* s.put(item({ result: [{ a: 2, z: 1 }], meta: { a: true, n: 0 } }))
    expect(http.calls[0]!.body).toBe(http.calls[1]!.body)
  }))
it.effect("a successful publication does not need a JSON receipt body", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response("created", { status: 201 }))
    expect((yield* (yield* http.store).put(a))._tag).toBe("Inserted")
  }))
it.effect("transport failure during publication retains operation context and original cause", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip((yield* failure).put(a))
    expect(error.message).toContain("refused a publication")
    expect(error.cause).toBeInstanceOf(ClientError.HttpClientError)
  }))
it.effect("an unavailable eviction transport is not a missing key", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip((yield* failure).evict(a.keyDigest))
    expect(error).toMatchObject({ code: "persistence_failed", message: expect.stringContaining("refused an eviction") })
  }))
it.effect("conditional eviction keeps the selector out of the body", () =>
  Effect.gen(function*() {
    const http = offline(() => new Response(null, { status: 204 }))
    const high = item({ recordedEventSeq: Number.MAX_SAFE_INTEGER })
    yield* (yield* http.store).evict(a.keyDigest, fence(high))
    expect(http.calls[0]!.body).toBe("")
    expect(http.calls[0]!.url.searchParams.get("recordedEventSeq")).toBe("9007199254740991")
  }))
it.effect("a temporary publication failure is returned once and leaves the retry to the caller", () =>
  Effect.gen(function*() {
    let attempts = 0
    const http = offline(() => new Response(null, { status: ++attempts === 1 ? 503 : 201 }))
    const s = yield* http.store
    expect((yield* Effect.flip(s.put(a))).code).toBe("persistence_failed")
    expect(attempts).toBe(1)
    expect((yield* s.put(a))._tag).toBe("Inserted")
    expect(http.calls[0]!.body).toEqual(http.calls[1]!.body)
  }))
