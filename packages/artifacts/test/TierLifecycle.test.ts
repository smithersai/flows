import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import { ArtifactStore as Store, CombinedArtifacts as Combined } from "../src/index.ts"
import { bytes, sha256, text, withCrypto } from "./Crypto.ts"

const payload = bytes("shared")
const key = sha256(payload)
const refusal = new Store.ArtifactStoreError({ code: "unavailable", message: "offline" })
const corrupt = new Store.ArtifactCorruption({
  code: "artifact_corruption",
  recordedDigest: key,
  measuredDigest: sha256(bytes("partial"))
})
const combine = (local: Store.Service, remote: Store.Service) => Combined.make({ local, remote })
it.effect("empty content is a hit even when the byte length is zero", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    const key = yield* s.put(new Uint8Array())
    expect(yield* s.has(key)).toBe(true)
    expect(yield* s.get(key)).toHaveLength(0)
    expect(yield* s.findMissing([key])).toEqual([])
  })))

it.effect("a subarray stores only its visible range", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    const input = Uint8Array.of(9, 1, 2, 3, 9)
    const key = yield* s.put(input.subarray(1, 4))
    expect(yield* s.get(key)).toEqual(Uint8Array.of(1, 2, 3))
    expect(yield* s.put(Uint8Array.of(1, 2, 3))).toBe(key)
  })))

it.effect("a producer can reuse its buffer for a second publication", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    const buf = bytes("first")
    const first = yield* s.put(buf)
    buf.set(bytes("other"))
    const second = yield* s.put(buf)
    expect(text(yield* s.get(first))).toBe("first")
    expect(text(yield* s.get(second))).toBe("other")
  })))

it.effect("separate memory stores do not share a mutable namespace", () =>
  withCrypto(Effect.gen(function*() {
    const left = Store.makeMemory()
    const right = Store.makeMemory()
    const key = yield* left.put(payload)
    expect(yield* right.has(key)).toBe(false)
    expect(yield* right.findMissing([key])).toEqual([key])
  })))

it.effect("a reusable read effect sees a publication made after a miss", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    const read = s.get(key)
    expect(yield* Effect.flip(read)).toMatchObject({ code: "artifact_missing", digest: key })
    yield* s.put(payload)
    expect(yield* read).toEqual(payload)
  })))

it.effect("a reusable batch probe recomputes membership on each run", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    const probe = s.findMissing([key, "other", key])
    expect(yield* probe).toEqual([key, "other"])
    yield* s.put(payload)
    expect(yield* probe).toEqual(["other"])
  })))

it.effect("a generator of addresses is consumed once in first occurrence order", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    yield* s.put(payload)
    function* ids() {
      yield "b"
      yield key
      yield "a"
      yield "b"
    }
    expect(yield* s.findMissing(ids())).toEqual(["b", "a"])
  })))

it.effect("a failed batch never leaks a partial miss list", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    yield* s.put(payload)
    expect(yield* Effect.flip(s.findMissing(["first", key, ""]))).toMatchObject({ code: "invalid_digest" })
    expect(yield* s.findMissing(["first", key])).toEqual(["first"])
  })))

it.effect("concurrent readers receive independent buffers", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    yield* s.put(payload)
    const [left, right] = yield* Effect.all([s.get(key), s.get(key)], { concurrency: 2 })
    expect(left.buffer).not.toBe(right.buffer)
    left.fill(0)
    expect(right).toEqual(payload)
  })))

it.effect("independent layer builds do not leak prior publications", () =>
  withCrypto(Effect.gen(function*() {
    const save = Effect.gen(function*() {
      return yield* (yield* Store.ArtifactStore).put(payload)
    })
    const saved = yield* save.pipe(Effect.provide(Store.layerMemory))
    const present = yield* Effect.gen(function*() {
      return yield* (yield* Store.ArtifactStore).has(saved)
    }).pipe(Effect.provide(Store.layerMemory))
    expect(present).toBe(false)
  })))

it.effect("a local host failure cannot be reclassified as a cache miss", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    const local = Store.makeNoop({ get: () => Effect.fail(refusal) })
    expect(yield* Effect.flip(combine(local, remote).get(key))).toBe(refusal)
  })))

it.effect("a remote read failure propagates unchanged and leaves no placeholder", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeNoop({ get: () => Effect.fail(refusal) })
    expect(yield* Effect.flip(combine(local, remote).get(key))).toBe(refusal)
    expect(yield* local.has(key)).toBe(false)
  })))

it.effect("a remote corruption report is preserved on a local miss", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeNoop({ get: () => Effect.fail(corrupt) })
    expect(yield* Effect.flip(combine(local, remote).get(key))).toBe(corrupt)
    expect(yield* local.has(key)).toBe(false)
  })))

it.effect("a remote miss after local corruption leaves the bad copy untouched", () =>
  withCrypto(Effect.gen(function*() {
    let writes = 0
    const local = Store.makeNoop({
      get: () => Effect.fail(corrupt),
      put: () =>
        Effect.suspend(() => {
          writes++
          return Effect.fail(refusal)
        })
    })
    expect(yield* Effect.flip(combine(local, Store.makeMemory()).get(key))).toMatchObject({
      code: "artifact_missing",
      digest: key
    })
    expect(writes).toBe(0)
  })))

it.effect("a failed write-back is retried on the next read", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    let failures = 0
    const s = combine({ ...local, put: (data) => ++failures === 1 ? Effect.fail(refusal) : local.put(data) }, remote)
    expect(yield* s.get(key)).toEqual(payload)
    expect(yield* local.has(key)).toBe(false)
    expect(yield* s.get(key)).toEqual(payload)
    expect(yield* local.has(key)).toBe(true)
  })))

it.effect("write-back stores an independent copy before the reader can reuse its result", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    const result = yield* combine(local, remote).get(key)
    result.fill(0)
    expect(yield* local.get(key)).toEqual(payload)
    expect(yield* remote.get(key)).toEqual(payload)
  })))

it.effect("write-back never reuploads to the serving tier", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    const s = combine(Store.makeMemory(), { ...remote, put: () => Effect.die("unexpected reupload") })
    expect(yield* s.get(key)).toEqual(payload)
  })))

it.effect("a local zero-length hit is not mistaken for a tier miss", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const empty = yield* local.put(new Uint8Array())
    expect(yield* combine(local, Store.makeNoop()).get(empty)).toHaveLength(0)
  })))

it.effect("a read miss is not cached when a different publisher later fills the remote", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    const s = combine(Store.makeMemory(), remote)
    expect(yield* Effect.flip(s.get(key))).toMatchObject({ code: "artifact_missing" })
    yield* remote.put(payload)
    expect(yield* s.get(key)).toEqual(payload)
  })))

it.effect("a successful local publication precedes the upload callback", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeMemory()
    let present = false
    const s = combine(local, {
      ...remote,
      put: (data) =>
        Effect.gen(function*() {
          present = yield* local.has(key)
          return yield* remote.put(data)
        })
    })
    yield* s.put(payload)
    expect(present).toBe(true)
  })))

it.effect("the local address remains authoritative when the upload returns a different reference", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    const other = yield* remote.put(bytes("other"))
    const s = combine(Store.makeMemory(), { ...remote, put: () => Effect.succeed(other) })
    expect(yield* s.put(payload)).toBe(key)
    expect(yield* s.get(key)).toEqual(payload)
  })))

it.effect("a failed opportunistic upload is retried by a later explicit put", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    let calls = 0
    const s = combine(Store.makeMemory(), {
      ...remote,
      put: (data) => ++calls === 1 ? Effect.fail(refusal) : remote.put(data)
    })
    yield* s.put(payload)
    expect(yield* remote.has(key)).toBe(false)
    yield* s.put(payload)
    expect(yield* remote.get(key)).toEqual(payload)
    expect(calls).toBe(2)
  })))

it.effect("different concurrent uploads can make progress independently", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const s = combine(Store.makeMemory(), {
      ...remote,
      put: (data) =>
        Effect.gen(function*() {
          if (text(data) === "first") {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }
          return yield* remote.put(data)
        })
    })
    const first = yield* s.put(bytes("first")).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    expect(yield* s.put(payload)).toBe(key)
    expect(yield* remote.has(key)).toBe(true)
    yield* Deferred.succeed(release, undefined)
    expect(yield* remote.get(yield* Fiber.join(first))).toEqual(bytes("first"))
  })))

it.effect("combined has propagates a local probe failure without remote fallback", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    const local = Store.makeNoop({ has: () => Effect.fail(refusal) })
    expect(yield* Effect.flip(combine(local, remote).has(key))).toBe(refusal)
  })))

it.effect("combined has distinguishes remote unavailability from absence", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeNoop({ has: () => Effect.fail(refusal) })
    expect(yield* Effect.flip(combine(Store.makeMemory(), remote).has(key))).toBe(refusal)
  })))

it.effect("a positive remote existence probe does not hydrate local bytes", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    expect(yield* combine(local, remote).has(key)).toBe(true)
    expect(yield* local.has(key)).toBe(false)
  })))

it.effect("a negative existence result expires as soon as a tier publishes", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const s = combine(local, Store.makeMemory())
    expect(yield* s.has(key)).toBe(false)
    yield* local.put(payload)
    expect(yield* s.has(key)).toBe(true)
  })))

it.effect("a failed local batch cannot be answered by probing the remote alone", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeNoop({ findMissing: () => Effect.fail(refusal) })
    expect(yield* Effect.flip(combine(local, Store.makeMemory()).findMissing([key]))).toBe(refusal)
  })))

it.effect("a remote batch refusal is distinct from every remaining address being absent", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeNoop({ findMissing: () => Effect.fail(refusal) })
    expect(yield* Effect.flip(combine(Store.makeMemory(), remote).findMissing([key]))).toBe(refusal)
  })))

it.effect("a batch over a single-use iterator reaches both tiers without losing values", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeMemory()
    const x = yield* local.put(payload)
    const y = yield* remote.put(bytes("remote"))
    const ids = ["a", x, "b", y, "a"].values()
    expect(yield* combine(local, remote).findMissing(ids)).toEqual(["a", "b"])
  })))

it.effect("combined probes preserve the reply ordering chosen by the shared tier", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeNoop({ findMissing: (ids) => Effect.succeed([...ids].reverse()) })
    expect(yield* combine(Store.makeMemory(), remote).findMissing(["x", "y", "z"])).toEqual(["z", "y", "x"])
  })))

it.effect("a successful remote batch does not manufacture a local hit", () =>
  withCrypto(Effect.gen(function*() {
    const local = Store.makeMemory()
    const remote = Store.makeMemory()
    yield* remote.put(payload)
    expect(yield* combine(local, remote).findMissing([key])).toEqual([])
    expect(yield* local.findMissing([key])).toEqual([key])
  })))

it.effect("the composed layer surfaces remote construction errors before any read", () =>
  withCrypto(Effect.gen(function*() {
    const layer = Combined.layer({ local: Effect.sync(Store.makeMemory), remote: Effect.fail(refusal) })
    expect(
      yield* Effect.flip(
        Effect.gen(function*() {
          return yield* Store.ArtifactStore
        }).pipe(Effect.provide(layer))
      )
    ).toBe(refusal)
  })))

it.effect("nested tiers populate each intermediate cache exactly once on a cold read", () =>
  withCrypto(Effect.gen(function*() {
    const first = Store.makeMemory()
    const middle = Store.makeMemory()
    const last = Store.makeMemory()
    yield* last.put(payload)
    let reads = 0
    const s = combine(
      first,
      combine(middle, {
        ...last,
        get: (k) => {
          reads++
          return last.get(k)
        }
      })
    )
    yield* s.get(key)
    expect(yield* middle.has(key)).toBe(true)
    yield* s.get(key)
    expect(yield* first.has(key)).toBe(true)
    expect(reads).toBe(1)
  })))

it.effect("two consumers share remote publications without sharing a local write-back", () =>
  withCrypto(Effect.gen(function*() {
    const remote = Store.makeMemory()
    const producer = combine(Store.makeMemory(), remote)
    const consumerLocal = Store.makeMemory()
    const consumer = combine(consumerLocal, remote)
    yield* producer.put(payload)
    expect(yield* consumerLocal.has(key)).toBe(false)
    expect(yield* consumer.get(key)).toEqual(payload)
    expect(yield* consumerLocal.has(key)).toBe(true)
  })))
