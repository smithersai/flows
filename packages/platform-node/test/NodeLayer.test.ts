import { expect, it } from "@effect/vitest"
import * as Kernel from "@smthrs/kernel/FileSystem"
import { Deferred, Effect, Fiber, FileSystem, Option, Stream } from "effect"
import * as native from "node:fs"
import { NodeHost } from "../src/index.ts"
import { hostTree } from "./NodeTree.ts"
it.live("the aggregate filesystem exposes the same atomic operation extension as the standalone layer", () =>
  hostTree(({ raw }) =>
    Effect.gen(function*() {
      const atomic = (raw as Kernel.AtomicHostFileSystem)[Kernel.AtomicFileSystemTypeId]
      expect(typeof atomic.execute).toBe("function")
      expect(atomic.isolated).toBeUndefined()
    })
  ))

it.live("the path service composes an absolute file name consumed by both filesystem views", () =>
  hostTree(({ raw, fs, path, root }) =>
    Effect.gen(function*() {
      const target = path.join(root, "nested", "report.txt")
      yield* raw.makeDirectory(path.dirname(target))
      yield* fs.writeFileString(target, "contents")
      expect(yield* raw.readFileString(target)).toBe("contents")
      expect(path.relative(root, target)).toBe("nested/report.txt")
    })
  ))

it.live("a raw temporary file is immediately addressable by the kernel adapter", () =>
  hostTree(({ raw, fs, root }) =>
    Effect.gen(function*() {
      const file = yield* raw.makeTempFile({ directory: root, prefix: "doc-" })
      expect(yield* fs.exists(file)).toBe(true)
      expect((yield* fs.stat(file)).size).toBe(0n)
      yield* fs.remove(file)
      expect(yield* raw.exists(file)).toBe(false)
    })
  ))

it.live("a scoped temporary file disappears on normal completion", () =>
  hostTree(({ fs, raw, root }) =>
    Effect.gen(function*() {
      const target = yield* Effect.scoped(Effect.gen(function*() {
        const name = yield* raw.makeTempFileScoped({ directory: root })
        yield* fs.writeFileString(name, "temporary")
        expect(yield* raw.readFileString(name)).toBe("temporary")
        return name
      }))
      expect(yield* fs.exists(target)).toBe(false)
    })
  ))

it.live("scope failure cleans an entire temporary tree populated through the adapter", () =>
  hostTree(({ raw, fs, root, path }) =>
    Effect.gen(function*() {
      const result = yield* Effect.flip(Effect.scoped(Effect.gen(function*() {
        const dir = yield* raw.makeTempDirectoryScoped({ directory: root })
        yield* fs.writeFileString(path.join(dir, "data"), "pending")
        return yield* Effect.fail(dir)
      })))
      expect(typeof result).toBe("string")
      if (typeof result !== "string") throw new Error("expected workflow failure")
      expect(native.existsSync(result)).toBe(false)
    })
  ))

it.live("an interrupted worker finishes directory cleanup before the parent resumes", () =>
  hostTree(({ raw, fs, root }) =>
    Effect.gen(function*() {
      const ready = yield* Deferred.make<string>()
      const child = yield* Effect.scoped(Effect.gen(function*() {
        const dir = yield* raw.makeTempDirectoryScoped({ directory: root })
        yield* Deferred.succeed(ready, dir)
        yield* Effect.never
      })).pipe(Effect.forkChild({ startImmediately: true }))
      const dir = yield* Deferred.await(ready)
      expect(yield* fs.exists(dir)).toBe(true)
      yield* Fiber.interrupt(child)
      expect(native.existsSync(dir)).toBe(false)
    })
  ))

it.live("nested temporary scopes clean only the inner allocation first", () =>
  hostTree(({ raw, fs, root }) =>
    Effect.gen(function*() {
      yield* Effect.scoped(Effect.gen(function*() {
        const outer = yield* raw.makeTempDirectoryScoped({ directory: root })
        const child = yield* Effect.scoped(raw.makeTempDirectoryScoped({ directory: outer }))
        expect(yield* fs.exists(child)).toBe(false)
        expect(yield* fs.exists(outer)).toBe(true)
      }))
    })
  ))

it.live("a scoped staging name may be renamed to a durable sibling before release", () =>
  hostTree(({ raw, fs, root, file }) =>
    Effect.gen(function*() {
      const original = yield* Effect.scoped(Effect.gen(function*() {
        const tmp = yield* raw.makeTempFileScoped({ directory: root })
        yield* raw.writeFileString(tmp, "committed")
        yield* fs.rename(tmp, file)
        return tmp
      }))
      expect(native.existsSync(original)).toBe(false)
      expect(yield* fs.readFileString(file)).toBe("committed")
    })
  ))

it.live("concurrent scoped publishers use distinct names and leave no scratch files", () =>
  hostTree(({ raw, fs, root }) =>
    Effect.gen(function*() {
      const names = yield* Effect.forEach([1, 2, 3], (i) =>
        Effect.scoped(Effect.gen(function*() {
          const tmp = yield* raw.makeTempFileScoped({ directory: root, prefix: "draft-" })
          yield* raw.writeFileString(tmp, String(i))
          return tmp
        })), { concurrency: 3 })
      expect(new Set(names).size).toBe(3)
      expect(yield* fs.readDirectory(root)).toEqual([])
    })
  ))

it.live("a handle flushed by the host becomes visible to an atomic reader before close", () =>
  hostTree(({ raw, fs, file }) =>
    Effect.gen(function*() {
      yield* Effect.scoped(Effect.gen(function*() {
        const handle = yield* raw.open(file, { flag: "w" })
        yield* handle.writeAll(new TextEncoder().encode("flushed"))
        yield* handle.sync
        expect(yield* fs.readFileString(file)).toBe("flushed")
      }))
    })
  ))

it.live("a handle closed by scope completion leaves its file available for later updates", () =>
  hostTree(({ fs, raw, file }) =>
    Effect.gen(function*() {
      yield* Effect.scoped(Effect.gen(function*() {
        const handle = yield* raw.open(file, { flag: "w" })
        yield* handle.writeAll(Uint8Array.of(1, 2))
      }))
      yield* fs.writeFile(file, Uint8Array.of(3), { flag: "a" })
      expect([...(yield* raw.readFile(file))]).toEqual([1, 2, 3])
    })
  ))

it.live("a raw stream observes the requested byte range of an atomic publication", () =>
  hostTree(({ fs, raw, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFile(file, Uint8Array.of(0, 1, 2, 3, 4, 5))
      const chunks = yield* Stream.runCollect(raw.stream(file, { offset: 1, bytesToRead: 4, chunkSize: 2 }))
      expect(Array.from(chunks).flatMap((data) => Array.from(data))).toEqual([1, 2, 3, 4])
    })
  ))

it.live("a raw stream consumed partially can be reopened at the start", () =>
  hostTree(({ raw, fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "abcdef")
      const source = raw.stream(file, { chunkSize: 2 })
      const first = yield* Stream.runCollect(source.pipe(Stream.take(1)))
      expect(Array.from(first).flatMap((bytes) => [...bytes])).toEqual([97, 98])
      expect(Buffer.concat(Array.from(yield* Stream.runCollect(source))).toString()).toBe("abcdef")
    })
  ))

it.live("a host copy preserves bytes when the original is removed by the kernel", () =>
  hostTree(({ fs, file, raw, at }) =>
    Effect.gen(function*() {
      yield* fs.writeFile(file, Uint8Array.of(0, 255, 1))
      yield* raw.copyFile(file, at("copy"))
      yield* fs.remove(file)
      expect([...(yield* fs.readFile(at("copy")))]).toEqual([0, 255, 1])
    })
  ))

it.live("a native truncate is reflected in the atomic size and content views", () =>
  hostTree(({ raw, fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "abcdefgh")
      yield* raw.truncate(file, 3)
      expect((yield* fs.stat(file)).size).toBe(3n)
      expect(yield* fs.readFileString(file)).toBe("abc")
    })
  ))

it.live("a host timestamp update is observable through a fresh atomic stat", () =>
  hostTree(({ raw, fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "v")
      const time = new Date(1700000000000)
      yield* raw.utimes(file, time, time)
      expect(Option.getOrThrow((yield* fs.stat(file)).mtime)).toEqual(time)
    })
  ))

it.live("a raw directory rename changes the names returned by a kernel query", () =>
  hostTree(({ raw, fs, seed, at, root }) =>
    Effect.gen(function*() {
      seed("original/file.txt")
      yield* raw.rename(at("original"), at("next"))
      expect(yield* fs.glob("**/*.txt", { root })).toEqual([at("next/file.txt")])
    })
  ))

it.live("scoped release of a child directory leaves the preexisting sibling visible", () =>
  hostTree(({ raw, fs, root, seed, path }) =>
    Effect.gen(function*() {
      const other = seed("sibling", "present")
      yield* Effect.scoped(Effect.gen(function*() {
        const dir = yield* raw.makeTempDirectoryScoped({ directory: root })
        yield* fs.writeFileString(path.join(dir, "file"), "value")
      }))
      expect(yield* fs.readDirectory(root)).toEqual(["sibling"])
      expect(yield* raw.readFileString(other)).toBe("present")
    })
  ))

it.live("a second aggregate provider sees the first provider's durable publication", () =>
  hostTree(({ fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "visible")
      const contents = yield* Effect.flatMap(FileSystem.FileSystem, (service) => service.readFileString(file)).pipe(
        Effect.provide(NodeHost.layer)
      )
      expect(contents).toBe("visible")
    })
  ))

it.live("an atomic rename and host stat agree on file identity", () =>
  hostTree(({ raw, fs, file, at }) =>
    Effect.gen(function*() {
      yield* raw.writeFileString(file, "saved")
      const before = yield* raw.stat(file)
      yield* fs.rename(file, at("saved"))
      const after = yield* fs.stat(at("saved"))
      expect(Option.getOrThrow(after.ino)).toBe(Option.getOrThrow(before.ino))
      expect(after.size).toBe(before.size)
    })
  ))
