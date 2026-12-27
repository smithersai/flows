import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { ArtifactStore as Store, CombinedArtifacts as Combined } from "../src/index.ts"
import { cache, inDirectory } from "./ArtifactHost.ts"
import { bytes, text } from "./Crypto.ts"

const payload = bytes("workspace")
const combine = (local: Store.Service, remote: Store.Service) => Combined.make({ local, remote })
it.effect("a second workspace restores an evicted artifact and then serves it offline", () =>
  inDirectory(({ store, sweep, fs, directory }) =>
    Effect.gen(function*() {
      const h = cache()
      const remote = yield* h.store
      const publisher = combine(store, remote)
      const key = yield* publisher.put(payload)
      expect(yield* remote.findMissing([key])).toEqual([])
      const second = Store.makeFileSystem(fs, { directory: directory + "/second", durability: "best-effort" })
      const reader = combine(second, remote)
      expect(Uint8Array.from(yield* reader.get(key))).toEqual(payload)
      yield* sweep.remove(key)
      h.objects.clear()
      expect(Uint8Array.from(yield* reader.get(key))).toEqual(payload)
      expect(yield* store.has(key)).toBe(false)
      expect(h.methods()).toEqual(["PUT", "POST", "GET"])
    })
  ))

it.effect("a dropped upload is repaired by probe, local replay, and confirmation", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      let offline = true
      const h = cache((call) => offline && call.method === "PUT" ? new Response(null, { status: 503 }) : undefined)
      const remote = yield* h.store
      const s = combine(store, remote)
      const key = yield* s.put(payload)
      expect(yield* s.findMissing([key])).toEqual([])
      const missing = yield* remote.findMissing([key, key])
      expect(missing).toEqual([key])
      offline = false
      for (const id of missing) yield* remote.put(yield* store.get(id))
      expect(yield* remote.findMissing([key])).toEqual([])
      yield* sweep.remove(key)
      expect(Uint8Array.from(yield* s.get(key))).toEqual(payload)
      expect(h.methods()).toEqual(["PUT", "POST", "PUT", "POST", "GET"])
    })
  ))

it.effect("a damaged local file heals once and remains readable after the remote is emptied", () =>
  inDirectory(({ store, fs, path, directory }) =>
    Effect.gen(function*() {
      const h = cache()
      const s = combine(store, yield* h.store)
      const key = yield* s.put(payload)
      yield* fs.writeFile(path(key), bytes("truncated"))
      expect(yield* s.has(key)).toBe(true)
      expect(Uint8Array.from(yield* s.get(key))).toEqual(payload)
      h.objects.clear()
      const reopened = Store.makeFileSystem(fs, { directory })
      expect(Uint8Array.from(yield* reopened.get(key))).toEqual(payload)
      expect(h.methods()).toEqual(["PUT", "GET"])
    })
  ))

it.effect("a bounded receiver can decline a large artifact without damaging its local inventory", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const h = cache(undefined, { maxDownloadBytes: 1 })
      const remote = yield* h.store
      const key = yield* remote.put(payload)
      const s = combine(store, remote)
      expect(yield* s.has(key)).toBe(true)
      expect(yield* Effect.flip(s.get(key))).toMatchObject({ code: "transport_failed" })
      expect(yield* sweep.inventory).toEqual([])
      yield* store.put(payload)
      expect(Uint8Array.from(yield* s.get(key))).toEqual(payload)
      expect(h.methods()).toEqual(["PUT", "HEAD", "GET"])
    })
  ))

it.effect("a mixed inventory downloads only remote-only artifacts before going offline", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const h = cache()
      const remote = yield* h.store
      const localOnly = yield* store.put(payload)
      const remoteOnly = yield* remote.put(bytes("other"))
      const s = combine(store, remote)
      const manifest = [localOnly, remoteOnly, localOnly, "unpublished"]
      expect(yield* s.findMissing(manifest)).toEqual(["unpublished"])
      expect(JSON.parse(text(h.calls[1]?.body)!)).toEqual({ digests: [remoteOnly, "unpublished"] })
      for (const id of [localOnly, remoteOnly]) yield* s.get(id)
      expect((yield* sweep.inventory).map((x) => x.digest).sort()).toEqual([localOnly, remoteOnly].sort())
      h.objects.clear()
      expect(yield* s.findMissing([localOnly, remoteOnly])).toEqual([])
      expect(h.methods()).toEqual(["PUT", "POST", "GET"])
    })
  ))

it.effect("sweeping an old generation preserves a re-referenced artifact and restores only the other", () =>
  inDirectory(({ store, sweep, fs, path }) =>
    Effect.gen(function*() {
      const h = cache()
      const s = combine(store, yield* h.store)
      const x = yield* s.put(payload)
      const y = yield* s.put(bytes("next"))
      for (const key of [x, y]) yield* fs.utimes(path(key), new Date(10000), new Date(10000))
      const snapshot = yield* sweep.inventory
      yield* TestClock.adjust(30000)
      yield* store.put(payload)
      for (const item of snapshot) yield* sweep.remove(item.digest, { ifUnmodifiedSinceMs: item.modifiedAtMs })
      expect(yield* store.findMissing([x, y])).toEqual([y])
      expect(Uint8Array.from(yield* s.get(x))).toEqual(payload)
      expect(Uint8Array.from(yield* s.get(y))).toEqual(bytes("next"))
      expect(h.methods()).toEqual(["PUT", "PUT", "GET"])
      expect(h.calls.at(-1)?.url.endsWith(y)).toBe(true)
    })
  ))

it.effect("remote eviction is reported until a writer republishes after local cleanup", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const h = cache()
      const s = combine(store, yield* h.store)
      const key = yield* s.put(payload)
      h.objects.clear()
      expect(Uint8Array.from(yield* s.get(key))).toEqual(payload)
      yield* sweep.remove(key)
      expect(yield* s.findMissing([key])).toEqual([key])
      expect(yield* Effect.flip(s.get(key))).toMatchObject({ code: "artifact_missing" })
      expect(yield* s.put(payload)).toBe(key)
      expect(h.objects.get(key)).toEqual(payload)
      expect(h.methods()).toEqual(["PUT", "POST", "GET", "PUT"])
    })
  ))
