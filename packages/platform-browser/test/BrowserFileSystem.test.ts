/**
 * The adapter is exercised two ways.
 *
 * Error mapping runs against stub backends, because the point is which thrown
 * value produces which `PlatformError` tag — a real backend cannot be made to
 * throw `EACCES` on demand. The operations run against **`node:fs/promises` in a
 * temp directory**: it satisfies `ZenFsPromisesLike` structurally, which is the
 * whole reason the seam is a structural slice, so the contract is checked
 * against a real filesystem rather than against a second in-memory
 * implementation we would then have to keep honest.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, PlatformError, Stream } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import * as NodeFsPromises from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BrowserFileSystem from "../src/BrowserFileSystem/index.ts"

const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** A backend where every method rejects with the same value, to pin error mapping. */
const throwingFs = (cause: unknown): BrowserFileSystem.ZenFsPromisesLike => {
  const boom = async (): Promise<never> => {
    throw cause
  }
  return {
    open: boom,
    readFile: boom,
    writeFile: boom,
    mkdir: boom,
    readdir: boom,
    stat: boom,
    rm: boom
  }
}

const codeError = (code: string): Error => Object.assign(new Error(`${code}: boom`), { code })

describe("BrowserFileSystem error mapping", () => {
  it.effect("maps ENOENT to NotFound, EEXIST to AlreadyExists, and anything else to Unknown", () =>
    Effect.gen(function*() {
      const cases = [
        [codeError("ENOENT"), "NotFound"],
        [codeError("EEXIST"), "AlreadyExists"],
        [codeError("EACCES"), "Unknown"]
      ] as const

      for (const [cause, tag] of cases) {
        const fileSystem = BrowserFileSystem.make(throwingFs(cause))
        const error = yield* (Effect.flip(fileSystem.readFile("/denied")))

        expect(error.reason).toMatchObject({
          _tag: tag,
          method: "readFile",
          pathOrDescriptor: "/denied",
          description: `${(cause as Error & { code: string }).code}: boom`,
          cause
        })
      }
    }))

  it.effect("rejects invalid read counts before emitting data and closes the handle", () =>
    Effect.gen(function*() {
      for (const bytesRead of [-1, 0.5, 3, Number.NaN, Number.POSITIVE_INFINITY]) {
        let closes = 0
        const fileSystem = BrowserFileSystem.make({
          ...throwingFs(new Error("unexpected operation")),
          open: async () => ({
            read: async () => ({ bytesRead }),
            close: async () => {
              closes++
            }
          })
        })
        const first = fileSystem.stream("/bounded", { bytesToRead: 2, chunkSize: 8 }).pipe(Stream.runHead)
        const error = yield* Effect.flip(first)
        expect(error.reason).toMatchObject({ method: "stream.read", pathOrDescriptor: "/bounded" })
        expect(closes).toBe(1)
      }
    }))

  it.effect("closes once without another read when the consumer takes one chunk", () =>
    Effect.gen(function*() {
      let reads = 0
      let closes = 0
      const fileSystem = BrowserFileSystem.make({
        ...throwingFs(new Error("unexpected operation")),
        open: async () => ({
          read: async (buffer) => {
            reads++
            buffer[0] = 42
            return { bytesRead: 1 }
          },
          close: async () => {
            closes++
          }
        })
      })
      const chunks = yield* fileSystem.stream("/partial", { chunkSize: 3 }).pipe(Stream.take(1), Stream.runCollect)
      expect(Array.from(chunks)).toEqual([Uint8Array.of(42)])
      expect(reads).toBe(1)
      expect(closes).toBe(1)
    }))

  it.effect("stringifies a non-Error rejection value into the description", () =>
    Effect.gen(function*() {
      const fileSystem = BrowserFileSystem.make(throwingFs("plain string failure"))

      const error = yield* (Effect.flip(fileSystem.stat("/x")))

      expect(error.reason._tag).toBe("Unknown")
      expect(error.reason.description).toBe("plain string failure")
    }))

  it.effect("names the failing method for every wired operation", () =>
    Effect.gen(function*() {
      const fileSystem = BrowserFileSystem.make(throwingFs(codeError("ENOENT")))
      const operations: ReadonlyArray<
        readonly [string, Effect.Effect<unknown, { readonly reason: { readonly method: string } }>]
      > = [
        ["readFile", fileSystem.readFile("/p")],
        ["writeFile", fileSystem.writeFile("/p", encoder.encode("x"))],
        ["makeDirectory", fileSystem.makeDirectory("/p")],
        ["readDirectory", fileSystem.readDirectory("/p")],
        ["stat", fileSystem.stat("/p")],
        ["realPath", fileSystem.realPath("/p")],
        ["remove", fileSystem.remove("/p")],
        ["access", fileSystem.access("/p")],
        ["stream", Stream.runCollect(fileSystem.stream("/p"))]
      ]

      for (const [method, effect] of operations) {
        const error = yield* (Effect.flip(effect))
        expect(error.reason.method).toBe(method)
      }
    }))

  it.effect("reports an undecodable encoding as a BadArgument rather than a system failure", () =>
    Effect.gen(function*() {
      const fileSystem = BrowserFileSystem.make({
        ...throwingFs(codeError("ENOENT")),
        readFile: async () => encoder.encode("alpha")
      })

      const error = yield* (
        Effect.flip(fileSystem.readFileString("/p", "not-a-real-encoding"))
      )

      expect(error.reason).toMatchObject({
        _tag: "BadArgument",
        method: "readFileString",
        description: "invalid encoding"
      })
    }))

  it.effect("reports an unencodable string as a BadArgument before touching the backend", () =>
    Effect.gen(function*() {
      const written: Array<unknown> = []
      const fileSystem = BrowserFileSystem.make({
        ...throwingFs(codeError("ENOENT")),
        writeFile: async (_path, data) => {
          written.push(data)
        }
      })
      /** `TextEncoder.encode` coerces its argument, so a throwing `toString` is the only way in. */
      const hostile = {
        toString: (): string => {
          throw new Error("not stringifiable")
        }
      } as unknown as string

      const error = yield* (Effect.flip(fileSystem.writeFileString("/p", hostile)))

      expect(error.reason).toMatchObject({
        _tag: "BadArgument",
        method: "writeFileString",
        description: "could not encode string"
      })
      expect(written).toEqual([])
    }))

  it.effect("reports a missing file as absent", () =>
    Effect.gen(function*() {
      const fileSystem = BrowserFileSystem.make(throwingFs(codeError("ENOENT")))

      expect(yield* (fileSystem.exists("/missing"))).toBe(false)
    }))

  it.effect("propagates backend failures from exists", () =>
    Effect.gen(function*() {
      const fs = BrowserFileSystem.make(throwingFs(codeError("EIO")))
      const failure = yield* Effect.flip(fs.exists("/file"))
      expect(failure.reason).toMatchObject({ _tag: "Unknown", method: "exists" })
    }))

  it.effect("preserves directory and access options", () =>
    Effect.gen(function*() {
      const calls: Array<unknown> = []
      const backend = {
        ...throwingFs(codeError("EIO")),
        mkdir: async (path: string, options?: unknown) => {
          calls.push([path, options])
        },
        access: async (path: string, mode?: number) => {
          calls.push([path, mode])
        }
      }
      const fs = BrowserFileSystem.make(backend)
      yield* fs.makeDirectory("/a/b", { mode: 0o750, recursive: true })
      yield* fs.access("/a", { readable: true, writable: true })
      yield* fs.access("/b", { readable: true })
      yield* fs.access("/c", { writable: true })
      yield* fs.access("/d")
      expect(calls).toEqual([
        ["/a/b", { recursive: true, mode: 0o750 }],
        ["/a", 6],
        ["/b", 4],
        ["/c", 2],
        ["/d", 0]
      ])
    }))

  it.effect("supports stat-only backends without claiming read or write access", () =>
    Effect.gen(function*() {
      const backend = { ...throwingFs(codeError("EIO")), stat: async () => NodeFsPromises.stat(tmpdir()) }
      const fs = BrowserFileSystem.make(backend)
      yield* fs.access("/file")
      expect(yield* fs.realPath("/file")).toBe("/file")
      const error = yield* Effect.flip(fs.access("/file", { writable: true }))
      expect(error.reason).toMatchObject({ _tag: "BadArgument", method: "access" })
    }))

  it.effect("dies rather than fails when closing a streamed handle throws", () =>
    Effect.gen(function*() {
      const backend: BrowserFileSystem.ZenFsPromisesLike = {
        ...throwingFs(codeError("ENOENT")),
        open: async () => ({
          read: async () => ({ bytesRead: 0 }),
          close: async () => {
            throw codeError("EIO")
          }
        })
      }
      const fileSystem = BrowserFileSystem.make(backend)

      const exit = yield* Effect.exit(Stream.runCollect(fileSystem.stream("/p")))

      expect(exit._tag).toBe("Failure")
      const defect = exit._tag === "Failure" ? Cause.findDefect(exit.cause) : undefined
      expect(defect).toMatchObject({
        _tag: "Success",
        success: { reason: { _tag: "Unknown", method: "stream.close" } }
      })
    }))

  it.effect("preserves exact backend stat metadata, including zero timestamps", () =>
    Effect.gen(function*() {
      for (const mtimeMs of [0, Date.UTC(2024, 0, 2, 3, 4, 5, 678)]) {
        const fileSystem = BrowserFileSystem.make({
          ...throwingFs(new Error("unexpected operation")),
          stat: async () => ({
            size: 17,
            mode: 0o640,
            mtimeMs,
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false
          })
        })
        const info = yield* fileSystem.stat("/metadata")
        expect(info.type).toBe("File")
        expect(Number(info.size)).toBe(17)
        expect(info.mode).toBe(0o640)
        expect(Option.getOrThrow(info.mtime).getTime()).toBe(mtimeMs)
      }
    }))

  it.effect("reports SymbolicLink and Unknown for stats that are neither file nor directory", () =>
    Effect.gen(function*() {
      const stats = (kind: "link" | "other"): BrowserFileSystem.ZenFsStatsLike => ({
        size: 0,
        mode: 0,
        mtimeMs: 0,
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => kind === "link"
      })
      const make = (kind: "link" | "other") =>
        BrowserFileSystem.make({ ...throwingFs(codeError("ENOENT")), stat: async () => stats(kind) })

      expect(yield* (make("link").stat("/l"))).toMatchObject({ type: "SymbolicLink" })
      expect(yield* (make("other").stat("/o"))).toMatchObject({ type: "Unknown" })
    }))

  // Effect's makeNoop defects on makeTemp*, so BrowserFileSystem wires those four explicitly to NotFound.
  it.effect("fails every deliberately unsupported operation with NotFound", () =>
    Effect.gen(function*() {
      const fileSystem = BrowserFileSystem.make(throwingFs(codeError("ENOENT")))
      const operations: ReadonlyArray<
        readonly [string, Effect.Effect<unknown, PlatformError.PlatformError>]
      > = [
        ["chmod", fileSystem.chmod("/p", 0o644)],
        ["chown", fileSystem.chown("/p", 1, 1)],
        ["copy", fileSystem.copy("/from", "/to")],
        ["copyFile", fileSystem.copyFile("/from", "/to")],
        ["glob", fileSystem.glob("**/*.txt")],
        ["link", fileSystem.link("/from", "/to")],
        ["symlink", fileSystem.symlink("/from", "/to")],
        ["readLink", fileSystem.readLink("/p")],
        ["open", Effect.scoped(fileSystem.open("/p"))],
        ["rename", fileSystem.rename("/from", "/to")],
        ["sink", Stream.run(Stream.make(encoder.encode("x")), fileSystem.sink("/p"))],
        ["truncate", fileSystem.truncate("/p", 0)],
        ["utimes", fileSystem.utimes("/p", 0, 0)],
        ["watch", Stream.runDrain(fileSystem.watch("/p"))],
        ["makeTempDirectory", fileSystem.makeTempDirectory()],
        ["makeTempDirectoryScoped", Effect.scoped(fileSystem.makeTempDirectoryScoped())],
        ["makeTempFile", fileSystem.makeTempFile()],
        ["makeTempFileScoped", Effect.scoped(fileSystem.makeTempFileScoped())]
      ]

      const observed = yield* Effect.forEach(operations, ([name, operation]) =>
        Effect.map(Effect.exit(operation), (exit) => {
          if (Exit.isSuccess(exit)) {
            return [name, "Success"] as const
          }
          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
          return [name, failure?.reason._tag ?? "Defect"] as const
        }), { concurrency: "unbounded" })

      expect(observed).toEqual(operations.map(([name]) => [name, "NotFound"]))
    }))
})

describe("BrowserFileSystem operations over node:fs/promises", () => {
  let root: string

  /**
   * `node:fs/promises` is a structural `ZenFsPromisesLike`: the slice was drawn
   * so that it is. Nothing here is cast — if the shapes drift, this line stops
   * compiling, which is the point.
   */
  const backend: BrowserFileSystem.ZenFsPromisesLike = NodeFsPromises
  const fileSystem = BrowserFileSystem.make(backend)
  const path = (...segments: ReadonlyArray<string>): string => join(root, ...segments)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "flows-platform-browser-fs-"))
    await NodeFsPromises.mkdir(join(root, "sub"), { recursive: true })
    await NodeFsPromises.writeFile(join(root, "a.txt"), encoder.encode("alpha"))
    await NodeFsPromises.writeFile(join(root, "sub", "b.txt"), encoder.encode("beta"))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it.effect("round-trips a written file and reports it as existing", () =>
    Effect.gen(function*() {
      const contents = yield* (
        Effect.gen(function*() {
          yield* fileSystem.writeFile(path("c.txt"), encoder.encode("gamma"))
          const bytes = yield* fileSystem.readFile(path("c.txt"))
          const exists = yield* fileSystem.exists(path("c.txt"))
          const missing = yield* fileSystem.exists(path("nope.txt"))
          return { text: decoder.decode(bytes), exists, missing }
        })
      )

      expect(contents).toEqual({ text: "gamma", exists: true, missing: false })
    }))

  /**
   * `makeNoop` hardcodes both string helpers to `NotFound` instead of deriving
   * them from `readFile`/`writeFile` the way `make` does, so these pin that the
   * adapter wires them up rather than inheriting the stub.
   */
  it.effect("round-trips a string through the derived string helpers", () =>
    Effect.gen(function*() {
      const text = yield* (
        Effect.gen(function*() {
          yield* fileSystem.writeFileString(path("s.txt"), "delta")
          return yield* fileSystem.readFileString(path("s.txt"))
        })
      )

      expect(text).toBe("delta")
    }))

  /**
   * Dropping `flag` would silently turn an append into a truncating write, so
   * it is forwarded to the backend rather than ignored.
   */
  it.effect("forwards `flag` so an append extends the file and `wx` refuses to clobber", () =>
    Effect.gen(function*() {
      const outcome = yield* (
        Effect.gen(function*() {
          yield* fileSystem.writeFileString(path("log.txt"), "one\n")
          yield* fileSystem.writeFileString(path("log.txt"), "two\n", { flag: "a" })
          yield* fileSystem.writeFile(path("log.txt"), encoder.encode("three\n"), { flag: "a", mode: 0o644 })
          const appended = yield* fileSystem.readFileString(path("log.txt"))
          const clobber = yield* Effect.flip(
            fileSystem.writeFile(path("log.txt"), encoder.encode("x"), { flag: "wx" })
          )
          return { appended, clobber }
        })
      )

      expect(outcome.appended).toBe("one\ntwo\nthree\n")
      expect(outcome.clobber.reason).toMatchObject({ _tag: "AlreadyExists", method: "writeFile" })
    }))

  it.effect("stats files and directories with the corresponding type, size, and mtime", () =>
    Effect.gen(function*() {
      const [file, directory] = yield* (
        Effect.all([fileSystem.stat(path("a.txt")), fileSystem.stat(path("sub"))])
      )

      expect(file.type).toBe("File")
      expect(Number(file.size)).toBe(5)
      expect(Option.getOrThrow(file.mtime)).toBeInstanceOf(Date)
      expect(directory.type).toBe("Directory")
    }))

  it("returns canonical paths and nested entries only for recursive listings", async () => {
    const directory = await mkdtemp(path("listing-"))
    await NodeFsPromises.mkdir(join(directory, "nested"))
    await NodeFsPromises.writeFile(join(directory, "nested", "item"), "ok")
    expect(await Effect.runPromise(fileSystem.readDirectory(directory))).toEqual(["nested"])
    expect(await Effect.runPromise(fileSystem.readDirectory(directory, { recursive: true }))).toEqual([
      "nested",
      join("nested", "item")
    ])
    expect(await Effect.runPromise(fileSystem.realPath(directory + "/."))).toEqual(
      await NodeFsPromises.realpath(directory)
    )
  })

  it.effect("creates directories recursively and lists their entries", () =>
    Effect.gen(function*() {
      const entries = yield* (
        Effect.gen(function*() {
          yield* fileSystem.makeDirectory(path("deep", "nested"), { recursive: true })
          yield* fileSystem.writeFile(path("deep", "nested", "z.txt"), encoder.encode("z"))
          return yield* fileSystem.readDirectory(path("deep", "nested"))
        })
      )

      expect(entries).toEqual(["z.txt"])
    }))

  it.effect("fails a non-recursive makeDirectory whose parent is missing", () =>
    Effect.gen(function*() {
      const error = yield* (
        Effect.flip(fileSystem.makeDirectory(path("absent", "child")))
      )

      expect(error.reason).toMatchObject({ _tag: "NotFound", method: "makeDirectory" })
    }))

  it.effect("resolves realPath and access only for paths that exist", () =>
    Effect.gen(function*() {
      expect(yield* (fileSystem.realPath(path("a.txt")))).toBe(
        yield* Effect.promise(() => NodeFsPromises.realpath(path("a.txt")))
      )
      expect(yield* (fileSystem.access(path("a.txt")))).toBeUndefined()
      expect(yield* (Effect.flip(fileSystem.realPath(path("gone"))))).toMatchObject({
        reason: { _tag: "NotFound", method: "realPath" }
      })
      expect(yield* (Effect.flip(fileSystem.access(path("gone"))))).toMatchObject({
        reason: { _tag: "NotFound", method: "access" }
      })
    }))

  it.effect("removes recursively, tolerates a forced removal of a missing path, and fails otherwise", () =>
    Effect.gen(function*() {
      const outcome = yield* (
        Effect.gen(function*() {
          yield* fileSystem.remove(path("sub"), { recursive: true })
          yield* fileSystem.remove(path("never"), { force: true })
          const failure = yield* Effect.flip(fileSystem.remove(path("never")))
          const exists = yield* fileSystem.exists(path("sub"))
          return { failure, exists }
        })
      )

      expect(outcome.exists).toBe(false)
      expect(outcome.failure).toMatchObject({ reason: { _tag: "NotFound", method: "remove" } })
    }))

  it.effect("streams a whole file when no bounds are given", () =>
    Effect.gen(function*() {
      const chunks = yield* (Stream.runCollect(fileSystem.stream(path("a.txt"))))

      expect(Array.from(chunks).map((chunk) => decoder.decode(chunk)).join("")).toBe("alpha")
    }))

  it.effect("emits nothing when `bytesToRead` is zero and clamps a negative offset to the start", () =>
    Effect.gen(function*() {
      const empty = yield* (
        Stream.runCollect(fileSystem.stream(path("a.txt"), { bytesToRead: 0 }))
      )
      const clamped = yield* (
        Stream.runCollect(fileSystem.stream(path("a.txt"), { offset: -10, chunkSize: 2 }))
      )

      expect(Array.from(empty)).toEqual([])
      expect(Array.from(clamped).map((chunk) => decoder.decode(chunk))).toEqual(["al", "ph", "a"])
    }))

  it.effect("truncates the final chunk when fewer bytes remain than the chunk size", () =>
    Effect.gen(function*() {
      const chunks = yield* (
        Stream.runCollect(fileSystem.stream(path("a.txt"), { offset: 3, bytesToRead: 99, chunkSize: 4 }))
      )

      expect(Array.from(chunks).map((chunk) => chunk.length)).toEqual([2])
      expect(decoder.decode(Array.from(chunks)[0])).toBe("ha")
    }))
})
