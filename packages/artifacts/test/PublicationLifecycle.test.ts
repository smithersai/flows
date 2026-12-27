import { expect, it } from "@effect/vitest"
import { Clock, Effect } from "effect"
import * as PlatformError from "effect/PlatformError"
import { TestClock } from "effect/testing"
import { ArtifactStore as Store, ArtifactSweep as Sweep } from "../src/index.ts"
import { inDirectory } from "./ArtifactHost.ts"
import { bytes, sha256 } from "./Crypto.ts"

const payload = bytes("publication")
const key = sha256(payload)
const denied = (method: string) => PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method })
it.effect("a new store reads binary data published by the previous instance", () =>
  inDirectory(({ store, fs, directory }) =>
    Effect.gen(function*() {
      const data = Uint8Array.of(0, 1, 255, 127, 0)
      const id = yield* store.put(data)
      const reopened = Store.makeFileSystem(fs, { directory })
      expect(Uint8Array.from(yield* reopened.get(id))).toEqual(data)
    })
  ))

it.effect("two directories on one filesystem keep their membership independent", () =>
  inDirectory(({ store, fs, directory, sweep }) =>
    Effect.gen(function*() {
      const other = Store.makeFileSystem(fs, { directory: directory + "/alternate", durability: "best-effort" })
      const id = yield* other.put(payload)
      expect(yield* store.has(id)).toBe(false)
      expect(yield* sweep.inventory).toEqual([])
      expect(Uint8Array.from(yield* other.get(id))).toEqual(payload)
    })
  ))

it.effect("a sweep removes only its own copy when another directory has identical bytes", () =>
  inDirectory(({ store, sweep, fs, directory }) =>
    Effect.gen(function*() {
      const other = Store.makeFileSystem(fs, { directory: directory + "/alternate", durability: "best-effort" })
      const id = yield* other.put(payload)
      yield* store.put(payload)
      expect(yield* sweep.remove(id)).toBe(true)
      expect(Uint8Array.from(yield* other.get(id))).toEqual(payload)
    })
  ))

it.effect("the inventory effect reflects publications made since the previous scan", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const scan = sweep.inventory
      expect(yield* scan).toEqual([])
      const first = yield* store.put(payload)
      const second = yield* store.put(bytes("next"))
      expect((yield* scan).map((x) => x.digest).sort()).toEqual([first, second].sort())
    })
  ))

it.effect("repeated puts of equivalent bytes occupy one inventory entry", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      yield* store.put(payload.slice())
      expect(yield* sweep.inventory).toEqual([{
        digest: id,
        modifiedAtMs: expect.any(Number),
        sizeBytes: payload.byteLength
      }])
    })
  ))

it.effect("an empty publication has zero recorded bytes and remains sweepable", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const id = yield* store.put(new Uint8Array())
      expect(yield* sweep.inventory).toEqual([expect.objectContaining({ digest: id, sizeBytes: 0 })])
      expect(yield* sweep.remove(id)).toBe(true)
      expect(yield* store.has(id)).toBe(false)
    })
  ))

it.effect("inventory reports encoded bytes rather than character count", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const id = yield* store.put(bytes("a🙂"))
      expect(yield* sweep.inventory).toEqual([expect.objectContaining({ digest: id, sizeBytes: 5 })])
    })
  ))

it.effect("a previously returned inventory is a snapshot after removal", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      const before = yield* sweep.inventory
      yield* sweep.remove(id)
      expect(yield* sweep.inventory).toEqual([])
      expect(before.map((blob) => blob.digest)).toEqual([id])
    })
  ))

it.effect("simultaneous sweep attempts record a single deletion", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      const results = yield* Effect.all([sweep.remove(id), sweep.remove(id)], { concurrency: 2 })
      expect([...results].sort()).toEqual([false, true])
      expect(yield* store.has(id)).toBe(false)
    })
  ))

it.effect("an unfenced delete retry converges after the original sweep", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      const remove = sweep.remove(id)
      expect(yield* remove).toBe(true)
      expect(yield* remove).toBe(false)
      expect(yield* Effect.flip(store.get(id))).toMatchObject({ code: "artifact_missing", digest: id })
    })
  ))

it.effect("a reader built before deletion observes republication under the same id", () =>
  inDirectory(({ store, sweep, fs, directory }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      const reader = Store.makeFileSystem(fs, { directory })
      const read = reader.get(id)
      expect(Uint8Array.from(yield* read)).toEqual(payload)
      yield* sweep.remove(id)
      expect(yield* Effect.flip(read)).toMatchObject({ code: "artifact_missing" })
      expect(yield* store.put(payload)).toBe(id)
      expect(Uint8Array.from(yield* read)).toEqual(payload)
    })
  ))

it.effect("a new batch reflects exactly the addresses removed since the previous scan", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const x = yield* store.put(payload)
      const y = yield* store.put(bytes("second"))
      const probe = store.findMissing([y, x, y, "other"])
      expect(yield* probe).toEqual(["other"])
      yield* sweep.remove(y)
      expect(yield* probe).toEqual([y, "other"])
      expect(Uint8Array.from(yield* store.get(x))).toEqual(payload)
    })
  ))

it.effect("one filesystem existence probe per distinct address in a single-pass batch", () =>
  inDirectory(({ store, fs, directory }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      let calls = 0
      const counted = Store.makeFileSystem({
        ...fs,
        exists: (path) => {
          calls++
          return fs.exists(path)
        }
      }, { directory })
      expect(yield* counted.findMissing([id, id, "absent", "absent"].values())).toEqual(["absent"])
      expect(calls).toBe(2)
    })
  ))

it.effect("an empty disk batch does not need an accessible host", () =>
  inDirectory(({ fs, directory }) =>
    Effect.gen(function*() {
      const s = Store.makeFileSystem({ ...fs, exists: () => Effect.die("unexpected existence probe") }, { directory })
      expect(yield* s.findMissing([])).toEqual([])
    })
  ))

it.effect("the sweep fence uses the actual file time even if the scan is older", () =>
  inDirectory(({ store, sweep, fs, path }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      yield* fs.utimes(path(id), new Date(10000), new Date(10000))
      const [snapshot] = yield* sweep.inventory
      yield* fs.utimes(path(id), new Date(20000), new Date(20000))
      expect(yield* sweep.remove(id, { ifUnmodifiedSinceMs: snapshot!.modifiedAtMs })).toBe(false)
      expect(Uint8Array.from(yield* store.get(id))).toEqual(payload)
    })
  ))

it.effect("a plain read does not extend the collector's retention period", () =>
  inDirectory(({ store, sweep, fs, path }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      yield* fs.utimes(path(id), new Date(10000), new Date(10000))
      yield* store.get(id)
      expect(yield* sweep.remove(id, { ifUnmodifiedSinceMs: 10000 })).toBe(true)
    })
  ))

it.effect("a single cutoff can reclaim an old entry and retain a newer neighbor", () =>
  inDirectory(({ store, sweep, fs, path }) =>
    Effect.gen(function*() {
      const x = yield* store.put(payload)
      const y = yield* store.put(bytes("new"))
      yield* fs.utimes(path(x), new Date(10000), new Date(10000))
      yield* fs.utimes(path(y), new Date(30000), new Date(30000))
      for (const entry of yield* sweep.inventory) yield* sweep.remove(entry.digest, { ifUnmodifiedSinceMs: 20000 })
      expect((yield* sweep.inventory).map((entry) => entry.digest)).toEqual([y])
    })
  ))

it.effect("a same-address republication by another instance invalidates the previous sweep bound", () =>
  inDirectory(({ store, sweep, fs, path, directory }) =>
    Effect.gen(function*() {
      const id = yield* store.put(payload)
      yield* fs.utimes(path(id), new Date(10000), new Date(10000))
      yield* TestClock.adjust(60000)
      const other = Store.makeFileSystem(fs, { directory, durability: "best-effort" })
      yield* other.put(payload)
      expect(yield* sweep.remove(id, { ifUnmodifiedSinceMs: 10000 })).toBe(false)
      expect(yield* store.has(id)).toBe(true)
    })
  ))

it.effect("a stale scratch entry is kept until a genuine publication triggers cleanup", () =>
  inDirectory(({ store, fs, directory }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      const orphan = directory + "/old.tmp-leftover"
      yield* fs.writeFile(orphan, payload)
      yield* fs.utimes(orphan, new Date(1000), new Date(1000))
      yield* TestClock.adjust(7200000)
      const next = Store.makeFileSystem(fs, { directory, durability: "best-effort" })
      yield* next.put(payload)
      expect(yield* fs.exists(orphan)).toBe(true)
      yield* next.put(bytes("second"))
      expect(yield* fs.exists(orphan)).toBe(false)
    })
  ))

it.effect("the scratch grace period includes the exact hour in the cleanup window", () =>
  inDirectory(({ store, fs, directory }) =>
    Effect.gen(function*() {
      yield* TestClock.adjust(7200000)
      const now = yield* Clock.currentTimeMillis
      for (const delta of [0, 1000]) {
        const path = directory + "/entry.tmp-" + delta
        yield* fs.writeFile(path, payload)
        const modified = new Date(now - 3600000 + delta)
        yield* fs.utimes(path, modified, modified)
      }
      yield* store.put(payload)
      expect(yield* fs.exists(directory + "/entry.tmp-0")).toBe(false)
      expect(yield* fs.exists(directory + "/entry.tmp-1000")).toBe(true)
    })
  ))

it.effect("a failed existence check aborts publication before any temporary write", () =>
  inDirectory(({ fs, directory, sweep }) =>
    Effect.gen(function*() {
      const failure = denied("exists")
      const broken = Store.makeFileSystem({
        ...fs,
        exists: () => Effect.fail(failure),
        writeFile: () => Effect.die("unexpected write")
      }, { directory })
      expect(yield* Effect.flip(broken.put(payload))).toMatchObject({ code: "unavailable", cause: failure })
      expect(yield* sweep.inventory).toEqual([])
    })
  ))

it.effect("a batch refusal after a miss fails the whole disk probe", () =>
  inDirectory(({ fs, directory }) =>
    Effect.gen(function*() {
      const failure = denied("exists")
      const broken = Store.makeFileSystem({
        ...fs,
        exists: (path) => path.endsWith("/two") ? Effect.fail(failure) : fs.exists(path)
      }, { directory })
      expect(yield* Effect.flip(broken.findMissing(["one", "two"]))).toMatchObject({
        code: "unavailable",
        cause: failure
      })
    })
  ))

it.effect("a failed parent creation is retryable by the same store", () =>
  inDirectory(({ fs, directory }) =>
    Effect.gen(function*() {
      let fail = true
      const s = Store.makeFileSystem({
        ...fs,
        makeDirectory: (path, opts) => fail ? Effect.fail(denied("makeDirectory")) : fs.makeDirectory(path, opts)
      }, { directory, durability: "best-effort" })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable" })
      fail = false
      expect(Uint8Array.from(yield* s.get(yield* s.put(payload)))).toEqual(payload)
    })
  ))

it.effect("a short write followed by failure cleans its partially written scratch file", () =>
  inDirectory(({ fs, directory }) =>
    Effect.gen(function*() {
      const s = Store.makeFileSystem({
        ...fs,
        writeFile: (path) =>
          fs.writeFile(path, payload.slice(0, 1)).pipe(Effect.andThen(Effect.fail(denied("writeFile"))))
      }, { directory })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable" })
      expect((yield* fs.readDirectory(directory, { recursive: true })).filter((x) => x.includes(".tmp-"))).toEqual([])
      expect(yield* s.has(key)).toBe(false)
    })
  ))

it.effect("the original write error survives a failed cleanup", () =>
  inDirectory(({ fs, directory }) =>
    Effect.gen(function*() {
      const failure = denied("writeFile")
      const s = Store.makeFileSystem({
        ...fs,
        writeFile: () => Effect.fail(failure),
        remove: () => Effect.fail(denied("remove"))
      }, { directory })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable", cause: failure })
    })
  ))

it.effect("a required temp open refusal prevents a visible rename and releases scratch storage", () =>
  inDirectory(({ fs, directory, sweep }) =>
    Effect.gen(function*() {
      const s = Store.makeFileSystem({
        ...fs,
        open: () => Effect.fail(denied("open")),
        rename: () => Effect.die("published before sync")
      }, { directory })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable" })
      expect(yield* sweep.inventory).toEqual([])
      expect((yield* fs.readDirectory(directory, { recursive: true })).filter((x) => x.includes(".tmp-"))).toEqual([])
    })
  ))

it.effect("a required parent sync failure after rename leaves a readable copy for retry", () =>
  inDirectory(({ fs, directory, store }) =>
    Effect.gen(function*() {
      const s = Store.makeFileSystem({
        ...fs,
        open: (path, opts) => path.includes(".tmp-") ? fs.open(path, opts) : Effect.fail(denied("open"))
      }, { directory })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable" })
      expect(Uint8Array.from(yield* store.get(key))).toEqual(payload)
      expect(yield* store.put(payload)).toBe(key)
    })
  ))

it.effect("a required dedupe barrier refusal cannot delete the verified original", () =>
  inDirectory(({ fs, directory, store }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      const s = Store.makeFileSystem({
        ...fs,
        open: () => Effect.fail(denied("open")),
        writeFile: () => Effect.die("unexpected rewrite")
      }, { directory })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable" })
      expect(Uint8Array.from(yield* store.get(key))).toEqual(payload)
    })
  ))

it.effect("a best-effort dedupe still attempts both barriers without rewriting", () =>
  inDirectory(({ fs, directory, store, path }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      const opened: string[] = []
      const s = Store.makeFileSystem({
        ...fs,
        open: (file) =>
          Effect.suspend(() => {
            opened.push(file)
            return Effect.fail(denied("open"))
          }),
        writeFile: () => Effect.die("unexpected rewrite")
      }, { directory, durability: "best-effort" })
      expect(yield* s.put(payload)).toBe(key)
      expect(opened).toEqual([path(key), directory + "/" + key.slice(0, 2)])
    })
  ))

it.effect("a failed replacement leaves the previous file available until a successful rename", () =>
  inDirectory(({ fs, directory, store, path }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      yield* fs.writeFile(path(key), bytes("partial"))
      const s = Store.makeFileSystem({ ...fs, rename: () => Effect.fail(denied("rename")) }, {
        directory,
        durability: "best-effort"
      })
      expect(yield* Effect.flip(s.put(payload))).toMatchObject({ code: "unavailable" })
      expect(Uint8Array.from(yield* fs.readFile(path(key)))).toEqual(bytes("partial"))
      yield* store.put(payload)
      expect(Uint8Array.from(yield* store.get(key))).toEqual(payload)
    })
  ))

it.effect("republishing concurrently through separate stores leaves no temporary entries", () =>
  inDirectory(({ fs, directory, store }) =>
    Effect.gen(function*() {
      const other = Store.makeFileSystem(fs, { directory, durability: "best-effort" })
      expect(yield* Effect.all([store.put(payload), other.put(payload)], { concurrency: 2 })).toEqual([key, key])
      expect((yield* fs.readDirectory(directory, { recursive: true })).filter((x) => x.includes(".tmp-"))).toEqual([])
      expect(Uint8Array.from(yield* store.get(key))).toEqual(payload)
    })
  ))

it.effect("a refused orphan cleanup does not block the first new publication", () =>
  inDirectory(({ fs, directory }) =>
    Effect.gen(function*() {
      const orphan = directory + "/stale.tmp-orphan"
      yield* fs.writeFile(orphan, payload)
      yield* fs.utimes(orphan, new Date(1000), new Date(1000))
      yield* TestClock.adjust(7200000)
      let attempted = false
      const s = Store.makeFileSystem({
        ...fs,
        remove: (path) =>
          Effect.suspend(() => {
            attempted = path === orphan
            return Effect.fail(denied("remove"))
          })
      }, { directory, durability: "best-effort" })
      expect(yield* s.put(payload)).toBe(key)
      expect(attempted).toBe(true)
      expect(yield* fs.exists(orphan)).toBe(true)
    })
  ))

it.effect("a stat failure for one candidate does not hide an unrelated blob", () =>
  inDirectory(({ fs, directory, store, path }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      const other = yield* store.put(bytes("next"))
      const sweep = Sweep.makeFileSystem({
        ...fs,
        stat: (file) => file === path(key) ? Effect.fail(denied("stat")) : fs.stat(file)
      }, { directory })
      expect((yield* sweep.inventory).map((x) => x.digest)).toEqual([other])
    })
  ))

it.effect("a stat refusal cannot authorize a fenced removal", () =>
  inDirectory(({ fs, directory, store }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      const sweep = Sweep.makeFileSystem({
        ...fs,
        stat: () => Effect.fail(denied("stat")),
        remove: () => Effect.die("no time evidence")
      }, { directory })
      expect(yield* sweep.remove(key, { ifUnmodifiedSinceMs: Number.MAX_SAFE_INTEGER })).toBe(false)
      expect(Uint8Array.from(yield* store.get(key))).toEqual(payload)
    })
  ))

it.effect("a file lost between the fence and delete is classified as already gone", () =>
  inDirectory(({ fs, directory, store }) =>
    Effect.gen(function*() {
      yield* store.put(payload)
      const sweep = Sweep.makeFileSystem({
        ...fs,
        remove: (path) => fs.remove(path).pipe(Effect.andThen(Effect.fail(denied("remove"))))
      }, { directory })
      expect(yield* sweep.remove(key, { ifUnmodifiedSinceMs: Number.MAX_SAFE_INTEGER })).toBe(false)
      expect(yield* store.has(key)).toBe(false)
    })
  ))
