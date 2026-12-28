import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import * as Request from "effect/unstable/http/HttpClientRequest"
import { exchange, get, host, payload, send, transport, url } from "./HostFixtures.ts"

it.effect("the aggregate client selects manual redirects for ordinary requests", () =>
  host(Effect.gen(function*() {
    const { call } = yield* exchange()
    expect(call.init.redirect).toBe("manual")
  })))
it.effect("an independent abort signal accompanies each execution of one request", () =>
  host(Effect.gen(function*() {
    const { fetch, calls } = transport(() => new Response("ok"))
    yield* send(get, fetch)
    yield* send(get, fetch)
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal)
    expect(calls[1]!.init.signal).not.toBe(calls[0]!.init.signal)
  })))
it.effect("HEAD probes use no request body and expose response metadata", () =>
  host(Effect.gen(function*() {
    const { call, response } = yield* exchange(Request.head(url), () =>
      new Response(null, { headers: { "content-length": "37" } }))
    expect(call.init.method).toBe("HEAD")
    expect(call.init.body ?? null).toBeNull()
    expect(response.headers["content-length"]).toBe("37")
  })))
it.effect("query parameters augment an existing query without flattening reserved characters", () =>
  host(Effect.gen(function*() {
    const req = Request.setUrlParams(Request.get(url + "?page=3"), { q: "a+b & λ", sort: "a=b" })
    const { call } = yield* exchange(req)
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ page: "3", q: "a+b & λ", sort: "a=b" })
  })))
it.effect("request copies can add headers without modifying a reused base request", () =>
  host(Effect.gen(function*() {
    const { call } = yield* exchange(Request.setHeaders(get, { "X-Edition": "second" }))
    expect(call.headers.get("x-edition")).toBe("second")
    expect((yield* exchange(get)).call.headers.has("x-edition")).toBe(false)
  })))
it.effect("a JSON POST arrives at fetch with nested types and the JSON media type", () =>
  host(Effect.gen(function*() {
    const value = { visible: false, items: ["café", null, 42] }
    const { call } = yield* exchange(Request.post(url).pipe(Request.bodyJsonUnsafe(value)))
    expect(call.init.method).toBe("POST")
    expect(call.headers.get("content-type")).toContain("application/json")
    expect(JSON.parse(yield* Effect.promise(() => payload(call)))).toEqual(value)
  })))
it.effect("a binary PUT sends only the selected region of a backing buffer", () =>
  host(Effect.gen(function*() {
    const view = Uint8Array.of(9, 0, 255, 128, 9).subarray(1, 4)
    const { call } = yield* exchange(Request.put(url).pipe(Request.bodyUint8Array(view, "application/octet-stream")))
    expect(call.init.method).toBe("PUT")
    const buffer = yield* Effect.promise(() => new Response(call.init.body).arrayBuffer())
    expect([...new Uint8Array(buffer)]).toEqual([0, 255, 128])
  })))
it.effect("text uploads preserve CRLF and the caller's media type", () =>
  host(Effect.gen(function*() {
    const { call } = yield* exchange(Request.put(url).pipe(Request.bodyText("α,β\r\n", "text/csv")))
    expect(call.headers.get("content-type")).toContain("text/csv")
    expect(yield* Effect.promise(() => payload(call))).toBe("α,β\r\n")
  })))
it.effect("manual mode exposes the original response to a POST carrying a relative location", () =>
  host(Effect.gen(function*() {
    const { response, calls } = yield* exchange(
      Request.post(url),
      () => new Response("queued", { status: 303, headers: { location: "../next" } })
    )
    expect(response.status).toBe(303)
    expect(response.headers.location).toBe("../next")
    expect(yield* response.text).toBe("queued")
    expect(calls).toHaveLength(1)
  })))
it.effect("a no-content response has an empty readable text body", () =>
  host(Effect.gen(function*() {
    const { response } = yield* exchange(get, () => new Response(null, { status: 204 }))
    expect(yield* response.text).toBe("")
  })))
it.effect("the unfiltered host returns a structured application error as data", () =>
  host(Effect.gen(function*() {
    const { response } = yield* exchange(get, () => Response.json({ field: "title" }, { status: 422 }))
    expect(response.status).toBe(422)
    expect(yield* response.json).toEqual({ field: "title" })
  })))
it.effect("a service-unavailable response does not cause an implicit retry", () =>
  host(Effect.gen(function*() {
    const { response, calls } = yield* exchange(get, () =>
      new Response("busy", { status: 503, headers: { "Retry-After": "3" } }))
    expect(response.headers["retry-after"]).toBe("3")
    expect(response.status).toBe(503)
    expect(calls).toHaveLength(1)
  })))
it.effect("a partial response exposes its byte range and original binary octets", () =>
  host(Effect.gen(function*() {
    const { response } = yield* exchange(get, () =>
      new Response(Uint8Array.of(0, 255), { status: 206, headers: { "content-range": "bytes 2-3/5" } }))
    expect(response.headers["content-range"]).toBe("bytes 2-3/5")
    expect(new Uint8Array(yield* response.arrayBuffer)).toEqual(Uint8Array.of(0, 255))
  })))
it.effect("response stream consumers see all chunks of a web ReadableStream in order", () =>
  host(Effect.gen(function*() {
    const { response } = yield* exchange(get, () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.of(4))
            controller.enqueue(Uint8Array.of(5, 6))
            controller.close()
          }
        })
      ))
    const chunks = yield* Stream.runCollect(response.stream)
    expect(chunks.flatMap((chunk) => [...chunk])).toEqual([4, 5, 6])
  })))
it.effect("JSON decoding can reuse a cached text body", () =>
  host(Effect.gen(function*() {
    const { response } = yield* exchange(get, () => new Response("{\"value\":1}"))
    expect(yield* response.text).toBe("{\"value\":1}")
    expect(yield* response.json).toEqual({ value: 1 })
  })))
it.effect("a malformed response fails at JSON decoding and retains its HTTP status", () =>
  host(Effect.gen(function*() {
    const { response } = yield* exchange(get, () => new Response("{", { status: 202 }))
    expect(yield* Effect.flip(response.json)).toMatchObject({
      _tag: "HttpClientError",
      reason: { _tag: "DecodeError" }
    })
    expect(response.status).toBe(202)
  })))
it.effect("a rejected fetch enters the transport channel with the original request", () =>
  host(Effect.gen(function*() {
    const { fetch } = transport(() => Promise.reject(new Error("offline")))
    const error = yield* Effect.flip(send(get, fetch))
    expect(error).toMatchObject({ _tag: "HttpClientError", reason: { _tag: "TransportError", request: { url } } })
  })))
it.effect("resubmitting a failed effect invokes the transport again", () =>
  host(Effect.gen(function*() {
    let ready = false
    const { fetch, calls } = transport(() => ready ? new Response("ready") : Promise.reject(new Error("pending")))
    const task = send(get, fetch)
    yield* Effect.flip(task)
    ready = true
    expect(yield* (yield* task).text).toBe("ready")
    expect(calls).toHaveLength(2)
  })))
it.effect("replaying an exchange constructs a fresh readable response every time", () =>
  host(Effect.gen(function*() {
    let counter = 0
    const { fetch } = transport(() => new Response(String(++counter)))
    const read = Effect.flatMap(send(get, fetch), (res) => res.text)
    expect(yield* read).toBe("1")
    expect(yield* read).toBe("2")
  })))
it.effect("concurrent clients can use distinct local transports for the same URL", () =>
  host(Effect.gen(function*() {
    const results = yield* Effect.forEach(["draft", "final"], (label) =>
      Effect.gen(function*() {
        const { fetch } = transport(() => new Response(label))
        return yield* (yield* send(get, fetch)).text
      }), { concurrency: 2 })
    expect(results).toEqual(["draft", "final"])
  })))
