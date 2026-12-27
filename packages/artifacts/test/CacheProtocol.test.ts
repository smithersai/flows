import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { cache } from "./ArtifactHost.ts"
import { bytes, sha256, text, withCrypto } from "./Crypto.ts"

const payload = bytes("shared artifact")
const key = sha256(payload)
const chunks = (parts: ReadonlyArray<Uint8Array>) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part)
        controller.close()
      }
    })
  )
it.effect("the configured path prefix is preserved for all protocol routes", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    yield* s.put(payload)
    yield* s.get(key)
    yield* s.has(key)
    yield* s.findMissing([key])
    const base = "https://artifacts.invalid/workspace/cas/"
    expect(host.calls.map((call) => [call.method, call.url])).toEqual([["PUT", base + key], ["GET", base + key], [
      "HEAD",
      base + key
    ], ["POST", base + "findMissing"]])
  })))

it.effect("a gateway on a custom port retains its nested endpoint", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(undefined, { endpoint: "https://example.invalid:9443/team/project" })
    yield* (yield* host.store).has("artifact")
    expect(host.calls[0]?.url).toBe("https://example.invalid:9443/team/project/cas/artifact")
  })))

it.effect("older display names remain a single encoded address in a HEAD request", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    expect(yield* (yield* host.store).has("révision 1")).toBe(false)
    expect(host.calls[0]?.url).toBe("https://artifacts.invalid/workspace/cas/r%C3%A9vision%201")
  })))

it.effect("a miss reports the caller's logical address even when encoded on the wire", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    expect(yield* Effect.flip(s.get("entry 5"))).toMatchObject({ code: "artifact_missing", digest: "entry 5" })
    expect(host.calls[0]?.url).toContain("entry%205")
  })))

it.effect("ordinary client labels are applied to reads and batch probes as well as writes", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(undefined, { headers: { "x-workspace": "demo" } })
    const s = yield* host.store
    yield* s.put(payload)
    yield* s.has(key)
    yield* s.get(key)
    yield* s.findMissing([key])
    expect(host.calls.map((c) => c.headers["x-workspace"])).toEqual(["demo", "demo", "demo", "demo"])
  })))

it.effect("PUT preserves arbitrary binary payloads including embedded zero bytes", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    const data = Uint8Array.of(0, 255, 0, 192, 128, 1)
    const address = yield* s.put(data)
    expect(host.objects.get(address)).toEqual(data)
    expect(host.calls[0]?.headers["content-type"]).toBe("application/octet-stream")
  })))

it.effect("PUT transmits a typed-array view without either adjacent byte", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    const key = yield* s.put(Uint8Array.of(8, 1, 2, 9).subarray(1, 3))
    expect(host.objects.get(key)).toEqual(Uint8Array.of(1, 2))
  })))

it.effect("a zero-byte publication is still sent and can be downloaded", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    const id = yield* s.put(new Uint8Array())
    expect(yield* s.get(id)).toHaveLength(0)
    expect(host.methods()).toEqual(["PUT", "GET"])
  })))

it.effect("an acknowledged upload needs no response body or server-generated id", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response(null, { status: 204 }))
    expect(yield* (yield* host.store).put(payload)).toBe(key)
    expect(host.methods()).toEqual(["PUT"])
  })))

it.effect("a failed upload has no implicit retries and a later caller can publish", () =>
  withCrypto(Effect.gen(function*() {
    let first = true
    const host = cache(() => {
      if (first) {
        first = false
        return new Response(null, { status: 503 })
      }
      return undefined
    })
    const s = yield* host.store
    expect(yield* Effect.flip(s.put(payload))).toMatchObject({
      code: "transport_failed",
      message: expect.stringContaining("503")
    })
    expect(host.methods()).toEqual(["PUT"])
    yield* s.put(payload)
    expect(host.objects.get(key)).toEqual(payload)
  })))

it.effect("a download cap does not constrain uploads or presence probes", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(undefined, { maxDownloadBytes: 1 })
    const s = yield* host.store
    yield* s.put(payload)
    expect(yield* s.has(key)).toBe(true)
    expect(yield* Effect.flip(s.get(key))).toMatchObject({ code: "transport_failed" })
    expect(host.methods()).toEqual(["PUT", "HEAD", "GET"])
  })))

it.effect("stream fragments are reassembled in order including a split UTF-8 character", () =>
  withCrypto(Effect.gen(function*() {
    const data = bytes("a🙂b")
    const host = cache(() => chunks([data.slice(0, 2), data.slice(2, 4), data.slice(4)]))
    expect(yield* (yield* host.store).get(sha256(data))).toEqual(data)
  })))

it.effect("the declared byte budget is inclusive", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(
      () => new Response(Uint8Array.from(payload), { headers: { "Content-Length": String(payload.length) } }),
      { maxDownloadBytes: payload.length }
    )
    expect(yield* (yield* host.store).get(key)).toEqual(payload)
  })))

it.effect("the streaming limit applies to total bytes across individually small chunks", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => chunks([bytes("12"), bytes("34"), bytes("56")]), { maxDownloadBytes: 5 })
    const failure = yield* Effect.flip((yield* host.store).get(key))
    expect(failure).toMatchObject({ code: "transport_failed", message: expect.stringContaining("6 bytes") })
  })))

it.effect("an absent body is a successful read for an empty artifact", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response(null, { status: 204 }))
    expect(yield* (yield* host.store).get(sha256(new Uint8Array()))).toHaveLength(0)
  })))

it.effect("a miss takes precedence over sizing an explanatory response body", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response("object absent", { status: 404, headers: { "Content-Length": "13" } }), {
      maxDownloadBytes: 2
    })
    expect(yield* Effect.flip((yield* host.store).get(key))).toMatchObject({ code: "artifact_missing", digest: key })
  })))

it.effect("an unsuccessful status takes priority over body decoding", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response("busy", { status: 500, headers: { "Content-Length": "4" } }), {
      maxDownloadBytes: 1
    })
    expect(yield* Effect.flip((yield* host.store).get(key))).toMatchObject({
      code: "transport_failed",
      message: expect.stringContaining("500")
    })
  })))

it.effect("the next download recovers after a transient service outage", () =>
  withCrypto(Effect.gen(function*() {
    let available = false
    const host = cache(() => available ? undefined : new Response(null, { status: 503 }))
    host.objects.set(key, payload)
    const s = yield* host.store
    const read = s.get(key)
    expect(yield* Effect.flip(read)).toMatchObject({ code: "transport_failed" })
    available = true
    expect(yield* read).toEqual(payload)
    expect(host.methods()).toEqual(["GET", "GET"])
  })))

it.effect("mutating a downloaded array does not alter the next read", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    host.objects.set(key, payload)
    const s = yield* host.store
    const first = yield* s.get(key)
    first.fill(0)
    expect(yield* s.get(key)).toEqual(payload)
    expect(host.methods()).toEqual(["GET", "GET"])
  })))

it.effect("HEAD sees server eviction even after a successful publication", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    yield* s.put(payload)
    expect(yield* s.has(key)).toBe(true)
    host.objects.clear()
    expect(yield* s.has(key)).toBe(false)
    expect(host.methods()).toEqual(["PUT", "HEAD", "HEAD"])
  })))

it.effect("HEAD never issues a GET when the server does not support probing", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response(null, { status: 405 }))
    expect(yield* Effect.flip((yield* host.store).has(key))).toMatchObject({
      code: "transport_failed",
      message: expect.stringContaining("405")
    })
    expect(host.methods()).toEqual(["HEAD"])
  })))

it.effect("empty single-pass iterators require no transport", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    expect(yield* s.findMissing(new Set<string>().values())).toEqual([])
    expect(host.calls).toHaveLength(0)
  })))

it.effect("a mixed batch serializes unique logical ids once in input order", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    host.objects.set(key, payload)
    const s = yield* host.store
    expect(yield* s.findMissing(["β 1", key, "β 1", "a", key].values())).toEqual(["β 1", "a"])
    expect(host.methods()).toEqual(["POST"])
    expect(JSON.parse(text(host.calls[0]?.body)!)).toEqual({ digests: ["β 1", key, "a"] })
  })))

it.effect("an empty address aborts the entire probe before submission", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    expect(yield* Effect.flip(s.findMissing([key, "", "next"]))).toMatchObject({ code: "invalid_digest" })
    expect(host.calls).toHaveLength(0)
  })))

it.effect("a batched endpoint returning 404 is a protocol failure instead of a list of misses", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response(null, { status: 404 }))
    expect(yield* Effect.flip((yield* host.store).findMissing([key]))).toMatchObject({
      code: "transport_failed",
      message: expect.stringContaining("404")
    })
  })))

it.effect("a successful response without a batch document cannot confirm publication", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => new Response(null, { status: 204 }))
    expect(yield* Effect.flip((yield* host.store).findMissing([key]))).toMatchObject({ code: "transport_failed" })
  })))

it.effect("a mixed-type missing list rejects the entire batch including valid entries", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => Response.json({ missing: ["first", 7] }))
    expect(yield* Effect.flip((yield* host.store).findMissing(["first", "second"]))).toMatchObject({
      code: "transport_failed"
    })
  })))

it.effect("a batch response with extra server statistics retains the missing subset", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(() => Response.json({ missing: ["b"], count: 1 }))
    expect(yield* (yield* host.store).findMissing(["a", "b"])).toEqual(["b"])
  })))

it.effect("JSON probe documents are independent of the artifact download budget", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache(undefined, { maxDownloadBytes: 1 })
    expect(yield* (yield* host.store).findMissing([key])).toEqual([key])
  })))

it.effect("a publication after a batch miss is visible on the next confirmation", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const s = yield* host.store
    const probe = s.findMissing([key, "another"])
    expect(yield* probe).toEqual([key, "another"])
    yield* s.put(payload)
    expect(yield* probe).toEqual(["another"])
    expect(host.methods()).toEqual(["POST", "PUT", "POST"])
  })))
